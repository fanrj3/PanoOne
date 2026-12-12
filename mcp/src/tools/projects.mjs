import { open, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { allowedRoots } from "../config.mjs";
import { runMetadataRequest } from "../metadata.mjs";
import { AppError, fail, validateUserPath } from "../util.mjs";
import { runTool, textResult } from "./common.mjs";

const provider = z.enum(["google", "mapillary"]);
const object = z.record(z.string(), z.unknown());
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const within = (root, path) => { const rel = relative(root, path); return rel === "" || !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`); };

async function canonicalExistingAncestor(path) {
  try { return await realpath(path); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await canonicalExistingAncestor(parent), basename(path));
  }
}

export async function projectPath(value, { roots = allowedRoots, mustExist = false } = {}) {
  const absolute = validateUserPath(value, { roots, mustBeAbsolute: true });
  const canonical = await canonicalExistingAncestor(absolute);
  if (roots.length) {
    const canonicalRoots = await Promise.all(roots.map(canonicalExistingAncestor));
    if (!canonicalRoots.some(root => within(root, canonical))) fail("项目路径通过链接指向允许范围之外。", "OUTPUT_PATH_DENIED", 403);
  }
  if (mustExist) await stat(canonical).catch(() => fail("项目或输入路径不存在。", "NOT_FOUND", 404));
  return canonical;
}

async function readManifest(path) {
  const file = await open(join(path, "session.json"), "r").catch(() => fail("该目录不是 PanoOne 项目（缺少 session.json）。", "NOT_FOUND", 404));
  try {
    if ((await file.stat()).size > MAX_MANIFEST_BYTES) fail("项目清单过大。", "PAYLOAD_TOO_LARGE", 413);
    const manifest = JSON.parse(await file.readFile("utf8"));
    if (![2, 3, 4].includes(manifest.version) || typeof manifest.id !== "string" || !Array.isArray(manifest.batches)) fail("项目清单格式无效。", "INVALID_INPUT");
    return manifest;
  } catch (error) {
    if (error instanceof AppError) throw error;
    fail("项目清单不是有效 JSON。", "INVALID_INPUT");
  } finally { await file.close(); }
}

export async function existingProject(value) {
  let path = await projectPath(value, { mustExist: true });
  if ((await stat(path)).isFile() && ["project.pano", "session.json"].includes(basename(path))) path = dirname(path);
  if (!within(path, await canonicalExistingAncestor(join(path, "session.json")))) fail("项目清单通过链接指向项目目录之外。", "OUTPUT_PATH_DENIED", 403);
  const manifest = await readManifest(path);
  // The native engine reads revision/config paths from the manifest. Apply the
  // same containment checks to links inside a project as to the outer path.
  const internal = ["raw", "processed", "source", "downloads", "session.json", "project.pano"];
  for (const entry of [...manifest.batches, ...(manifest.rawRevisions || []), ...(manifest.revisions || []), ...(manifest.downloads || [])]) {
    for (const key of ["directory", "inputPath", "outputDir", "imageDir", "manifestPath", "configPath", "metadataDir", "metadataFile"]) {
      if (typeof entry[key] === "string" && entry[key]) internal.push(entry[key]);
    }
  }
  for (const item of internal) {
    const target = resolve(path, item);
    if (!within(path, target) || !within(path, await canonicalExistingAncestor(target))) fail("项目清单中的路径超出项目目录。", "OUTPUT_PATH_DENIED", 403);
  }
  return { path, manifest };
}

const entrySummary = entry => ({ id: entry.id, name: entry.name, provider: entry.provider, status: entry.status ?? entry.state,
  createdAt: entry.createdAt, summary: entry.summary, ...(entry.batchId ? { batchId: entry.batchId } : {}) });

export function projectOverview(workspace) {
  const manifest = workspace.manifest || {};
  const lists = { batches: manifest.batches || [], rawRevisions: manifest.rawRevisions || [], revisions: manifest.revisions || [], downloads: manifest.downloads || [] };
  return {
    workspaceDir: workspace.workspaceDir, projectFile: workspace.workspaceDir ? join(workspace.workspaceDir, "project.pano") : undefined,
    project: { id: manifest.id, name: manifest.name, status: manifest.status, createdAt: manifest.createdAt, updatedAt: manifest.updatedAt, activeBatchId: manifest.activeBatchId },
    ...Object.fromEntries(Object.entries(lists).map(([key, items]) => [key, items.slice(-100).map(entrySummary)])),
    totals: Object.fromEntries(Object.entries(lists).map(([key, items]) => [key, items.length])),
    truncatedHistory: Object.values(lists).some(items => items.length > 100),
    revision: workspace.revision || "", batchId: workspace.batchId || null, provider: workspace.provider || null,
    summary: workspace.summary || {}, page: workspace.page || 1, pageSize: workspace.pageSize || 100,
    rows: (workspace.rows || []).slice(0, 100), fields: (workspace.fields || []).slice(0, 100), files: workspace.files || {},
    ...(workspace.download ? { download: workspace.download } : {}),
  };
}

function tool(name, title, description, inputSchema, handler, readOnly = false) {
  return { name, config: { title, description, inputSchema, outputSchema: object,
    annotations: { readOnlyHint: readOnly, destructiveHint: false, idempotentHint: readOnly, openWorldHint: false } },
  handler: (args, ctx) => runTool(name, args, ctx, async () => textResult(await handler(args, ctx))) };
}
const run = (request, ctx) => runMetadataRequest(request, { signal: ctx.mcpReq?.signal });
const selection = args => ({ ...(args.revision ? { revision: args.revision } : {}), ...(args.batchId ? { batchId: args.batchId } : {}), page: args.page || 1 });
const selectionSchema = { workspaceDir: z.string(), revision: z.string().optional(), batchId: z.string().optional(), page: z.number().int().min(1).max(1_000_000).optional() };

export const projectCreateTool = tool("panoon_project_create", "创建 PanoOne 项目",
  "在本机父目录创建原生 project.pano/session.json 项目。已有同名目录不覆盖。返回项目路径；不打开或切换桌面窗口。",
  z.object({ parentDir: z.string(), name: z.string().trim().min(1).max(120) }), async (args, ctx) => {
    if (/[<>:"/\\|?*\x00-\x1f]/.test(args.name) || /[. ]$/.test(args.name) || [".", ".."].includes(args.name)) fail("项目名称不能包含路径或控制字符。", "INVALID_INPUT");
    const parentDir = await projectPath(args.parentDir);
    try { await stat(join(parentDir, args.name)); fail("同名目录已存在，请更换项目名称。", "CONFLICT", 409); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    return projectOverview(await run({ action: "session_create", parentDir, name: args.name, kind: "project" }, ctx));
  });

export const projectOpenTool = tool("panoon_project_open", "查看 PanoOne 项目",
  "读取已有本机项目、批次、处理结果及一页最多100条元信息。可传项目目录、project.pano或session.json；不激活GUI。原生检查可能同步中断任务的已有结果。",
  z.object(selectionSchema), async (args, ctx) => {
    const { path } = await existingProject(args.workspaceDir);
    return projectOverview(await run({ action: "session_inspect", workspaceDir: path, ...selection(args) }, ctx));
  });

export const projectListTool = tool("panoon_project_list", "列出 PanoOne 项目",
  "只检查指定本机父目录的第一层子目录，返回原生项目概要；不递归搜索磁盘。cursor为扫描偏移，limit最多100。",
  z.object({ parentDir: z.string(), limit: z.number().int().min(1).max(100).optional(), cursor: z.number().int().min(0).optional() }), async args => {
    const parentDir = await projectPath(args.parentDir, { mustExist: true });
    const entries = (await readdir(parentDir, { withFileTypes: true })).filter(item => item.isDirectory() || item.isSymbolicLink()).sort((a, b) => a.name.localeCompare(b.name));
    const projects = [], limit = args.limit || 50;
    let index = args.cursor || 0, inspected = 0;
    while (index < entries.length && projects.length < limit && inspected++ < 500) {
      const entry = entries[index++];
      try {
        const path = await projectPath(join(parentDir, entry.name), { mustExist: true });
        if (!within(parentDir, path) || !within(path, await canonicalExistingAncestor(join(path, "session.json")))) continue;
        const manifest = await readManifest(path);
        projects.push({ workspaceDir: path, projectFile: join(path, "project.pano"), id: manifest.id, name: manifest.name, status: manifest.status, updatedAt: manifest.updatedAt, batchCount: manifest.batches.length });
      } catch (error) { if (!["NOT_FOUND", "INVALID_INPUT", "OUTPUT_PATH_DENIED"].includes(error.code)) throw error; }
    }
    return { parentDir, projects, ...(index < entries.length ? { nextCursor: index } : {}), inspected: Math.min(inspected, 500) };
  }, true);

export const projectImportTool = tool("panoon_project_import", "导入项目元信息",
  "将项目目录以外的JSON、JSONL、GeoJSON或CSV元信息文件导入新批次。保留原文件，不启动网络采集。",
  z.object({ workspaceDir: z.string(), provider, inputPaths: z.array(z.string()).min(1).max(100), batchName: z.string().max(120).optional(), columnMap: z.record(z.string(), z.string()).optional() }), async (args, ctx) => {
    const { path } = await existingProject(args.workspaceDir);
    const inputPaths = await Promise.all(args.inputPaths.map(input => projectPath(input, { mustExist: true })));
    for (const input of inputPaths) if (!(await stat(input)).isFile()) fail("MCP 导入需要明确的元信息文件路径，不支持目录。", "INVALID_INPUT");
    return projectOverview(await run({ action: "session_import", workspaceDir: path, provider: args.provider, inputPaths,
      ...(args.batchName ? { batchName: args.batchName } : {}), ...(args.columnMap ? { columnMap: args.columnMap } : {}) }, ctx));
  });

export const projectOperationsTool = tool("panoon_project_operations", "列出内置元信息处理操作",
  "返回所选来源的官方内置处理操作、参数字段及默认值。将返回的操作name用于project_process；不加载自定义Python模块。",
  z.object({ provider }), (args, ctx) => run({ action: "operations", provider: args.provider }, ctx), true);

export const projectProcessTool = tool("panoon_project_process", "处理项目元信息",
  "对指定批次/版本执行内置操作并保存新的原生处理结果。先用project_operations获取参数；保留输入版本，不允许自定义代码模块。",
  z.object({ ...selectionSchema, name: z.string().max(120).optional(), steps: z.array(object).min(1).max(50) }), async (args, ctx) => {
    const { path } = await existingProject(args.workspaceDir);
    const current = await run({ action: "session_inspect", workspaceDir: path, ...selection(args) }, ctx);
    if (!current.provider || !current.revision) fail("项目没有选定的元信息版本，请先导入或选择批次。", "INVALID_INPUT");
    const steps = [];
    for (const supplied of args.steps) {
      const operation = current.operations.find(item => item.name === supplied.name && item.operationSource?.kind !== "custom");
      if (!operation) fail(`不支持的内置操作：${String(supplied.name || "")}`, "INVALID_INPUT");
      const keys = new Set(["name", "plugin", ...(operation.fields || []).map(field => field.key)]);
      if (Object.keys(supplied).some(key => !keys.has(key))) fail(`操作 ${operation.name} 包含未声明的参数。`, "INVALID_INPUT");
      const step = { ...supplied };
      for (const field of operation.fields || []) if (field.type === "file" && step[field.key]) step[field.key] = await projectPath(step[field.key], { mustExist: true });
      steps.push(step);
    }
    return projectOverview(await run({ action: "session_process", workspaceDir: path, revision: current.revision, steps, ...(args.name ? { name: args.name } : {}) }, ctx));
  });

export const projectPrepareDownloadTool = tool("panoon_project_prepare_download", "准备项目影像下载",
  "为选定版本生成项目内的下载清单、配置及下载记录，不启动下载。返回download.inputPath/outputDir供后续下载使用；支持保存图片规格。",
  z.object({ ...selectionSchema, name: z.string().max(120).optional(), mode: z.enum(["local", "distributed"]).optional(),
    imageSize: z.string().max(40).optional(), zoom: z.number().int().min(0).max(5).optional(), jpegQuality: z.number().int().min(1).max(100).optional() }), async (args, ctx) => {
    const { path } = await existingProject(args.workspaceDir);
    const selected = await run({ action: "session_inspect", workspaceDir: path, ...selection(args) }, ctx);
    if (!selected.revision) fail("请先选择包含元信息的批次或处理结果。", "INVALID_INPUT");
    const config = Object.fromEntries(["imageSize", "zoom", "jpegQuality"].filter(key => args[key] !== undefined).map(key => [key, args[key]]));
    return projectOverview(await run({ action: "session_prepare_download", workspaceDir: path, revision: selected.revision, mode: args.mode || "local", config, ...(args.name ? { name: args.name } : {}) }, ctx));
  });

export const projectTools = [projectCreateTool, projectListTool, projectOpenTool, projectImportTool, projectOperationsTool, projectProcessTool, projectPrepareDownloadTool];
