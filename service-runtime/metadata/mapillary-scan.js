import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, openSync } from "node:fs";
import { mkdir, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join, normalize, relative, sep } from "node:path";

const MAX_PREVIEW_IDS = 200;
const TIMEOUT_MS = 30 * 60 * 1000;

function scanError(message, code, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

function scanRegion(body) {
  if (body.regionGeometry != null) return body.regionGeometry;
  if (!Array.isArray(body.boundsCoordinates) || body.boundsCoordinates.length < 3) {
    throw scanError("Mapillary 范围至少需要三个经纬度坐标。", "invalid_region");
  }
  const ring = body.boundsCoordinates.map((point) => Array.isArray(point) ? point : [point?.lng, point?.lat]);
  if (ring.some((point) => point.length !== 2 || !point.every(Number.isFinite))) {
    throw scanError("Mapillary 范围坐标需要使用二维经纬度。", "invalid_region");
  }
  if (ring[0][0] !== ring.at(-1)[0] || ring[0][1] !== ring.at(-1)[1]) ring.push(ring[0]);
  return { type: "Polygon", coordinates: [ring] };
}

async function resultDirectory(root, key) {
  let directory = root;
  for (const component of ["mapillary", ".discovery", key]) {
    const candidate = join(directory, component);
    await mkdir(candidate, { recursive: true });
    directory = await realpath(candidate);
    const child = relative(root, directory);
    if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
      throw scanError("Mapillary 结果路径超出输出目录。", "invalid_output_dir");
    }
  }
  return directory;
}

export function createMapillaryScanSubmitter({ plugins, credentials, metadata }) {
  const activeOutputs = new Set();
  return async (body) => {
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.hasOwn(body, "action")) {
      throw scanError("元信息请求必须为对象，action 由接口地址确定。", "invalid_scan");
    }
    const { accessToken, proxyUrl, noProxy, outputDir } = body;
    if (typeof accessToken === "string" && accessToken.trim()) return metadata.submit("mapillary_scan", body);
    if (!plugins || proxyUrl !== undefined || noProxy !== undefined || await credentials.status() !== "present") {
      throw scanError("请在控制器配置 Mapillary 令牌，或为本次扫描传入 accessToken。", "CONFIG_INVALID");
    }
    if (typeof outputDir !== "string" || !isAbsolute(outputDir)) {
      throw scanError("Mapillary 扫描需要绝对输出目录。", "invalid_output_dir");
    }
    const region = scanRegion(body);
    const settings = { workers: body.workers ?? 8, timeoutSecs: body.timeoutSecs ?? 30, retries: body.retries ?? 3 };
    return metadata.submitTask("mapillary_scan", async ({ signal, onProgress }) => {
      await mkdir(outputDir, { recursive: true });
      const root = await realpath(outputDir);
      const destination = process.platform === "win32" ? normalize(root).toLowerCase() : root;
      if (activeOutputs.has(destination)) throw scanError("此输出目录已有扫描任务。", "output_busy", 409);
      activeOutputs.add(destination);
      const scanCache = createHash("sha256").update(destination).digest("hex");
      const temporary = join(root, `.mapillary-${randomUUID()}.part`);
      let file;
      let count = 0;
      const previewIds = [];
      try {
        signal.throwIfAborted();
        file = openSync(temporary, "wx");
        appendFileSync(file, "[");
        const result = await plugins.discover("mapillary", { region, settings }, {
          signal, timeoutMs: TIMEOUT_MS, scanCache,
          onProgress: ({ stage, done, total, records, rate, etaSeconds }) => {
            onProgress({ stage, completed: done, total, images: records, ...(rate !== undefined && { rate }), etaSeconds: etaSeconds ?? null });
          },
          onRecords: ({ records }) => {
            signal.throwIfAborted();
            if (!records.length) return;
            appendFileSync(file, (count ? ",\n" : "\n") + records.map((record) => JSON.stringify(record)).join(",\n"));
            previewIds.push(...records.slice(0, Math.max(0, MAX_PREVIEW_IDS - previewIds.length)).map(({ id }) => id));
            count += records.length;
          },
        });
        if (!/^[a-f0-9]{24}$/.test(result?.regionKey ?? "") || result?.summary?.completeness !== "complete") {
          throw scanError("Mapillary 插件没有返回完整扫描结果。", "invalid_scan_result");
        }
        appendFileSync(file, "\n]\n");
        closeSync(file);
        file = undefined;
        const path = join(await resultDirectory(root, result.regionKey), "images.json");
        signal.throwIfAborted();
        await rename(temporary, path);
        return { kind: "mapillary-scan", path, count, previewIds, previewTruncated: count > previewIds.length };
      } finally {
        if (file !== undefined) closeSync(file);
        activeOutputs.delete(destination);
        await rm(temporary, { force: true });
      }
    });
  };
}
