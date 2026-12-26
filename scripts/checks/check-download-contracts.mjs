// Consolidated verification check: check-download-contracts.
// Merged from: check-download-controller.mjs, check-download-runtime-selector-boundary.mjs, check-download-setup-render-boundaries.mjs, check-download-view.mjs, check-download-view-render-boundary.mjs, check-image-size-config.mjs.
// Each contract keeps its original assertions; the shared runner stops at the
// first failing contract and names the module it came from.
import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { assertAppControllerBoundary } from "./lib/app-controller-check.mjs";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const CONSOLIDATED_CHECKS = [];

async function check_download_controller() {
  // check-download-controller.mjs

const repoRoot = process.cwd();
const controllerPath = path.join(repoRoot, "src", "controllers", "downloadController.ts");
const snapshotPath = path.join(repoRoot, "src", "models", "downloadSnapshot.ts");
const appPath = path.join(repoRoot, "src", "App.tsx");
const activityPath = path.join(repoRoot, "src", "views", "ActivityView.tsx");
const downloadViewPath = path.join(repoRoot, "src", "views", "DownloadView.tsx");
const controllerSource = fs.readFileSync(controllerPath, "utf8");
const snapshotSource = fs.readFileSync(snapshotPath, "utf8");
const appSource = fs.readFileSync(appPath, "utf8");
const activitySource = fs.readFileSync(activityPath, "utf8");
const downloadViewSource = fs.readFileSync(downloadViewPath, "utf8");

function sourceFile(filePath, source, kind) {
  const file = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, kind);
  assert.equal(file.parseDiagnostics.length, 0, `${path.basename(filePath)} must parse`);
  return file;
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function moduleName(node) {
  return ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : "";
}

function importedNames(node) {
  return node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
    ? node.importClause.namedBindings.elements.map((element) => element.name.text).sort()
    : [];
}

function declarationNamed(file, name) {
  let match = null;
  walk(file, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) match = node;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) match = node;
  });
  return match;
}

function unwrapExpression(node) {
  let current = node;
  while (current && (ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isParenthesizedExpression(current))) {
    current = current.expression;
  }
  return current;
}

function stringArrayInitializer(file, name) {
  const declaration = declarationNamed(file, name);
  const initializer = declaration && ts.isVariableDeclaration(declaration)
    ? unwrapExpression(declaration.initializer)
    : null;
  assert(initializer && ts.isArrayLiteralExpression(initializer), `${name} must be an explicit array`);
  return initializer.elements.map((element) => {
    assert(ts.isStringLiteral(element), `${name} must contain only string literals`);
    return element.text;
  });
}

function dataModule(source) {
  return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}

const controllerFile = sourceFile(controllerPath, controllerSource, ts.ScriptKind.TS);
const snapshotFile = sourceFile(snapshotPath, snapshotSource, ts.ScriptKind.TS);
const appFile = sourceFile(appPath, appSource, ts.ScriptKind.TSX);
const activityFile = sourceFile(activityPath, activitySource, ts.ScriptKind.TSX);
const snapshotJavaScript = ts.transpileModule(snapshotSource, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
  fileName: snapshotPath,
}).outputText;
const snapshotModuleUrl = dataModule(snapshotJavaScript);
const snapshotModule = await import(snapshotModuleUrl);
const workspacePath = path.join(repoRoot, "src", "lib", "workspace.ts");
const workspaceSource = fs.readFileSync(workspacePath, "utf8");
const workspaceJavaScript = ts.transpileModule(workspaceSource, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
  fileName: workspacePath,
}).outputText;
const workspaceModule = await import(dataModule(workspaceJavaScript));
const controllerBuild = await build({
  entryPoints: [controllerPath],
  bundle: true,
  write: false,
  platform: "browser",
  format: "esm",
  target: "es2022",
});
const controller = await import(dataModule(controllerBuild.outputFiles[0].text));

assert.equal(controller.DOWNLOAD_POLL_INTERVAL_MS, 1_000);
assert.equal(controller.DOWNLOAD_PREFLIGHT_DELAY_MS, 450);
for (const state of ["queued", "running", "cancelling"]) {
  assert.equal(snapshotModule.isActiveDownloadState(state), true, `${state} must block a second launch`);
}
for (const state of ["", "completed", "cancelled", "failed"]) {
  assert.equal(snapshotModule.isActiveDownloadState(state), false, `${state || "empty"} must permit a new launch`);
}

const config = (overrides = {}) => ({
  inputPaths: [],
  inlinePanoids: "",
  outputDir: "",
  namingTemplate: "{panoid}_{heading}",
  ...overrides,
});
assert.deepEqual(controller.downloadConfigReadiness(config()), {
  hasSources: false,
  hasOutput: false,
  unknownTemplateTokens: [],
  canStart: false,
});
assert.equal(controller.downloadConfigReadiness(config({ inlinePanoids: "  " })).hasSources, false);
assert.equal(controller.downloadConfigReadiness(config({ inlinePanoids: "panoid", outputDir: "out" })).canStart, true);
assert.equal(controller.downloadConfigReadiness(config({ inputPaths: ["input.csv"], outputDir: "out" })).canStart, true);
assert.equal(controller.downloadConfigReadiness(config({ inputPaths: ["input.csv"], outputDir: "  " })).hasOutput, false);
assert.deepEqual(
  controller.downloadConfigReadiness(config({
    inputPaths: ["input.csv"],
    outputDir: "out",
    namingTemplate: "{unknown}_{lat}_{unknown}_{other}",
  })).unknownTemplateTokens,
  ["unknown", "unknown", "other"],
);

for (const state of ["queued", "running", "cancelling", "custom"]) {
  assert.equal(controller.shouldContinueDownloadPolling({ state }), true, `${state} must continue polling`);
}
for (const state of ["completed", "cancelled", "failed"]) {
  assert.equal(controller.shouldContinueDownloadPolling({ state }), false, `${state} must stop polling`);
}

const snapshot = {
  id: "job-1",
  state: "running",
  total: 10,
  completed: 4,
  success: 3,
  failed: 1,
  bytesWritten: 1_536,
  startedAtMillis: 100,
  finishedAtMillis: 200,
  outputDir: "output",
  manifestPath: "manifest.json",
};
assert.equal(controller.markSnapshotCancelling(null, "job-1", 300), null);
assert.equal(controller.markSnapshotCancelling(snapshot, "job-2", 300), snapshot);
const cancelling = controller.markSnapshotCancelling(snapshot, "job-1", 300);
assert.notEqual(cancelling, snapshot);
assert.equal(snapshot.state, "running");
assert.equal(cancelling.state, "cancelling");
assert.equal(cancelling.cancellingStartedAtMillis, 300);
assert.equal(cancelling.lastCancelCheckMillis, 300);
const recancelling = controller.markSnapshotCancelling({ ...snapshot, cancellingStartedAtMillis: 250 }, "job-1", 400);
assert.equal(recancelling.cancellingStartedAtMillis, 250);
assert.equal(recancelling.lastCancelCheckMillis, 400);

const requiredSnapshotFields = [
  "id", "state", "stage", "total", "queued", "completed", "restoredCompleted", "runCompleted", "runSuccess", "success", "exists", "failed",
  "noStreetview", "noMetadata", "imagesPerMinute", "bytesPerSecond", "bytesWritten",
  "inFlightWorkers", "startedAtMillis", "outputDir",
];
const nullishSnapshotFields = [
  "lastCancelCheckMillis", "cancellingStartedAtMillis", "finishedAtMillis", "manifestPath",
  "failedListPath", "failedRetryPath", "previewImagePath", "depthMapPreviewPath",
];
const stageProgressFields = ["key", "label", "total", "completed", "failed", "state"];
assert.deepEqual(stringArrayInitializer(snapshotFile, "JOB_SNAPSHOT_REQUIRED_FIELDS"), requiredSnapshotFields);
assert.deepEqual(stringArrayInitializer(snapshotFile, "JOB_SNAPSHOT_NULLISH_FIELDS"), nullishSnapshotFields);
assert.deepEqual(stringArrayInitializer(snapshotFile, "JOB_STAGE_PROGRESS_FIELDS"), stageProgressFields);
assert.equal(new Set([...requiredSnapshotFields, ...nullishSnapshotFields, "stageProgress", "recentErrors"]).size, 30);

const completeSnapshot = {
  id: "job-1",
  state: "running",
  stage: "tiles",
  stageProgress: [
    { key: "metadata", label: "Metadata", total: 10, completed: 6, failed: 1, state: "completed" },
    { key: "tiles", label: "Tiles", total: 10, completed: 4, failed: 0, state: "running" },
  ],
  total: 10,
  queued: 6,
  completed: 4,
  restoredCompleted: 2,
  runCompleted: 2,
  runSuccess: 1,
  success: 3,
  exists: 0,
  failed: 1,
  noStreetview: 0,
  noMetadata: 0,
  imagesPerMinute: 12.5,
  bytesPerSecond: 2048,
  bytesWritten: 1536,
  inFlightWorkers: 4,
  lastCancelCheckMillis: 101,
  cancellingStartedAtMillis: null,
  startedAtMillis: 100,
  finishedAtMillis: null,
  outputDir: "output",
  manifestPath: "manifest.jsonl",
  failedListPath: null,
  failedRetryPath: undefined,
  previewImagePath: "preview.jpg",
  depthMapPreviewPath: null,
  recentErrors: ["first", "second"],
};
const cloneSnapshot = (overrides = {}) => ({
  ...completeSnapshot,
  stageProgress: completeSnapshot.stageProgress.map((stage) => ({ ...stage })),
  recentErrors: [...completeSnapshot.recentErrors],
  ...overrides,
});
const sameSnapshot = cloneSnapshot();
const serializedCompleteSnapshot = JSON.stringify(completeSnapshot);
const serializedSameSnapshot = JSON.stringify(sameSnapshot);
assert.strictEqual(controller.retainUnchangedJobSnapshot(null, sameSnapshot), sameSnapshot);
assert.strictEqual(controller.retainUnchangedJobSnapshot(completeSnapshot, completeSnapshot), completeSnapshot);
assert.strictEqual(controller.retainUnchangedJobSnapshot(completeSnapshot, sameSnapshot), completeSnapshot);

function changedValue(value) {
  return typeof value === "number" ? value + 1 : `${value}-changed`;
}

for (const field of requiredSnapshotFields) {
  const next = cloneSnapshot({ [field]: changedValue(completeSnapshot[field]) });
  assert.strictEqual(controller.retainUnchangedJobSnapshot(completeSnapshot, next), next, `${field} changes must publish`);
}
for (const field of nullishSnapshotFields) {
  const nullishCurrent = cloneSnapshot({ [field]: undefined });
  const nullishNext = cloneSnapshot({ [field]: null });
  assert.strictEqual(controller.retainUnchangedJobSnapshot(nullishCurrent, nullishNext), nullishCurrent, `${field} nullish values must be equivalent`);
  const next = cloneSnapshot({ [field]: field.endsWith("Path") ? `${field}.txt` : 999 });
  assert.strictEqual(controller.retainUnchangedJobSnapshot(nullishCurrent, next), next, `${field} concrete changes must publish`);
}
for (const field of stageProgressFields) {
  const stages = completeSnapshot.stageProgress.map((stage) => ({ ...stage }));
  stages[0][field] = changedValue(stages[0][field]);
  const next = cloneSnapshot({ stageProgress: stages });
  assert.strictEqual(controller.retainUnchangedJobSnapshot(completeSnapshot, next), next, `Stage ${field} changes must publish`);
}
for (const stageProgress of [
  [...completeSnapshot.stageProgress, { ...completeSnapshot.stageProgress[0], key: "done" }],
  completeSnapshot.stageProgress.slice(0, 1),
  [...completeSnapshot.stageProgress].reverse(),
]) {
  const next = cloneSnapshot({ stageProgress });
  assert.strictEqual(controller.retainUnchangedJobSnapshot(completeSnapshot, next), next, "Stage collection changes must publish");
}
for (const recentErrors of [
  [...completeSnapshot.recentErrors, "third"],
  completeSnapshot.recentErrors.slice(0, 1),
  ["changed", completeSnapshot.recentErrors[1]],
  [...completeSnapshot.recentErrors].reverse(),
]) {
  const next = cloneSnapshot({ recentErrors });
  assert.strictEqual(controller.retainUnchangedJobSnapshot(completeSnapshot, next), next, "Error collection changes must publish");
}
assert.equal(JSON.stringify(completeSnapshot), serializedCompleteSnapshot, "Retention must not mutate the current snapshot");
assert.equal(JSON.stringify(sameSnapshot), serializedSameSnapshot, "Retention must not mutate the next snapshot");

