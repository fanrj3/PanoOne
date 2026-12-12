import { z } from "zod";
import { metadataRequest } from "../service.mjs";
import { runTool, textResult } from "./common.mjs";

const properties = {
  serverUrl: z.string().optional().describe("本机 PanoOn 服务地址。"),
  workspaceDir: z.string().optional().describe("包含 session.json 的项目绝对路径。"),
  provider: z.enum(["google", "mapillary"]).optional(),
  revision: z.string().optional().describe("原始数据使用 raw，处理结果使用 revision ID。"),
  batchId: z.string().optional(),
  extensionsDir: z.string().optional(),
  extensionPython: z.string().optional(),
  flowPath: z.string().optional(),
  extensions: z.array(z.string()).optional(),
  operationModules: z.array(z.string()).optional().describe("受信任的 Python 模块绝对路径。加载模块会执行其中代码。"),
};
const steps = z.array(z.object({ name: z.string() }).passthrough()).optional();
const flowProperties = {
  flow_import: { serverUrl: properties.serverUrl, extensionsDir: properties.extensionsDir, extensionPython: properties.extensionPython },
  flow_export: { serverUrl: properties.serverUrl },
  workflow_validate: { serverUrl: properties.serverUrl },
};

export const metadataTools = [
  ["catalog", "catalog", "列出元信息操作、参数、默认值与适用字段。", {}, ["provider"]],
  ["inspect", "inspect", "读取元信息项目、字段统计与分页记录。", { page: z.number().int().min(1).optional() }, ["workspaceDir"]],
  ["validate", "validate", "验证处理步骤、输入字段与扩展依赖；提供 steps 或 flowPath。", { steps }, ["workspaceDir"]],
  ["preview", "preview", "预览处理步骤的结果与分组统计；提供 steps 或 flowPath。", { steps }, ["workspaceDir"]],
  ["process", "process", "异步执行处理并创建结果，返回 jobId；使用 metadata_job_status 查询。", { steps, name: z.string().optional() }, ["workspaceDir"]],
  ["import", "import", "将已有元信息文件导入项目，可在 parentDir 创建项目。", {
    inputPaths: z.array(z.string()).min(1).optional(), parentDir: z.string().optional(),
    name: z.string().optional(), batchName: z.string().optional(), columnMap: z.record(z.string(), z.string()).optional(),
  }, ["provider", "inputPaths"]],
  ["export", "export", "导出指定结果及分组记录到 outputDir。", {
    outputDir: z.string().optional(), formats: z.array(z.enum(["json", "csv", "geojson", "ids", "groups"])).min(1).optional(),
  }, ["workspaceDir", "outputDir"]],
  ["extension_install", "extension-install", "安装受信任的本地元信息扩展包，可创建 Python 环境并安装声明的依赖。", {
    extensionPath: z.string().optional(), createEnvironment: z.boolean().optional(), installDependencies: z.boolean().optional(),
  }, ["extensionPath", "extensionsDir"]],
  ["extension_list", "extension-list", "列出目录中的已安装元信息扩展。", {}, ["extensionsDir"]],
  ["extension_validate", "extension-validate", "检查扩展清单、版本、文件内容和 API 兼容性。", { extensionPath: z.string().optional() }, []],
  ["flow_import", "flow-import", "读取 .panoon-flow.json 并验证步骤及依赖，返回 flow 和操作目录；加载 Python 扩展会执行代码。填入桌面使用 metadata_desktop_flow_apply。", {
    path: z.string().min(1),
  }, ["path"]],
  ["flow_export", "flow-export", "将完整处理方案及扩展资源导出为 .panoon-flow.json，返回文件路径与依赖信息。", {
    path: z.string().min(1), flow: z.record(z.string(), z.unknown()),
  }, ["path", "flow"]],
  ["workflow_validate", "workflow-validate", "验证本地工作流模板并解析来源、参数和采集配置。", {
    path: z.string().min(1), parameters: z.record(z.string(), z.unknown()).optional(),
  }, ["path"]],
].map(([name, route, description, extra, required]) => ({
  name: `metadata_${name}`,
  config: {
    description,
    inputSchema: z.object({ ...(flowProperties[name] ?? properties), ...extra }).strict().required(Object.fromEntries(required.map((key) => [key, true]))),
  },
  handler: (args, ctx) => runTool(`metadata_${name}`, args, ctx, async () => {
    const { serverUrl, ...body } = args;
    return textResult(await metadataRequest(serverUrl, route, { method: "POST", body, signal: ctx.mcpReq.signal }));
  }),
}));

for (const [name, cancel] of [["job_status", false], ["cancel", true]]) {
  metadataTools.push({
    name: `metadata_${name}`,
    config: {
      description: cancel ? "取消元信息处理并确认进程退出。" : "查询元信息任务状态、进度、结果或错误。",
      inputSchema: z.object({ jobId: z.string().min(1), serverUrl: properties.serverUrl }).strict(),
    },
    handler: (args, ctx) => runTool(`metadata_${name}`, args, ctx, async () => textResult(await metadataRequest(
      args.serverUrl, `jobs/${encodeURIComponent(args.jobId)}${cancel ? "/cancel" : ""}`,
      { signal: ctx.mcpReq.signal, ...(cancel ? { method: "POST", body: {} } : {}) },
    ))),
  });
}
