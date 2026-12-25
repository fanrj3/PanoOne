// Executes records from one acquisition lease and refreshes expired URLs on the controller.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { redactText } from "../observability/redaction.js";
import { PluginCallError } from "../plugins/ppp-connection.js";
import { parseCsvManifest } from "./artifacts.js";
import { executeResolvedPlan, withPlanWorker } from "./worker-process.js";

const REFRESH_BATCH_SIZE = 200;
const IMMUTABLE_RECORD_FIELDS = new Set(["id", "source_id", "source", "provider", "key", "record_key", "recordKey", "__proto__", "constructor", "prototype"]);
const RECORD_ID_NAMES = new Set([
  "{source_id}.jpg",
  "{panoid}_z{zoom}.jpg",
  "{lat},{lon}_{year}-{month}_{panoid}_d{heading}_z{zoom}.jpg",
]);

export function automaticAcquisitionWorkers(recordCount) {
  if (recordCount < 25) return 6;
  if (recordCount < 200) return 12;
  if (recordCount < 1000) return 20;
  if (recordCount < 5000) return 32;
  return 48;
}

const MANIFEST_COLUMNS = [
  "provider", "source_id", "captured_at", "image_type", "sequence_id", "metadata_path",
  "schemaVersion", "panoid", "status", "stage", "failure_stage", "failure_category",
  "lat", "lon", "year", "month", "heading", "width", "height", "zoom", "filename",
  "depthMapStatus", "depthMapPath", "depthMapWidth", "depthMapHeight", "depthMapError", "error",
  "source", "record_key", "asset_kind", "kernel_category",
];
const DEPTH_COLUMNS = ["depthMapStatus", "depthMapPath", "depthMapWidth", "depthMapHeight", "depthMapError"];