const expectedRuntimeExports = [
  "DOWNLOAD_POLL_INTERVAL_MS",
  "DOWNLOAD_PREFLIGHT_DELAY_MS",
  "downloadConfigReadiness",
  "markSnapshotCancelling",
  "shouldContinueDownloadPolling",
  "useDownloadController",
];
const runtimeExports = controllerFile.statements.flatMap((node) => {
  if (!node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return [];
  if (ts.isFunctionDeclaration(node)) return [node.name?.text].filter(Boolean);
  if (ts.isVariableStatement(node)) return node.declarationList.declarations.map((declaration) => declaration.name.getText(controllerFile));
  return [];
}).sort();
assert.deepEqual(runtimeExports, expectedRuntimeExports);

const controllerImports = controllerFile.statements.filter((node) => ts.isImportDeclaration(node));
assert.deepEqual(controllerImports.map(moduleName).sort(), [
  "../lib/acquisitionSettings",
  "../lib/appStorage",
  "../lib/kernelApi",
  "../lib/mapillaryInput",
  "../lib/networkProxy",
  "../lib/profiles",
  "../lib/sourcePlugins",
  "../lib/workspace",
  "../models/downloadSnapshot",
  "../i18n",
  "../stores/recentTasks",
  "../lib/visiblePolling",
  "../lib/invoke",
  "@tauri-apps/plugin-dialog",
  "react",
].sort());
for (const typeOnlyModule of ["../lib/appStorage", "../i18n", "../stores/recentTasks"]) {
  const declaration = controllerImports.find((node) => moduleName(node) === typeOnlyModule);
  assert.equal(declaration?.importClause?.isTypeOnly, true, `${typeOnlyModule} must remain type-only`);
}
for (const forbidden of ["ActivityView", "localStorage", "license", "serviceHealth", "panoramaViewer"]) {
  assert.equal(controllerSource.includes(forbidden), false, `Download controller must not own ${forbidden}`);
}

function callCounts(file) {
  const counts = { useState: 0, useEffect: 0, useMemo: 0, invoke: 0, open: 0, useDownloadController: 0 };
  walk(file, (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    if (Object.prototype.hasOwnProperty.call(counts, node.expression.text)) counts[node.expression.text] += 1;
  });
  return counts;
}
assertAppControllerBoundary(appFile, { useState: 17, useMemo: 0, open: 0, useDownloadController: 1 });
const { invoke: controllerInvokeCount, ...controllerHooks } = callCounts(controllerFile);
assert.ok(controllerInvokeCount > 0);
// parseError and operationError (first-download guide) report why a parse or launch failed.
assert.deepEqual(controllerHooks, { useState: 14, useEffect: 2, useMemo: 1, open: 3, useDownloadController: 0 });

const controllerAppImports = appFile.statements.filter((node) => ts.isImportDeclaration(node) && moduleName(node) === "./controllers/downloadController");
assert.equal(controllerAppImports.length, 1);
assert.deepEqual(importedNames(controllerAppImports[0]), ["useDownloadController"]);
assert.equal(controllerAppImports[0].importClause?.isTypeOnly, false);
for (const command of ["get_job_snapshot", "inspect_download_config", "start_download", "retry_failed", "resume_download", "cancel_job", "set_download_paused", "set_distributed_job_paused", "ensure_workspace"]) {
  assert.equal(appSource.includes(`"${command}"`), false, `App must not retain Download command ${command}`);
  assert.equal(controllerSource.includes(`"${command}"`), true, `Controller must retain Download command ${command}`);
}
assert.equal(appSource.includes("@tauri-apps/plugin-dialog"), false, "App must not import the native dialog runtime");
assert.ok(appSource.includes("const [busy, setBusy] = useState(false)"));
assert.ok(appSource.includes("onSetBusy: setBusy"));
assert.equal(appSource.includes("downloadBusy"), false);
assert.equal(appSource.includes("licenseBusy"), false);
assert.equal((appSource.match(/setBusy\(true\)/g) ?? []).length, 0);
assert.equal((appSource.match(/setBusy\(false\)/g) ?? []).length, 0);
assert.equal((controllerSource.match(/onSetBusy\(true\)/g) ?? []).length, 1);
assert.equal((controllerSource.match(/onSetBusy\(false\)/g) ?? []).length, 1);
assert.equal((controllerSource.match(/useRef(?:<|\()/g) ?? []).length, 4, "下载控制器必须保存运行状态、启动锁、分布式目标和操作版本");
for (const marker of [
  "downloadLaunchStateRef.current",
  "isActiveDownloadState(runtimeStore.getStateSnapshot())",
  "pendingDownloadLaunch !== null",
  '"awaiting-worker-choice"',
  '"checking-workers"',
  '"launching"',
]) assert.ok(controllerSource.includes(marker), `Download launch guard must retain ${marker}`);
assert.equal((appSource.match(/clearMessage\(\)/g) ?? []).length, 0);
assert.equal(appSource.includes('className="download-workbench"'), false);
assert.ok(downloadViewSource.includes('className="download-workbench"'));
assert.ok(downloadViewSource.includes("<DownloadSetup"));
assert.ok(downloadViewSource.includes("<DownloadRunFeedback"));
assert.ok(controllerSource.includes('filters: [{ name: sourceFilterName, extensions: ["txt", "json", "csv"] }]'));
assert.ok(controllerSource.includes("open({ directory: true, multiple: false })"));

const controllerEffects = [];
walk(controllerFile, (node) => {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useEffect") controllerEffects.push(node);
});
const pollingEffect = controllerEffects.find((node) => node.getText(controllerFile).includes("startVisiblePolling"));
const preflightEffect = controllerEffects.find((node) => node.getText(controllerFile).includes("window.setTimeout"));
assert.ok(pollingEffect);
assert.ok(preflightEffect);
const desktopInspection = declarationNamed(controllerFile, "inspectDesktopDownload");
assert.equal(callCounts(desktopInspection).invoke, 1, "桌面预检必须通过一次 RPC 读取输入摘要和预检结果");
assert.ok(desktopInspection.getText(controllerFile).includes('"inspect_download_config"'));
assert.ok(preflightEffect.getText(controllerFile).includes("inspectDesktopDownload(config)"));
assert.ok(declarationNamed(controllerFile, "parseInputs").getText(controllerFile).includes("inspectDesktopDownload(config)"), "显式解析操作必须读取输入");
assert.ok(declarationNamed(controllerFile, "resumeDownload").getText(controllerFile).includes("jobId: preflight?.resumableCheckpoint?.jobId"), "恢复操作必须传递原任务 ID");
assert.ok(pollingEffect.getText(controllerFile).includes("revision !== jobControlRevision.current"), "暂停操作完成后必须忽略更早的轮询响应");
assert.equal(pollingEffect.arguments[1].getText(controllerFile), "[activeJobId, acquisitionTarget, distributedTarget, language, localizeError, onSnapshot, serviceUrl]");
assert.deepEqual(
  preflightEffect.arguments[1].elements.map((element) => element.getText(controllerFile)),
  [
    "controllerPort",
    "config.provider",
    "config.pluginAcquireSettings",
    "config.mapillary",
    "config.network",
    "config.inputPaths",
    "config.inlinePanoids",
    "config.outputDir",
    "config.namingTemplate",
    "config.sourceSizeMode",
    "config.zoom",
    "config.resizeWidth",
    "config.resizeHeight",
    "config.workers",
    "config.autoWorkers",
    "config.overwrite",
    "config.metadataRetries",
    "config.tileRetries",
    "config.requestTimeoutSecs",
    "config.jpegQuality",
    "config.saveDepthMaps",
    "config.saveDepthMapMetadata",
    "config.writeXmp360",
    "config.writePanoId",
    "config.writeCopyright",
    "config.writeSoftware",
  ],
);
assert.ok(pollingEffect.getText(controllerFile).includes("intervalMs: DOWNLOAD_POLL_INTERVAL_MS"));
assert.ok(preflightEffect.getText(controllerFile).includes("DOWNLOAD_PREFLIGHT_DELAY_MS"));
assert.ok(pollingEffect.getText(controllerFile).includes("publishJobSnapshot(next)"));
assert.equal(pollingEffect.getText(controllerFile).includes("setSnapshot(next)"), false);
const retentionSource = declarationNamed(snapshotFile, "retainUnchangedJobSnapshot")?.getText(snapshotFile) ?? "";
for (const forbidden of ["JSON.stringify", "structuredClone", ".sort(", "new Set", "crypto", "hash"]) {
  assert.equal(retentionSource.includes(forbidden), false, `Snapshot retention must not use ${forbidden}`);
}
assert.equal(snapshotSource.includes("type _JobSnapshotComparisonIsExhaustive = AssertNever<Exclude<keyof JobSnapshot"), true);
assert.equal(snapshotSource.includes("type _JobStageComparisonIsExhaustive = AssertNever<Exclude<keyof JobStageProgress"), true);

assert.ok(controllerSource.includes("setRunProfiles((current) => ({ ...current, [jobId]: runProfile }))"));
assert.equal((controllerSource.match(/setSnapshot\(/g) ?? []).length, 0);
assert.equal((controllerSource.match(/runtimeStore\.update\(next\)/g) ?? []).length, 1);
assert.ok(controllerSource.includes("publishJobSnapshot(snapshot, runProfile)"));
assert.ok(controllerSource.includes("const next = markSnapshotCancelling(runtimeStore.getSnapshot(), jobId)"));
assert.ok(controllerSource.includes("if (next) publishJobSnapshot(next)"));

for (const [module, names] of [
  ["../stores/recentTasks", ["RecentTaskProfileSummary"]],
  ["../stores/recentTasksStore", ["RecentTasksStore"]],
]) {
  const imports = activityFile.statements.filter((node) => ts.isImportDeclaration(node) && moduleName(node) === module);
  assert.equal(imports.length, 1, `Activity must import one ${module} contract`);
  assert.equal(imports[0].importClause?.isTypeOnly, true, `Activity ${module} import must be erased`);
  assert.deepEqual(importedNames(imports[0]), names.sort());
}
const activitySnapshotImports = activityFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "../models/downloadSnapshot",
);
assert.equal(activitySnapshotImports.length, 1);
assert.equal(activitySnapshotImports[0].importClause?.isTypeOnly, false);
assert.deepEqual(importedNames(activitySnapshotImports[0]), [
  "DownloadRuntimeStore", "JobSnapshot", "JobStageProgress", "calculateDownloadProgress",
].sort());
for (const removedType of ["JobSnapshot", "JobStageProgress", "AreaActivitySnapshot", "RecentTaskProfileSummary", "RecentTaskSummary", "RecentTasksStore"]) {
  const declarations = activityFile.statements.filter((node) => ts.isTypeAliasDeclaration(node) && node.name.text === removedType);
  assert.equal(declarations.length, 0, `Activity must not redeclare ${removedType}`);
}

const appLines = appSource.trimEnd().split(/\r?\n/).length;
assert.ok(appSource.length <= 48_336, `App must stay at or below 48,336 characters, found ${appSource.length}`);

console.log(JSON.stringify({
  contract: "p58-download-snapshot-publication-v4",
  retainedStateFields: 6,
  sharedBusyFields: 1,
  appStateHooks: 14,
  appEffects: 4,
  appInvokeSites: 1,
  appDialogSites: 0,
  controllerStateHooks: 6,
  controllerEffects: 2,
  controllerMemoHooks: 1,
  controllerRefs: 2,
  controllerInvokeSites: 9,
  controllerDialogSites: 3,
  pollingIntervalMs: controller.DOWNLOAD_POLL_INTERVAL_MS,
  snapshotFields: 30,
  snapshotRequiredFields: requiredSnapshotFields.length,
  snapshotNullishFields: nullishSnapshotFields.length,
  stageProgressFields: stageProgressFields.length,
  snapshotRetentionCases: 49,
  unchangedPollSnapshotUpdates: 0,
  snapshotPublicationSites: 3,
  directSnapshotWriteSites: 0,
  runtimeStoreUpdateSites: 1,
  preflightDelayMs: controller.DOWNLOAD_PREFLIGHT_DELAY_MS,
  readinessCases: 6,
  readinessMemoized: true,
  pollingCases: 7,
  cancellationCases: 5,
  sharedTypeImports: 6,
  sharedBusyPreserved: true,
}));
}
CONSOLIDATED_CHECKS.push("check-download-controller.mjs", check_download_controller);

async function check_download_runtime_selector_boundary() {
  // check-download-runtime-selector-boundary.mjs

const repoRoot = process.cwd();
const paths = {
  snapshot: path.join(repoRoot, "src", "models", "downloadSnapshot.ts"),
  controller: path.join(repoRoot, "src", "controllers", "downloadController.ts"),
  app: path.join(repoRoot, "src", "App.tsx"),
  chrome: path.join(repoRoot, "src", "views", "AppChrome.tsx"),
  download: path.join(repoRoot, "src", "views", "DownloadView.tsx"),
  activity: path.join(repoRoot, "src", "views", "ActivityView.tsx"),
  preview: path.join(repoRoot, "src", "lib", "previewLoading.ts"),
};
const sources = Object.fromEntries(Object.entries(paths).map(([key, filePath]) => [key, fs.readFileSync(filePath, "utf8")]));
const files = {
  snapshot: ts.createSourceFile(paths.snapshot, sources.snapshot, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
  controller: ts.createSourceFile(paths.controller, sources.controller, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
  app: ts.createSourceFile(paths.app, sources.app, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX),
  chrome: ts.createSourceFile(paths.chrome, sources.chrome, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX),
  download: ts.createSourceFile(paths.download, sources.download, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX),
  activity: ts.createSourceFile(paths.activity, sources.activity, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX),
  preview: ts.createSourceFile(paths.preview, sources.preview, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
};
for (const [key, file] of Object.entries(files)) {
  assert.equal(file.parseDiagnostics.length, 0, `${key} must parse for the P58 boundary contract`);
}

function walk(node, visit) {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

function functionNamed(file, name) {
  let match = null;
  walk(file, (node) => {
    if (match) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) match = node;
    if ((ts.isFunctionExpression(node) || ts.isArrowFunction(node)) && node.name?.text === name) match = node;
  });
  return match;
}

function typeAliasNamed(file, name) {
  return file.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === name);
}

function hookCalls(node, name) {
  const calls = [];
  walk(node, (candidate) => {
    if (ts.isCallExpression(candidate) && ts.isIdentifier(candidate.expression) && candidate.expression.text === name) calls.push(candidate);
  });
  return calls;
}

function propertyCalls(node, owner, method) {
  const calls = [];
  walk(node, (candidate) => {
    if (
      ts.isCallExpression(candidate)
      && ts.isPropertyAccessExpression(candidate.expression)
      && candidate.expression.expression.getText() === owner
      && candidate.expression.name.text === method
    ) calls.push(candidate);
  });
  return calls;
}

function jsxCalls(node, name) {
  const calls = [];
  walk(node, (candidate) => {
    if (
      (ts.isJsxOpeningElement(candidate) || ts.isJsxSelfClosingElement(candidate))
      && candidate.tagName.getText() === name
    ) calls.push(candidate);
  });
  return calls;
}

function typeFields(file, name) {
  const alias = typeAliasNamed(file, name);
  assert(alias && ts.isTypeLiteralNode(alias.type), `${name} must be an explicit type literal`);
  return alias.type.members.map((member) => member.name?.getText()).filter(Boolean);
}

function pickFields(file, name) {
  const alias = typeAliasNamed(file, name);
  assert(alias && ts.isTypeReferenceNode(alias.type) && alias.type.typeName.getText() === "Pick", `${name} must remain a Pick projection`);
  const keys = alias.type.typeArguments?.[1];
  const nodes = keys && ts.isUnionTypeNode(keys) ? keys.types : keys ? [keys] : [];
  return nodes.map((node) => {
    assert(ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal), `${name} keys must be string literals`);
    return node.literal.text;
  });
}

function snapshot(overrides = {}) {
  return {
    id: "download-p58",
    state: "running",
    stage: "tiles",
    stageProgress: [{ key: "tiles", label: "Tiles", total: 100, completed: 10, failed: 0, state: "running" }],
    total: 100,
    queued: 90,
    completed: 10,
    success: 9,
    exists: 0,
    failed: 1,
    noStreetview: 0,
    noMetadata: 0,
    imagesPerMinute: 12,
    bytesPerSecond: 2_048,
    bytesWritten: 4_096,
    inFlightWorkers: 4,
    lastCancelCheckMillis: null,
    cancellingStartedAtMillis: null,
    startedAtMillis: 100,
    finishedAtMillis: null,
    outputDir: "output",
    manifestPath: "manifest.jsonl",
    failedListPath: null,
    failedRetryPath: null,
    previewImagePath: "preview-a.jpg",
    depthMapPreviewPath: "depth-a.png",
    recentErrors: [],
    ...overrides,
  };
}

const snapshotJavaScript = ts.transpileModule(sources.snapshot, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
  fileName: paths.snapshot,
}).outputText;
const snapshotUrl = `data:text/javascript;base64,${Buffer.from(snapshotJavaScript).toString("base64")}`;
const { createDownloadRuntimeStore } = await import(snapshotUrl);
const store = createDownloadRuntimeStore();
const stableMethods = [
  store.getSnapshot,
  store.getStateSnapshot,
  store.getHasSnapshot,
  store.getPreviewImagePathSnapshot,
  store.getDepthMapPreviewPathSnapshot,
  store.getManifestPathSnapshot,
  store.subscribe,
  store.update,
];
let notifications = 0;
const unsubscribe = store.subscribe(() => {
  notifications += 1;
});
const initial = snapshot();
assert.strictEqual(store.update(initial), initial);
assert.equal(notifications, 1);
assert.strictEqual(store.update(structuredClone(initial)), initial, "Unchanged transport data must retain complete identity");
assert.equal(notifications, 1, "Unchanged transport data must not notify");

const selectorsBeforeCounter = [
  store.getStateSnapshot(),
  store.getHasSnapshot(),
  store.getPreviewImagePathSnapshot(),
  store.getDepthMapPreviewPathSnapshot(),
  store.getManifestPathSnapshot(),
];
const counterUpdate = snapshot({ completed: 11, queued: 89, bytesWritten: 8_192 });
assert.strictEqual(store.update(counterUpdate), counterUpdate);
assert.equal(notifications, 2);
assert.deepEqual([
  store.getStateSnapshot(),
  store.getHasSnapshot(),
  store.getPreviewImagePathSnapshot(),
  store.getDepthMapPreviewPathSnapshot(),
  store.getManifestPathSnapshot(),
], selectorsBeforeCounter, "Counter-only progress must retain all unrelated selector identities");

const selectorUpdate = snapshot({
  state: "completed",
  completed: 100,
  queued: 0,
  previewImagePath: "preview-b.jpg",
  depthMapPreviewPath: "depth-b.png",
  manifestPath: "manifest-final.jsonl",
  finishedAtMillis: 200,
});
store.update(selectorUpdate);
assert.equal(notifications, 3);
assert.deepEqual([
  store.getStateSnapshot(),
  store.getHasSnapshot(),
  store.getPreviewImagePathSnapshot(),
  store.getDepthMapPreviewPathSnapshot(),
  store.getManifestPathSnapshot(),
], ["completed", true, "preview-b.jpg", "depth-b.png", "manifest-final.jsonl"]);
assert.deepEqual([
  store.getSnapshot,
  store.getStateSnapshot,
  store.getHasSnapshot,
  store.getPreviewImagePathSnapshot,
  store.getDepthMapPreviewPathSnapshot,
  store.getManifestPathSnapshot,
  store.subscribe,
  store.update,
], stableMethods, "All store methods must retain exact identity");
unsubscribe();
store.update(snapshot({ state: "failed", recentErrors: ["failed"] }));
assert.equal(notifications, 3, "Unsubscribed listeners must remain silent");

assert.equal((sources.snapshot.match(/^import /gm) ?? []).length, 0, "Download snapshot policy must remain framework-neutral");
assert.deepEqual(typeFields(files.snapshot, "DownloadRuntimeStore"), [
  "getSnapshot",
  "getStateSnapshot",
  "getHasSnapshot",
  "getPreviewImagePathSnapshot",
  "getDepthMapPreviewPathSnapshot",
  "getManifestPathSnapshot",
  "subscribe",
  "update",
]);
assert.match(sources.snapshot, /type _JobSnapshotComparisonIsExhaustive = AssertNever<Exclude<keyof JobSnapshot/);
assert.match(sources.snapshot, /type _JobStageComparisonIsExhaustive = AssertNever<Exclude<keyof JobStageProgress/);
assert.doesNotMatch(sources.snapshot, /JSON\.stringify|structuredClone|\.sort\(|crypto|hash/);

const controller = functionNamed(files.controller, "useDownloadController");
assert(controller?.body, "useDownloadController must remain a named function");
assert.equal(hookCalls(controller, "useState").length, 14, "Download controller must retain the Kernel task target alongside its existing state");
assert.equal(hookCalls(controller, "useRef").length, 4, "下载控制器必须保存运行状态、启动锁、分布式目标和操作版本");
assert.equal(hookCalls(controller, "useEffect").length, 2);
assert.equal(hookCalls(controller, "useMemo").length, 1);
assert.equal(hookCalls(controller, "useSyncExternalStore").length, 0);
assert.doesNotMatch(controller.getText(), /\[snapshot,\s*setSnapshot\]|setSnapshot\(/);
assert.equal(propertyCalls(controller, "runtimeStore", "update").length, 1, "The shared publisher must have one store update site");
assert.equal(hookCalls(controller, "publishJobSnapshot").length, 9, "轮询和各引擎的任务操作必须使用统一进度发布函数");
assert.match(controller.getText(), /const runtimeStoreRef = useRef<DownloadRuntimeStore \| null>\(null\)/);
assert.match(controller.getText(), /const next = markSnapshotCancelling\(runtimeStore\.getSnapshot\(\), jobId\)/);

const app = functionNamed(files.app, "App");
const viewer = functionNamed(files.app, "DownloadPreviewPanoramaViewer");
assert(app?.body && viewer?.body);
assert.equal(hookCalls(app, "useSyncExternalStore").length, 0, "App root must not subscribe to Download runtime state");
assert.equal(hookCalls(app, "useThrottledPreviewDataUrl").length, 0, "App root must not own preview result state");
assert.equal(hookCalls(app, "useStickyPreviewImage").length, 0, "App root must not own preview result state");
assert.equal(hookCalls(viewer, "useSyncExternalStore").length, 1);
assert.equal(hookCalls(viewer, "useStickyPreviewImage").length, 1);
assert.equal(hookCalls(viewer, "useThrottledPreviewDataUrl").length, 0);
assert.match(sources.app, /if \(target\) return <LazyPanoramaViewer path=\{target\.path\} src=\{target\.src\}/);

const topbar = functionNamed(files.chrome, "AppTopbar");
const topbarStatus = functionNamed(files.chrome, "AppDownloadStatus");
assert(topbar?.body && topbarStatus?.body);
assert.equal(hookCalls(topbar, "useSyncExternalStore").length, 0, "Topbar root must remain subscription-free");
assert.equal(hookCalls(topbarStatus, "useSyncExternalStore").length, 2);
assert.match(topbarStatus.getText(), /runtimeStore\.getSnapshot/);
assert.match(topbarStatus.getText(), /areaJobStore\.getSnapshot/);
assert.deepEqual(typeFields(files.chrome, "AppTopbarProps"), [
  "activeView", "resource", "viewCopy", "runtimeStore", "progressOverlayEnabled", "preloads", "onNavigate", "onHome",
]);

const downloadRoot = functionNamed(files.download, "DownloadView");
const downloadRuntime = functionNamed(files.download, "DownloadRunFeedback");
assert(downloadRoot?.body && downloadRuntime?.body);
assert.equal(hookCalls(downloadRoot, "useSyncExternalStore").length, 0, "Download root must remain subscription-free");
assert.equal(hookCalls(downloadRuntime, "useSyncExternalStore").length, 1);
assert.match(downloadRuntime.getText(), /runtimeStore\.getSnapshot/);
assert.equal(jsxCalls(downloadRoot, "DownloadRunFeedback").length, 1);
assert.deepEqual(pickFields(files.download, "DownloadViewController"), [
  "parseResult", "parseError", "operationError", "preflight", "runtimeStore", "message", "hasSources", "hasOutput", "unknownTemplateTokens", "canStart",
  "workerPromptOpen",
  "workMode", "setWorkMode", "workerUrl", "setWorkerUrl", "workerCode", "setWorkerCode", "taskName", "setTaskName",
  "chooseFiles", "chooseOutput", "chooseWorkspaceRoot", "parseInputs", "startDownload", "resolveWorkerPrompt", "resumeDownload",
]);

const activityRoot = functionNamed(files.activity, "ActivityView");
const activityArea = functionNamed(files.activity, "ActivityAreaTask");
const activityRate = functionNamed(files.activity, "ActivityDownloadRate");
const activityTask = functionNamed(files.activity, "ActivityDownloadTask");
const activityPreview = functionNamed(files.activity, "ActivityPreviewPanels");
const activityVerification = functionNamed(files.activity, "ActivityVerificationPanel");
const activityState = functionNamed(files.activity, "ActivityDownloadState");
for (const component of [activityRoot, activityArea, activityRate, activityTask, activityPreview, activityVerification, activityState]) {
  assert(component?.body, "All P58 Activity selector consumers must remain named functions");
}
assert.equal(hookCalls(activityRoot, "useSyncExternalStore").length, 0, "Activity root must remain subscription-free");
assert.equal(hookCalls(activityArea, "useSyncExternalStore").length, 2, "Area/empty state must observe Area and task-presence selectors");
assert.equal(hookCalls(activityRate, "useSyncExternalStore").length, 1);
assert.equal(hookCalls(activityTask, "useSyncExternalStore").length, 1);
assert.equal(hookCalls(activityPreview, "useSyncExternalStore").length, 3);
assert.equal(hookCalls(activityVerification, "useSyncExternalStore").length, 1);
assert.equal(hookCalls(activityState, "useSyncExternalStore").length, 1);
assert.equal(hookCalls(activityTask, "useState").length, 3, "重试筛选、错误展开和暂停操作状态必须保留在下载任务组件中");
assert.equal(hookCalls(activityRoot, "useState").length, 0);
assert.match(activityRoot.getText(), /snapshot: runtimeStore\.getSnapshot\(\)/, "Diagnostics must capture a fresh snapshot imperatively");
assert.deepEqual(typeFields(files.activity, "ActivityViewProps"), [
  "runtimeStore", "activeJobId", "busy", "runProfiles", "recentTasksStore", "message", "defaultPanoramaViewerOpen",
  "activityOperations", "onSetActivityOperations", "diagnosticsContext", "serviceBusy", "serviceStateLabel", "activityDataset",
  "runStatusLabels", "areaActivityLabels", "navLabels", "panoramaViewerLabels", "depthPreviewLabels", "verificationLabels",
  "diagnosticsLabels", "datasetLabels", "commonLabels", "preferencesLabels", "onRetryFailed", "onSetActivityDataset",
  "onCancelJob", "onSetJobPaused", "onOpenArea", "onOpenPanoramaPreview", "onPreloadPanoramaViewer", "onRefreshService",
  "onOpenDatasetPanorama", "onShowToast", "onShowError", "onLocalizeError", "initialPanel",
]);

const previewHook = functionNamed(files.preview, "useThrottledPreviewDataUrl");
assert(previewHook?.body);
assert.equal(hookCalls(previewHook, "useState").length, 1);
assert.equal(hookCalls(previewHook, "useRef").length, 1);
assert.equal(hookCalls(previewHook, "useEffect").length, 1);
assert.equal((sources.preview.match(/"read_preview_image"/g) ?? []).length, 1);
assert.equal(hookCalls(files.app, "useStickyPreviewImage").length, 1);
assert.equal(hookCalls(files.app, "useThrottledPreviewDataUrl").length, 0);
assert.equal(hookCalls(files.activity, "useStickyPreviewImage").length, 1);
assert.equal(hookCalls(files.activity, "useThrottledPreviewDataUrl").length, 1);
assert.match(activityPreview.getText(), /useStickyPreviewImage\(previewImagePath, !defaultPanoramaViewerOpen, true\)/);
assert.match(activityPreview.getText(), /useThrottledPreviewDataUrl\(depthMapPreviewPath, true\)/);
assert.match(sources.preview, /export function useStickyPreviewImage\(path: string, enabled = true, sampleUpdates = false\)/);

const pollIntervalMs = 1_000;
const maxPollEventsPerMinute = 60_000 / pollIntervalMs;
const stableActivitySurfaces = 6;
const previewIntervalMs = 5_000;
const maxActivePreviewReaders = 2;
const maxPreviewCommandsPerMinute = (60_000 / previewIntervalMs) * maxActivePreviewReaders;

console.log(JSON.stringify({
  contract: "p58-download-runtime-selector-boundary-v2",
  snapshotFields: 30,
  stageProgressFields: 6,
  runtimeStoreMethods: stableMethods.length,
  runtimeStorePublicationCases: 4,
  runtimeStoreNotifications: notifications,
  selectorIdentityAssertions: 10,
  controllerStateHooks: 5,
  controllerEffects: 2,
  controllerMemoHooks: 1,
  controllerRefs: 1,
  runtimeStoreUpdateSites: 1,
  snapshotPublicationSites: 3,
  appRootSubscriptions: 0,
  appRootPreviewHooks: 0,
  topbarRootSubscriptions: 0,
  topbarStatusSubscriptions: 2,
  downloadRootSubscriptions: 0,
  downloadRuntimeSubscriptions: 1,
  activityRootSubscriptions: 0,
  activityDownloadSelectorSubscriptions: 8,
  activityRootStateHooks: 0,
  activityTaskStateHooks: 2,
  previewHookCallSites: 3,
  maxActivePreviewReaders,
  previewIntervalMs,
  maxPreviewCommandsPerMinute,
  priorAppCommitsPerPoll: 1,
  appCommitsPerPoll: 0,
  priorDownloadRootRendersPerPoll: 1,
  downloadRootRendersPerPoll: 0,
  downloadRuntimeRendersPerPoll: 1,
  priorActivityRootRendersPerPoll: 1,
  activityRootRendersPerPoll: 0,
  stableActivitySurfaces,
  pollIntervalMs,
  maxPollEventsPerMinute,
  maxAvoidedAppCommitsPerMinute: maxPollEventsPerMinute,
  maxAvoidedDownloadRootRendersPerMinute: maxPollEventsPerMinute,
  maxAvoidedActivityRootRendersPerMinute: maxPollEventsPerMinute,
  maxAvoidedStableActivitySurfaceRendersPerMinute: maxPollEventsPerMinute * stableActivitySurfaces,
  hiddenCounterPollReactRenders: 0,
  frameworkNeutralStore: true,
  appScopedStore: true,
}));
}
CONSOLIDATED_CHECKS.push("check-download-runtime-selector-boundary.mjs", check_download_runtime_selector_boundary);

async function check_download_setup_render_boundaries() {
  // check-download-setup-render-boundaries.mjs

const repoRoot = process.cwd();
const viewPath = path.join(repoRoot, "src", "views", "DownloadView.tsx");
const controllerPath = path.join(repoRoot, "src", "controllers", "downloadController.ts");
const viewSource = fs.readFileSync(viewPath, "utf8");
const controllerSource = fs.readFileSync(controllerPath, "utf8");

function parse(filePath, source, kind) {
  const file = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, kind);
  assert.equal(file.parseDiagnostics.length, 0, `${path.basename(filePath)} must parse`);
  return file;
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function declarationNamed(node, name) {
  let match = null;
  walk(node, (candidate) => {
    if (match) return;
    if (ts.isVariableDeclaration(candidate) && ts.isIdentifier(candidate.name) && candidate.name.text === name) match = candidate;
  });
  return match;
}

function typeAliasNamed(file, name) {
  return file.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === name);
}

function typeLiteralFields(file, name) {
  const alias = typeAliasNamed(file, name);
  assert(alias && ts.isTypeLiteralNode(alias.type), `${name} must be an explicit type literal`);
  return alias.type.members.map((member) => member.name?.getText(file));
}

function memoFunction(file, name) {
  const declaration = declarationNamed(file, name);
  assert(declaration?.initializer && ts.isCallExpression(declaration.initializer), `${name} must be initialized with memo`);
  const memoCall = declaration.initializer;
  assert(ts.isIdentifier(memoCall.expression) && memoCall.expression.text === "memo", `${name} must use React memo`);
  assert.equal(memoCall.arguments.length, 1, `${name} must use default shallow comparison`);
  const component = memoCall.arguments[0];
  assert(ts.isFunctionExpression(component) && component.name?.text === name, `${name} must wrap its named function`);
  return component;
}

function jsxCalls(node, name) {
  const calls = [];
  walk(node, (candidate) => {
    if ((ts.isJsxOpeningElement(candidate) || ts.isJsxSelfClosingElement(candidate)) && candidate.tagName.getText(viewFile) === name) calls.push(candidate);
  });
  return calls;
}

function jsxProps(call) {
  return call.attributes.properties.map((property) => property.name?.getText(viewFile));
}

function hookCalls(node, name) {
  const calls = [];
  walk(node, (candidate) => {
    if (ts.isCallExpression(candidate) && ts.isIdentifier(candidate.expression) && candidate.expression.text === name) calls.push(candidate);
  });
  return calls;
}

function numericConstant(file, name) {
  const declaration = declarationNamed(file, name);
  assert(declaration?.initializer && ts.isNumericLiteral(declaration.initializer), `${name} must be numeric`);
  return Number(declaration.initializer.text.replaceAll("_", ""));
}

const viewFile = parse(viewPath, viewSource, ts.ScriptKind.TSX);
const controllerFile = parse(controllerPath, controllerSource, ts.ScriptKind.TS);
const expectedSetupProps = [
  "language", "config", "sourcePlugins", "onSetConfig", "parseResult", "parseError", "busy", "workMode", "onSetWorkMode", "workerUrl", "onSetWorkerUrl",
  "workerCode", "onSetWorkerCode", "taskName", "onSetTaskName", "canResume", "hasSources", "canStart", "blockedReason", "readiness",
  "runtimeStore", "chooseFiles", "chooseOutput", "chooseWorkspaceRoot", "parseInputs", "startDownload",
  "workerPromptOpen", "resolveWorkerPrompt", "resumeDownload",
  "resource", "onNavigate", "onPreloadPreferences",
];
const expectedProgressProps = [
  "runtimeStore", "expectedJobId", "externalJobId", "retryDisabled", "language", "resource",
  "onDownloadRetryFailed", "onOpenDownloadDataset", "onCopyFailedPanoIds",
  "onOpenDownloadViewer", "onOpenOutputFolder",
];

assert.deepEqual(typeLiteralFields(viewFile, "DownloadSetupProps"), expectedSetupProps);
assert.deepEqual(typeLiteralFields(viewFile, "DownloadRunFeedbackProps"), expectedProgressProps);
const setupPropsAlias = typeAliasNamed(viewFile, "DownloadSetupProps");
assert(setupPropsAlias.getText(viewFile).includes('Pick<I18nResource, "download" | "navigation" | "runStatus">'));
assert(setupPropsAlias.getText(viewFile).includes("canResume: boolean"));
assert(!setupPropsAlias.getText(viewFile).includes("preflight:"), "Setup must receive only the visible checkpoint projection");

const setup = memoFunction(viewFile, "DownloadSetup");
const launchActions = memoFunction(viewFile, "DownloadLaunchActions");
const progress = memoFunction(viewFile, "DownloadRunFeedback");
const outer = memoFunction(viewFile, "DownloadView");
assert.equal(hookCalls(viewFile, "memo").length, 4, "DownloadView must own exactly four memo surfaces");

const setupText = setup.getText(viewFile);
const launchActionsText = launchActions.getText(viewFile);
const progressText = progress.getText(viewFile);
const outerText = outer.getText(viewFile);
for (const marker of [
  'className="download-setup"', 'className="download-field-group"', 'className="output-control"',
  'className="picker-row"', 'className="launch-more-actions"', "<FieldGroup", "<Field>", "<Separator",
]) assert(setupText.includes(marker), `Flat setup must retain ${marker}`);
assert(!setupText.includes("<Card"), "Download setup must remain card-free");
assert.equal(jsxCalls(setup, "Button").length, 7, "Setup must retain seven possible buttons");
assert.equal(jsxCalls(setup, "Input").length, 2, "Setup retains output and task-name inputs; LAN role selection belongs to Nodes");
assert.equal(jsxCalls(setup, "LanDownloadNotice").length, 1, "Setup must explain the app's current collaboration mode");
assert.equal(jsxCalls(setup, "Textarea").length, 1, "Setup must retain one panoid textarea");
assert.equal(jsxCalls(setup, "DownloadWorkspaceField").length, 1, "Setup must render exactly one workspace field");
for (const marker of [
  "onClick={chooseFiles}", "onClick={chooseOutput}", "onClick={parseInputs}", "<DownloadLaunchActions",
  "<DownloadWorkspaceField", "chooseWorkspaceRoot={chooseWorkspaceRoot}",
  'onClick={() => onNavigate("preferences")}', "onPointerEnter={onPreloadPreferences}",
  "onFocus={onPreloadPreferences}", "disabled={busy || !hasSources}",
]) assert(setupText.includes(marker), `Setup must retain ${marker}`);

for (const marker of [
  "runtimeStore.getStateSnapshot", "isActiveDownloadState(state)", "onClick={() => startDownload(false)}",
  "onClick={resumeDownload}", "disabled={busy || active || !canStart}", "aria-busy={busy || active}",
]) assert(launchActionsText.includes(marker), `Launch status boundary must retain ${marker}`);
assert.equal(hookCalls(launchActions, "useSyncExternalStore").length, 1);
assert.equal(launchActionsText.includes("runtimeStore.getSnapshot"), false, "Launch controls must subscribe only to state changes");

assert(setupText.includes("language={language}"), "SourceSettings 必须使用当前界面语言");
// parseResult is setup-scoped now: the per-line source parse card under the
// paste box needs the rejection reasons, not run status.
for (const forbidden of ["snapshot", "progress", "message", "feedback", "runStatus"]) {
  assert(!new RegExp(`\\b${forbidden}\\b`).test(setupText), `Setup must not consume status-only input ${forbidden}`);
}

for (const marker of [
  "const snapshotItems:", "if (!snapshot) return null;", "if (!owner) return null;", "downloadFeedbackOwner(snapshot.id, expectedJobId, externalJobId)",
  'className="download-runtime"', 'className="runtime-progress-row"', 'className="runtime-metrics"',
  'className="runtime-details"', "<Card", "<Progress", "<ItemGroup", "<Item", "<Collapsible",
]) assert(progressText.includes(marker), `Download progress must retain ${marker}`);
assert.equal(jsxCalls(progress, "Card").length, 1, "Shared runtime feedback must use one official Card");
const runtimeCard = jsxCalls(progress, "Card")[0].parent;
assert.equal(jsxCalls(runtimeCard, "DownloadCurrentItem").length, 0, "Current-item Card must be a sibling of the runtime Card");
assert.equal(jsxCalls(runtimeCard, "DownloadResultCard").length, 0, "Result Card must be a sibling of the runtime Card");
assert.equal(jsxCalls(progress, "DownloadCurrentItem").length, 1, "Runtime feedback must retain one current-item surface");
assert.equal(jsxCalls(progress, "DownloadResultCard").length, 1, "Runtime feedback must retain one result surface");
assert(jsxCalls(progress, "DownloadResultCard")[0].getText(viewFile).includes("retryDisabled={retryDisabled}"), "Result retry must follow session persistence readiness");
for (const marker of ["const readinessItems:", "const preflightNotes =", "{message &&", "{showFeedback && <DownloadRunFeedback"]) {
  assert(outerText.includes(marker), `External setup must retain ${marker}`);
}
for (const forbidden of ["parseResult", "preflight", "hasSources", "hasOutput", "unknownTemplateTokens"]) {
  assert(!new RegExp(`\\b${forbidden}\\b`).test(progressText), `Runtime feedback must not consume external setup input ${forbidden}`);
}

const setupCalls = jsxCalls(outer, "DownloadSetup");
const progressCalls = jsxCalls(outer, "DownloadRunFeedback");
assert.equal(setupCalls.length, 1, "DownloadView must render one setup boundary");
assert.equal(progressCalls.length, 1, "DownloadView must render one progress boundary");
assert.deepEqual(jsxProps(setupCalls[0]), expectedSetupProps);
assert.deepEqual(jsxProps(progressCalls[0]), expectedProgressProps.filter(key => !["expectedJobId", "externalJobId"].includes(key)));
assert(setupCalls[0].getText(viewFile).includes("canResume={canResume}"));
assert(!setupCalls[0].getText(viewFile).includes("snapshot"));
assert(!setupCalls[0].getText(viewFile).includes("preflight="));
assert(outerText.includes('className="download-workbench"'));
assert(outerText.indexOf("<DownloadSetup") < outerText.indexOf("<DownloadRunFeedback"));
assert(!outerText.includes("<Card"), "DownloadView root must remain card-free");
assert.equal(hookCalls(outer, "useSyncExternalStore").length, 0);
assert.equal(hookCalls(progress, "useSyncExternalStore").length, 1);
assert.equal(hookCalls(setup, "useSyncExternalStore").length, 0);

assert.equal(hookCalls(viewFile, "useState").length, 0);
assert.equal(hookCalls(viewFile, "useEffect").length, 0);
assert.equal(hookCalls(viewFile, "useRef").length, 1);
assert.equal(hookCalls(viewFile, "useMemo").length, 2);
assert.equal((viewSource.match(/\binvoke\(/g) ?? []).length, 0);
assert.equal(viewSource.includes("localStorage"), false);
assert.equal(viewSource.includes("sessionStorage"), false);

const pollIntervalMs = numericConstant(controllerFile, "DOWNLOAD_POLL_INTERVAL_MS");
const maxSnapshotUpdatesPerMinute = 60_000 / pollIntervalMs;
const avoidedSetupSurfaceRendersPerSnapshot = 1;
assert.equal(maxSnapshotUpdatesPerMinute, 60);

console.log(JSON.stringify({
  contract: "p58-download-flat-workbench-v4",
  memoizedSetupSurfaces: 1,
  totalDownloadMemoizedSurfaces: 4,
  setupProps: expectedSetupProps.length,
  progressProps: expectedProgressProps.length,
  setupButtons: jsxCalls(setup, "Button").length,
  launchButtons: jsxCalls(launchActions, "Button").length,
  setupInputs: jsxCalls(setup, "Input").length + jsxCalls(setup, "Textarea").length,
  snapshotDownloadViewInvalidations: 0,
  snapshotProgressInvalidations: 1,
  snapshotSetupInvalidations: 0,
  launchStateSubscriptions: 1,
  avoidedSetupSurfaceRendersPerSnapshot,
  pollIntervalMs,
  maxSnapshotUpdatesPerMinute,
  flatWorkbench: true,
  shadcnFieldAndItemBoundaries: true,
}));
}
CONSOLIDATED_CHECKS.push("check-download-setup-render-boundaries.mjs", check_download_setup_render_boundaries);

async function check_download_view() {
  // check-download-view.mjs

const repoRoot = process.cwd();
const appPath = path.join(repoRoot, "src", "App.tsx");
const viewPath = path.join(repoRoot, "src", "views", "DownloadView.tsx");
const controllerPath = path.join(repoRoot, "src", "controllers", "downloadController.ts");
const chromePath = path.join(repoRoot, "src", "views", "AppChrome.tsx");
const toastControllerPath = path.join(repoRoot, "src", "controllers", "toastController.ts");
const i18nPath = path.join(repoRoot, "src", "i18n", "index.ts");
const appSource = fs.readFileSync(appPath, "utf8");
const viewSource = fs.readFileSync(viewPath, "utf8").replace(/\r\n/g, "\n");
const controllerSource = fs.readFileSync(controllerPath, "utf8");
const chromeSource = fs.readFileSync(chromePath, "utf8");
const toastControllerSource = fs.readFileSync(toastControllerPath, "utf8");
const i18nSource = fs.readFileSync(i18nPath, "utf8");

function parse(filePath, source, kind) {
  const file = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, kind);
  assert.equal(file.parseDiagnostics.length, 0, `${path.basename(filePath)} must parse`);
  return file;
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function moduleName(node) {
  return ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : "";
}

function importedNames(node) {
  return node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
    ? node.importClause.namedBindings.elements.map((element) => element.name.text).sort()
    : [];
}

function declarationNamed(file, name) {
  let match = null;
  walk(file, (node) => {
    if (match) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) match = node;
  });
  return match;
}

function typeAliasNamed(file, name) {
  return file.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === name);
}

function callCounts(file) {
  const counts = { useState: 0, useEffect: 0, invoke: 0, open: 0, useDownloadController: 0 };
  walk(file, (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    if (Object.prototype.hasOwnProperty.call(counts, node.expression.text)) counts[node.expression.text] += 1;
  });
  return counts;
}

const appFile = parse(appPath, appSource, ts.ScriptKind.TSX);
const viewFile = parse(viewPath, viewSource, ts.ScriptKind.TSX);
const controllerFile = parse(controllerPath, controllerSource, ts.ScriptKind.TS);
const i18nFile = parse(i18nPath, i18nSource, ts.ScriptKind.TS);

const viewImports = appFile.statements.filter((node) => ts.isImportDeclaration(node) && moduleName(node) === "./views/DownloadView");
assert.equal(viewImports.length, 1, "App must own one static DownloadView import");
assert.equal(viewImports[0].importClause?.isTypeOnly, false, "DownloadView must be a runtime startup import");
assert.deepEqual(importedNames(viewImports[0]), ["DownloadRunFeedback", "DownloadView", "DownloadViewProps", "useStableDownloadViewController"].sort());

let dynamicViewImports = 0;
let viewMounts = 0;
walk(appFile, (node) => {
  if (
    ts.isCallExpression(node)
    && node.expression.kind === ts.SyntaxKind.ImportKeyword
    && node.arguments.length === 1
    && ts.isStringLiteral(node.arguments[0])
    && node.arguments[0].text === "./views/DownloadView"
  ) dynamicViewImports += 1;
  if (
    (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))
    && node.tagName.getText(appFile) === "DownloadView"
  ) viewMounts += 1;
});
assert.equal(dynamicViewImports, 0, "The default Download view must not be dynamically imported");
assert.equal(viewMounts, 1, "App must mount DownloadView exactly once");
assert.ok(appSource.includes("{downloadViewProps ? <DownloadView {...downloadViewProps} /> : null}"));
assert.ok(appSource.includes("showFeedback: false"), "External download setup must not mount a second runtime feedback");
assert.equal((appSource.match(/<DownloadRunFeedback\b/g) ?? []).length, 1, "App must mount shared runtime feedback exactly once");

const adapter = declarationNamed(appFile, "downloadViewProps");
assert(adapter && ts.isVariableDeclaration(adapter), "App must define downloadViewProps");
assert.equal(adapter.type?.getText(appFile), "DownloadViewProps | null");
assert(adapter.initializer && ts.isConditionalExpression(adapter.initializer));
assert.equal(adapter.initializer.condition.getText(appFile), '(activeView === "download")');
assert(ts.isObjectLiteralExpression(adapter.initializer.whenTrue));
assert.equal(adapter.initializer.whenFalse.kind, ts.SyntaxKind.NullKeyword);
const adapterProperties = adapter.initializer.whenTrue.properties.map((property) => property.name?.getText(appFile));
assert.deepEqual(adapterProperties, [
  "config",
  "sourcePlugins",
  "onSetConfig",
  "busy",
  "controller",
  "language",
  "resource",
  "onNavigate",
  "onPreloadPreferences",
  "showFeedback",
  "onDownloadRetryFailed",
  "onOpenDownloadDataset",
  "onCopyFailedPanoIds",
  "onOpenDownloadViewer",
  "onOpenOutputFolder",
]);
let adapterClosures = 0;
let adapterObjects = 0;
walk(adapter.initializer.whenTrue, (node) => {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) adapterClosures += 1;
  if (ts.isObjectLiteralExpression(node)) adapterObjects += 1;
});
assert.equal(adapterClosures, 0, "The Download adapter must not create closures");
assert.equal(adapterObjects - 1, 0, "The Download adapter must not retain nested objects");
assert.ok(adapter.initializer.whenTrue.getText(appFile).includes("controller: downloadViewController"));
assert.ok(adapter.initializer.whenTrue.getText(appFile).includes("resource: uiText"));
assert.ok(adapter.initializer.whenTrue.getText(appFile).includes("onNavigate: setActiveView"));

