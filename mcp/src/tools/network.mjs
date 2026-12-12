import { z } from "zod";
import { proxyRequestOptions } from "../config.mjs";
import { getNetworkStatus } from "../service.mjs";
import { runTool, textResult } from "./common.mjs";

export const networkStatusTool = {
  name: "panoon_network_status",
  config: {
    title: "出站代理与网络检查",
    description: "查看 MCP 请求将使用的代理和本地服务默认代理。check=true 时通过同一网络策略只读探测固定 Google/Mapillary 端点，不创建采集或下载任务。Clash 全局模式不等于程序已使用代理；检查实际 route/source。",
    inputSchema: z.object({
      check: z.boolean().optional(),
      provider: z.enum(["google", "mapillary", "all"]).optional(),
      proxyUrl: z.string().max(2048).nullable().optional().describe("省略继承配置；null 或空串直连。"),
      noProxy: z.string().max(8192).optional(),
    }),
    outputSchema: z.object({
      checked: z.boolean(),
      mcpRequest: z.record(z.string(), z.unknown()),
      service: z.record(z.string(), z.unknown()),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  handler: (args, ctx) => runTool("panoon_network_status", args, ctx, async () => {
    const requested = proxyRequestOptions(args);
    const checked = args.check === true;
    const service = await getNetworkStatus({ ...requested.options, ...(args.provider ? { provider: args.provider } : {}) }, { check: checked, signal: ctx.mcpReq.signal });
    return textResult({ checked, mcpRequest: { source: requested.source, route: requested.route, ...requested.options }, service });
  }),
};
