import { z } from "zod";
import { metadataRequest } from "../service.mjs";
import { runTool, textResult } from "./common.mjs";

const serverUrl = z.string().optional().describe("本机 PanoOn 服务地址。");
const target = {
  instanceId: z.string().min(1).describe("metadata_desktop_contexts 返回的应用实例。"),
  windowId: z.string().min(1).describe("明确指定的桌面窗口。"),
};
const specs = [
  ["metadata_desktop_contexts", "列出已连接的桌面窗口、项目、输入版本和方案版本。包含 unavailable 的窗口当前不可使用。",
    z.object({ serverUrl }).strict(), "contexts", false],
  ["metadata_desktop_flow_get", "读取指定窗口当前正在编辑的完整处理方案、draftRevision、dirty 和 busy；包含尚未执行的编辑。",
    z.object({ serverUrl, ...target }).strict(), "get", true],
  ["metadata_desktop_flow_apply", "将 flow 或 flowPath 填入指定桌面编辑器。必须携带刚读取的项目、输入版本和 draftRevision；dirty=true 时明确传 replaceExisting=true。返回 requestId，随后用 metadata_desktop_request_status 确认结果。不会执行数据处理。加载 Python 扩展会执行代码。",
    z.object({ serverUrl, ...target, requestId: z.string().min(1).describe("唯一请求编号；相同编号和内容重试返回已有结果。"),
      workspaceDir: z.string().min(1), revision: z.string().min(1), draftRevision: z.string().min(1),
      replaceExisting: z.boolean().optional(), flowPath: z.string().min(1).optional(),
      flow: z.record(z.string(), z.unknown()).optional() }).strict().refine(value => Boolean(value.flow) !== Boolean(value.flowPath),
      { message: "需要提供 flow 或 flowPath 中的一项。" }), "apply", true],
  ["metadata_desktop_request_status", "查询桌面方案写入请求；completed 返回实际显示的完整方案，failed 返回错误。",
    z.object({ serverUrl, requestId: z.string().min(1) }).strict(), "requests", false],
];

export const desktopTools = specs.map(([name, description, inputSchema, route, post]) => ({
  name,
  config: { description, inputSchema, annotations: {
    readOnlyHint: name !== "metadata_desktop_flow_apply", destructiveHint: false,
    idempotentHint: true, openWorldHint: false,
  } },
  handler: (args, ctx) => runTool(name, args, ctx, async () => {
    const { serverUrl: base, ...body } = args;
    const path = "desktop/" + route + (route === "requests" ? "/" + encodeURIComponent(body.requestId) : "");
    return textResult(await metadataRequest(base, path,
      { signal: ctx.mcpReq.signal, ...(post ? { method: "POST", body } : {}) }));
  }),
}));