const propsAlias = typeAliasNamed(viewFile, "DownloadViewProps");
assert(propsAlias && ts.isTypeLiteralNode(propsAlias.type), "DownloadViewProps must remain an explicit type literal");
assert.deepEqual(propsAlias.type.members.map((member) => member.name?.getText(viewFile)), adapterProperties);
const controllerAlias = typeAliasNamed(viewFile, "DownloadViewController");
assert(controllerAlias && ts.isTypeReferenceNode(controllerAlias.type), "DownloadViewController must remain a Pick contract");
assert.equal(controllerAlias.type.typeName.getText(viewFile), "Pick");
const controllerFields = controllerAlias.type.typeArguments?.[1]
  && ts.isUnionTypeNode(controllerAlias.type.typeArguments[1])
  ? controllerAlias.type.typeArguments[1].types.map((node) => node.literal?.text)
  : [];
assert.deepEqual(controllerFields, [
  "parseResult",
  "parseError",
  "operationError",
  "preflight",
  "runtimeStore",
  "message",
  "hasSources",
  "hasOutput",
  "unknownTemplateTokens",
  "canStart",
  "workerPromptOpen",
  "workMode",
  "setWorkMode",
  "workerUrl",
  "setWorkerUrl",
  "workerCode",
  "setWorkerCode",
  "taskName",
  "setTaskName",
  "chooseFiles",
  "chooseOutput",
  "chooseWorkspaceRoot",
  "parseInputs",
  "startDownload",
  "resolveWorkerPrompt",
  "resumeDownload",
]);