function csvCell(value) {
  const text = value == null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export async function writeAcquisitionOutput(outputDir, filename, content) {
  await mkdir(outputDir, { recursive: true });
  const path = join(outputDir, filename);
  const temporary = join(outputDir, `.panoone-output-${randomUUID()}.part`);
  try {
    await writeFile(temporary, content, { encoding: "utf8", flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return path;
}

// A standalone download can reuse a folder that earlier downloads wrote, the
// legacy engine's among them. Their rows for records outside this task stay in
// the manifest, as the legacy engine kept them (output.rs write_outputs).
const manifestRecordId = (row) => row?.panoid || row?.source_id;

// Splits an earlier manifest into the rows of records outside this task, which
// stay, and the IDs of task records it lists as downloaded.
async function earlierManifest(outputDir, outcomes) {
  let text;
  try {
    text = await readFile(join(outputDir, "download_manifest.csv"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { lines: [], downloaded: new Set() };
    throw error;
  }
  const current = new Set(outcomes.map(({ result }) => manifestRecordId(result?.manifestRow)));
  const lines = [];
  const downloaded = new Set();
  for (const row of parseCsvManifest(text.replace(/^\uFEFF/, ""))) {
    const id = manifestRecordId(row);
    if (!id) continue;
    if (!current.has(id)) lines.push(MANIFEST_COLUMNS.map((column) => csvCell(row[column])).join(","));
    else if (row.status === "success") downloaded.add(id);
  }
  return { lines, downloaded };
}

export async function writeAcquisitionManifest(outputDir, outcomes, { retainOtherRecords = false } = {}) {
  const lines = [MANIFEST_COLUMNS.join(",")];
  const earlier = retainOtherRecords ? await earlierManifest(outputDir, outcomes) : { lines: [], downloaded: new Set() };
  lines.push(...earlier.lines);
  const images = new Map();
  const depth = new Map();
  for (const { result } of outcomes) {
    if (!result?.manifestRow) throw new Error("acquisition result has no manifest row");
    const row = result.manifestRow;
    const kind = row.asset_kind?.split("/")[0];
    if (!row.record_key) continue;
    if (kind === "image" && result.outcome === "success") images.set(row.record_key, row);
    if (kind === "depth") depth.set(row.record_key, depth.has(row.record_key) ? null : row);
  }
  for (const { result } of outcomes) {
    const row = result.manifestRow;
    const sidecar = depth.get(row.record_key);
    if (sidecar === row && images.has(row.record_key)) continue;
    let manifest = row;
    if (sidecar && images.get(row.record_key) === row) {
      manifest = { ...row };
      for (const key of DEPTH_COLUMNS) manifest[key] = sidecar[key];
      if (!manifest.depthMapStatus && sidecar.status === "failed") {
        manifest.depthMapStatus = "error";
        manifest.depthMapError = sidecar.error;
      }
    }
    // An image an earlier download saved stays "success" when a rerun finds its
    // file, as 0.6.6 kept it; "exists" is for files this folder's manifest never listed.
    if (manifest.status === "exists" && earlier.downloaded.has(manifestRecordId(manifest))) {
      manifest = { ...manifest, status: "success" };
    }
    lines.push(MANIFEST_COLUMNS.map((column) => csvCell(manifest[column])).join(","));
  }
  return writeAcquisitionOutput(outputDir, "download_manifest.csv", `${lines.join("\n")}\n`);
}

export async function writeAcquisitionFailures(outputDir, failedRows) {
  const entries = failedRows.map(({ manifestRow: row }) => ({
    panoid: row.panoid, provider: row.provider, category: row.failure_category || row.kernel_category || "unknown",
    stage: row.failure_stage || "download", message: row.error || "", attempts: 1,
  }));
  const list = [...new Set(entries.map(({ panoid }) => panoid))];
  const failedListPath = await writeAcquisitionOutput(outputDir, "failed_panoids.txt", list.length ? `${list.join("\n")}\n` : "");
  const failedRetryPath = await writeAcquisitionOutput(outputDir, "failed_retries.json", JSON.stringify(entries));
  return entries.length ? { failedListPath, failedRetryPath } : {};
}

function finalizeExpiry(result, manifestRow = result.manifestRow) {
  return { ...result, outcome: "failed", manifestRow };
}

function refreshedRecord(record, fields) {
  const updates = Object.fromEntries(Object.entries(fields).filter(([name]) => !IMMUTABLE_RECORD_FIELDS.has(name)));
  return { ...record, ...updates };
}

async function checkedFiles(root, paths) {
  return Promise.all(paths.map(async (path) => {
    const absolute = await realpath(resolve(root, path));
    const child = relative(root, absolute);
    if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child) || !(await stat(absolute)).isFile()) {
      throw new Error("post-processor file is outside the acquisition output");
    }
    return absolute;
  }));
}

async function runPostprocessors(entry, plugins, outputDir, settings, overwrite, signal) {
  const { result } = entry;
  if (result.outcome !== "success" || !result.controllerPostprocessors?.length) return;
  const root = await realpath(outputDir);
  let files = await checkedFiles(root, result.artifacts.map(({ relativePath }) => relativePath));
  const inputs = new Set(files);
  for (const processor of result.controllerPostprocessors) {
    signal?.throwIfAborted();
    const processed = await plugins.runPostprocessor(processor, files, {
      outputDir: root, outputFilename: result.outputFilename, recordId: entry.record.id,
      assetKind: result.manifestRow.asset_kind, settings: { ...settings, overwrite },
    }, { signal });
    files = await checkedFiles(root, processed.files);
    for (const path of files) inputs.add(path);
    for (const column of DEPTH_COLUMNS) {
      const value = processed.metadata?.[column];
      if (typeof value === "string" || typeof value === "number") result.manifestRow[column] = String(value);
    }
  }
  // A post-processor replaces the files it was given (GSV depth.raw becomes the
  // depth map PNG and sidecar), so inputs it did not hand back are removed.
  const kept = new Set(files);
  await Promise.all([...inputs].filter((path) => !kept.has(path)).map((path) => rm(path, { force: true })));
  result.postprocessFiles = files.map((path) => relative(root, path).replaceAll("\\", "/"));
}

async function forEachLocalAcquisition(records, concurrency, signal, run, withExecutor) {
  const entries = records.entries();
  const failure = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, failure.signal]) : failure.signal;
  await Promise.all(Array.from({ length: Math.min(concurrency, records.length) }, async () => {
    try {
      await withExecutor(requestSignal, async (execute) => {
        for (const [index, entry] of entries) {
          requestSignal.throwIfAborted();
          await run(entry, index, requestSignal, execute);
        }
      });
    } catch (error) {
      failure.abort(error);
    }
  }));
  requestSignal.throwIfAborted();
}

function invalidPluginAsset(message) {
  return new PluginCallError(message, { category: "invalid_data", code: "invalid_acquisition_file" });
}

async function originalDirectory(directory, original) {
  const current = await lstat(directory, { bigint: true }).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return current?.isDirectory() && current.dev === original.dev && current.ino === original.ino;
}

export async function validateAcquisitionFiles(directory, paths, maxBytes, signal) {
  const files = [];
  const names = new Set();
  let total = 0;
  for (const path of paths) {
    signal.throwIfAborted();
    const name = isAbsolute(path) ? relative(directory, path) : path;
    if (!name || /[. ]$|[\\/:\p{Cc}]/u.test(name)) {
      throw invalidPluginAsset("source.acquire must return direct children of its assigned directory");
    }
    const key = name.toLowerCase();
    if (names.has(key)) throw invalidPluginAsset("source.acquire returned a duplicate file");
    names.add(key);
    const fullPath = join(directory, name);
    const info = await lstat(fullPath).catch(error => {
      if (error.code === "ENOENT") throw invalidPluginAsset("source.acquire returned a missing file");
      throw error;
    });
    if (!info.isFile() || info.nlink !== 1 || info.size === 0 || await realpath(fullPath) !== fullPath) {
      throw invalidPluginAsset("source.acquire must return non-empty regular files without links");
    }
    total += info.size;
    if (total > maxBytes) throw invalidPluginAsset("source.acquire exceeded the response size limit");
    files.push(name);
  }
  return files;
}

// Rust 检查已有输出并计算变量。仅在确实需要采集时向插件分配独立目录。
async function acquireLocalAsset(plugins, source, prepared, request, run) {
  const { input, signal } = request;
  if (input.plan.fetch.strategy !== "plugin") throw new Error("unexpected plugin acquisition request");
  const filename = basename(prepared.outputFilename);
  if (!filename || /[. ]$|[\\/:\p{Cc}]/u.test(filename)) {
    throw new Error("invalid plugin acquisition filename");
  }
  await mkdir(input.outputDir, { recursive: true });
  const directory = await mkdtemp(join(await realpath(input.outputDir), ".panoone-acquire-"));
  const original = await lstat(directory, { bigint: true });
  try {
    const next = { ...input, stageVariables: prepared.stageVariables };
    try {
      signal.throwIfAborted();
      const result = await plugins.acquireAsset(source, {
        plan: { ...input.plan, namespace: source.namespace, vars: prepared.vars, settings: input.settings },
        record: input.record, outputPath: join(directory, filename),
      }, { signal, network: input.network, timeoutMs: input.requestTimeoutSecs * 1000 });
      if (!await originalDirectory(directory, original)) throw invalidPluginAsset("source.acquire replaced its assigned directory");
      const files = await validateAcquisitionFiles(directory, result.files, input.maxResponseBytes, signal);
      next.pluginAssets = { directory, files, metadata: result.metadata };
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof PluginCallError) || error.category === "plugin_disabled" || error.category === "cancelled") throw error;
      next.pluginError = { category: error.category, message: redactText(error.message), retryable: error.data.retryable === true };
    }
    signal.throwIfAborted();
    const result = await run({ ...request, input: next });
    if (result.outcome === "acquire") throw new Error("worker did not consume the plugin acquisition result");
    return result;
  } finally {
    if (await originalDirectory(directory, original)) await rm(directory, { recursive: true, force: true });
  }
}

