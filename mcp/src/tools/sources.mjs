import { z } from "zod";
import { fail } from "../util.mjs";
import { runTool, textResult } from "./common.mjs";
import { existingProject, projectOverview, projectPath } from "./projects.mjs";

const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const writeAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const namespace = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const name = z.string().trim().min(1).max(120);
const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const options = z.record(z.string(), z.unknown()).optional();
const geometry = z.object({
  type: z.enum(["Polygon", "MultiPolygon"]),
  coordinates: z.array(z.unknown()),
});
const projectInput = z.union([
  z.strictObject({ workspaceDir: z.string(), batchName: name.optional() }),
  z.strictObject({ parentDir: z.string(), name, batchName: name.optional() }),
]);

async function resolveProject(input) {
  if (input.workspaceDir !== undefined) {
    return { ...input, workspaceDir: (await existingProject(input.workspaceDir)).path };
  }
  return { ...input, parentDir: await projectPath(input.parentDir) };
}

function projectResult(result) {
  return { ...result, workspace: result.workspace ? projectOverview(result.workspace) : null };
}

function importedProject(result) {
  return textResult(projectResult(result));
}

function catalog(ctx) {
  const client = ctx.deps?.pluginTools;
  if (!client) fail("当前 MCP 实例未连接本机 Kernel 服务。", "SERVICE_UNAVAILABLE", 503);
  return client;
}

export const sourceTools = [
  {
    name: "panoone_sources",
    config: {
      title: "列出数据来源",
      description: "列出本机 PanoOne 已启用的来源插件及其采集、导入和下载能力。",
      inputSchema: z.strictObject({}),
      annotations,
    },
    handler: (args, ctx) => runTool("panoone_sources", args, ctx, async () =>
      textResult(await catalog(ctx).listSources(ctx.mcpReq.signal))),
  },
  {
    name: "panoone_source_describe",
    config: {
      title: "查看数据来源",
      description: "按来源命名空间查看字段目录、采集与下载设置 schema、资源类型和使用条款。",
      inputSchema: z.strictObject({ source: namespace }),
      annotations,
    },
    handler: (args, ctx) => runTool("panoone_source_describe", args, ctx, async () =>
      textResult(await catalog(ctx).describeSource(args.source, ctx.mcpReq.signal))),
  },
  {
    name: "panoone_discover",
    config: {
      title: "采集区域并导入项目",
      description: "通过来源插件采集 GeoJSON 区域并导入项目。使用 background: true 立即返回 jobId，再用 panoone_tasks 查询。采集设置可通过 panoone_source_describe 查看。",
      inputSchema: z.strictObject({
        source: namespace,
        region: z.union([geometry, z.object({ type: z.literal("Feature"), geometry })]),
        options,
        project: projectInput,
        background: z.boolean().optional(),
      }),
      annotations: writeAnnotations,
    },
    handler: (args, ctx) => runTool("panoone_discover", args, ctx, async () => {
      const result = await catalog(ctx).discoverSource(args.source, {
        region: args.region, settings: args.options ?? {}, project: await resolveProject(args.project),
        ...(args.background !== undefined && { background: args.background }),
      }, ctx.mcpReq.signal);
      return args.background ? textResult(result) : importedProject(result);
    }),
  },
  {
    name: "panoone_import",
    config: {
      title: "按影像 ID 导入项目",
      description: "通过支持 ID 查询的来源插件查找影像并导入项目。每次最多 500 个字符串 ID，返回导入结果和缺失原因。",
      inputSchema: z.strictObject({
        source: namespace,
        ids: z.array(z.string().trim().max(96).regex(/^\S+$/)).min(1).max(500),
        project: projectInput,
      }),
      annotations: writeAnnotations,
    },
    handler: (args, ctx) => runTool("panoone_import", args, ctx, async () => {
      const result = await catalog(ctx).lookupSource(args.source, {
        ids: args.ids, project: await resolveProject(args.project),
      }, ctx.mcpReq.signal);
      return importedProject(result);
    }),
  },
  {
    name: "panoone_acquire",
    config: {
      title: "下载项目中的资源",
      description: "从保存的项目版本下载资源，返回任务 ID。用 panoone_tasks 查看结果。省略 revision 时使用当前原始版本。",
      inputSchema: z.strictObject({
        workspaceDir: z.string(),
        revision: z.string().trim().min(1).max(128).optional(),
        assets: z.array(z.strictObject({
          kind: z.string().regex(/^[a-z][a-z0-9-]*(\/[a-z0-9-]+)?$/),
          variant: z.string().trim().min(1).max(120).optional(),
        })).min(1),
        outputDir: z.string(),
        options,
        execution: z.enum(["local", "p4"]).optional(),
        taskId: z.string().regex(/^[a-f0-9]{32}$/).optional().describe("可选的 32 位十六进制 ID。提交同一 ID 和参数时返回已有任务。"),
      }),
      annotations: writeAnnotations,
    },
    handler: (args, ctx) => runTool("panoone_acquire", args, ctx, async () => {
      const { path, manifest } = await existingProject(args.workspaceDir);
      if (!identifier.test(manifest.id)) fail("项目清单中的 ID 无效。", "INVALID_INPUT");
      const directory = await projectPath(args.outputDir);
      const task = await catalog(ctx).acquireProject(manifest.id, {
        workspaceDir: path, revision: args.revision ?? "raw", assets: args.assets,
        acquireSettings: args.options ?? {}, output: { directory }, execution: { mode: args.execution ?? "local" },
        taskId: args.taskId,
      }, ctx.mcpReq.signal);
      return textResult(task);
    }),
  },
  {
    name: "panoone_tasks",
    config: {
      title: "查看项目采集或下载任务",
      description: "默认查看项目下载任务。后台采集请使用 type: discovery，并将返回的 jobId 作为 taskId。省略 taskId 时列出对应类型的任务。",
      inputSchema: z.strictObject({ taskId: z.string().regex(identifier).optional(), type: z.enum(["acquisition", "discovery"]).optional() }),
      annotations,
    },
    handler: (args, ctx) => runTool("panoone_tasks", args, ctx, async () => {
      const client = catalog(ctx);
      if (args.type === "discovery") {
        const job = await client.discoveryJobs(args.taskId, ctx.mcpReq.signal);
        return textResult(job.result ? { ...job, result: projectResult(job.result) } : job);
      }
      return textResult(await client.acquisitionTasks(args.taskId, ctx.mcpReq.signal));
    }),
  },
];