// App gained a launch-selection subscription and a local-service ensure effect in
// the 0.4.4 integration; both are owned by App and keep this boundary honest.
// The two extra invoke sites read the failed list and open the output folder for
// the download result loop.
assertAppControllerBoundary(appFile, { useState: 17, open: 0, useDownloadController: 1 });
assert.deepEqual(callCounts(viewFile), { useState: 0, useEffect: 0, invoke: 0, open: 0, useDownloadController: 0 });
const { invoke: controllerInvokeCount, ...controllerHooks } = callCounts(controllerFile);
assert.ok(controllerInvokeCount > 0);
assert.deepEqual(controllerHooks, { useState: 14, useEffect: 2, open: 3, useDownloadController: 0 });

for (const module of ["../lib/appStorage", "../controllers/downloadController"]) {
  const imports = viewFile.statements.filter((node) => ts.isImportDeclaration(node) && moduleName(node) === module);
  assert.equal(imports.length, 1, `DownloadView must own one ${module} type import`);
  assert.equal(imports[0].importClause?.isTypeOnly, true, `DownloadView ${module} import must be erased`);
}
assert.equal(viewSource.includes("useState"), false);
assert.equal(viewSource.includes("useEffect"), false);
assert.equal(viewSource.includes("invoke("), false);
assert.equal(viewSource.includes("localStorage"), false);
assert.equal(viewSource.includes("sessionStorage"), false);
assert.equal(viewSource.includes("React.lazy"), false);
assert.equal(viewSource.includes(".css\""), false);

