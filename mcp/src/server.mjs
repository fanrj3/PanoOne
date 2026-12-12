import { McpServer } from "@modelcontextprotocol/server";
import { VERSION } from "./config.mjs";
import { registerPrompts } from "./prompts.mjs";
import { registerResources } from "./resources.mjs";
import { areaCancelTool, areaResultTool, areaScanTool, areaStatusTool } from "./tools/area.mjs";
import { downloadTool } from "./tools/download.mjs";
import { cancelJobTool, pauseJobTool, resumeJobTool, jobsTool, jobStatusTool, startWorkerTool, stopWorkerTool, workersTool } from "./tools/jobs.mjs";
import { statusTool } from "./tools/status.mjs";
import { waitTool } from "./tools/wait.mjs";
import { projectTools } from "./tools/projects.mjs";
import { networkStatusTool } from "./tools/network.mjs";
import { metadataTools } from "./tools/metadata.mjs";
import { desktopTools } from "./tools/desktop.mjs";
import { mapillaryScanTool, mapillaryStatusTool } from "./tools/mapillary.mjs";
import { sourceTools } from "./tools/sources.mjs";
import { attachPluginTools } from "./plugin-tools.mjs";

export const INSTRUCTIONS = [
  "PanoOn MCP：原生项目管理、元信息处理、街景区域扫描与图像下载。",
  "项目流程：panoon_project_list / panoon_project_create → panoon_project_open → panoon_project_import → panoon_project_operations → panoon_project_process → panoon_project_prepare_download。项目工具使用桌面内置元信息引擎；返回原生项目路径，不会切换GUI窗口。",
  "来源目录可用 panoone_sources 查看来源及能力，再用 panoone_source_describe 读取所选来源的字段和设置。",
  "插件流程：panoone_discover 按区域采集，panoone_import 按 ID 查找。两者都将记录导入项目。panoone_acquire 下载已保存版本中的资源，panoone_tasks 查看后台采集和下载任务。",
  "网络检查：panoon_network_status(check=true) 可检查实际代理路由。省略 proxyUrl 继承配置，null 或空串显式直连；本地控制通信绕过代理。远端 Worker 使用自身网络配置，不自动继承本机回环代理。",
  "区域流程：panoon_status → panoon_area_scan（polygon 或 GeoJSON region）→ panoon_wait 或 panoon_area_status → panoon_area_result(view=ids) → panoon_download(sourceJobId)。",
  "下载流程：panoon_project_prepare_download 返回 inputPath → panoon_download(inputPath) → panoon_wait(kind=download) 或 panoon_job_status；panoon_jobs/panoon_workers 查看 controller。已有排队任务只需显式调用 panoon_start_worker({jobId})，它只启动本机 Worker 并继续原队列，不创建新任务。",
  "区域服务仅允许回环地址；远程下载 controller 需要 PANOON_CONTROLLER_ALLOWLIST 与 pairing。",
  "长任务创建后立即返回 jobId；优先使用 panoon_wait（最多 30 秒），不要用旧 waitSeconds 阻塞。",
  "暂停下载用 panoon_pause_job；它在当前图片完成后暂停，保留原任务进度。继续用 panoon_resume_job，不要重建下载或用取消代替暂停。pausing/paused 均非终态；没有 Worker 时可显式 panoon_start_worker。",
  "元信息处理依次使用 metadata_catalog、metadata_inspect、metadata_validate、metadata_preview、metadata_process、metadata_job_status、metadata_export。",
  "开发扩展前读取 panoon://metadata/development 和 panoon://metadata/extension-schema；元信息接口使用本机路径与本机服务，凭据由 MCP 自动读取。",
  "桌面方案：metadata_desktop_contexts → metadata_desktop_flow_get → metadata_desktop_flow_apply → metadata_desktop_request_status。明确选择窗口和输入版本；写入携带 draftRevision，成功后读取返回方案。流程文件使用 metadata_flow_import/export。",
].join("\n");

const cacheHints = {
  "tools/list": { ttlMs: 60_000, cacheScope: "private" },
  "prompts/list": { ttlMs: 60_000, cacheScope: "private" },
  "resources/list": { ttlMs: 60_000, cacheScope: "private" },
  "resources/templates/list": { ttlMs: 60_000, cacheScope: "private" },
  "resources/read": { ttlMs: 5000, cacheScope: "private" },
  "server/discover": { ttlMs: 300_000, cacheScope: "private" },
};

export const REGISTERED_TOOLS = [statusTool, networkStatusTool, ...projectTools, areaScanTool, areaStatusTool, areaResultTool, areaCancelTool, downloadTool, jobStatusTool, jobsTool, workersTool, startWorkerTool, stopWorkerTool, pauseJobTool, resumeJobTool, cancelJobTool, waitTool, ...metadataTools, ...desktopTools, mapillaryScanTool, mapillaryStatusTool, ...sourceTools];

/**
 * One MCP server instance. `deps.pluginTools`, a PluginToolCatalog, adds the
 * tools of installed plugins (design §11.1); without it only PanoOne's own
 * tools are listed.
 */
export function createMcpServer(deps = {}) {
  const runtimeDeps = deps.deps ?? deps;
  const server = new McpServer(
    { name: "panoon", version: VERSION },
    { instructions: INSTRUCTIONS, cacheHints },
  );

  for (const tool of REGISTERED_TOOLS) {
    server.registerTool(tool.name, tool.config, (args, ctx) => tool.handler(args, { ...ctx, deps: runtimeDeps }));
  }

  if (deps.pluginTools) attachPluginTools(server, deps.pluginTools);

  registerResources(server);
  registerPrompts(server);
  return server;
}
