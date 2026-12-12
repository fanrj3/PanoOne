import { ResourceTemplate } from "@modelcontextprotocol/server";
import { readFile, stat } from "node:fs/promises";
import { getAreaSnapshot, getDistributedJob, getHealth, getNetworkStatus, getVersion, listWorkers } from "./service.mjs";

export function registerResources(server) {
  for (const [name, uri, mimeType, file] of [
    ["metadata-extension-development", "panoon://metadata/development", "text/markdown", "references/development.md"],
    ["metadata-extension-schema", "panoon://metadata/extension-schema", "application/schema+json", "metadata-extension.schema.json"],
    ["metadata-development-skill", "panoon://metadata/skill", "text/markdown", "SKILL.md"],
  ]) {
    server.registerResource(name, uri, { mimeType }, async (requested) => {
      const path = new URL(`../skills/panoon-metadata-development/${file}`, import.meta.url);
      if ((await stat(path)).size > 2 * 1024 * 1024) throw new Error("元信息资源超过 2 MiB。");
      return { contents: [{ uri: requested.href, mimeType, text: await readFile(path, "utf8") }] };
    });
  }
  server.registerResource("service", "panoon://service", {
    title: "PanoOn 服务状态",
    description: "本地服务 health/version 与默认代理摘要；不探测外部端点。实际出站检查使用 panoon_network_status(check=true)。",
    mimeType: "application/json",
    cacheHint: { ttlMs: 5000, cacheScope: "private" },
  }, async (uri) => {
    let health = {};
    let version = {};
    let network = {};
    try { health = await getHealth(); } catch (error) { health = { ok: false, error: error.message }; }
    try { version = await getVersion(); } catch { version = {}; }
    try { network = await getNetworkStatus(); } catch (error) { network = { available: false, error: error.message }; }
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify({ health, version, network }) }] };
  });

  server.registerResource("workers", "panoon://workers", {
    title: "PanoOn Worker",
    description: "在线下载 Worker 列表。",
    mimeType: "application/json",
    cacheHint: { ttlMs: 5000, cacheScope: "private" },
  }, async (uri) => {
    const data = await listWorkers();
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(data) }] };
  });

  server.registerResource("area-job", new ResourceTemplate("panoon://area-jobs/{jobId}", { list: undefined }), {
    title: "区域任务快照",
    description: "按 jobId 读取 area-scan 快照。",
    mimeType: "application/json",
    cacheHint: { ttlMs: 5000, cacheScope: "private" },
  }, async (uri, variables) => {
    const snapshot = await getAreaSnapshot(String(variables.jobId));
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(snapshot) }] };
  });

  server.registerResource("job", new ResourceTemplate("panoon://jobs/{jobId}", { list: undefined }), {
    title: "下载任务快照",
    description: "按 jobId 读取 image-download 快照（本地 controller）。",
    mimeType: "application/json",
    cacheHint: { ttlMs: 5000, cacheScope: "private" },
  }, async (uri, variables) => {
    const job = await getDistributedJob(String(variables.jobId));
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(job) }] };
  });
}
