// Runs project revisions and standalone source IDs through the acquisition executor.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { acquisitionOutputFiles, automaticAcquisitionWorkers, executeAcquisitionLease, reusableAcquisitionOutput, writeAcquisitionFailures, writeAcquisitionManifest, writeAcquisitionOutput } from "./acquisition-execution.js";
import { legacyAcquisitionSettings } from "./acquisition-settings.js";
import { redactText } from "../observability/redaction.js";
import { validateCollectionProxy } from "../network-proxy.js";
import { importIndexedImages } from "./worker-process.js";

function contained(root, path) {
  const child = relative(root, path);
  return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

let appVersion;
try {
  appVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
} catch {
  appVersion = "";
}

// The run summary counts the image asset of each ID (`image/equirect` and the
// like), as 0.6.6 counted panoramas.
const summaryAsset = (kinds) => kinds.find((kind) => kind.split("/")[0] === "image") ?? kinds[0];
const RATE_WINDOW_MS = 5_000;
const isPreviewImage = /\.(?:jpe?g|png)$/i;

function recentDownloadRate(samples, now, bytes = 0) {
  while (samples.length && samples[0].at <= now - RATE_WINDOW_MS) samples.shift();
  if (bytes > 0) samples.push({ at: now, bytes });
  return samples.reduce((total, sample) => total + sample.bytes, 0) / (RATE_WINDOW_MS / 1_000);
}

const SUMMARY_COUNTS = { success: "success", exists: "existing", failed: "failed", no_metadata: "noMetadata", no_streetview: "noStreetview" };

function summaryCounts(results, total) {
  const counts = { total, completed: 0, success: 0, existing: 0, failed: 0, noMetadata: 0, noStreetview: 0, unfinished: 0 };
  for (const result of results) {
    const key = SUMMARY_COUNTS[result?.manifestRow?.status];
    if (!key) continue;
    counts[key] += 1;
    counts.completed += 1;
  }
  counts.unfinished = Math.max(0, total - counts.completed);
  return counts;
}

// Writes download_run_summary.json for a standalone task that ended, with the
// fields of the 0.6.6 summary (schema 2). `config` holds the task's own
// request, and `kernelState` the task state that `state` gives in 0.6.6 names.
async function writeRunSummary(task, outputDir, state, finishedAtMillis) {
  const { namespace, ids, assets, settings, execution } = task.input;
  const kind = summaryAsset((task.checkpoint.resolution?.templates ?? assets.map((asset) => ({ asset })))
    .map(({ asset }) => asset.kind));
  const entries = task.checkpoint.results.filter((entry) => entry.asset === kind);
  const counts = task.result?.counts ?? summaryCounts(entries.map(({ result }) => result), ids.length);
  let bytesWritten = 0;
  for (const entry of entries) {
    // The image files this task saved (not those it found), as 0.6.6 counted
    // the JPEG bytes it wrote.
    const { status, filename } = entry.result?.manifestRow ?? {};
    if (entry.imported || status !== "success" || !filename) continue;
    const savedImage = entry.files?.find(file => resolve(outputDir, file.relativePath) === resolve(outputDir, filename));
    bytesWritten += savedImage?.byteCount ?? (await stat(join(outputDir, filename)).catch(() => null))?.size ?? 0;
  }
  const runSummaryJson = join(outputDir, "download_run_summary.json");
  const summary = {
    schemaVersion: 2, taskId: task.id, type: "image-download",
    state: state === "completed_with_errors" ? "completed" : state, kernelState: state,
    createdAtMillis: task.startedAtMillis, finishedAtMillis, appVersion,
    input: { sourceCount: ids.length,
      inputHash: `sha256:${createHash("sha256").update(JSON.stringify({ namespace, ids, assets, settings })).digest("hex")}` },
    config: { namespace, assets, settings, outputDir: task.input.outputDir, execution },
    counts: { ...counts, bytesWritten },
    outputs: { manifestCsv: task.result?.manifestPath ?? null, runSummaryJson,
      failedList: task.result?.failedListPath ?? null, failedRetryJson: task.result?.failedRetryPath ?? null },
  };
  await writeAcquisitionOutput(outputDir, "download_run_summary.json", `${JSON.stringify(summary, null, 2)}\n`);
}

function taskError(message, code, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

async function inspectRevision(metadata, workspaceDir, revision, signal) {
  const inspection = metadata.submit("session_inspect", { workspaceDir, revision, acquisitionInputOnly: true });
  const cancel = () => { void metadata.cancel(inspection.jobId).catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (signal?.aborted) cancel();
    return await metadata.result(inspection.jobId);
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

async function readProjectInput({ metadata, projectId, workspaceDir, revision, checkpoint, signal }) {
  const inspection = await inspectRevision(metadata, workspaceDir, checkpoint.revision ?? revision, signal);
  signal?.throwIfAborted();
  if (inspection.manifest?.id !== projectId) {
    throw taskError("workspace does not match the acquisition project ID", "project_mismatch", 404);
  }
  if (!inspection.revision || typeof inspection.files?.json !== "string") {
    throw taskError("the selected revision has no record file", "revision_not_found", 404);
  }
  const root = await realpath(inspection.workspaceDir);
  const path = await realpath(inspection.files.json);
  if (!contained(root, path)) throw taskError("revision record file is outside the project", "invalid_revision");
  const namespace = inspection.source?.plugin?.namespace ?? inspection.source?.namespace
    ?? (inspection.provider === "google" ? "gsv" : inspection.provider);
  if (!namespace) throw taskError("revision has no acquisition source", "invalid_revision");

  const rows = JSON.parse(await readFile(path, { encoding: "utf8", signal }));
  if (!Array.isArray(rows)) throw taskError("revision records must be a JSON array", "invalid_revision");
  return { namespace, rows, revision: inspection.revision, missing: [], projectRoot: root,
    projectPlugin: inspection.source?.plugin, sourcePins: inspection.sourcePins,
    downloads: inspection.manifest.downloads ?? [] };
}

async function readIdInput({ plugins, namespace, ids, checkpoint, signal, network, metadataRetries }) {
  const previous = checkpoint.lookup;
  const requested = new Set(ids);
  const rows = (previous?.rows ?? []).filter(({ id }) => requested.has(id));
  const knownIds = new Set(rows.map(({ id }) => id));
  const missing = (previous?.missing ?? []).filter(({ id }) => requested.has(id));
  if (!checkpoint.retryLookup) for (const { id } of missing) knownIds.add(id);
  const remaining = ids.filter((id) => !knownIds.has(id));
  if (!remaining.length) {
    delete checkpoint.retryLookup;
    checkpoint.lookup = { namespace, identity: previous?.identity, rows, missing };
    return checkpoint.lookup;
  }
  let identity;
  const { missing: absent } = await plugins.lookup(namespace, remaining, {
    signal, network, metadataRetries, forAcquisition: true,
    onSource: ({ identity: source }) => { identity = source; },
    onRecords: ({ records }) => { rows.push(...records); },
  });
  signal.throwIfAborted();
  const resolution = checkpoint.resolution?.source;
  if (resolution?.sha256 && identity?.sha256 !== resolution.sha256) {
    throw taskError("source package changed since the ID task started", "source_package_changed", 409);
  }
  const byId = new Map(rows.map((record) => [record.id, record]));
  const tried = new Set(remaining);
  checkpoint.lookup = {
    namespace, identity, rows: ids.filter((id) => byId.has(id)).map((id) => byId.get(id)),
    missing: [...missing.filter(({ id }) => !tried.has(id)), ...absent],
  };
  delete checkpoint.retryLookup;
  return checkpoint.lookup;
}

function missingResult(source, id, asset, reason) {
  return {
    outcome: "failed",
    manifestRow: {
      schemaVersion: 1, provider: source.legacyProvider ?? source.namespace, source: source.namespace,
      source_id: id, panoid: id, record_key: `${source.namespace}:${id}`, asset_kind: asset,
      status: "no_metadata", failure_stage: "metadata", failure_category: "no_metadata",
      kernel_category: reason, error: `source ID lookup: ${reason}`,
    },
  };
}

async function prepareStandaloneIndexOutput(sourceDir, outputDir) {
  const root = await realpath(sourceDir);
  await mkdir(outputDir).catch((error) => { if (error.code !== "EEXIST") throw error; });
  if (!(await lstat(outputDir)).isDirectory() || dirname(await realpath(outputDir)) !== root) {
    throw taskError("the acquisition needs a separate directory inside the legacy output", "invalid_acquisition_path");
  }
  return root;
}

async function reuseIndexedImages({ workerBinary, importImages, sourceDir, outputDir, namespace, provider = namespace,
  ids, specHash, settings, signal, checkpoint, onCheckpoint }) {
  const settled = new Set(checkpoint.results.map(({ key }) => key));
  const candidates = ids.filter((id) => !settled.has(`${namespace}:${id}`));
  for (let offset = 0; offset < candidates.length; offset += 500) {
    signal?.throwIfAborted();
    const images = await importImages({
      workerBinary, signal,
      input: { sourceDir, outputDir, provider, specHash, settings, ids: candidates.slice(offset, offset + 500) },
    });
    for (const { row, sha256 } of images) {
      const key = `${namespace}:${row.source_id}`;
      checkpoint.results.push({
        asset: "image", key, imported: true,
        result: { outcome: "success", manifestRow: { ...row, source: namespace, record_key: key, asset_kind: "image" } },
        files: [{ relativePath: row.filename, sha256 }],
      });
    }
    if (images.length) onCheckpoint?.(false);
  }
}

async function projectLegacyDirectories({ downloads, projectRoot, revision }, taskId, outputDir, provider) {
  const legacy = downloads.filter((entry) => entry.provider === provider && entry.revision === revision
    && entry.mode === "local" && entry.engine !== "acquisition"
    && ["completed", "completed_with_errors"].includes(entry.state)
    && typeof entry.outputDir === "string" && isAbsolute(entry.outputDir));
  if (!legacy.length || !downloads.some((entry) => entry.id === taskId && entry.engine === "acquisition"
      && entry.provider === provider && entry.revision === revision && entry.outputDir === outputDir)) return [];
  const downloadRoot = await realpath(join(projectRoot, "downloads"));
  const output = await realpath(outputDir);
  if (dirname(output) !== downloadRoot || !contained(projectRoot, downloadRoot) || !(await lstat(outputDir)).isDirectory()) return [];
  const sources = new Set();
  for (const { outputDir: sourceDir } of legacy.reverse()) {
    const source = await realpath(sourceDir).catch((error) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (source && source !== output && dirname(source) === downloadRoot) sources.add(source);
  }
  return [...sources];
}

async function runAcquisition({
  metadata, plugins, workerBinary, execute, importImages, taskId, projectId, workspaceDir, revision, namespace, ids,
  assets, settings, outputDir, sourceDir, legacyIndexSpec, execution, signal, onProgress, nodeController,
  checkpoint, onCheckpoint, onBytesWritten, autoRemote, binding,
}) {
  const assetDirectory = asset => binding && asset.split("/")[0] === "image" ? binding.cache : outputDir;
  const verified = [];
  for (const entry of checkpoint.results) {
    const localFiles = entry.files?.filter(file => !autoRemote?.verified(binding, file));
    if (await reusableAcquisitionOutput(localFiles, assetDirectory(entry.asset), execution.overwrite, signal)) verified.push(entry);
  }
  checkpoint.results = verified;
  let lookupIds = ids;
  if (legacyIndexSpec) {
    if (!checkpoint.legacyIndexScanned) {
      const root = await prepareStandaloneIndexOutput(sourceDir, outputDir);
      await reuseIndexedImages({ workerBinary, importImages, sourceDir: root, outputDir, namespace, ids,
        specHash: legacyIndexSpec, signal, checkpoint, onCheckpoint });
      checkpoint.legacyIndexScanned = true;
      onCheckpoint?.(true);
    }
    const imported = new Set(checkpoint.results.filter((entry) => entry.imported).map(({ result }) => result.manifestRow.source_id));
    lookupIds = ids.filter((id) => !imported.has(id));
  }
  const input = ids
    ? await readIdInput({ plugins, namespace, ids: lookupIds, checkpoint, signal,
      network: execution.network, metadataRetries: settings.metadataRetries })
    : await readProjectInput({ metadata, projectId, workspaceDir, revision, checkpoint, signal });
  const keys = new Set();
  const records = input.rows.map((record) => {
    if (typeof record?.id !== "string" || !/^\S+$/.test(record.id)) {
      throw taskError("revision contains a record without a valid ID", "invalid_record_id");
    }
    const key = `${input.namespace}:${record.id}`;
    if (keys.has(key)) throw taskError("revision contains duplicate record IDs", "duplicate_record_id");
    keys.add(key);
    return { key, record };
  });
  const resolution = checkpoint.resolution
    ?? await plugins.resolveAcquisition(input.namespace, { assets, acquireSettings: settings }, { signal });
  if (resolution.perRecord) throw taskError("this acquisition requires per-record templates", "per_record_plan_unsupported", 501);
  const { source, templates } = resolution;
  // 恢复下载时沿用生成计划时已校验的参数与默认值。
  settings = resolution.acquireSettings ?? settings;
  if (input.identity?.sha256 && source.sha256 !== input.identity.sha256) {
    throw taskError("source package changed between ID lookup and acquisition", "source_package_changed", 409);
  }
  if (input.projectPlugin && (input.projectPlugin !== source.plugin || source.namespace !== input.namespace
      || (input.sourcePins && !input.sourcePins.some(pin => pin.version === source.version && pin.sha256 === source.sha256)))) {
    throw taskError("source plugin does not match the selected project records", "source_package_changed", 409);
  }
  if (!binding && !ids && !checkpoint.legacyIndexScanned && execution.mode === "local" && !execution.overwrite
      && source.legacyProvider === "mapillary" && templates.length === 1 && templates[0].asset.kind === "image") {
    const legacyDirectories = await projectLegacyDirectories(input, taskId, outputDir, source.legacyProvider);
    const indexSettings = Object.fromEntries(Object.entries(settings).filter(([, value]) => value != null));
    indexSettings.namingTemplate ??= "{source_id}.jpg";
    for (const sourceDir of legacyDirectories) {
      await reuseIndexedImages({
        workerBinary, importImages, sourceDir, outputDir, namespace: input.namespace, provider: source.legacyProvider,
        ids: records.map(({ record }) => record.id), settings: indexSettings, signal, checkpoint, onCheckpoint,
      });
    }
    checkpoint.legacyIndexScanned = true;
  }
  const missing = new Map(input.missing.map(({ id, reason }) => [id, reason]));
  const missingCount = missing.size * templates.length;
  const recordCount = ids?.length ?? records.length;
  const total = recordCount * templates.length;
  const workerSettings = execution.mode === "local" && settings.autoWorkers === true
    ? { ...settings, workers: automaticAcquisitionWorkers(recordCount) } : settings;
  const progress = { completed: missingCount, total, revision: input.revision,
    success: 0, failed: missingCount, exists: 0, bytesWritten: 0, ...(ids ? { noMetadata: missingCount } : {}) };
  const count = ({ asset, result, files, imported }) => {
    progress.completed += 1;
    if (result.outcome !== "success") {
      progress.failed += 1;
      if (ids && result.manifestRow?.status === "no_metadata") progress.noMetadata += 1;
      if (ids && result.manifestRow?.status === "no_streetview") progress.noStreetview = (progress.noStreetview ?? 0) + 1;
    } else if (result.manifestRow?.status === "exists") progress.exists += 1;
    else progress.success += 1;

    if (result.outcome !== "success" || !files?.length) return 0;
    const filename = result.manifestRow?.filename;
    if (asset.split("/")[0] === "image" && isPreviewImage.test(filename ?? "")
        && files.some(({ relativePath }) => resolve(outputDir, relativePath) === resolve(outputDir, filename))) {
      progress.previewImagePath = resolve(assetDirectory(asset), filename);
    }
    if (imported || result.manifestRow?.status !== "success") return 0;
    const bytes = files.reduce((total, { byteCount }) => total + (byteCount ?? 0), 0);
    progress.bytesWritten += bytes;
    return bytes;
  };
  for (const entry of checkpoint.results) count(entry);
  checkpoint.revision = input.revision;
  checkpoint.resolution = resolution;
  onCheckpoint?.(true);
  onProgress?.({ ...progress });
  const resultsByAsset = new Map();
  for (const template of templates) {
    const asset = template.asset.kind;
    resultsByAsset.set(asset, new Map(checkpoint.results.filter((item) => item.asset === asset)
      .map(({ key, result }) => [key, result])));
  }
  for (let offset = 0; offset < records.length; offset += 200) {
    const batch = records.slice(offset, offset + 200);
    const stageVariables = new Map();
    for (const template of templates) {
      signal?.throwIfAborted();
      const asset = template.asset.kind;
      const results = resultsByAsset.get(asset);
      const stageKey = JSON.stringify(template.stages ?? []);
      if (!stageVariables.has(stageKey)) stageVariables.set(stageKey, new Map());
      const cache = stageVariables.get(stageKey);
      const pending = batch.filter(({ key }) => !results.has(key))
        .map((entry) => {
          const cached = cache.get(entry.key);
          return { ...entry, stageVariables: cached?.record === entry.record ? cached.variables : undefined };
        });
      const imageOutput = assetDirectory(asset);
      await executeAcquisitionLease({
        plugins, workerBinary, execute, source, template, records: pending, settings: workerSettings, outputDir: imageOutput, signal,
        nodeController: execution.mode === "p4" ? nodeController : undefined,
        network: execution.network, overwrite: execution.overwrite,
        requestTimeoutSecs: execution.requestTimeoutSecs, maxResponseBytes: execution.maxResponseBytes,
        onSettled: async ({ key, record, result }) => {
          const files = await acquisitionOutputFiles(result, imageOutput, signal);
          if (result.stageVariables) cache.set(key, { record, variables: result.stageVariables });
          const row = { outcome: result.outcome, manifestRow: result.manifestRow };
          results.set(key, row);
          const entry = { asset, key, result: row, files };
          if (binding && asset.split("/")[0] === "image") {
            for (const file of files ?? []) autoRemote.enqueue(binding, file);
          }
          checkpoint.results.push(entry);
          const bytes = count(entry);
          if (bytes > 0) onBytesWritten?.(bytes);
          onProgress?.({ ...progress });
          onCheckpoint?.(false);
        },
      });
    }
  }
  const outcomes = templates.flatMap(({ asset }) => {
    const results = resultsByAsset.get(asset.kind);
    if (ids) return ids.map((id) => ({
      result: missing.has(id) ? missingResult(source, id, asset.kind, missing.get(id)) : results.get(`${source.namespace}:${id}`),
    }));
    return records.map(({ key }) => ({ result: results.get(key) }));
  });
  signal?.throwIfAborted();
  const failures = outcomes.map(({ result }) => result).filter((result) => result.outcome !== "success");
  const failureFiles = ids ? await writeAcquisitionFailures(outputDir, failures) : {};
  const manifestPath = await writeAcquisitionManifest(outputDir, outcomes, { retainOtherRecords: Boolean(ids) });
  let counts;
  if (ids) {
    const kind = summaryAsset(templates.map(({ asset }) => asset.kind));
    const results = resultsByAsset.get(kind);
    counts = summaryCounts(ids.map((id) => (missing.has(id)
      ? missingResult(source, id, kind, missing.get(id)) : results.get(`${source.namespace}:${id}`))), ids.length);
  }
  return { source, revision: input.revision, outputDir, manifestPath, completed: progress.completed, failed: failures.length,
    ...failureFiles, ...(counts ? { counts } : {}) };
}

// Standalone GSV downloads of up to this many IDs run as one task; the desktop
// keeps the same limit (downloadController.ts).
export const MAX_STANDALONE_IDS = 20000;

export function createProjectAcquisitionManager({
  metadata, plugins, workerBinary, execute, importImages = importIndexedImages, stateFile, nodeController, autoRemote,
}) {
  const tasks = new Map();
  const destinations = new Set();
  let closing = false;
  let lastCheckpoint = 0;
  const taskOutput = (task) => task.input.legacyIndexSpec
    ? join(task.input.outputDir, `Acquisition-${task.id}`) : task.input.outputDir;
  const downloadSamples = new WeakMap();
  const snapshot = (task) => ({
    id: task.id, type: "acquisition", projectId: task.projectId,
    ...(task.input.ids ? { namespace: task.input.namespace, outputDir: taskOutput(task),
      startedAtMillis: task.startedAtMillis, finishedAtMillis: task.finishedAtMillis } : {}),
    state: task.state,
    progress: {
      ...task.progress,
      bytesPerSecond: task.state === "running" && downloadSamples.has(task)
        ? recentDownloadRate(downloadSamples.get(task), performance.now()) : 0,
    },
    result: task.result, error: task.error,
  });
  if (stateFile) {
    try {
      const saved = JSON.parse(readFileSync(stateFile, "utf8"));
      if (saved.version !== 1 || !Array.isArray(saved.tasks)
          || saved.tasks.some((task) => !task?.id || !task.input || !Array.isArray(task.checkpoint?.results))) {
        throw new Error("invalid acquisition task state");
      }
      for (const task of saved.tasks) {
        if (["queued", "running", "pausing"].includes(task.state)) task.state = "paused";
        if (task.state === "cancelling") task.state = "cancelled";
        tasks.set(task.id, task);
      }
    } catch (error) {
      if (error.code !== "ENOENT") renameSync(stateFile, `${stateFile}.corrupt-${randomUUID()}`);
    }
  }

  function persist(force = true) {
    const now = Date.now();
    if (!stateFile || (!force && now - lastCheckpoint < 2000)) return;
    const temporary = `${stateFile}.${randomUUID()}.part`;
    mkdirSync(dirname(stateFile), { recursive: true });
    try {
      const saved = [...tasks.values()].map((task) => ({
        ...snapshot(task), input: task.input, checkpoint: task.checkpoint, binding: task.binding,
      }));
      writeFileSync(temporary, JSON.stringify({ version: 1, tasks: saved }), { mode: 0o600, flag: "wx" });
      renameSync(temporary, stateFile);
      lastCheckpoint = now;
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  function schedule(task) {
    if (closing) throw taskError("acquisition service is closing", "service_closing", 503);
    const { outputDir } = task.input;
    const destination = process.platform === "win32" ? outputDir.toLowerCase() : outputDir;
    if (destinations.has(destination)) throw taskError("an acquisition already uses this output directory", "output_busy", 409);
    const previous = { state: task.state, result: task.result, error: task.error, progress: task.progress, finishedAtMillis: task.finishedAtMillis };
    task.state = "queued";
    task.result = undefined;
    task.error = undefined;
    task.finishedAtMillis = undefined;
    task.progress = { ...task.progress, completed: task.checkpoint.results.length };
    try {
      persist();
    } catch (error) {
      Object.assign(task, previous);
      throw error;
    }
    destinations.add(destination);
    const samples = [];
    downloadSamples.set(task, samples);
    task.controller = new AbortController();
    task.done = Promise.resolve().then(async () => {
      const { signal } = task.controller;
      let state;
      try {
        signal.throwIfAborted();
        if (task.binding === undefined && !task.checkpoint.results.length) {
          task.binding = await autoRemote?.bind(task.input.outputDir) ?? null;
        }
        task.state = "running";
        persist();
        task.result = await runAcquisition({
          ...task.input, taskId: task.id, outputDir: taskOutput(task), sourceDir: outputDir,
          metadata, plugins, workerBinary: workerBinary(), execute, importImages, signal, nodeController,
          checkpoint: task.checkpoint, onCheckpoint: persist, autoRemote, binding: task.binding,
          ...(task.binding && { legacyIndexSpec: undefined }),
          onProgress: (progress) => { task.progress = progress; },
          onBytesWritten: (bytes) => { recentDownloadRate(samples, performance.now(), bytes); },
        });
        state = task.result.failed ? "completed_with_errors" : "completed";
      } catch (error) {
        state = signal.aborted ? (task.state === "pausing" ? "paused" : "cancelled") : "failed";
        if (!signal.aborted) task.error = { code: error.code ?? "acquisition_failed", message: redactText(error.message) };
      } finally {
        const finishedAtMillis = state === "paused" ? undefined : Date.now();
        // A standalone task writes its summary before clients can see that it
        // ended. The summary is a report beside the manifest; the task does not fail over it.
        if (task.input.ids && finishedAtMillis) {
          await writeRunSummary(task, taskOutput(task), state, finishedAtMillis).catch(() => {});
        }
        task.state = state;
        if (finishedAtMillis) task.finishedAtMillis = finishedAtMillis;
        destinations.delete(destination);
        downloadSamples.delete(task);
        try {
          persist();
        } catch (error) {
          task.state = "failed";
          task.error = { code: "acquisition_checkpoint_failed", message: redactText(error.message) };
        }
      }
    });
    return snapshot(task);
  }

  async function stop(task, state) {
    if (["queued", "running", "pausing", "cancelling"].includes(task.state)) {
      if (task.state !== "cancelling") task.state = state;
      try {
        persist();
      } finally {
        task.controller.abort();
        await task.done;
      }
    } else if (task.state === "paused" && state === "cancelling") {
      task.state = "cancelled";
      task.finishedAtMillis = Date.now();
      persist();
      if (task.input.ids) await writeRunSummary(task, taskOutput(task), "cancelled", task.finishedAtMillis).catch(() => {});
    }
    return snapshot(task);
  }
  function get(id) {
    const task = tasks.get(id);
    if (!task) throw taskError("acquisition task not found", "task_not_found", 404);
    return task;
  }

  function prepare(projectId, body) {
    const { taskId, workspaceDir, revision = "raw", namespace, ids, assets, acquireSettings: settings = {}, output, execution = {} } = body ?? {};
    const standalone = projectId === null;
    if (taskId !== undefined && (typeof taskId !== "string" || !/^[a-f0-9]{32}$/.test(taskId))) {
      throw taskError("invalid acquisition task ID", "invalid_acquisition_id");
    }
    if (typeof output?.directory !== "string" || !isAbsolute(output.directory)
        || (!standalone && (typeof workspaceDir !== "string" || !isAbsolute(workspaceDir)))) {
      throw taskError("acquisition needs absolute workspace and output directories", "invalid_acquisition_path");
    }
    if (standalone && (typeof namespace !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(namespace)
        || !Array.isArray(ids) || !ids.length || ids.length > MAX_STANDALONE_IDS
        || ids.some((id) => typeof id !== "string" || id.length > 96 || !/^\S+$/.test(id)))) {
      throw taskError(`standalone acquisition needs a source namespace and one to ${MAX_STANDALONE_IDS} IDs`, "invalid_ids");
    }
    if (typeof revision !== "string" || !revision || !Array.isArray(assets) || assets.length === 0
        || assets.some((asset) => typeof asset?.kind !== "string" || !asset.kind)
        || !settings || typeof settings !== "object" || Array.isArray(settings)) {
      throw taskError("acquisition needs a revision, assets and valid settings", "invalid_acquisition");
    }
    if (!execution || typeof execution !== "object" || Array.isArray(execution)) {
      throw taskError("execution must be an object", "invalid_acquisition");
    }
    const mode = execution.mode ?? "local";
    if (mode !== "local" && (standalone || mode !== "p4" || !nodeController)) {
      throw taskError("the requested acquisition execution mode is unavailable", "execution_mode_unavailable", 501);
    }
    const outputDir = resolve(output.directory);
    const legacyIndexSpec = output.legacyIndexSpec;
    if (legacyIndexSpec !== undefined && (!standalone || assets.length !== 1 || assets[0].kind !== "image"
        || output.overwrite === true || typeof legacyIndexSpec !== "string" || !/^sha256:[a-f0-9]{64}$/.test(legacyIndexSpec))) {
      throw taskError("legacy index reuse needs a standalone image acquisition without overwrite", "invalid_legacy_index");
    }
    const proxy = execution.network ?? { mode: "auto", url: "" };
    if (!["auto", "direct", "manual"].includes(proxy.mode)
        || (proxy.mode === "manual" && typeof proxy.url !== "string")) {
      throw taskError("invalid acquisition network mode", "invalid_network");
    }
    if (proxy.mode === "manual") {
      try {
        const url = new URL(validateCollectionProxy(proxy.url));
        if (url.username || url.password) throw new Error("proxy credentials are not supported");
      } catch {
        throw taskError("invalid acquisition proxy URL", "invalid_network");
      }
    }
    const requestTimeoutSecs = execution.requestTimeoutSecs ?? 30;
    const maxResponseBytes = execution.maxResponseBytes ?? 64 * 1024 * 1024;
    if (!Number.isInteger(requestTimeoutSecs) || requestTimeoutSecs < 5 || requestTimeoutSecs > 600
        || !Number.isInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > 512 * 1024 * 1024) {
      throw taskError("invalid acquisition timeout or response limit", "invalid_acquisition_limits");
    }
    return {
      taskId,
      input: { projectId, ...(standalone ? { namespace, ids: [...new Set(ids)] } : { workspaceDir, revision }), assets, settings, outputDir,
        ...(legacyIndexSpec ? { legacyIndexSpec } : {}),
        execution: { mode, network: { mode: proxy.mode, url: proxy.url ?? "" },
          overwrite: output.overwrite === true, requestTimeoutSecs, maxResponseBytes } },
    };
  }

  function submit(projectId, body) {
    if (closing) throw taskError("acquisition service is closing", "service_closing", 503);
    const { taskId, input } = prepare(projectId, body);
    const task = { id: taskId ?? randomUUID(), projectId, state: "queued", input, startedAtMillis: Date.now(),
      progress: { completed: 0, total: null }, checkpoint: { results: [] } };
    const previous = tasks.get(task.id);
    if (previous) {
      if (isDeepStrictEqual(previous.input, task.input)) return snapshot(previous);
      throw taskError("acquisition task ID already has different settings", "acquisition_id_conflict", 409);
    }
    tasks.set(task.id, task);
    try {
      return schedule(task);
    } catch (error) {
      tasks.delete(task.id);
      throw error;
    }
  }

  return {
    submit,
    submitIds: (body) => submit(null, body),
    findIds(body) {
      const { input } = prepare(null, body);
      const inputs = [input];
      const legacy = legacyAcquisitionSettings(input.settings);
      if (legacy) inputs.push({ ...input, settings: legacy });
      // 早期桌面端使用默认的六次重试时会省略 metadataRetries。
      if (input.settings.metadataRetries === 6) {
        for (const candidate of inputs.slice()) {
          const { metadataRetries, ...settings } = candidate.settings;
          inputs.push({ ...input, settings });
        }
      }
      const task = [...tasks.values()].reverse().find((candidate) => candidate.input.ids
        && inputs.some(value => isDeepStrictEqual(candidate.input, value)));
      return task ? snapshot(task) : null;
    },
    list: () => [...tasks.values()].map(snapshot),
    inspect: (id) => snapshot(get(id)),
    pause: (id) => stop(get(id), "pausing"),
    cancel: (id) => stop(get(id), "cancelling"),
    resume(id) {
      const task = get(id);
      if (task.state !== "paused") throw taskError("only a paused task can resume", "invalid_task_state", 409);
      return schedule(task);
    },
    retry(id, categories = []) {
      const task = get(id);
      if (!["failed", "completed_with_errors", "cancelled"].includes(task.state)) {
        throw taskError("this task cannot be retried in its current state", "invalid_task_state", 409);
      }
      const previous = task.checkpoint.results;
      const previousRetryLookup = task.checkpoint.retryLookup;
      if (!Array.isArray(categories) || categories.some((category) => typeof category !== "string") || (!task.input.ids && categories.length)) {
        throw taskError("invalid acquisition retry categories", "invalid_retry_categories");
      }
      const selected = (category) => !categories.length || categories.includes(category);
      task.checkpoint.results = previous.filter(({ result }) => {
        const row = result.manifestRow;
        return result.outcome === "success" || !selected(row.failure_category || row.kernel_category || "unknown");
      });
      if (task.checkpoint.lookup?.missing.length && selected("no_metadata")) task.checkpoint.retryLookup = true;
      try {
        return schedule(task);
      } catch (error) {
        task.checkpoint.results = previous;
        if (previousRetryLookup) task.checkpoint.retryLookup = true;
        else delete task.checkpoint.retryLookup;
        throw error;
      }
    },
    async shutdown() {
      closing = true;
      await Promise.all([...tasks.values()].map((task) => stop(task, task.state === "cancelling" ? "cancelling" : "pausing")));
    },
  };
}