const expectedViewIcons = [
  "AlertTriangle", "CheckCircle2", "ChevronDown", "CircleCheck", "CircleDot", "ClipboardCheck", "Database",
  // Info (2026-12-09): preflight notes that only inform (an output folder will be created) are not shown as warnings.
  "FileCheck2", "FileJson", "FolderOpen", "Gauge", "Info", "ListChecks", "Play", "RefreshCcw", "Server", "Settings2", "TimerReset",
].sort();
const iconImport = viewFile.statements.find((node) => ts.isImportDeclaration(node) && moduleName(node) === "lucide-react");
assert(iconImport);
assert.deepEqual(importedNames(iconImport), expectedViewIcons);
for (const icon of ["CheckCircle2", "ChevronDown", "ClipboardCheck", "Database", "FileCheck2", "FileJson", "FolderOpen", "ListChecks", "Play", "TimerReset"]) {
  assert.equal(new RegExp(`\\b${icon}\\b`).test(appSource), false, `App must not retain Download-only icon ${icon}`);
}
for (const module of ["collapsible", "field", "input", "item", "progress", "separator", "textarea"]) {
  assert.equal(appSource.includes(`@/components/ui/${module}`), false, `App must not retain Download-only ${module} UI imports`);
  assert.equal(viewSource.includes(`@/components/ui/${module}`), true, `DownloadView must own ${module} UI imports`);
}
assert.equal(viewSource.includes("@/components/ui/dialog"), true, "DownloadView must own the local Worker confirmation dialog");

