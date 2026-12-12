import { z } from "zod";
import { VERSION, serviceUrl, proxyRequestOptions } from "../config.mjs";
import { getHealth, getVersion, getNetworkStatus } from "../service.mjs";
import { runTool, textResult } from "./common.mjs";

const output = z.object({
  serviceUrl: z.string(),
  health: z.record(z.string(), z.unknown()).optional(),
  version: z.string().optional(),
  buildId: z.string().optional(),
  areaMetadataSupported: z.boolean().optional(),
  strategies: z.array(z.string()).optional(),
  features: z.array(z.string()).optional(),
  collectionModes: z.array(z.string()).optional(),
  regionGeometryTypes: z.array(z.string()).optional(),
  mcpVersion: z.string(),
}).passthrough();

export const statusTool = {
  name: "panoon_status",
  config: {
    title: "PanoOn 服务状态",
    description: "检查 PanoOn 本地服务健康与版本，返回区域采集能力。适合作为 area-scan 或 image-download 前的第一步。",
    inputSchema: z.object({}),
    outputSchema: output,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  handler: (args, ctx) => runTool("panoon_status", args, ctx, async () => {
    const health = await getHealth(serviceUrl, ctx.mcpReq.signal);
    let version = {};
    try {
      version = await getVersion(serviceUrl, ctx.mcpReq.signal);
    } catch {
      version = {};
    }
    let network;
    try {
      const requested = proxyRequestOptions();
      network = { mcpRequest: { source: requested.source, route: requested.route, ...requested.options }, service: await getNetworkStatus({}, { signal: ctx.mcpReq.signal }) };
    } catch {
      network = { available: false, message: "网络诊断不可用；请更新本地服务并调用 panoon_network_status。" };
    }
    const result = {
      serviceUrl,
      health,
      version: version?.version || "",
      buildId: version?.buildId || "",
      areaMetadataSupported: Boolean(version?.areaMetadata),
      strategies: Array.isArray(version?.strategies) ? version.strategies : [],
      features: Array.isArray(version?.features) ? version.features : [],
      collectionModes: Array.isArray(version?.collectionModes) ? version.collectionModes : ["tile", "sample"],
      regionGeometryTypes: Array.isArray(version?.regionGeometryTypes) ? version.regionGeometryTypes : ["Polygon", "MultiPolygon", "Feature", "FeatureCollection"],
      mcpVersion: VERSION,
      network,
    };
    return textResult(result);
  }),
};