export async function executeAcquisitionLease({
  plugins, workerBinary, source, template, records, settings, outputDir, network,
  requestTimeoutSecs, maxResponseBytes, overwrite = false, signal, onSettled, execute = executeResolvedPlan,
  nodeController,
}) {
  const local = async (entry, resumeVariant, requestSignal, run) => {
    const input = {
      plan: template, source: source.namespace, legacyProvider: source.legacyProvider,
      recordKey: entry.key, record: entry.record, settings, outputDir, network,
      requestTimeoutSecs, maxResponseBytes, overwrite, allowedHosts: source.allowedHosts,
      ...(entry.stageVariables == null ? {} : { stageVariables: entry.stageVariables }),
      ...(resumeVariant === undefined ? {} : { resumeVariant }),
    };
    const request = { workerBinary, signal: requestSignal, input };
    const result = await run(request);
    return result.outcome === "acquire" ? acquireLocalAsset(plugins, source, result, request, run) : result;
  };
  const completed = [];
  const settle = async (entry, requestSignal = signal) => {
    requestSignal?.throwIfAborted();
    await runPostprocessors(entry, plugins, outputDir, settings, overwrite, requestSignal);
    requestSignal?.throwIfAborted();
    await onSettled?.(entry);
  };
  const canDistribute = nodeController && source.distributable !== false
    && template.fetch.strategy !== "plugin" && !template.credentials?.length;
  const concurrency = canDistribute ? 1 : localAcquisitionConcurrency(template, settings, records, plugins);
  const withExecutor = (count) => count > 1 && execute === executeResolvedPlan
    ? (requestSignal, run) => withPlanWorker(workerBinary, requestSignal, run)
    : (_requestSignal, run) => run(execute);
  const executeOnNodes = (batch) => executeP4AcquisitionBatch({
    nodeController, source, template, records: batch, settings, outputDir, signal, overwrite,
    requestTimeoutSecs, maxResponseBytes,
  });
  const accept = async (input, result, requestSignal = signal) => {
    const entry = { ...input, result };
    const refreshable = result.outcome === "expired" && source.expiringUrls
      && template.expiry?.refresh && template.expiry.maxRefreshes !== 0;
    if (!refreshable) {
      if (result.outcome === "expired") entry.result = finalizeExpiry(result);
      await settle(entry, requestSignal);
    }
    return entry;
  };
  if (canDistribute) {
    for await (const { input, result } of executeOnNodes(records)) completed.push(await accept(input, result));
  } else if (records.length) {
    await forEachLocalAcquisition(records, concurrency, signal, async (input, index, requestSignal, run) => {
      const result = await local(input, undefined, requestSignal, run);
      completed[index] = await accept(input, result, requestSignal);
    }, withExecutor(concurrency));
  }
  const expired = completed.filter(({ result }) => result.outcome === "expired");
  for (let offset = 0; offset < expired.length; offset += REFRESH_BATCH_SIZE) {
    signal?.throwIfAborted();
    const batch = expired.slice(offset, offset + REFRESH_BATCH_SIZE);
    let response;
    try {
      response = await plugins.refreshAcquisition(source, batch.map(({ key }) => key), {
        signal,
        network: canDistribute ? undefined : network,
        metadataRetries: canDistribute ? undefined : settings?.metadataRetries,
      });
    } catch (error) {
      if (error.data?.code !== "credential_missing") throw error;
      for (const entry of batch) {
        entry.result = finalizeExpiry(entry.result, entry.result.noCredentialManifest ?? entry.result.manifestRow);
        await settle(entry);
      }
      continue;
    }
    const byKey = new Map(response.records.map(({ key, fields }) => [key, fields]));
    const resume = async (entry, requestSignal, run) => {
      requestSignal?.throwIfAborted();
      const fields = byKey.get(entry.key);
      if (!fields) {
        entry.result = finalizeExpiry(entry.result);
        await settle(entry, requestSignal);
        return;
      }
      entry.record = refreshedRecord(entry.record, fields);
      delete entry.stageVariables;
      const resumeVariant = entry.result.vars?.variant ?? "";
      let resumed;
      if (canDistribute) {
        for await (const { result } of executeOnNodes([{ ...entry, resumeVariant }])) resumed = result;
      } else {
        resumed = await local(entry, resumeVariant, requestSignal, run);
      }
      entry.result = resumed.outcome === "expired" ? finalizeExpiry(resumed) : resumed;
      await settle(entry, requestSignal);
    };
    if (canDistribute) {
      for (const entry of batch) await resume(entry, signal);
    } else {
      await forEachLocalAcquisition(batch, concurrency, signal,
        (entry, _index, requestSignal, run) => resume(entry, requestSignal, run),
        withExecutor(Math.min(batch.length, concurrency)));
    }
  }
  return completed;
}