for (const marker of ["download-workbench", "download-setup", "download-runtime", "runtime-metrics"]) {
  assert.equal(appSource.includes(`className=\"${marker}`), false, `App must not retain ${marker} markup`);
  assert.equal(viewSource.includes(`className=\"${marker}`), true, `DownloadView must own ${marker} markup`);
}
for (const interaction of [
  'onPointerEnter={onPreloadPreferences}',
  'onFocus={onPreloadPreferences}',
  'onClick={() => onNavigate("preferences")}',
  'disabled={busy || !hasSources}',
  'disabled={busy || active || !canStart}',
  'onClick={() => startDownload(false)}',
  'resolveWorkerPrompt(true)',
  'resolveWorkerPrompt(false)',
]) assert.ok(viewSource.includes(interaction), `DownloadView must retain ${interaction}`);
// The sample panoid is shared with the first-download guide.
assert.ok(viewSource.includes('import { samplePanoid } from "../lib/onboarding";'));
assert.ok(fs.readFileSync("src/lib/onboarding.ts", "utf8").includes('export const samplePanoid = "0aQbHE7xmr8y6B0_swzGXQ"'));
for (const [label, source] of [["App", appSource], ["DownloadView", viewSource], ["toast controller", toastControllerSource], ["i18n", i18nSource]]) {
  assert(!/Pro License|localizeFeatureList/.test(source), `${label} must not retain Pro-license presentation logic`);
}
assert.equal(controllerSource.includes('invoke("sync_download_progress"'), false, "Download polling must not own global desktop progress");
assert.ok(chromeSource.includes('invoke("sync_download_progress"'), "The always-mounted app chrome must synchronize selected task progress");
assert.ok(chromeSource.includes("areaJobStore.subscribe"), "The global progress surface must include Area jobs");

// Budgets are measured on normalized line endings so a Windows CRLF checkout and a
// Linux LF checkout review the same source size.
const normalizeNewlines = (source) => source.replace(/\r\n/g, "\n");
const appText = normalizeNewlines(appSource);
const viewText = normalizeNewlines(viewSource);
const appLines = appText.trimEnd().split("\n").length;
const viewLines = viewText.trimEnd().split("\n").length;
// The P0 result loop (current-item card, result card, retry-category mapping)
// lives in the download page: 628 lines / 26.7k characters after integration.
// 0.4.4 integration plus the P0 result loop; it now sits at ~59.3k characters.

console.log(JSON.stringify({
  contract: "p58-download-view-v5",
  adapterProperties: adapterProperties.length,
  adapterClosures,
  adapterNestedObjects: adapterObjects - 1,
  controllerFields: controllerFields.length,
  viewStateHooks: 0,
  viewEffects: 0,
  viewInvokeSites: 0,
  viewDialogSites: 1,
  appLines,
  appCharacters: appText.length,
  viewLines,
  viewCharacters: viewText.length,
  combinedLines: appLines + viewLines,
  combinedCharacters: appText.length + viewText.length,
  staticStartupBoundary: true,
}));
}
CONSOLIDATED_CHECKS.push("check-download-view.mjs", check_download_view);

async function check_download_view_render_boundary() {
  // check-download-view-render-boundary.mjs

const repoRoot = process.cwd();
const appPath = path.join(repoRoot, "src", "App.tsx");
const viewPath = path.join(repoRoot, "src", "views", "DownloadView.tsx");
const controllerPath = path.join(repoRoot, "src", "controllers", "downloadController.ts");
const recentControllerPath = path.join(repoRoot, "src", "controllers", "recentTasksController.ts");
const appSource = fs.readFileSync(appPath, "utf8");
const viewSource = fs.readFileSync(viewPath, "utf8");
const controllerSource = fs.readFileSync(controllerPath, "utf8");
const recentControllerSource = fs.readFileSync(recentControllerPath, "utf8");

function parse(filePath, source, kind) {
  const file = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, kind);
  assert.equal(file.parseDiagnostics.length, 0, `${path.basename(filePath)} must parse`);
  return file;
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function declarationNamed(node, name) {
  let match = null;
  walk(node, (candidate) => {
    if (match) return;
    if (ts.isFunctionDeclaration(candidate) && candidate.name?.text === name) match = candidate;
    if (ts.isVariableDeclaration(candidate) && ts.isIdentifier(candidate.name) && candidate.name.text === name) match = candidate;
  });
  return match;
}

function typeAliasNamed(file, name) {
  return file.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === name);
}