function localAcquisitionConcurrency(template, settings, records, plugins) {
  const requested = settings?.workers;
  if (!Number.isInteger(requested) || requested < 2 || !template.output) return 1;
  const image = template.asset?.kind?.split("/")[0] === "image";
  const invocations = template.postprocess?.filter(({ op }) => op === "invoke") ?? [];
  if ((!image && !invocations.length) || invocations.some(({ where, postprocessor }) =>
    where !== "controller" || !plugins?.postprocessorParallelByRecord?.(postprocessor))) return 1;
  const output = template.output;
  const plainName = output.template === "settings.namingTemplate" && !output.prefix
    && RECORD_ID_NAMES.has(settings.namingTemplate);
  const variantName = image && usesVariantDirectory(template, settings);
  if (!plainName && !variantName) return 1;
  const ids = records.map(({ record }) => record.id.toLowerCase());
  const validId = variantName ? /^\d+$/ : /^[a-z0-9_-]+$/;
  if (ids.some((id) => !validId.test(id)) || new Set(ids).size !== ids.length) return 1;
  return Math.min(requested, records.length, 128);
}

function usesVariantDirectory(template, settings) {
  const { output, fetch } = template;
  if (output.template !== "coalesce(settings.namingTemplate, '{source_id}.jpg')"
      || !RECORD_ID_NAMES.has(settings.namingTemplate ?? "{source_id}.jpg")
      || output.prefix !== "{var.imageSubdir}/{var.variant}-{var.rw}x{var.rh}-q{var.quality}/"
      || template.stages?.length || fetch?.strategy !== "single"
      || !fetch.variants?.length || !fetch.variants.every(({ id }) => typeof id === "string" && /^[a-z0-9_-]+$/.test(id))) return false;
  // The directory has fixed depth. Its only record-dependent component is
  // the selected variant, while the numeric record ID stays in the filename.
  const variables = output.vars ?? {};
  const defaultDirectory = /^coalesce\(settings\.imageSubdir, '([\w-]+(?:\/[\w-]+)*)'\)$/.exec(variables.imageSubdir)?.[1];
  if (!defaultDirectory
      || variables.rw !== "coalesce(settings.resizeWidth, 0)"
      || variables.rh !== "coalesce(settings.resizeHeight, 0)"
      || variables.quality !== "coalesce(settings.jpegQuality, 80)") return false;
  const directory = settings.imageSubdir ?? defaultDirectory;
  return typeof directory === "string" && /^[\w-]+(?:\/[\w-]+)*$/.test(directory)
    && [settings.resizeWidth, settings.resizeHeight, settings.jpegQuality]
      .every((value) => value == null || (Number.isSafeInteger(value) && value >= 0));
}

async function artifactDigest(path, signal) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest("hex");
}

export async function acquisitionOutputFiles(result, outputDir, signal) {
  if (result.outcome !== "success") return undefined;
  const artifacts = result.postprocessFiles?.map((relativePath) => ({ relativePath })) ?? result.artifacts;
  if (!artifacts?.length) return undefined;
  const root = await realpath(outputDir);
  const paths = await checkedFiles(root, artifacts.map(({ relativePath }) => relativePath));
  const files = [];
  for (const [index, { relativePath, sha256, byteCount }] of artifacts.entries()) {
    signal?.throwIfAborted();
    const path = paths[index];
    files.push({ relativePath, sha256: sha256 ?? await artifactDigest(path, signal),
      byteCount: byteCount ?? (await stat(path)).size });
  }
  return files;
}

export async function reusableAcquisitionOutput(files, outputDir, overwrite, signal) {
  if (!files?.length) return true;
  const root = await realpath(outputDir).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!root) return false;
  let available = true;
  for (const { relativePath, sha256 } of files) {
    signal?.throwIfAborted();
    try {
      const [path] = await checkedFiles(root, [relativePath]);
      if (await artifactDigest(path, signal) === sha256) continue;
      if (!overwrite) {
        throw Object.assign(new Error(`Acquisition output changed: ${relativePath}`), { code: "acquisition_output_changed" });
      }
      available = false;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      available = false;
    }
  }
  return available;
}