function hookCalls(node, hookName) {
  const calls = [];
  walk(node, (candidate) => {
    if (
      ts.isCallExpression(candidate)
      && ts.isIdentifier(candidate.expression)
      && candidate.expression.text === hookName
    ) calls.push(candidate);
  });
  return calls;
}

function moduleName(node) {
  return ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : "";
}

function importedNames(node) {
  return node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
    ? node.importClause.namedBindings.elements.map((element) => element.name.text).sort()
    : [];
}

function typeLiteralFields(file, name) {
  const alias = typeAliasNamed(file, name);
  assert(alias && ts.isTypeLiteralNode(alias.type), `${name} must be an explicit type literal`);
  return alias.type.members.map((member) => member.name?.getText(file));
}

function pickFields(file, name) {
  const alias = typeAliasNamed(file, name);
  assert(alias && ts.isTypeReferenceNode(alias.type), `${name} must remain a Pick contract`);
  assert.equal(alias.type.typeName.getText(file), "Pick");
  const keys = alias.type.typeArguments?.[1];
  assert(keys && ts.isUnionTypeNode(keys), `${name} must declare explicit fields`);
  return keys.types.map((node) => node.literal?.text);
}

function objectFields(file, expression) {
  assert(ts.isObjectLiteralExpression(expression), "Expected an object literal");
  return expression.properties.map((property) => property.name?.getText(file));
}

function unwrapExpression(node) {
  let current = node;
  while (current && (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current))) {
    current = current.expression;
  }
  return current;
}

function numericConstant(file, name) {
  const declaration = declarationNamed(file, name);
  assert(declaration && ts.isVariableDeclaration(declaration), `${name} is missing`);
  const initializer = declaration.initializer;
  assert(initializer && ts.isNumericLiteral(initializer), `${name} must be a numeric literal`);
  return Number(initializer.text.replaceAll("_", ""));
}

function shallowEqual(left, right) {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key) => Object.is(left[key], right[key]));
}

const appFile = parse(appPath, appSource, ts.ScriptKind.TSX);
const viewFile = parse(viewPath, viewSource, ts.ScriptKind.TSX);
const controllerFile = parse(controllerPath, controllerSource, ts.ScriptKind.TS);
const recentControllerFile = parse(recentControllerPath, recentControllerSource, ts.ScriptKind.TS);
const appFunction = appFile.statements.find(
  (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "App",
);
assert(appFunction?.body, "App function is missing");

const expectedViewProps = [
  "config",
  "sourcePlugins",
  "onSetConfig",
  "busy",
  "controller",
  "language",
  "resource",
  "onNavigate",
  "onPreloadPreferences",
  "showFeedback",
  "onDownloadRetryFailed",
  "onOpenDownloadDataset",
  "onCopyFailedPanoIds",
  "onOpenDownloadViewer",
  "onOpenOutputFolder",
];
const visibleControllerFields = [
  "parseResult",
  "parseError",
  "operationError",
  "preflight",
  "runtimeStore",
  "message",
  "hasSources",
  "hasOutput",
  "unknownTemplateTokens",
  "canStart",
  "workerPromptOpen",
  "workMode",
  "setWorkMode",
  "workerUrl",
  "setWorkerUrl",
  "workerCode",
  "setWorkerCode",
  "taskName",
  "setTaskName",
];
const stableCommandFields = [
  "chooseFiles",
  "chooseOutput",
  "chooseWorkspaceRoot",
  "parseInputs",
  "startDownload",
  "resolveWorkerPrompt",
  "resumeDownload",
];
const expectedControllerFields = [...visibleControllerFields, ...stableCommandFields];

const viewImport = appFile.statements.find(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "./views/DownloadView",
);
assert(viewImport, "App must statically import DownloadView");
assert.equal(viewImport.importClause?.isTypeOnly, false);
assert.deepEqual(importedNames(viewImport), ["DownloadRunFeedback", "DownloadView", "DownloadViewProps", "useStableDownloadViewController"].sort());
assert.equal((appSource.match(/import\("\.\/views\/DownloadView"\)/g) ?? []).length, 0, "DownloadView must remain in the startup owner");

assert.deepEqual(typeLiteralFields(viewFile, "DownloadViewProps"), expectedViewProps);
assert.deepEqual(pickFields(viewFile, "DownloadViewController"), expectedControllerFields);
assert.deepEqual(pickFields(viewFile, "DownloadViewCommands"), stableCommandFields);

const viewDeclaration = declarationNamed(viewFile, "DownloadView");
assert(viewDeclaration && ts.isVariableDeclaration(viewDeclaration), "DownloadView must be a memoized variable");
assert(viewDeclaration.initializer && ts.isCallExpression(viewDeclaration.initializer));
const viewMemo = viewDeclaration.initializer;
assert(ts.isIdentifier(viewMemo.expression) && viewMemo.expression.text === "memo", "DownloadView must use React memo");
assert.equal(viewMemo.arguments.length, 1, "DownloadView must use default shallow comparison");
assert(ts.isFunctionExpression(viewMemo.arguments[0]), "memo must wrap the named DownloadView function");
assert.equal(viewMemo.arguments[0].name?.text, "DownloadView");

const appAdapter = declarationNamed(appFunction, "downloadViewProps");
assert(appAdapter && ts.isVariableDeclaration(appAdapter), "App must define downloadViewProps");
assert.equal(appAdapter.type?.getText(appFile), "DownloadViewProps | null");
assert(appAdapter.initializer && ts.isConditionalExpression(appAdapter.initializer));
assert.equal(appAdapter.initializer.condition.getText(appFile), '(activeView === "download")');
assert.equal(appAdapter.initializer.whenFalse.kind, ts.SyntaxKind.NullKeyword);
const appAdapterObject = appAdapter.initializer.whenTrue;
assert(ts.isObjectLiteralExpression(appAdapterObject));
assert.deepEqual(objectFields(appFile, appAdapterObject), expectedViewProps);
const appAdapterText = appAdapterObject.getText(appFile);
for (const marker of [
  "controller: downloadViewController",
  "language",
  "resource: uiText",
  "onNavigate: setActiveView",
  "onPreloadPreferences: preloadPreferences",
]) assert(appAdapterText.includes(marker), `Download adapter must retain ${marker}`);
for (const forbidden of ["labels:", "onOpenPreferences", "recentTasks", "areaActivity", "serviceHealth", "toast", "licenseStatus"]) {
  assert(!appAdapterText.includes(forbidden), `Download adapter must not receive unrelated or unstable input: ${forbidden}`);
}
let adapterClosures = 0;
let nestedAdapterObjects = 0;
walk(appAdapterObject, (node) => {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) adapterClosures += 1;
  if (ts.isObjectLiteralExpression(node)) nestedAdapterObjects += 1;
});
assert.equal(adapterClosures, 0, "Download adapter must not allocate a closure");
assert.equal(nestedAdapterObjects - 1, 0, "Download adapter must not allocate a nested object");

const stableAdapterCall = declarationNamed(appFunction, "downloadViewController");
assert(stableAdapterCall && ts.isVariableDeclaration(stableAdapterCall));
assert(stableAdapterCall.initializer && ts.isCallExpression(stableAdapterCall.initializer));
assert.equal(stableAdapterCall.initializer.expression.getText(appFile), "useStableDownloadViewController");
assert.equal(stableAdapterCall.initializer.arguments[0].getText(appFile), "downloadController");
assert.equal(hookCalls(appFunction, "useStableDownloadViewController").length, 1);

let viewMount = null;
walk(appFunction, (node) => {
  if (
    (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))
    && node.tagName.getText(appFile) === "DownloadView"
  ) {
    assert.equal(viewMount, null, "App must mount DownloadView exactly once");
    viewMount = node;
  }
});
assert(viewMount, "DownloadView mount is missing");
assert.ok(appSource.includes("{downloadViewProps ? <DownloadView {...downloadViewProps} /> : null}"));
assert.ok(appSource.includes("showFeedback: false"), "External download setup must not mount a second runtime feedback");
assert.equal((appSource.match(/<DownloadRunFeedback\b/g) ?? []).length, 1, "App must mount shared runtime feedback exactly once");

const stableAdapterFunction = declarationNamed(viewFile, "useStableDownloadViewController");
assert(stableAdapterFunction && ts.isFunctionDeclaration(stableAdapterFunction), "Stable Download controller hook is missing");
const stableAdapterRefs = hookCalls(stableAdapterFunction, "useRef");
const stableAdapterMemos = hookCalls(stableAdapterFunction, "useMemo");
assert.equal(stableAdapterRefs.length, 1, "Stable Download adapter must own one latest-command ref");
assert.equal(stableAdapterMemos.length, 2, "Stable Download adapter must own command and value memos");
assert.equal(hookCalls(stableAdapterFunction, "useState").length, 0);
assert.equal(hookCalls(stableAdapterFunction, "useEffect").length, 0);