async function publishP4File(root, file, overwrite) {
  const parts = file.name.split("/");
  const name = parts.pop();
  let parent = root;
  for (const part of parts) {
    const next = join(parent, part);
    await mkdir(next, { recursive: true });
    parent = await realpath(next);
    const child = relative(root, parent);
    if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
      throw new Error("p4 artifact directory resolves outside the acquisition output");
    }
  }
  const temporary = join(parent, `.panoon-p4-${randomUUID()}.part`);
  const target = join(parent, name);
  try {
    await copyFile(file.path, temporary);
    if (overwrite) {
      await rename(temporary, target);
    } else {
      try {
        await link(temporary, target);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        await checkedFiles(root, [target]);
        if (await artifactDigest(target) !== file.sha256) throw error;
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

async function* executeP4AcquisitionBatch({
  nodeController, source, template, records, settings, outputDir, signal, overwrite,
  requestTimeoutSecs, maxResponseBytes,
}) {
  if (!records.length) return;
  const controller = await nodeController();
  signal?.throwIfAborted();
  await mkdir(outputDir, { recursive: true });
  const root = await realpath(outputDir);
  const jobId = controller.enqueueJob({
    templates: { [template.asset.kind]: template }, settings, records,
    nodeCount: Math.max(1, controller.registeredExecutors().length),
    execution: { source: source.namespace, legacyProvider: source.legacyProvider, allowedHosts: source.allowedHosts,
      requestTimeoutSecs, maxResponseBytes },
  });
  const pending = new Map(records.map((entry) => [entry.key, entry]));
  try {
    while (pending.size) {
      signal?.throwIfAborted();
      for (const { key, result, files = [] } of controller.jobResults(jobId)) {
        const input = pending.get(key);
        if (!input) continue;
        signal?.throwIfAborted();
        for (const file of files) await publishP4File(root, file, overwrite);
        pending.delete(key);
        yield { input, result: {
          ...result,
          artifacts: files.map(({ name, sha256 }) => ({ relativePath: name, sha256 })),
          outputFilename: result.outputFilename ?? result.manifestRow.filename,
          controllerPostprocessors: (template.postprocess ?? [])
            .filter(({ op }) => op === "invoke").map(({ postprocessor }) => postprocessor),
        } };
      }
      if (pending.size) await delay(100, undefined, { signal });
    }
  } finally {
    controller.discardJob(jobId);
  }
}