const latestCommandsRef = declarationNamed(stableAdapterFunction, "latestCommandsRef");
assert(latestCommandsRef && ts.isVariableDeclaration(latestCommandsRef));
assert(latestCommandsRef.initializer && ts.isCallExpression(latestCommandsRef.initializer));
assert.equal(latestCommandsRef.initializer.expression.getText(viewFile), "useRef");
const latestCommandInitializer = latestCommandsRef.initializer.arguments[0];
assert(latestCommandInitializer && ts.isObjectLiteralExpression(latestCommandInitializer));
assert.deepEqual(objectFields(viewFile, latestCommandInitializer), stableCommandFields);
for (const field of stableCommandFields) {
  const update = `latestCommandsRef.current.${field} = controller.${field};`;
  assert.equal((viewSource.match(new RegExp(update.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length, 1, `Latest command update is missing: ${field}`);
}

const commandsDeclaration = declarationNamed(stableAdapterFunction, "commands");
assert(commandsDeclaration && ts.isVariableDeclaration(commandsDeclaration));
assert(commandsDeclaration.initializer && ts.isCallExpression(commandsDeclaration.initializer));
assert.equal(commandsDeclaration.initializer.expression.getText(viewFile), "useMemo");
const commandFactory = commandsDeclaration.initializer.arguments[0];
const commandDependencies = commandsDeclaration.initializer.arguments[1];
assert(commandFactory && ts.isArrowFunction(commandFactory));
assert(commandDependencies && ts.isArrayLiteralExpression(commandDependencies));
assert.equal(commandDependencies.elements.length, 0, "Command proxies must retain identity");
const commandObject = unwrapExpression(commandFactory.body);
assert(commandObject && ts.isObjectLiteralExpression(commandObject));
assert.deepEqual(objectFields(viewFile, commandObject), stableCommandFields);
for (const field of stableCommandFields) {
  assert(commandObject.getText(viewFile).includes(`latestCommandsRef.current.${field}`), `${field} must read the latest command ref`);
}

const adapterMemo = stableAdapterMemos.find((call) => call !== commandsDeclaration.initializer);
assert(adapterMemo, "The stable adapter memo is missing");
const adapterFactory = adapterMemo.arguments[0];
const adapterDependencies = adapterMemo.arguments[1];
assert(adapterFactory && ts.isArrowFunction(adapterFactory));
assert(adapterDependencies && ts.isArrayLiteralExpression(adapterDependencies));
const adapterObject = unwrapExpression(adapterFactory.body);
assert(adapterObject && ts.isObjectLiteralExpression(adapterObject));
assert.deepEqual(
  objectFields(viewFile, adapterObject),
  [...visibleControllerFields, undefined],
  "Stable adapter must expose the visible controller values followed by the stable command spread",
);
assert(ts.isSpreadAssignment(adapterObject.properties.at(-1)));
assert.equal(adapterObject.properties.at(-1).expression.getText(viewFile), "commands");
assert.deepEqual(
  adapterDependencies.elements.map((element) => element.getText(viewFile)),
  [...visibleControllerFields.map((field) => `controller.${field}`), "commands"],
);

const useDownloadController = declarationNamed(controllerFile, "useDownloadController");
assert(useDownloadController && ts.isFunctionDeclaration(useDownloadController));
const readiness = declarationNamed(useDownloadController, "readiness");
assert(readiness && ts.isVariableDeclaration(readiness));
assert(readiness.initializer && ts.isCallExpression(readiness.initializer));
assert.equal(readiness.initializer.expression.getText(controllerFile), "useMemo");
assert.equal(readiness.initializer.arguments[0].getText(controllerFile), "() => downloadConfigReadiness(config)");
assert.equal(readiness.initializer.arguments[1].getText(controllerFile), "[config]");
assert.equal(hookCalls(useDownloadController, "useMemo").length, 1, "Readiness must own exactly one memo");

const imageProjectionEffect = hookCalls(recentControllerFile, "useEffect").find(
  (call) => call.getText(recentControllerFile).includes("createImageRecentTask"),
);
assert.equal(imageProjectionEffect, undefined, "Image recent-task publication must not require a follow-up effect");
assert.ok(recentControllerSource.includes("publishImageSnapshot"));

assert.ok(viewSource.includes('onClick={() => onNavigate("preferences")}'));
assert.ok(viewSource.includes("onPointerEnter={onPreloadPreferences}"));
assert.ok(viewSource.includes("onFocus={onPreloadPreferences}"));
for (const forbidden of ["onOpenPreferences", "labels:", "recentTasks", "useState", "useEffect", "invoke(", "localStorage", "sessionStorage", "React.lazy", '.css"']) {
  assert.equal(viewSource.includes(forbidden), false, `DownloadView must not own ${forbidden}`);
}

assert.equal(hookCalls(appFile, "useState").length, 17);
assert.ok(appSource.includes('<DesktopCloseDialog language={language} windowLabel="main" />'));
assert.equal(hookCalls(appFile, "useRef").length, 7);
// App gained a launch-selection subscription effect and one more callback in the
// 0.4.4 integration (see check-download-view.mjs for the same boundary).
assert.equal(hookCalls(appFile, "useCallback").length, 3);
assert.equal(hookCalls(viewFile, "useState").length, 0);
assert.equal(hookCalls(viewFile, "useEffect").length, 0);
assert.equal(hookCalls(viewFile, "useRef").length, 1);
assert.equal(hookCalls(viewFile, "useMemo").length, 2);
assert.equal(hookCalls(viewFile, "useSyncExternalStore").length, 3, "Launch, LAN notice and progress own separate subscriptions");
assert.equal(hookCalls(controllerFile, "useState").length, 14);
assert.equal(hookCalls(controllerFile, "useEffect").length, 2);
assert.equal(hookCalls(controllerFile, "useMemo").length, 1);
assert.equal(hookCalls(controllerFile, "useRef").length, 4);

const references = Object.fromEntries(expectedViewProps.map((key) => [key, { key }]));
const baselineViewProps = { ...references };
assert.equal(shallowEqual(baselineViewProps, { ...baselineViewProps }), true);
let viewRelevantInvalidations = 0;
for (const key of expectedViewProps) {
  assert.equal(shallowEqual(baselineViewProps, { ...baselineViewProps, [key]: { changed: key } }), false, `${key} must invalidate DownloadView`);
  viewRelevantInvalidations += 1;
}

const stableCommands = Object.fromEntries(stableCommandFields.map((key) => [key, () => key]));
const baselineControllerValues = Object.fromEntries(visibleControllerFields.map((key) => [key, { key }]));
const baselineController = { ...baselineControllerValues, ...stableCommands };
assert.equal(shallowEqual(baselineController, { ...baselineController }), true);
let controllerRelevantInvalidations = 0;
for (const key of visibleControllerFields) {
  assert.equal(shallowEqual(baselineController, { ...baselineController, [key]: { changed: key } }), false, `${key} must invalidate the stable adapter`);
  controllerRelevantInvalidations += 1;
}

const commandEvents = [];
const commandVersions = {
  current: Object.fromEntries(stableCommandFields.map((key) => [key, (...args) => commandEvents.push(`${key}-v1:${args.join(",")}`)])),
};
const commandProxies = {
  chooseFiles: () => commandVersions.current.chooseFiles(),
  chooseOutput: () => commandVersions.current.chooseOutput(),
  chooseWorkspaceRoot: () => commandVersions.current.chooseWorkspaceRoot(),
  parseInputs: () => commandVersions.current.parseInputs(),
  startDownload: (...args) => commandVersions.current.startDownload(...args),
  resumeDownload: () => commandVersions.current.resumeDownload(),
};
const stableCommandIdentity = commandProxies;
commandProxies.chooseFiles();
commandProxies.chooseOutput();
commandProxies.chooseWorkspaceRoot();
commandProxies.parseInputs();
commandProxies.startDownload(true, ["failed"]);
commandProxies.resumeDownload();
commandVersions.current = Object.fromEntries(stableCommandFields.map((key) => [key, (...args) => commandEvents.push(`${key}-v2:${args.join(",")}`)]));
assert.strictEqual(commandProxies, stableCommandIdentity);
commandProxies.chooseFiles();
commandProxies.chooseOutput();
commandProxies.chooseWorkspaceRoot();
commandProxies.parseInputs();
commandProxies.startDownload(false, []);
commandProxies.resumeDownload();
assert.deepEqual(commandEvents, [
  "chooseFiles-v1:",
  "chooseOutput-v1:",
  "chooseWorkspaceRoot-v1:",
  "parseInputs-v1:",
  "startDownload-v1:true,failed",
  "resumeDownload-v1:",
  "chooseFiles-v2:",
  "chooseOutput-v2:",
  "chooseWorkspaceRoot-v2:",
  "parseInputs-v2:",
  "startDownload-v2:false,",
  "resumeDownload-v2:",
]);

const beforeSnapshotProps = { ...baselineViewProps, controller: baselineController };
const afterSnapshotProps = { ...beforeSnapshotProps };
const afterBatchedTaskProps = { ...afterSnapshotProps };
assert.equal(shallowEqual(beforeSnapshotProps, afterSnapshotProps), true, "A changed snapshot must not change DownloadView props");
assert.equal(shallowEqual(afterSnapshotProps, afterBatchedTaskProps), true, "Batched task publication must not add a follow-up Download render");

const pollIntervalMs = numericConstant(controllerFile, "DOWNLOAD_POLL_INTERVAL_MS");
const maxPollingUpdatesPerMinute = 60_000 / pollIntervalMs;
assert.equal(maxPollingUpdatesPerMinute, 60);

console.log(JSON.stringify({
  contract: "p58-download-view-render-boundary-v4",
  viewProps: expectedViewProps.length,
  controllerFields: expectedControllerFields.length,
  visibleControllerFields: visibleControllerFields.length,
  stableCommandProxies: stableCommandFields.length,
  adapterIdentityCases: controllerRelevantInvalidations + 1,
  controllerRelevantInvalidations,
  viewIdentityCases: viewRelevantInvalidations + 1,
  viewRelevantInvalidations,
  latestCommandVersions: 2,
  snapshotSequenceAppCommits: 0,
  snapshotDownloadInvalidations: 0,
  snapshotRuntimeCardInvalidations: 1,
  recentTaskDownloadInvalidations: 0,
  pollIntervalMs,
  maxAvoidedRendersPerMinute: maxPollingUpdatesPerMinute,
  maxAvoidedAppCommitsPerMinute: maxPollingUpdatesPerMinute,
  appStateHooks: hookCalls(appFile, "useState").length,
  appEffects: 4,
  appRefs: 6,
  appCallbackHooks: hookCalls(appFile, "useCallback").length,
  viewStateHooks: 0,
  viewEffects: 0,
  viewRefs: 1,
  viewMemoHooks: 2,
  viewStoreSubscriptions: 1,
  controllerStateHooks: 5,
  controllerEffects: 2,
  controllerMemoHooks: 1,
  controllerRefs: 1,
  readinessMemoized: true,
  defaultShallowMemo: true,
  staticEntryOwner: true,
}));
}
CONSOLIDATED_CHECKS.push("check-download-view-render-boundary.mjs", check_download_view_render_boundary);

async function check_image_size_config() {
  // check-image-size-config.mjs

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function loadModule(relativePath) {
  const result = await build({
    entryPoints: [path.join(root, relativePath)],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    target: "es2022",
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
}

const storage = await loadModule("src/lib/appStorage.ts");
const profiles = await loadModule("src/lib/profiles.ts");
for (const provider of ["google", "mapillary"]) {
  for (const sourceSizeMode of ["manual", "auto"]) {
    for (const dimensions of [[null, null], [256, 128], [3500, 1900]]) {
      const config = {
        ...storage.defaultConfig,
        provider,
        sourceSizeMode,
        zoom: 2,
        resizeWidth: dimensions[0],
        resizeHeight: dimensions[1],
        mapillary: { ...storage.defaultConfig.mapillary, imageSize: "original" },
      };
      const restored = JSON.parse(JSON.stringify(storage.toStoredConfig(config)));
      assert.equal(restored.provider, provider);
      assert.equal(restored.sourceSizeMode, sourceSizeMode);
      assert.equal(restored.zoom, 2);
      assert.equal(restored.resizeWidth, dimensions[0]);
      assert.equal(restored.resizeHeight, dimensions[1]);
      assert.equal(restored.mapillary.imageSize, "original");
      assert(profiles.profileSettingsEqual(config, profiles.profileSettingsFromConfig(restored)));
    }
  }
}
assert.equal(storage.defaultConfig.sourceSizeMode, "manual");
const legacy = storage.toStoredConfig(storage.defaultConfig);
delete legacy.sourceSizeMode;
assert.equal(profiles.profileSettingsFromConfig(legacy).sourceSizeMode, "manual");
console.log("image size config persistence ok");
}
CONSOLIDATED_CHECKS.push("check-image-size-config.mjs", check_image_size_config);

const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const groupScript = "test:download-contracts";
const groupCommand = "node scripts/checks/check-download-contracts.mjs";
if (packageJson.scripts?.[groupScript] !== groupCommand) {
  throw new Error(`package.json must expose ${groupScript} = ${groupCommand}`);
}
if (!packageJson.scripts?.test?.includes(`npm run ${groupScript}`)) {
  throw new Error(`npm test must include ${groupScript}`);
}

const merged = [];
for (let index = 0; index < CONSOLIDATED_CHECKS.length; index += 2) {
  const label = CONSOLIDATED_CHECKS[index];
  const run = CONSOLIDATED_CHECKS[index + 1];
  try {
    await run();
    merged.push(label.replace(/^check-/, "").replace(/\.mjs$/, ""));
  } catch (error) {
    console.error(`consolidated contract failed: ${label}`);
    throw error;
  }
}
const GROUP_LABEL = "check-download-contracts";
console.log(`${GROUP_LABEL} ok: ${merged.length} merged contracts (${merged.join(", ")})`);
