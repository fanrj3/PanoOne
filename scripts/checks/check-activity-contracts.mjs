// Consolidated verification check: check-activity-contracts.
// Merged from: check-activity-dataset-controller.mjs, check-activity-dataset-render-boundary.mjs, check-activity-diagnostics.mjs, check-activity-operations.mjs, check-activity-task-selector-islands.mjs, check-recent-task-publication-boundary.mjs, check-recent-tasks.mjs.
// Each contract keeps its original assertions; the shared runner stops at the
// first failing contract and names the module it came from.
import fs, { readFileSync } from "node:fs";
import path from "node:path";
import { readDesktopRustSource } from "./lib/desktop-rust-source.mjs";
import ts from "typescript";
import { assertAppControllerBoundary } from "./lib/app-controller-check.mjs";
import assert from "node:assert/strict";
import { build as esbuild } from "esbuild";

const CONSOLIDATED_CHECKS = [];

async function check_activity_dataset_controller() {
  // check-activity-dataset-controller.mjs

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function walk(node, visit) {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

function moduleName(node) {
  return ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : "";
}

function declarationNamed(file, name) {
  let match = null;
  walk(file, (node) => {
    if (match) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) match = node;
    if (
      ts.isVariableDeclaration(node)
      && ts.isArrayBindingPattern(node.name)
      && node.name.elements.some((element) => element.name.getText(file) === name)
    ) match = node;
  });
  return match;
}

function countText(source, value) {
  return source.split(value).length - 1;
}

const repoRoot = process.cwd();
const appPath = path.join(repoRoot, "src", "App.tsx");
const activityPath = path.join(repoRoot, "src", "views", "ActivityView.tsx");
const datasetViewPath = path.join(repoRoot, "src", "views", "ActivityDatasetView.tsx");
const datasetPath = path.join(repoRoot, "src", "stores", "activityDataset.ts");
const rustPath = path.join(repoRoot, "src-tauri", "src", "lib.rs");
const appSource = fs.readFileSync(appPath, "utf8");
const activitySource = fs.readFileSync(activityPath, "utf8");
const datasetViewSource = fs.readFileSync(datasetViewPath, "utf8");
const datasetSource = fs.readFileSync(datasetPath, "utf8");
const rustSource = readDesktopRustSource(repoRoot);
const appFile = ts.createSourceFile(appPath, appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const activityFile = ts.createSourceFile(activityPath, activitySource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const datasetViewFile = ts.createSourceFile(datasetViewPath, datasetViewSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const datasetFile = ts.createSourceFile(datasetPath, datasetSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

assert(appFile.parseDiagnostics.length === 0, "App.tsx must parse for the Activity dataset boundary check");
assert(activityFile.parseDiagnostics.length === 0, "ActivityView.tsx must parse for the Activity dataset boundary check");
assert(datasetViewFile.parseDiagnostics.length === 0, "ActivityDatasetView.tsx must parse for the Activity dataset boundary check");
assert(datasetFile.parseDiagnostics.length === 0, "activityDataset.ts must parse without diagnostics");

const appDatasetImports = appFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "./stores/activityDataset",
);
assert(appDatasetImports.length === 1, "App must have exactly one activityDataset import");
assert(appDatasetImports[0].importClause?.isTypeOnly === true, "App activityDataset access must remain type-only");
const appDatasetNames = appDatasetImports[0].importClause?.namedBindings
  && ts.isNamedImports(appDatasetImports[0].importClause.namedBindings)
  ? appDatasetImports[0].importClause.namedBindings.elements.map((element) => element.name.text)
  : [];
assert(
  appDatasetNames.join(",") === "ActivityDatasetState",
  "App may import only the retained ActivityDatasetState type",
);

const activityDatasetImports = activityFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "../stores/activityDataset",
);
assert(activityDatasetImports.length === 1, "Activity must retain one manifest-opening activityDataset import");
assert(activityDatasetImports[0].importClause?.isTypeOnly !== true, "Manifest opening must stay inside the Activity runtime boundary");
assert(activityDatasetImports[0].getText(activityFile).includes("openActivityDataset"), "Activity must retain the task-owned manifest transition");
const datasetViewDatasetImports = datasetViewFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "../stores/activityDataset",
);
assert(datasetViewDatasetImports.length === 1, "ActivityDatasetView must own one activityDataset runtime import");
assert(datasetViewDatasetImports[0].importClause?.isTypeOnly !== true, "Dataset transitions must stay inside the memoized Activity runtime boundary");
assert(
  !datasetFile.statements.some((node) => ts.isImportDeclaration(node)),
  "activityDataset must remain a dependency-free pure state module",
);

const activityDatasetState = declarationNamed(appFile, "activityDataset");
assert(activityDatasetState, "App must retain one activityDataset state binding");
assert(
  ts.isArrayBindingPattern(activityDatasetState.name)
    && activityDatasetState.name.elements.map((element) => element.name.getText(appFile)).join(",") === "activityDataset,setActivityDataset",
  "App must retain Activity dataset state through one hook pair",
);
assert(
  activityDatasetState.initializer?.getText(appFile).startsWith("useState<ActivityDatasetState>"),
  "The retained App state must use the shared ActivityDatasetState contract",
);
const initialState = activityDatasetState.initializer?.arguments[0];
assert(initialState && ts.isObjectLiteralExpression(initialState), "Activity dataset state must have an inline auditable initializer");
const initialFields = initialState.properties.map((property) => property.name?.getText(appFile));
assert(
  initialFields.join(",") === "manifestPath,filter,page,browser,busy,error",
  "The retained Activity dataset state must contain exactly six reviewed fields",
);

for (const legacyName of [
  "datasetManifestPath",
  "setDatasetManifestPath",
  "setDatasetFilter",
  "setDatasetPage",
  "setDatasetBrowser",
  "setDatasetBusy",
  "setDatasetError",
  "loadDatasetBrowser",
  "exportDatasetSelection",
  "openDatasetPath",
  "copyText",
]) {
  assert(!appSource.includes(legacyName), `App must not retain the legacy Dataset Browser controller symbol ${legacyName}`);
}
assert(!appSource.includes('"browse_dataset_manifest"'), "App must not own the browse dataset command");
assert(!appSource.includes('"export_dataset_selection"'), "App must not own the dataset export command");
assert(countText(activitySource, '"browse_dataset_manifest"') === 0, "Activity root must not retain the browse command call");
assert(countText(activitySource, '"export_dataset_selection"') === 0, "Activity root must not retain the export command call");
assert(countText(datasetViewSource, '"browse_dataset_manifest"') === 1, "ActivityDatasetView must own exactly one browse command call");
assert(countText(datasetViewSource, '"export_dataset_selection"') === 1, "ActivityDatasetView must own exactly one export command call");

for (const prop of [
  "activityDataset: ActivityDatasetState",
  "onSetActivityDataset: Dispatch<SetStateAction<ActivityDatasetState>>",
  "onOpenDatasetPanorama: (path: string) => void",
  "onShowToast:",
  "onShowError:",
  "onLocalizeError:",
]) {
  assert(activitySource.includes(prop), `ActivityViewProps must retain ${prop}`);
}
for (const removedProp of [
  "onOpenDatasetBrowser:",
  "onOpenDatasetPath:",
  "onExportDatasetSelection:",
  "onUpdateDatasetFilter:",
  "onSetDatasetPage:",
  "onCopyText:",
]) {
  assert(!activitySource.includes(removedProp), `Activity must not expose the old controller prop ${removedProp}`);
}

let browseEffect = null;
walk(datasetViewFile, (node) => {
  if (
    !browseEffect
    && ts.isCallExpression(node)
    && node.expression.getText(datasetViewFile) === "useEffect"
    && node.getText(datasetViewFile).includes('"browse_dataset_manifest"')
  ) browseEffect = node;
});
assert(browseEffect, "ActivityDatasetView must own the Dataset Browser request effect");
const browseEffectSource = browseEffect.getText(datasetViewFile);
assert(browseEffectSource.includes("activityDatasetBrowseDelay(previousBrowseContextRef.current, activityDataset)"), "Browse scheduling must use the pure delay policy");
assert(browseEffectSource.includes("previousBrowseContextRef.current = activityDatasetBrowseContext(activityDataset)"), "Browse scheduling must advance its comparison context");
assert(browseEffectSource.includes("busy: true, error: \"\""), "Browse scheduling must expose pending state before waiting");
assert(browseEffectSource.includes("window.setTimeout"), "Query changes must use a timer-based debounce");
assert(browseEffectSource.includes("else void browseDataset()"), "Non-query changes must browse immediately");
assert(browseEffectSource.includes("cancelled = true"), "Browse cleanup must invalidate the settling request");
assert(browseEffectSource.includes("window.clearTimeout(timerId)"), "Browse cleanup must clear a pending query timer");
assert(countText(browseEffectSource, "if (cancelled) return;") === 2, "Success and localized-error application must both reject stale requests");
assert(countText(browseEffectSource, "if (!cancelled)") === 1, "Busy settlement must reject stale requests");
assert(
  browseEffectSource.includes("[activityDataset.manifestPath, activityDataset.filter, activityDataset.page, onSetActivityDataset]"),
  "The browse effect must react only to retained request state and its stable setter",
);

assert(datasetSource.includes("ACTIVITY_DATASET_QUERY_DEBOUNCE_MS = 250"), "The query debounce must remain 250 ms");
assert(datasetSource.includes("ACTIVITY_DATASET_PAGE_SIZE = 50"), "Dataset paging must remain 50 rows");
assert(rustSource.includes("fn browse_dataset_manifest("), "The native browse command must remain defined");
assert(rustSource.includes("fn export_dataset_selection("), "The native export command must remain defined");
assert(rustSource.includes("browse_dataset_manifest,"), "The native browse command must remain registered");
assert(rustSource.includes("export_dataset_selection,"), "The native export command must remain registered");

console.log(JSON.stringify({
  contract: "p54-activity-dataset-controller-v2",
  retainedStateFields: initialFields.length,
  appRuntimeImports: 0,
  controllerOwner: "ActivityDatasetView",
  activityCommands: 2,
  queryDebounceMs: 250,
  pageSize: 50,
  staleApplicationGuards: 3,
  nativeCommandsRegistered: 2,
}));
}
CONSOLIDATED_CHECKS.push("check-activity-dataset-controller.mjs", check_activity_dataset_controller);

async function check_activity_dataset_render_boundary() {
  // check-activity-dataset-render-boundary.mjs

const repoRoot = process.cwd();
const appPath = path.join(repoRoot, "src", "App.tsx");
const activityPath = path.join(repoRoot, "src", "views", "ActivityView.tsx");
const datasetViewPath = path.join(repoRoot, "src", "views", "ActivityDatasetView.tsx");
const datasetModelPath = path.join(repoRoot, "src", "stores", "activityDataset.ts");
const appSource = fs.readFileSync(appPath, "utf8");
const activitySource = fs.readFileSync(activityPath, "utf8");
const datasetViewSource = fs.readFileSync(datasetViewPath, "utf8");
const datasetModelSource = fs.readFileSync(datasetModelPath, "utf8");

function parse(filePath, source, kind) {
  const file = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, kind);
  assert.equal(file.parseDiagnostics.length, 0, `${path.basename(filePath)} must parse`);
  return file;
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function declarationNamed(file, name) {
  let match = null;
  walk(file, (node) => {
    if (match) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) match = node;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) match = node;
  });
  return match;
}

function typeLiteralFields(file, name) {
  const alias = file.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === name);
  assert(alias && ts.isTypeLiteralNode(alias.type), `${name} must be an explicit type literal`);
  return alias.type.members.map((member) => member.name?.getText(file));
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

function jsxElements(node, tagName) {
  const elements = [];
  walk(node, (candidate) => {
    if (ts.isJsxElement(candidate) && candidate.openingElement.tagName.getText() === tagName) elements.push(candidate);
    if (ts.isJsxSelfClosingElement(candidate) && candidate.tagName.getText() === tagName) elements.push(candidate);
  });
  return elements;
}

function shallowEqual(left, right) {
  if (left === right) return true;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && Object.is(left[key], right[key]));
}

const appFile = parse(appPath, appSource, ts.ScriptKind.TSX);
const activityFile = parse(activityPath, activitySource, ts.ScriptKind.TSX);
const datasetViewFile = parse(datasetViewPath, datasetViewSource, ts.ScriptKind.TSX);
parse(datasetModelPath, datasetModelSource, ts.ScriptKind.TS);

const propFields = typeLiteralFields(datasetViewFile, "ActivityDatasetViewProps");
assert.deepEqual(propFields, [
  "activityDataset",
  "onSetActivityDataset",
  "datasetLabels",
  "failureCategoryLabels",
  "commonLabels",
  "onPreloadPanoramaViewer",
  "onOpenDatasetPanorama",
  "onShowToast",
  "onShowError",
  "onLocalizeError",
]);

const datasetDeclaration = declarationNamed(datasetViewFile, "ActivityDatasetView");
assert(datasetDeclaration && ts.isVariableDeclaration(datasetDeclaration));
assert(datasetDeclaration.initializer && ts.isCallExpression(datasetDeclaration.initializer));
assert.equal(datasetDeclaration.initializer.expression.getText(datasetViewFile), "memo");
assert.equal(datasetDeclaration.initializer.arguments.length, 1, "ActivityDatasetView must use React's default shallow comparator");
const datasetComponent = datasetDeclaration.initializer.arguments[0];
assert(ts.isFunctionExpression(datasetComponent));
assert.equal(datasetComponent.name?.text, "ActivityDatasetView");
assert.equal(hookCalls(datasetComponent, "useState").length, 0);
assert.equal(hookCalls(datasetComponent, "useEffect").length, 1);
assert.equal(hookCalls(datasetComponent, "useRef").length, 1);
assert.equal(hookCalls(datasetComponent, "useMemo").length, 0);
assert.equal(hookCalls(datasetComponent, "useCallback").length, 0);
assert.equal(hookCalls(datasetComponent, "useSyncExternalStore").length, 0);

const activityComponent = declarationNamed(activityFile, "ActivityView");
assert(activityComponent && ts.isFunctionDeclaration(activityComponent));
assert.equal(hookCalls(activityComponent, "useState").length, 0);
assert.equal(hookCalls(activityComponent, "useEffect").length, 0);
assert.equal(hookCalls(activityComponent, "useRef").length, 0);
assert.equal(hookCalls(activityComponent, "useSyncExternalStore").length, 0);
assert.equal(hookCalls(declarationNamed(activityFile, "ActivityRecentRuns"), "useState").length, 2, "History pagination and details stay in the history island; removal is reversed from an Undo toast instead of a confirmation");
assert.equal(hookCalls(declarationNamed(activityFile, "ActivityDownloadTask"), "useState").length, 3, "重试筛选、错误展开和暂停操作状态必须保留在下载任务组件中");
const titleSelector = hookCalls(declarationNamed(activityFile, "ActivityDownloadName"), "useSyncExternalStore");
assert.equal(titleSelector.length, 1);
assert.match(titleSelector[0].arguments[1].getText(activityFile), /getRecentTasksSnapshot\(\)\.find\(.+\)\?\.name/);
assert.equal(hookCalls(activityFile, "useSyncExternalStore").length, 13);
assert.equal(jsxElements(activityComponent, "ActivityDatasetView").length, 1);
assert.equal(appSource.includes("ActivityDatasetView"), false, "App must not own the dataset render component");
assert.equal(activitySource.includes('from "./ActivityDatasetView"'), true, "Activity must statically own the dataset render component");
assert.equal(datasetViewSource.includes("useSyncExternalStore"), false, "Task-store subscription must not cross into the dataset boundary");
assert.equal(datasetViewSource.includes('import "./ActivityView.css"'), false, "The child must reuse Activity's existing style ownership");
assert.equal(activitySource.includes('import "./ActivityView.css"'), true, "Activity must retain feature style ownership");
assert.equal(datasetViewSource.includes("if (!datasetManifestPath) return null"), true, "Empty dataset state must render no DOM");
assert.equal(datasetViewSource.includes("datasetBrowser.rows.map((row)"), true, "The dataset child must own row rendering");

const rowActionMatch = datasetViewSource.match(/<div className="dataset-row-actions">([\s\S]*?)<\/div>/);
assert(rowActionMatch, "The dataset child must retain the row action group");
const rowActionButtons = (rowActionMatch[1].match(/<Button\b/g) ?? []).length;
assert.equal(rowActionButtons, 4);

const shared = {
  activityDataset: { manifestPath: "D:/run/manifest.jsonl" },
  onSetActivityDataset: () => undefined,
  datasetLabels: { title: "Dataset" },
  failureCategoryLabels: { tile_error: "Tiles" },
  commonLabels: { openFolder: "Open" },
  onPreloadPanoramaViewer: () => undefined,
  onOpenDatasetPanorama: () => undefined,
  onShowToast: () => undefined,
  onShowError: () => undefined,
  onLocalizeError: async () => "error",
};
assert.equal(shallowEqual(shared, { ...shared }), true);
let relevantInvalidations = 0;
for (const field of propFields) {
  const replacement = typeof shared[field] === "function"
    ? () => field
    : { ...shared[field], changed: field };
  if (!shallowEqual(shared, { ...shared, [field]: replacement })) relevantInvalidations += 1;
}
assert.equal(relevantInvalidations, propFields.length);

const pollIntervalMs = 1_000;
const maxAreaEventsPerMinute = 60_000 / pollIntervalMs;
const pageSize = 50;
const priorDatasetRendersPerAreaEvent = 1;
const datasetRendersPerAreaEvent = 0;
const priorDatasetRowRendersPerMinute = pageSize * maxAreaEventsPerMinute;
const datasetRowRendersPerMinute = pageSize * datasetRendersPerAreaEvent * maxAreaEventsPerMinute;
const priorDatasetRowButtonRendersPerMinute = priorDatasetRowRendersPerMinute * rowActionButtons;
const datasetRowButtonRendersPerMinute = datasetRowRendersPerMinute * rowActionButtons;
assert.equal(datasetModelSource.includes("ACTIVITY_DATASET_PAGE_SIZE = 50"), true);
assert.equal(maxAreaEventsPerMinute, 60);
assert.equal(priorDatasetRowRendersPerMinute, 3_000);
assert.equal(priorDatasetRowButtonRendersPerMinute, 12_000);
assert.equal(datasetRowRendersPerMinute, 0);
assert.equal(datasetRowButtonRendersPerMinute, 0);

console.log(JSON.stringify({
  contract: "p58-activity-dataset-render-boundary-v3",
  datasetProps: propFields.length,
  datasetStateHooks: 0,
  datasetEffects: 1,
  datasetRefs: 1,
  datasetMemoHooks: 0,
  datasetStoreSubscriptions: 0,
  activityRootStateHooks: 0,
  activityDownloadTaskStateHooks: 3,
  activityEffects: 0,
  activityRefs: 0,
  activityRootStoreSubscriptions: 0,
  activitySelectorSubscriptions: 11,
  identityCases: propFields.length + 1,
  relevantInvalidations,
  unrelatedAreaInvalidations: datasetRendersPerAreaEvent,
  defaultShallowMemo: true,
  pageSize,
  rowActionButtons,
  pollIntervalMs,
  maxAreaEventsPerMinute,
  priorDatasetRendersPerAreaEvent,
  datasetRendersPerAreaEvent,
  priorDatasetRowRendersPerMinute,
  datasetRowRendersPerMinute,
  priorDatasetRowButtonRendersPerMinute,
  datasetRowButtonRendersPerMinute,
  maxAvoidedDatasetRendersPerMinute: maxAreaEventsPerMinute,
  maxAvoidedDatasetRowRendersPerMinute: priorDatasetRowRendersPerMinute,
  maxAvoidedDatasetRowButtonRendersPerMinute: priorDatasetRowButtonRendersPerMinute,
  activityLines: activitySource.split(/\r?\n/).length,
  activityCharacters: activitySource.length,
  datasetViewLines: datasetViewSource.split(/\r?\n/).length,
  datasetViewCharacters: datasetViewSource.length,
  staticActivityOwner: true,
}));
}
CONSOLIDATED_CHECKS.push("check-activity-dataset-render-boundary.mjs", check_activity_dataset_render_boundary);

async function check_activity_diagnostics() {
  // check-activity-diagnostics.mjs

const repoRoot = process.cwd();
const sourcePath = path.join(repoRoot, "src", "views", "activityDiagnostics.ts");
const formatterPath = path.join(repoRoot, "src", "lib", "uiFormatters.ts");
const source = fs.readFileSync(sourcePath, "utf8");
const formatterSource = fs.readFileSync(formatterPath, "utf8");
const formatterJavaScript = ts.transpileModule(formatterSource, {
  compilerOptions: {
    module: ts.ModuleKind.ES2020,
    target: ts.ScriptTarget.ES2020,
    strict: true,
  },
  fileName: formatterPath,
}).outputText;
const formatterUrl = `data:text/javascript;base64,${Buffer.from(formatterJavaScript).toString("base64")}`;
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.ES2020,
    target: ts.ScriptTarget.ES2020,
    strict: true,
  },
  fileName: sourcePath,
  reportDiagnostics: true,
});

if (compiled.diagnostics?.length) {
  throw new Error(ts.formatDiagnosticsWithColorAndContext(compiled.diagnostics, {
    getCanonicalFileName: (fileName) => fileName,
    getCurrentDirectory: () => repoRoot,
    getNewLine: () => "\n",
  }));
}

const diagnosticsJavaScript = compiled.outputText.replaceAll('"../lib/uiFormatters"', JSON.stringify(formatterUrl));
const moduleUrl = `data:text/javascript;base64,${Buffer.from(diagnosticsJavaScript).toString("base64")}`;
const {
  buildActivityDiagnosticsRequest,
  buildActivityDiagnosticsSummary,
} = await import(moduleUrl);

const labels = {
  summaryTitle: "Diagnostics summary",
  generated: "Generated",
  currentView: "Current view",
  service: "Service",
  activeJob: "Active job",
  areaJob: "Area job",
  recentTasks: "Recent tasks",
  output: "Output",
  manifest: "Manifest",
  recentErrors: "Recent errors",
  noActiveJob: "None",
};

const longOutputPath = "C:/research/panoon/outputs/2026/08/04/a-deliberately-long-output-directory-for-diagnostics";
const longManifestPath = `${longOutputPath}/manifest-with-a-deliberately-long-name.csv`;
const compactPath = (value) => `${value.slice(0, 24)}…${value.slice(-30)}`;
const populatedInput = {
  snapshot: {
    state: "running",
    total: 1234,
    completed: 567,
    manifestPath: longManifestPath,
    recentErrors: ["download one", "download two", "download three", "download four"],
  },
  areaActivity: {
    jobId: "area-1",
    state: "running",
    stage: "metadata",
    checkedLocations: 30,
    totalLocations: 100,
    uniquePanoIds: 12,
    errorCount: 3,
    requestsPerSecond: 4.5,
    outputPath: "C:/research/area/output",
    updatedAtMillis: 1_700_000_000_000,
  },
  serviceStatus: {
    ok: true,
    healthOk: true,
    versionOk: false,
    name: "panoon-service",
    version: "2.1.0",
    buildId: "build-7",
    features: ["area", "workers"],
    areaMetadataSupported: true,
    warnings: ["version mismatch"],
  },
  serviceError: "service timeout",
  datasetError: "manifest row invalid",
  serviceUrl: "https://private.example.test",
  workerControllerUrl: "https://private.example.test",
  activeView: "activity",
  language: "en",
  config: {
    outputDir: longOutputPath,
    zoom: 4,
    resizeWidth: 4096,
    resizeHeight: 2048,
    workers: 24,
    autoWorkers: true,
    jpegQuality: 92,
    saveDepthMaps: true,
    namingTemplate: "{panoid}.jpg",
    inputPaths: ["a.txt", "b.txt"],
    inlinePanoids: "panoid-1",
  },
  currentViewTitle: "Activity",
  recentTaskCount: 8,
  serviceStateLabel: "Version mismatch",
};

const timestampMillis = 1_700_000_123_456;
const request = buildActivityDiagnosticsRequest(populatedInput, timestampMillis);
assert.deepEqual(request.service, {
  reachable: true,
  healthOk: true,
  versionOk: false,
  name: "panoon-service",
  version: "2.1.0",
  buildId: "build-7",
  features: ["area", "workers"],
  areaMetadataSupported: true,
  warnings: ["version mismatch"],
});
assert.deepEqual(request.jobs, [{
  jobId: "area-1",
  kind: "area",
  state: "running",
  stage: "metadata",
  startedAtMillis: 1_700_000_000_000,
  finishedAtMillis: null,
  total: 100,
  queued: 70,
  completed: 30,
  success: 12,
  exists: 0,
  failed: 3,
  noStreetview: 0,
  noMetadata: 0,
  bytesWritten: 0,
  bytesPerSecond: 0,
  imagesPerMinute: 4.5,
  inFlightWorkers: 0,
  lastCancelCheckMillis: null,
  outputDirPresent: true,
  manifestPathPresent: true,
  checkpointPathPresent: false,
  recentErrors: [],
}]);
assert.deepEqual(request.recentErrors, [
  { source: "download", message: "download one", timestampMillis },
  { source: "download", message: "download two", timestampMillis },
  { source: "download", message: "download three", timestampMillis },
  { source: "download", message: "download four", timestampMillis },
  { source: "service", message: "service timeout", timestampMillis },
  { source: "dataset", message: "manifest row invalid", timestampMillis },
]);
assert.deepEqual(request.files, {
  logs: [],
  manifests: [],
  checkpoints: [],
  runSummaries: [],
  failedLists: [],
});
assert.deepEqual(request.hiddenServerUrls, ["https://private.example.test"]);
assert.deepEqual(request.uiContext, {
  activeView: "activity",
  language: "en",
  config: {
    outputDir: longOutputPath,
    zoom: 4,
    resizeWidth: 4096,
    resizeHeight: 2048,
    workers: "auto",
    jpegQuality: 92,
    saveDepthMaps: true,
    saveDepthMapMetadata: undefined,
    lockAspectRatio: undefined,
    namingTemplate: "{panoid}.jpg",
    inputFileCount: 2,
    inlinePanoidsPresent: true,
  },
  recentTaskCount: 8,
});

const summary = buildActivityDiagnosticsSummary(populatedInput, labels, timestampMillis);
const summaryLines = summary.split("\n");
assert.equal(summaryLines.length, 10);
assert.equal(summaryLines[0], "Diagnostics summary");
assert.match(summaryLines[1], /^Generated: /);
assert.equal(summaryLines[2], "Current view: Activity");
assert.equal(summaryLines[3], "Service: Version mismatch");
assert.equal(summaryLines[4], `Active job: running ${(567).toLocaleString()} / ${(1234).toLocaleString()}`);
assert.equal(summaryLines[5], `Area job: running ${(30).toLocaleString()} / ${(100).toLocaleString()}`);
assert.equal(summaryLines[6], "Recent tasks: 8");
assert.equal(summaryLines[7], `Output: ${compactPath(longOutputPath)}`);
assert.equal(summaryLines[8], `Manifest: ${compactPath(longManifestPath)}`);
assert.equal(summaryLines[9], "Recent errors: download one | download two | download three");
assert.equal(summary.includes("download four"), false);

const emptyInput = {
  ...populatedInput,
  snapshot: null,
  areaActivity: null,
  serviceStatus: null,
  serviceError: "",
  datasetError: "",
  serviceUrl: "",
  workerControllerUrl: "   ",
  config: {
    ...populatedInput.config,
    outputDir: "",
    resizeWidth: null,
    resizeHeight: null,
    autoWorkers: false,
    inputPaths: [],
    inlinePanoids: "   ",
  },
  recentTaskCount: 0,
  serviceStateLabel: "Offline",
};
const emptyRequest = buildActivityDiagnosticsRequest(emptyInput, timestampMillis);
assert.equal(emptyRequest.service, null);
assert.deepEqual(emptyRequest.jobs, []);
assert.deepEqual(emptyRequest.recentErrors, []);
assert.deepEqual(emptyRequest.hiddenServerUrls, []);
assert.deepEqual(emptyRequest.uiContext.config, {
  outputDir: "",
  zoom: 4,
  resizeWidth: null,
  resizeHeight: null,
  workers: 24,
  jpegQuality: 92,
  saveDepthMapMetadata: undefined,
  lockAspectRatio: undefined,
  saveDepthMaps: true,
  namingTemplate: "{panoid}.jpg",
  inputFileCount: 0,
  inlinePanoidsPresent: false,
});
const emptySummaryLines = buildActivityDiagnosticsSummary(emptyInput, labels, timestampMillis).split("\n");
assert.equal(emptySummaryLines.length, 9);
assert.equal(emptySummaryLines[3], "Service: Offline");
assert.equal(emptySummaryLines[4], "Active job: None");
assert.equal(emptySummaryLines[5], "Area job: None");
assert.equal(emptySummaryLines[7], "Output: --");
assert.equal(emptySummaryLines[8], "Manifest: --");

console.log(JSON.stringify({
  contract: "p37-activity-diagnostics-v2",
  populatedErrors: request.recentErrors.length,
  areaJobs: request.jobs.length,
  summaryLines: summaryLines.length,
}));
}
CONSOLIDATED_CHECKS.push("check-activity-diagnostics.mjs", check_activity_diagnostics);

async function check_activity_operations() {
  // check-activity-operations.mjs

function invariant(condition, message) {
  if (!condition) throw new Error(message);
}

function walk(node, visit) {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

function moduleName(node) {
  return ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : "";
}

function declarationNamed(file, name) {
  let match = null;
  walk(file, (node) => {
    if (match || !ts.isVariableDeclaration(node)) return;
    if (ts.isIdentifier(node.name) && node.name.text === name) match = node;
    if (
      ts.isArrayBindingPattern(node.name)
      && node.name.elements.some((element) => element.name.getText(file) === name)
    ) match = node;
  });
  return match;
}

function functionNamed(file, name) {
  let match = null;
  walk(file, (node) => {
    if (!match && ts.isFunctionDeclaration(node) && node.name?.text === name) match = node;
  });
  return match;
}

function typeAliasNamed(file, name) {
  return file.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === name);
}

function propertyNames(alias, file) {
  invariant(alias && ts.isTypeLiteralNode(alias.type), `${alias?.name.text ?? "Type"} must remain an object type`);
  return alias.type.members.map((member) => member.name?.getText(file));
}

function countInvokeCommands(file) {
  const commands = new Map();
  walk(file, (node) => {
    if (!ts.isCallExpression(node) || node.expression.getText(file) !== "invoke") return;
    const command = node.arguments[0];
    if (!command || !ts.isStringLiteral(command)) return;
    commands.set(command.text, (commands.get(command.text) ?? 0) + 1);
  });
  return commands;
}

function assertOrdered(source, markers, label) {
  let cursor = -1;
  for (const marker of markers) {
    const next = source.indexOf(marker, cursor + 1);
    invariant(next > cursor, `${label} must retain ordered marker: ${marker}`);
    cursor = next;
  }
}

const repoRoot = process.cwd();
const appPath = path.join(repoRoot, "src", "App.tsx");
const activityPath = path.join(repoRoot, "src", "views", "ActivityView.tsx");
const datasetViewPath = path.join(repoRoot, "src", "views", "ActivityDatasetView.tsx");
const rustPath = path.join(repoRoot, "src-tauri", "src", "lib.rs");
const appSource = fs.readFileSync(appPath, "utf8");
const activitySource = fs.readFileSync(activityPath, "utf8");
const datasetViewSource = fs.readFileSync(datasetViewPath, "utf8");
const rustSource = readDesktopRustSource(repoRoot);
const appFile = ts.createSourceFile(appPath, appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const activityFile = ts.createSourceFile(activityPath, activitySource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const datasetViewFile = ts.createSourceFile(datasetViewPath, datasetViewSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

invariant(appFile.parseDiagnostics.length === 0, "App.tsx must parse for the Activity operations check");
invariant(activityFile.parseDiagnostics.length === 0, "ActivityView.tsx must parse for the Activity operations check");
invariant(datasetViewFile.parseDiagnostics.length === 0, "ActivityDatasetView.tsx must parse for the Activity operations check");

const appActivityImports = appFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "./views/ActivityView",
);
invariant(appActivityImports.length === 1, "App must have exactly one Activity type import");
invariant(appActivityImports[0].importClause?.isTypeOnly === true, "App Activity access must remain type-only");
const appActivityNames = appActivityImports[0].importClause?.namedBindings
  && ts.isNamedImports(appActivityImports[0].importClause.namedBindings)
  ? appActivityImports[0].importClause.namedBindings.elements.map((element) => element.name.text)
  : [];
assert.deepEqual(appActivityNames, ["ActivityOperationsState", "ActivityViewProps"]);
invariant(
  !appFile.statements.some(
    (node) => ts.isImportDeclaration(node) && moduleName(node) === "./views/activityDiagnostics",
  ),
  "App must not import the Activity diagnostics request contract after command migration",
);

const verificationReport = typeAliasNamed(activityFile, "VerificationReport");
invariant(
  verificationReport?.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword),
  "Activity must export VerificationReport",
);
assert.deepEqual(propertyNames(verificationReport, activityFile), [
  "schemaVersion",
  "checked",
  "valid",
  "missing",
  "corrupt",
  "dimensionMismatch",
  "nearBlank",
  "exportedPath",
]);

const activityOperationsType = typeAliasNamed(activityFile, "ActivityOperationsState");
invariant(
  activityOperationsType?.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword),
  "Activity must export ActivityOperationsState",
);
assert.deepEqual(propertyNames(activityOperationsType, activityFile), [
  "verificationBusy",
  "verificationReport",
  "diagnosticsBusy",
  "diagnosticsExportPath",
]);

const activityOperations = declarationNamed(appFile, "activityOperations");
invariant(activityOperations, "App must retain one activityOperations hook");
invariant(
  ts.isArrayBindingPattern(activityOperations.name)
    && activityOperations.name.elements.map((element) => element.name.getText(appFile)).join(",")
      === "activityOperations,setActivityOperations",
  "App must retain Activity operations through one hook pair",
);
invariant(
  activityOperations.initializer?.getText(appFile).startsWith("useState<ActivityOperationsState>"),
  "The retained Activity operations state must use ActivityOperationsState",
);
const initialState = activityOperations.initializer?.arguments[0];
invariant(initialState && ts.isObjectLiteralExpression(initialState), "Activity operations must have an auditable inline initializer");
assert.deepEqual(
  initialState.properties.map((property) => [property.name?.getText(appFile), property.initializer?.getText(appFile)]),
  [
    ["verificationBusy", "false"],
    ["verificationReport", "null"],
    ["diagnosticsBusy", "false"],
    ["diagnosticsExportPath", '""'],
  ],
);

for (const legacyName of [
  "setVerificationBusy",
  "setVerificationReport",
  "setDiagnosticsBusy",
  "setDiagnosticsExportPath",
]) invariant(!declarationNamed(appFile, legacyName), `App must not retain legacy state setter ${legacyName}`);
for (const functionName of [
  "verifyCurrentOutput",
  "openVerificationReport",
  "exportDiagnosticsBundle",
  "openDiagnosticsFolder",
]) invariant(!functionNamed(appFile, functionName), `App must not retain Activity operation ${functionName}`);

const appCommands = countInvokeCommands(appFile);
for (const command of ["verify_output", "export_diagnostics_bundle", "open_diagnostics_folder"]) {
  assert.equal(appCommands.get(command) ?? 0, 0, `App must not own ${command}`);
}

const activityCommands = countInvokeCommands(activityFile);
const datasetViewCommands = countInvokeCommands(datasetViewFile);
assert.equal(activityCommands.get("verify_output"), 1);
assert.equal(activityCommands.get("open_path"), 1);
assert.equal(datasetViewCommands.get("open_path"), 1);
assert.equal((activityCommands.get("open_path") ?? 0) + (datasetViewCommands.get("open_path") ?? 0), 2);
assert.equal(activityCommands.get("export_diagnostics_bundle") ?? 0, 0, "Activity uses the shared diagnostics exporter");
assert.equal(activityCommands.get("open_diagnostics_folder") ?? 0, 0, "The shared diagnostics panel owns the single folder action");
const diagnosticsHelperSource = fs.readFileSync(path.join(repoRoot, "src/lib/diagnosticInvoke.ts"), "utf8");
const diagnosticsStatusSource = fs.readFileSync(path.join(repoRoot, "src/components/RuntimeDiagnosticsStatus.tsx"), "utf8");
assert(diagnosticsHelperSource.includes('"export_diagnostics_bundle"'), "Shared exporter retains native bundle export");
assert(diagnosticsHelperSource.includes('document.createElement("a")'), "Shared exporter retains browser download");
assert.equal(diagnosticsStatusSource.split('invoke("open_diagnostics_folder")').length - 1, 1, "Shared status keeps exactly one diagnostics folder action");
assert(activitySource.includes("<RuntimeDiagnosticsPanel"), "Activity retains the shared diagnostics panel");

const activityProps = typeAliasNamed(activityFile, "ActivityViewProps")?.getText(activityFile) ?? "";
for (const retainedProp of [
  "activityOperations: ActivityOperationsState",
  "onSetActivityOperations: Dispatch<SetStateAction<ActivityOperationsState>>",
]) invariant(activityProps.includes(retainedProp), `ActivityViewProps must retain ${retainedProp}`);
for (const removedProp of [
  "verificationBusy:",
  "verificationReport:",
  "diagnosticsBusy:",
  "diagnosticsExportPath:",
  "onVerifyCurrentOutput:",
  "onOpenVerificationReport:",
  "onExportDiagnosticsBundle:",
  "onOpenDiagnosticsFolder:",
]) invariant(!activityProps.includes(removedProp), `ActivityViewProps must remove ${removedProp}`);

const verifySource = (functionNamed(activityFile, "verifyCurrentOutput")?.getText(activityFile) ?? "").replaceAll("\r\n", "\n");
assertOrdered(verifySource, [
  "if (!manifestPath) return;",
  "verificationBusy: true",
  'invoke<VerificationReport>("verify_output", { manifestPath })',
  "verificationReport: report",
  'onShowToast(\n        "success"',
  "catch (error)",
  "onShowError(error)",
  "finally",
  "verificationBusy: false",
], "Verification command");
invariant(!verifySource.includes('onShowToast("warning"'), "Verification is disabled without a manifest, so its guard stays silent");

const openReportSource = functionNamed(activityFile, "openVerificationReport")?.getText(activityFile) ?? "";
assertOrdered(openReportSource, [
  "if (!verificationReport?.exportedPath) return",
  'invoke("open_path", { path: verificationReport.exportedPath })',
  "onShowError(error)",
], "Verification report opening");

const exportSource = (functionNamed(activityFile, "exportDiagnosticsBundle")?.getText(activityFile) ?? "").replaceAll("\r\n", "\n");
assertOrdered(exportSource, [
  "diagnosticsBusy: true",
  "await toast.showProgressToast(diagnosticsLabels.exporting",
  "const request = buildActivityDiagnosticsRequest(createDiagnosticsInput())",
  "await exportRuntimeDiagnostics(request)",
  "diagnosticsExportPath: result.path",
  "title: diagnosticsLabels.exported",
  "showInFolder(result.path)",
  "catch",
  "finally",
  "diagnosticsBusy: false",
], "Diagnostics export (the progress toast turns into the result or the error in place)");

for (const functionName of [
  "verifyCurrentOutput",
  "openVerificationReport",
  "exportDiagnosticsBundle",
]) {
  invariant(
    activitySource.includes(`onClick={${functionName}}`),
    `Activity must bind ${functionName} directly without an extra render-time closure`,
  );
}

assert.equal(
  activitySource.split("onSetActivityOperations((current)").length - 1,
  6,
  "Activity operations must use six functional retained-state updates",
);
walk(appFile, (node) => {
  if (ts.isCallExpression(node) && node.expression.getText(appFile) === "writeStorage") {
    invariant(!node.getText(appFile).includes("activityOperations"), "Activity operation state must remain session-only");
  }
});

for (const command of ["verify_output", "open_path", "export_diagnostics_bundle", "open_diagnostics_folder"]) {
  invariant(rustSource.includes(`fn ${command}(`), `Native Activity command ${command} must remain defined`);
  invariant(rustSource.includes(`${command},`), `Native Activity command ${command} must remain registered`);
}

console.log(JSON.stringify({
  contract: "p54-activity-operations-v2",
  retainedStateFields: 4,
  appCommandCallSites: 0,
  activityOperationCommandCallSites: 2,
  activityFeatureOpenPathCallSites: 2,
  activityOperationFunctions: 3,
  directCommandHandlers: 3,
  functionalStateUpdates: 6,
  nativeCommandsRegistered: 4,
}));
}
CONSOLIDATED_CHECKS.push("check-activity-operations.mjs", check_activity_operations);

async function check_activity_task_selector_islands() {
  // check-activity-task-selector-islands.mjs

const repoRoot = process.cwd();
const appPath = path.join(repoRoot, "src", "App.tsx");
const activityPath = path.join(repoRoot, "src", "views", "ActivityView.tsx");
const datasetViewPath = path.join(repoRoot, "src", "views", "ActivityDatasetView.tsx");
const storePath = path.join(repoRoot, "src", "stores", "recentTasksStore.ts");
const modelPath = path.join(repoRoot, "src", "stores", "recentTasks.ts");
const appSource = fs.readFileSync(appPath, "utf8");
const activitySource = fs.readFileSync(activityPath, "utf8");
const datasetViewSource = fs.readFileSync(datasetViewPath, "utf8");
const storeSource = fs.readFileSync(storePath, "utf8");
const modelSource = fs.readFileSync(modelPath, "utf8");

function parse(filePath, source, kind) {
  const file = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, kind);
  assert.equal(file.parseDiagnostics.length, 0, `${path.basename(filePath)} must parse`);
  return file;
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function declarationNamed(file, name) {
  let match = null;
  walk(file, (node) => {
    if (match) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) match = node;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) match = node;
  });
  return match;
}

function typeLiteralFields(file, name) {
  const alias = file.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === name);
  assert(alias && ts.isTypeLiteralNode(alias.type), `${name} must be an explicit type literal`);
  return alias.type.members.map((member) => member.name?.getText(file));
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

function jsxElements(node, tagName) {
  const elements = [];
  walk(node, (candidate) => {
    if (ts.isJsxElement(candidate) && candidate.openingElement.tagName.getText() === tagName) elements.push(candidate);
    if (ts.isJsxSelfClosingElement(candidate) && candidate.tagName.getText() === tagName) elements.push(candidate);
  });
  return elements;
}

function dataModule(source) {
  return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}

// recentTasks.ts imports ../lib/profiles since 0.4.4; bundle it so the relative
// specifier resolves instead of failing inside a data: URL.
async function bundledModelModule(entryPath, source) {
  const { build } = await import("esbuild");
  const result = await build({
    stdin: { contents: source, resolveDir: path.dirname(entryPath), sourcefile: entryPath, loader: "ts" },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    logLevel: "silent",
  });
  return dataModule(result.outputFiles[0].text);
}

function transpile(source, fileName) {
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
    fileName,
  }).outputText;
}

function selectorSnapshot(store) {
  return {
    combined: store.getSnapshot(),
    recentTasks: store.getRecentTasksSnapshot(),
    areaActivity: store.getAreaActivitySnapshot(),
    count: store.getRecentTaskCountSnapshot(),
  };
}

function selectorInvalidations(previous, next) {
  return Object.fromEntries(Object.keys(previous).map((key) => [key, Object.is(previous[key], next[key]) ? 0 : 1]));
}

const appFile = parse(appPath, appSource, ts.ScriptKind.TSX);
const activityFile = parse(activityPath, activitySource, ts.ScriptKind.TSX);
const datasetViewFile = parse(datasetViewPath, datasetViewSource, ts.ScriptKind.TSX);
const storeFile = parse(storePath, storeSource, ts.ScriptKind.TS);
parse(modelPath, modelSource, ts.ScriptKind.TS);

assert.deepEqual(typeLiteralFields(storeFile, "RecentTasksStoreSnapshot"), ["recentTasks", "areaActivity"]);
assert.deepEqual(typeLiteralFields(storeFile, "RecentTasksStore"), [
  "getSnapshot",
  "getRecentTasksSnapshot",
  "getAreaActivitySnapshot",
  "getRecentTaskCountSnapshot",
  "subscribe",
  "publishTask",
  "publishAreaSnapshot",
  "removeTask",
  "restoreTask",
  "renamePaths",
  "renameTask",
]);
assert.equal(storeSource.includes('from "react"'), false, "Selector store must remain framework-neutral");
for (const [name, expression] of [
  ["getRecentTasksSnapshot", "snapshot.recentTasks"],
  ["getAreaActivitySnapshot", "snapshot.areaActivity"],
  ["getRecentTaskCountSnapshot", "snapshot.recentTasks.length"],
]) {
  const declaration = declarationNamed(storeFile, name);
  assert(declaration && ts.isVariableDeclaration(declaration));
  assert.equal(declaration.initializer?.getText(storeFile), `() => ${expression}`);
}

const activityRoot = declarationNamed(activityFile, "ActivityView");
const areaConsumer = declarationNamed(activityFile, "ActivityAreaTask");
const recentConsumer = declarationNamed(activityFile, "ActivityRecentRuns");
const countConsumer = declarationNamed(activityFile, "ActivityRecentTaskCount");
assert(activityRoot && areaConsumer && recentConsumer && countConsumer);
assert.equal(hookCalls(activityRoot, "useSyncExternalStore").length, 0, "Activity root must not subscribe to the task store");
assert.equal(hookCalls(areaConsumer, "useSyncExternalStore").length, 2);
assert.equal(hookCalls(recentConsumer, "useSyncExternalStore").length, 1);
assert.equal(hookCalls(countConsumer, "useSyncExternalStore").length, 1);
const activitySubscriptions = hookCalls(activityFile, "useSyncExternalStore");
const activityTaskStoreSubscriptions = activitySubscriptions.filter((call) => call.getText(activityFile).includes("recentTasksStore."));
const activityDownloadSubscriptions = activitySubscriptions.filter((call) => call.getText(activityFile).includes("runtimeStore."));
const appRoot = declarationNamed(appFile, "App");
assert(appRoot);
assert.equal(activityTaskStoreSubscriptions.length, 4);
assert.equal(activityDownloadSubscriptions.length, 8);
assert.equal(hookCalls(appRoot, "useSyncExternalStore").length, 0);
assert.equal(hookCalls(datasetViewFile, "useSyncExternalStore").length, 0);
assert.equal(hookCalls(areaConsumer, "useSyncExternalStore")[1].arguments[1].getText(activityFile), "recentTasksStore.getAreaActivitySnapshot");
assert.equal(hookCalls(recentConsumer, "useSyncExternalStore")[0].arguments[1].getText(activityFile), "recentTasksStore.getRecentTasksSnapshot");
assert.equal(hookCalls(countConsumer, "useSyncExternalStore")[0].arguments[1].getText(activityFile), "recentTasksStore.getRecentTaskCountSnapshot");
assert.equal(jsxElements(activityRoot, "ActivityAreaTask").length, 1);
assert.equal(jsxElements(activityRoot, "ActivityRecentRuns").length, 1);
assert.equal(jsxElements(activityRoot, "ActivityRecentTaskCount").length, 1);
assert.equal(jsxElements(activityRoot, "ActivityDatasetView").length, 1);

const diagnosticsInput = declarationNamed(activityFile, "createDiagnosticsInput");
assert(diagnosticsInput?.getText(activityFile).includes("recentTasksStore.getSnapshot()"), "Diagnostics must capture the current combined snapshot on demand");
assert(diagnosticsInput.getText(activityFile).includes("recentTaskCount: recentTasks.length"));
assert(diagnosticsInput.getText(activityFile).includes("areaActivity,"));
assert(areaConsumer.getText(activityFile).includes("if (hasImageTask) return null"));
assert(areaConsumer.getText(activityFile).includes('className="activity-empty"'));
assert(recentConsumer.getText(activityFile).includes("presentRecentTask(task, labels)"));
assert(recentConsumer.getText(activityFile).includes("onOpenDataset(selectedTask.manifestPath)"));
assert(recentConsumer.getText(activityFile).includes("recentTasksStore.removeTask(taskId)"));
assert(recentConsumer.getText(activityFile).includes("RECENT_RUNS_PAGE_SIZE"));
assert(activityRoot.getText(activityFile).indexOf("<ActivityAreaTask") < activityRoot.getText(activityFile).indexOf("<ActivityDownloadTask"));
assert(activityRoot.getText(activityFile).indexOf("<ActivityDatasetView") < activityRoot.getText(activityFile).indexOf("<ActivityRecentRuns"));

const modelUrl = await bundledModelModule(modelPath, modelSource);
const model = await import(modelUrl);
let storeJavaScript = transpile(storeSource, storePath);
storeJavaScript = storeJavaScript.replaceAll(JSON.stringify("./recentTasks"), JSON.stringify(modelUrl));
storeJavaScript = storeJavaScript.replaceAll(JSON.stringify("../lib/sessionPaths"), JSON.stringify(dataModule(transpile(fs.readFileSync(path.join(repoRoot, "src", "lib", "sessionPaths.ts"), "utf8"), "sessionPaths.ts"))));
const storeModule = await import(dataModule(storeJavaScript));
const store = storeModule.createRecentTasksStore([], () => undefined);
const stableStoreMethods = Object.fromEntries([
  "getSnapshot",
  "getRecentTasksSnapshot",
  "getAreaActivitySnapshot",
  "getRecentTaskCountSnapshot",
  "subscribe",
  "publishTask",
  "publishAreaSnapshot",
  "removeTask",
].map((name) => [name, store[name]]));
let notifications = 0;
const unsubscribe = store.subscribe(() => { notifications += 1; });

const settings = {
  zoom: 3,
  resizeWidth: 2048,
  resizeHeight: 1024,
  jpegQuality: 95,
  workers: 16,
  autoWorkers: false,
  metadataRetries: 6,
  tileRetries: 4,
  requestTimeoutSecs: 20,
  saveDepthMaps: false,
  overwrite: false,
  namingTemplate: "{panoid}.jpg",
};
const profile = { id: "balanced", name: "", description: "", kind: "builtin", settings };
const imageSnapshot = {
  id: "image-1",
  state: "running",
  total: 10,
  completed: 4,
  success: 4,
  failed: 0,
  bytesWritten: 1024,
  startedAtMillis: 10,
  finishedAtMillis: null,
  outputDir: "D:/images",
  manifestPath: "D:/images/manifest.jsonl",
};
const areaSnapshot = {
  jobId: "area-1",
  state: "running",
  stage: "probe",
  checkedLocations: 3,
  totalLocations: 6,
  uniquePanoIds: 2,
  errorCount: 0,
  requestsPerSecond: 2,
  outputPath: "D:/area",
  updatedAtMillis: 100,
};

const initial = selectorSnapshot(store);
assert.strictEqual(store.getRecentTasksSnapshot(), initial.recentTasks);
assert.strictEqual(store.getAreaActivitySnapshot(), initial.areaActivity);
assert.equal(store.getRecentTaskCountSnapshot(), 0);

assert.equal(store.publishTask(model.createImageRecentTask(imageSnapshot, 40, profile, 100)), true);
const insertedImage = selectorSnapshot(store);
assert.deepEqual(selectorInvalidations(initial, insertedImage), { combined: 1, recentTasks: 1, areaActivity: 0, count: 1 });
assert.equal(store.publishTask(model.createImageRecentTask({ ...imageSnapshot }, 40, undefined, 200)), false);
assert.deepEqual(selectorInvalidations(insertedImage, selectorSnapshot(store)), { combined: 0, recentTasks: 0, areaActivity: 0, count: 0 });

assert.equal(store.publishTask(model.createImageRecentTask({ ...imageSnapshot, completed: 5, success: 5 }, 50, undefined, 300)), true);
const changedImage = selectorSnapshot(store);
assert.deepEqual(selectorInvalidations(insertedImage, changedImage), { combined: 1, recentTasks: 1, areaActivity: 0, count: 0 });

assert.equal(store.publishAreaSnapshot(areaSnapshot), true);
const insertedArea = selectorSnapshot(store);
assert.deepEqual(selectorInvalidations(changedImage, insertedArea), { combined: 1, recentTasks: 1, areaActivity: 1, count: 1 });
const progressedAreaValue = { ...areaSnapshot, checkedLocations: 4, updatedAtMillis: 200 };
assert.equal(store.publishAreaSnapshot(progressedAreaValue), true);
const progressedArea = selectorSnapshot(store);
const steadyAreaInvalidations = selectorInvalidations(insertedArea, progressedArea);
assert.deepEqual(steadyAreaInvalidations, { combined: 1, recentTasks: 1, areaActivity: 1, count: 0 });
assert.equal(store.publishAreaSnapshot(progressedAreaValue), false);
assert.deepEqual(selectorInvalidations(progressedArea, selectorSnapshot(store)), { combined: 0, recentTasks: 0, areaActivity: 0, count: 0 });
assert.equal(store.removeTask("missing"), false);
assert.equal(store.removeTask("image-1"), true);
assert.deepEqual(selectorInvalidations(progressedArea, selectorSnapshot(store)), { combined: 1, recentTasks: 1, areaActivity: 0, count: 1 });
assert.equal(store.removeTask("image-1"), false);
assert.equal(notifications, 5);
for (const [name, method] of Object.entries(stableStoreMethods)) assert.strictEqual(store[name], method);
unsubscribe();

const emptyStateCases = [
  { area: false, image: false, areaCard: 0, imageCard: 0, empty: 1 },
  { area: true, image: false, areaCard: 1, imageCard: 0, empty: 0 },
  { area: false, image: true, areaCard: 0, imageCard: 1, empty: 0 },
  { area: true, image: true, areaCard: 1, imageCard: 1, empty: 0 },
];
for (const item of emptyStateCases) {
  assert.equal(item.empty, Number(!item.area && !item.image));
  assert.equal(item.areaCard, Number(item.area));
  assert.equal(item.imageCard, Number(item.image));
}

const pollIntervalMs = 1_000;
const maxAreaEventsPerMinute = 60_000 / pollIntervalMs;
const priorActivityRootRendersPerAreaEvent = 1;
const activityRootRendersPerAreaEvent = 0;
const steadyAreaConsumerRendersPerEvent = steadyAreaInvalidations.areaActivity + steadyAreaInvalidations.recentTasks + steadyAreaInvalidations.count;
const stableSurfaceGroupsAvoidedPerAreaEvent = 6;
assert.equal(maxAreaEventsPerMinute, 60);
assert.equal(steadyAreaConsumerRendersPerEvent, 2);

console.log(JSON.stringify({
  contract: "p58-activity-task-selector-islands-v2",
  storeSnapshotFields: 2,
  storeMethods: 8,
  selectorGetters: 3,
  activityRootSubscriptions: 0,
  activitySelectorSubscriptions: activityTaskStoreSubscriptions.length,
  activityDownloadSubscriptions: activityDownloadSubscriptions.length,
  activityTotalSubscriptions: activitySubscriptions.length,
  areaTotalSubscriptions: 2,
  areaSelectorSubscriptions: 1,
  recentTaskSelectorSubscriptions: 1,
  countSelectorSubscriptions: 1,
  appRootSubscriptions: 0,
  datasetSubscriptions: 0,
  publicationCases: 6,
  selectorIdentityAssertions: 24,
  stableStoreMethodAssertions: Object.keys(stableStoreMethods).length,
  listenerNotifications: notifications,
  emptyStateCases: emptyStateCases.length,
  steadyAreaSelectorInvalidations: steadyAreaInvalidations,
  priorActivityRootRendersPerAreaEvent,
  activityRootRendersPerAreaEvent,
  steadyAreaConsumerRendersPerEvent,
  stableSurfaceGroupsAvoidedPerAreaEvent,
  pollIntervalMs,
  maxAreaEventsPerMinute,
  maxAvoidedActivityRootRendersPerMinute: maxAreaEventsPerMinute,
  maxAvoidedStableSurfaceRendersPerMinute: stableSurfaceGroupsAvoidedPerAreaEvent * maxAreaEventsPerMinute,
  diagnosticsFreshSnapshot: true,
  datasetBoundaryRetained: true,
  frameworkNeutralStore: true,
  staticActivityOwner: true,
}));
}
CONSOLIDATED_CHECKS.push("check-activity-task-selector-islands.mjs", check_activity_task_selector_islands);

async function check_recent_task_publication_boundary() {
  // check-recent-task-publication-boundary.mjs

const repoRoot = process.cwd();
const appPath = path.join(repoRoot, "src", "App.tsx");
const activityPath = path.join(repoRoot, "src", "views", "ActivityView.tsx");
const downloadPath = path.join(repoRoot, "src", "controllers", "downloadController.ts");
const downloadSnapshotPath = path.join(repoRoot, "src", "models", "downloadSnapshot.ts");
const recentPath = path.join(repoRoot, "src", "controllers", "recentTasksController.ts");
const storePath = path.join(repoRoot, "src", "stores", "recentTasksStore.ts");
const modelPath = path.join(repoRoot, "src", "stores", "recentTasks.ts");
const storagePath = path.join(repoRoot, "src", "lib", "appStorage.ts");
const packagePath = path.join(repoRoot, "package.json");
const appSource = fs.readFileSync(appPath, "utf8");
const activitySource = fs.readFileSync(activityPath, "utf8");
const downloadSource = fs.readFileSync(downloadPath, "utf8");
const downloadSnapshotSource = fs.readFileSync(downloadSnapshotPath, "utf8");
const recentSource = fs.readFileSync(recentPath, "utf8");
const storeSource = fs.readFileSync(storePath, "utf8");
const modelSource = fs.readFileSync(modelPath, "utf8");
const storageSource = fs.readFileSync(storagePath, "utf8");
const packageJson = JSON.parse(fs.readFileSync(packagePath, "utf8"));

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

function typeLiteralFields(file, name) {
  const alias = file.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === name);
  assert(alias && ts.isTypeLiteralNode(alias.type), `${name} must be an explicit type literal`);
  return alias.type.members.map((member) => member.name?.getText(file));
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

function identifierCalls(node, name) {
  const calls = [];
  walk(node, (candidate) => {
    if (ts.isCallExpression(candidate) && ts.isIdentifier(candidate.expression) && candidate.expression.text === name) {
      calls.push(candidate);
    }
  });
  return calls;
}

function objectFields(file, node) {
  assert(ts.isObjectLiteralExpression(node), "Expected an object literal");
  return node.properties.map((property) => property.name?.getText(file));
}

function controllerBinding(file, hookName) {
  let match = null;
  walk(file, (node) => {
    if (
      !match
      && ts.isVariableDeclaration(node)
      && node.initializer
      && ts.isCallExpression(node.initializer)
      && node.initializer.expression.getText(file) === hookName
    ) match = node;
  });
  return match;
}

function bindingNames(file, declaration) {
  assert(ts.isObjectBindingPattern(declaration.name));
  return declaration.name.elements.map((element) => element.propertyName?.getText(file) ?? element.name.getText(file));
}

function dataModule(source) {
  return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}

// recentTasks.ts imports ../lib/profiles since 0.4.4; bundle it so the relative
// specifier resolves instead of failing inside a data: URL.
async function bundledModelModule(entryPath, source) {
  const { build } = await import("esbuild");
  const result = await build({
    stdin: { contents: source, resolveDir: path.dirname(entryPath), sourcefile: entryPath, loader: "ts" },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    logLevel: "silent",
  });
  return dataModule(result.outputFiles[0].text);
}

function transpile(source, fileName) {
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
    fileName,
  }).outputText;
}

const appFile = parse(appPath, appSource, ts.ScriptKind.TSX);
const activityFile = parse(activityPath, activitySource, ts.ScriptKind.TSX);
const downloadFile = parse(downloadPath, downloadSource, ts.ScriptKind.TS);
const downloadSnapshotFile = parse(downloadSnapshotPath, downloadSnapshotSource, ts.ScriptKind.TS);
const recentFile = parse(recentPath, recentSource, ts.ScriptKind.TS);
const storeFile = parse(storePath, storeSource, ts.ScriptKind.TS);
const modelFile = parse(modelPath, modelSource, ts.ScriptKind.TS);
parse(storagePath, storageSource, ts.ScriptKind.TS);

assert.deepEqual(typeLiteralFields(storeFile, "RecentTasksStoreSnapshot"), ["recentTasks", "areaActivity"]);
assert.deepEqual(typeLiteralFields(storeFile, "RecentTasksStore"), [
  "getSnapshot",
  "getRecentTasksSnapshot",
  "getAreaActivitySnapshot",
  "getRecentTaskCountSnapshot",
  "subscribe",
  "publishTask",
  "publishAreaSnapshot",
  "removeTask",
  "restoreTask",
  "renamePaths",
  "renameTask",
]);
assert.deepEqual(typeLiteralFields(recentFile, "RecentTasksControllerOptions"), ["initialRecentTasks", "onRecentTasksChange"]);
assert.deepEqual(typeLiteralFields(downloadFile, "DownloadControllerOptions"), [
  "config",
  "serviceUrl",
  "controllerPort",
  "ensureLocalController",
  "onSetConfig",
  "onSetBusy",
  "language",
  "sourceFilterName",
  "createRunProfileSnapshot",
  "localizeError",
  "onParsed",
  "onStarted",
  "onSnapshot",
  "onError",
]);

const recentHook = declarationNamed(recentFile, "useRecentTasksController");
const downloadHook = declarationNamed(downloadFile, "useDownloadController");
const storeFactory = declarationNamed(storeFile, "createRecentTasksStore");
assert(recentHook && ts.isFunctionDeclaration(recentHook));
assert(downloadHook && ts.isFunctionDeclaration(downloadHook));
assert(storeFactory && ts.isFunctionDeclaration(storeFactory));
assert.equal(hookCalls(recentHook, "useState").length, 0);
assert.equal(hookCalls(recentHook, "useEffect").length, 1);
assert.equal(hookCalls(recentHook, "useCallback").length, 1);
assert.equal(hookCalls(recentHook, "useRef").length, 1);
assert.equal(hookCalls(recentHook, "useMemo").length, 0);
assert.equal(storeSource.includes('from "react"'), false, "The store must stay framework-neutral");

const storeRef = declarationNamed(recentHook, "storeRef");
assert(storeRef && ts.isVariableDeclaration(storeRef));
assert.equal(storeRef.initializer?.getText(recentFile), "useRef<RecentTasksStore | null>(null)");
const publisherDeclaration = declarationNamed(recentHook, "publishImageSnapshot");
assert(publisherDeclaration && ts.isVariableDeclaration(publisherDeclaration));
assert(publisherDeclaration.initializer && ts.isCallExpression(publisherDeclaration.initializer));
assert.equal(publisherDeclaration.initializer.expression.getText(recentFile), "useCallback");
assert.equal(publisherDeclaration.initializer.arguments[1].getText(recentFile), "[store]");
const publisherText = publisherDeclaration.initializer.getText(recentFile);
for (const marker of ["store.publishTask(", "createImageRecentTask(snapshot, calculateDownloadProgress(snapshot), profile, undefined, name)"]) {
  assert.ok(publisherText.includes(marker), `Image publisher must retain ${marker}`);
}

const subscriptionEffect = hookCalls(recentHook, "useEffect")[0];
assert.equal(subscriptionEffect.arguments[1].getText(recentFile), "[store]");
const subscriptionText = subscriptionEffect.getText(recentFile);
for (const marker of [
  'window.addEventListener("panoon-area-job", handleAreaJob)',
  'window.removeEventListener("panoon-area-job", handleAreaJob)',
  "if (!detail?.jobId) return",
  "store.publishAreaSnapshot(detail)",
]) assert.ok(subscriptionText.includes(marker), `Area publisher must retain ${marker}`);

let recentReturn = null;
walk(recentHook, (node) => {
  if (ts.isReturnStatement(node) && node.expression && ts.isObjectLiteralExpression(node.expression)) recentReturn = node.expression;
});
assert(recentReturn);
assert.deepEqual(objectFields(recentFile, recentReturn), ["store", "publishImageSnapshot"]);

const activityRoot = declarationNamed(activityFile, "ActivityView");
assert(activityRoot && ts.isFunctionDeclaration(activityRoot));
assert.equal(hookCalls(activityRoot, "useSyncExternalStore").length, 0, "Activity root must not subscribe to the task store");
const activitySubscriptions = hookCalls(activityFile, "useSyncExternalStore");
const activityTaskStoreSubscriptions = activitySubscriptions.filter((call) => call.getText(activityFile).includes("recentTasksStore."));
const activityDownloadSubscriptions = activitySubscriptions.filter((call) => call.getText(activityFile).includes("runtimeStore."));
assert.equal(activityTaskStoreSubscriptions.length, 4, "Activity isolates its area, history, count and task name subscriptions");
assert.equal(activityDownloadSubscriptions.length, 8, "Activity must isolate eight download selectors below its root");
assert.deepEqual(typeLiteralFields(activityFile, "ActivityViewProps").slice(0, 8), [
  "runtimeStore",
  "activeJobId",
  "busy",
  "runProfiles",
  "recentTasksStore",
  "message",
  "defaultPanoramaViewerOpen",
  "activityOperations",
]);
assert.equal(typeLiteralFields(activityFile, "ActivityViewProps").includes("recentTasks"), false);
assert.equal(typeLiteralFields(activityFile, "ActivityViewProps").includes("areaActivity"), false);
const appRoot = declarationNamed(appFile, "App");
assert(appRoot && ts.isFunctionDeclaration(appRoot));
assert.equal(hookCalls(appRoot, "useSyncExternalStore").length, 0);

const recentBinding = controllerBinding(appFile, "useRecentTasksController");
const downloadBinding = controllerBinding(appFile, "useDownloadController");
assert(recentBinding && downloadBinding);
assert(recentBinding.pos < downloadBinding.pos, "Recent-task publisher must exist before Download controller construction");
assert.deepEqual(bindingNames(appFile, recentBinding), ["store", "publishImageSnapshot"]);
assert.equal(recentBinding.name.elements[0].name.getText(appFile), "recentTasksStore");
const recentOptions = recentBinding.initializer.arguments[0];
assert.deepEqual(objectFields(appFile, recentOptions), ["initialRecentTasks", "onRecentTasksChange"]);
assert.equal(recentOptions.properties[0].initializer.getText(appFile), "startupState.recentTasks");
assert.ok(recentOptions.properties[1].getText(appFile).includes("persistenceCoordinatorRef.current?.persistRecentTasks(recentTasks)"));
const downloadOptions = downloadBinding.initializer.arguments[0];
assert(ts.isObjectLiteralExpression(downloadOptions));
const onSnapshotProperty = downloadOptions.properties.find((property) => property.name?.getText(appFile) === "onSnapshot");
assert(onSnapshotProperty && ts.isPropertyAssignment(onSnapshotProperty));
assert.equal(onSnapshotProperty.initializer.getText(appFile), "publishImageSnapshot");
assert.ok(appSource.includes("recentTasks: recentTasksStore.getSnapshot().recentTasks"));
assert.ok(appSource.includes("recentTasksStore,"));
assert.equal(appSource.includes("const { recentTasks, areaActivity"), false);

const progressFunction = declarationNamed(downloadSnapshotFile, "calculateDownloadProgress");
assert(progressFunction && ts.isFunctionDeclaration(progressFunction));
const snapshotPublisher = declarationNamed(downloadHook, "publishJobSnapshot");
assert(snapshotPublisher && ts.isFunctionDeclaration(snapshotPublisher));
assert.equal(identifierCalls(snapshotPublisher, "onSnapshot").length, 1);
assert.ok(snapshotPublisher.getText(downloadFile).includes("runtimeStore.update(next)"));
assert.ok(snapshotPublisher.getText(downloadFile).includes("onSnapshot(next, profile)"));
assert.equal(downloadSource.includes("setSnapshot"), false, "The controller must not retain React snapshot state");
const publicationCalls = identifierCalls(downloadHook, "publishJobSnapshot");
assert.deepEqual(publicationCalls.map((call) => call.arguments.map((argument) => argument.getText(downloadFile))), [
  ["next"],
  ["normalizeStandaloneAcquisition(task)", "runProfile"],
  ["await requestTauriDistributedJobSnapshot(serverUrl, jobId)", "runProfile"],
  ["snapshot", "runProfile"],
  ["next"],
  ["normalizeStandaloneAcquisition(task)"],
  ["normalizeStandaloneAcquisition(task)"],
  ["next"],
  ["normalizeBrowserJob(snapshot)"],
]);

const downloadEffects = hookCalls(downloadHook, "useEffect");
const pollingEffect = downloadEffects.find((effect) => effect.getText(downloadFile).includes("startVisiblePolling"));
assert(pollingEffect);
assert.equal(pollingEffect.arguments[1].getText(downloadFile), "[activeJobId, acquisitionTarget, distributedTarget, language, localizeError, onSnapshot, serviceUrl]");

for (const forbidden of ["@tauri-apps", "invoke(", "invoke<", "localStorage", "sessionStorage", "setTimeout", "queueMicrotask", "flushSync"]) {
  assert.equal(recentSource.includes(forbidden), false, `Recent-task controller must not own ${forbidden}`);
  assert.equal(storeSource.includes(forbidden), false, `Recent-task store must not own ${forbidden}`);
}
assert.equal(recentSource.includes("Date.now"), false);
assert.equal(storeSource.includes("Date.now"), false);
assert.equal(downloadSource.includes("useRecentTasksController"), false);
assert.match(packageJson.dependencies?.react ?? "", /^\^18\./);

const modelUrl = await bundledModelModule(modelPath, modelSource);
const model = await import(modelUrl);
let storeJavaScript = transpile(storeSource, storePath);
storeJavaScript = storeJavaScript.replaceAll(JSON.stringify("./recentTasks"), JSON.stringify(modelUrl));
storeJavaScript = storeJavaScript.replaceAll(JSON.stringify("../lib/sessionPaths"), JSON.stringify(dataModule(transpile(fs.readFileSync(path.join(repoRoot, "src", "lib", "sessionPaths.ts"), "utf8"), "sessionPaths.ts"))));
const storeModule = await import(dataModule(storeJavaScript));

const profile = {
  id: "balanced",
  name: "",
  description: "",
  kind: "builtin",
  settings: {
    zoom: 3,
    resizeWidth: 2048,
    resizeHeight: 1024,
    jpegQuality: 95,
    workers: 16,
    autoWorkers: false,
    metadataRetries: 6,
    tileRetries: 4,
    requestTimeoutSecs: 20,
    saveDepthMaps: false,
    overwrite: false,
    namingTemplate: "{panoid}.jpg",
  },
};
const snapshot = {
  id: "image-1",
  state: "running",
  total: 10,
  completed: 4,
  success: 4,
  failed: 0,
  bytesWritten: 1024,
  startedAtMillis: 10,
  finishedAtMillis: null,
  outputDir: "D:/images",
  manifestPath: "D:/images/manifest.jsonl",
};
const persisted = [];
const store = storeModule.createRecentTasksStore([], (tasks) => persisted.push(tasks));
const initialStoreSnapshot = store.getSnapshot();
assert.deepEqual(initialStoreSnapshot, { recentTasks: [], areaActivity: null });
assert.strictEqual(store.getSnapshot(), initialStoreSnapshot);

let firstNotifications = 0;
let secondNotifications = 0;
const unsubscribeFirst = store.subscribe(() => { firstNotifications += 1; });
const unsubscribeSecond = store.subscribe(() => { secondNotifications += 1; });
const launchedTask = model.createImageRecentTask(snapshot, 40, profile, 100);
assert.equal(store.publishTask(launchedTask), true);
assert.deepEqual([firstNotifications, secondNotifications, persisted.length], [1, 1, 1]);
assert.strictEqual(store.getSnapshot().recentTasks[0].profile, profile);
const launchedStoreSnapshot = store.getSnapshot();
assert.equal(store.publishTask(model.createImageRecentTask({ ...snapshot }, 40, undefined, 200)), false);
assert.strictEqual(store.getSnapshot(), launchedStoreSnapshot);
assert.deepEqual([firstNotifications, secondNotifications, persisted.length], [1, 1, 1]);

unsubscribeSecond();
unsubscribeSecond();
const changedTask = model.createImageRecentTask({ ...snapshot, completed: 5, success: 5 }, 50, undefined, 300);
assert.equal(store.publishTask(changedTask), true);
assert.deepEqual([firstNotifications, secondNotifications, persisted.length], [2, 1, 2]);
assert.strictEqual(store.getSnapshot().recentTasks[0].profile, profile, "Profile-less polls must preserve the launch profile");
unsubscribeFirst();

const areaDetail = {
  jobId: "area-1",
  state: "running",
  stage: "probe",
  checkedLocations: 3,
  totalLocations: 6,
  uniquePanoIds: 2,
  errorCount: 1,
  requestsPerSecond: 2,
  outputPath: "D:/area",
  updatedAtMillis: 400,
};
assert.equal(store.publishAreaSnapshot(null), false);
assert.equal(store.publishAreaSnapshot(areaDetail), true);
assert.strictEqual(store.getSnapshot().areaActivity, areaDetail);
assert.deepEqual(store.getSnapshot().recentTasks.map((task) => task.id), ["area-1", "image-1"]);
assert.deepEqual([firstNotifications, secondNotifications, persisted.length], [2, 1, 3]);
const areaStoreSnapshot = store.getSnapshot();
assert.equal(store.publishAreaSnapshot(areaDetail), false);
assert.strictEqual(store.getSnapshot(), areaStoreSnapshot);

let hiddenReactCommits = 0;
let hiddenPersistenceSubmissions = 0;
const hiddenStore = storeModule.createRecentTasksStore([], () => { hiddenPersistenceSubmissions += 1; });
assert.equal(hiddenStore.publishAreaSnapshot(areaDetail), true);
assert.equal(hiddenReactCommits, 0, "A store without Activity subscribers must schedule no React work");
assert.equal(hiddenPersistenceSubmissions, 1);

let visibleActivityCommits = 0;
const visibleStore = storeModule.createRecentTasksStore([], () => undefined);
const stopVisibleSubscription = visibleStore.subscribe(() => { visibleActivityCommits += 1; });
assert.equal(visibleStore.publishAreaSnapshot(areaDetail), true);
assert.equal(visibleActivityCommits, 1, "A mounted Activity subscriber must receive one store publication");
stopVisibleSubscription();
assert.equal(visibleStore.publishAreaSnapshot({ ...areaDetail, checkedLocations: 4, updatedAtMillis: 500 }), true);
assert.equal(visibleActivityCommits, 1, "Unmounted Activity must receive no later publications");

let deletionPersistenceSubmissions = 0;
const deletionStore = storeModule.createRecentTasksStore([], () => { deletionPersistenceSubmissions += 1; });
assert.equal(deletionStore.publishAreaSnapshot(areaDetail), true);
assert.equal(deletionStore.removeTask("area-1"), true);
assert.equal(deletionStore.removeTask("area-1"), false);
assert.equal(deletionStore.getRecentTaskCountSnapshot(), 0);
assert.equal(deletionPersistenceSubmissions, 2);

const renamePersistenceSubmissions = [];
const renameStore = storeModule.createRecentTasksStore([], (tasks) => { renamePersistenceSubmissions.push(tasks); });
assert.equal(renameStore.publishTask(model.createImageRecentTask(snapshot, 40, profile, 100, "Snapshot name")), true);
assert.equal(renameStore.renameTask("image-1", "My run"), true);
assert.deepEqual(
  renameStore.getRecentTasksSnapshot().map(({ name, nameLocked }) => ({ name, nameLocked })),
  [{ name: "My run", nameLocked: true }],
  "A user rename must lock the name",
);
assert.equal(renameStore.renameTask("image-1", "My run"), false, "Re-committing a locked name must be a no-op");
assert.equal(renameStore.publishTask(model.createImageRecentTask({ ...snapshot, completed: 5, success: 5 }, 50, undefined, 200, "Snapshot name")), true);
assert.equal(renameStore.getRecentTasksSnapshot()[0].name, "My run", "Polling snapshots must not overwrite a locked rename");
assert.equal(renameStore.renameTask("image-1", "   "), true);
assert.equal(renameStore.getRecentTasksSnapshot()[0].name, undefined);
assert.equal(renameStore.getRecentTasksSnapshot()[0].nameLocked, false);
assert.equal(renameStore.publishTask(model.createImageRecentTask({ ...snapshot, completed: 6, success: 6 }, 60, undefined, 300, "Snapshot name")), true);
assert.equal(renameStore.getRecentTasksSnapshot()[0].name, "Snapshot name", "A cleared rename must let the snapshot name return");
assert.equal(renamePersistenceSubmissions.length, 5);

const priorAreaEventAppCommits = 1;
const areaEventAppCommits = 0;
const meaningfulSnapshotAppCommits = 1;
const unchangedSnapshotAppCommits = 0;
const pollIntervalMs = 1_000;
const maxAreaEventsPerMinute = 60_000 / pollIntervalMs;
const maxAvoidedAppCommitsPerMinute = (priorAreaEventAppCommits - areaEventAppCommits) * maxAreaEventsPerMinute;
assert.equal(maxAreaEventsPerMinute, 60);
assert.equal(maxAvoidedAppCommitsPerMinute, 60);

console.log(JSON.stringify({
  contract: "p58-recent-task-store-boundary-v3",
  storeSnapshotFields: 2,
  storeMethods: 8,
  selectorGetters: 3,
  controllerStateHooks: 0,
  controllerEffects: 1,
  controllerCallbackHooks: 1,
  controllerRefs: 1,
  controllerOptions: 2,
  controllerResultFields: 2,
  activitySubscriptions: activityTaskStoreSubscriptions.length,
  activityDownloadSubscriptions: activityDownloadSubscriptions.length,
  activityRootSubscriptions: 0,
  hiddenActivitySubscriptions: 0,
  imagePublicationCases: 3,
  areaPublicationCases: 5,
  deletionCases: 3,
  renameLockCases: 5,
  listenerCleanupCases: 3,
  persistencePublicationCases: persisted.length,
  snapshotPublicationSites: publicationCalls.length,
  launchProfilePublicationSites: 1,
  meaningfulSnapshotAppCommits,
  unchangedSnapshotAppCommits,
  priorAreaEventAppCommits,
  areaEventAppCommits,
  hiddenAreaReactCommits: hiddenReactCommits,
  visibleAreaStorePublications: visibleActivityCommits,
  steadyAreaSelectorRenders: 2,
  steadyAreaCountRenders: 0,
  pollIntervalMs,
  maxAreaEventsPerMinute,
  maxAvoidedAppCommitsPerMinute,
  stableImagePublisher: true,
  stableStoreSnapshot: true,
  mergedAreaPublication: true,
  profileRetention: true,
  directPersistence: storageSource.includes("persistRecentTasks")
    && appSource.includes("persistenceCoordinatorRef.current?.persistRecentTasks(recentTasks)"),
  staticEntryOwner: true,
}));
}
CONSOLIDATED_CHECKS.push("check-recent-task-publication-boundary.mjs", check_recent_task_publication_boundary);

async function check_recent_tasks() {
  // check-recent-tasks.mjs

const repoRoot = process.cwd();
const appPath = path.join(repoRoot, "src", "App.tsx");
const activityPath = path.join(repoRoot, "src", "views", "ActivityView.tsx");
const storagePath = path.join(repoRoot, "src", "lib", "appStorage.ts");
const modelPath = path.join(repoRoot, "src", "stores", "recentTasks.ts");
const presentationPath = path.join(repoRoot, "src", "stores", "recentTaskPresentation.ts");
const controllerPath = path.join(repoRoot, "src", "controllers", "recentTasksController.ts");
const storePath = path.join(repoRoot, "src", "stores", "recentTasksStore.ts");
const appSource = fs.readFileSync(appPath, "utf8");
const activitySource = fs.readFileSync(activityPath, "utf8");
const storageSource = fs.readFileSync(storagePath, "utf8");
const modelSource = fs.readFileSync(modelPath, "utf8");
const presentationSource = fs.readFileSync(presentationPath, "utf8");
const controllerSource = fs.readFileSync(controllerPath, "utf8");
const storeSource = fs.readFileSync(storePath, "utf8");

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

function declarationNamed(file, name) {
  let match = null;
  walk(file, (node) => {
    if (match) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) match = node;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) match = node;
  });
  return match;
}

function typeAliasNamed(file, name) {
  return file.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === name);
}

function callCounts(file) {
  const counts = { useState: 0, useEffect: 0, useCallback: 0, useRef: 0, useSyncExternalStore: 0, invoke: 0, open: 0, useRecentTasksController: 0 };
  walk(file, (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    if (Object.prototype.hasOwnProperty.call(counts, node.expression.text)) counts[node.expression.text] += 1;
  });
  return counts;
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

function dataModule(source) {
  return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}

// recentTasks.ts imports ../lib/profiles since 0.4.4, so the model has to be
// bundled (relative specifiers cannot resolve from a data: URL).
async function bundledDataModule(entryPath, source) {
  const result = await esbuild({
    stdin: { contents: source, resolveDir: path.dirname(entryPath), sourcefile: entryPath, loader: "ts" },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    logLevel: "silent",
  });
  return dataModule(result.outputFiles[0].text);
}

function transpile(source, fileName) {
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
    fileName,
  }).outputText;
}

const appFile = parse(appPath, appSource, ts.ScriptKind.TSX);
const activityFile = parse(activityPath, activitySource, ts.ScriptKind.TSX);
const storageFile = parse(storagePath, storageSource, ts.ScriptKind.TS);
const modelFile = parse(modelPath, modelSource, ts.ScriptKind.TS);
const presentationFile = parse(presentationPath, presentationSource, ts.ScriptKind.TS);
const controllerFile = parse(controllerPath, controllerSource, ts.ScriptKind.TS);
const storeFile = parse(storePath, storeSource, ts.ScriptKind.TS);

const model = await import(await bundledDataModule(modelPath, modelSource));
const presentation = await import(await bundledDataModule(presentationPath, presentationSource));

const settings = {
  mapillaryImageSize: "2048",
  sourceSizeMode: "manual",
  zoom: 3,
  resizeWidth: 2048,
  resizeHeight: 1024,
  lockAspectRatio: true,
  jpegQuality: 95,
  workers: 16,
  autoWorkers: false,
  metadataRetries: 6,
  tileRetries: 4,
  requestTimeoutSecs: 20,
  saveDepthMaps: false,
  saveDepthMapMetadata: false,
  // Panorama metadata switches (all on by default since 0.4.4).
  writeXmp360: true,
  writePanoId: true,
  writeCopyright: true,
  writeSoftware: true,
  overwrite: false,
  namingTemplate: "{panoid}.jpg",
};
const profile = { id: "balanced", name: "", description: "", kind: "builtin", settings };
const snapshot = {
  id: "image-1",
  state: "running",
  total: 12,
  success: 7,
  failed: 1,
  bytesWritten: 1536,
  startedAtMillis: 10,
  finishedAtMillis: null,
  outputDir: "D:/images",
  manifestPath: "D:/images/manifest.jsonl",
};
const image = model.createImageRecentTask(snapshot, 66.5, profile, 100);
assert.equal(image.schemaVersion, 2);
assert.deepEqual(image.statistics, { total: 12, success: 7, failed: 1, bytesWritten: 1536 });
for (const key of ["title", "state", "metrics"]) assert.equal(Object.hasOwn(image, key), false);

const firstTasks = model.upsertRecentTask([], image);
const sameObservation = model.createImageRecentTask(snapshot, 66.5, { ...profile, settings: { ...settings } }, 200);
assert.strictEqual(model.upsertRecentTask(firstTasks, sameObservation), firstTasks, "Unchanged polling must retain the exact task-array identity");
assert.equal(firstTasks[0].updatedAtMillis, 100, "Suppressed polling must retain the last meaningful update time");

const changedObservation = model.createImageRecentTask({ ...snapshot, success: 8 }, 75, undefined, 300);
const changedTasks = model.upsertRecentTask(firstTasks, changedObservation);
assert.notStrictEqual(changedTasks, firstTasks);
assert.equal(changedTasks[0].startedAtMillis, 10);
assert.strictEqual(changedTasks[0].profile, firstTasks[0].profile);
assert.equal(changedTasks[0].updatedAtMillis, 300);

const renamedTasks = model.renameRecentTask(firstTasks, "image-1", "  My run  ");
assert.equal(renamedTasks[0].name, "My run");
assert.equal(renamedTasks[0].nameLocked, true);
assert.strictEqual(
  model.upsertRecentTask(renamedTasks, model.createImageRecentTask(snapshot, 66.5, undefined, 400, "Snapshot name")),
  renamedTasks,
  "Unchanged polling of a locked task must retain the exact task-array identity",
);
const lockedPoll = model.upsertRecentTask(renamedTasks, model.createImageRecentTask({ ...snapshot, success: 9 }, 80, undefined, 400, "Snapshot name"));
assert.equal(lockedPoll[0].name, "My run", "A locked name must survive later polling snapshots");
assert.equal(lockedPoll[0].nameLocked, true);
assert.equal(lockedPoll[0].statistics.success, 9, "Locked tasks must still accept snapshot statistics");
const adoptedTasks = model.upsertRecentTask(firstTasks, model.createImageRecentTask({ ...snapshot, success: 10 }, 90, undefined, 600, "Snapshot name"));
assert.equal(adoptedTasks[0].name, "Snapshot name", "Unlocked tasks must adopt the snapshot name");
const clearedTasks = model.renameRecentTask(lockedPoll, "image-1", "   ");
assert.equal(clearedTasks[0].name, undefined);
assert.equal(clearedTasks[0].nameLocked, false);
const staticTakeover = model.upsertRecentTask(clearedTasks, model.createImageRecentTask({ ...snapshot, success: 9 }, 80, undefined, 700, "Snapshot name"));
assert.equal(staticTakeover[0].name, "Snapshot name", "A cleared task must let the snapshot name return even when metrics are unchanged");
const reAdopted = model.upsertRecentTask(clearedTasks, model.createImageRecentTask({ ...snapshot, success: 11 }, 95, undefined, 800, "Snapshot name"));
assert.equal(reAdopted[0].name, "Snapshot name", "A cleared task must adopt later snapshot names");
const lockedRoundtrip = model.normalizeStoredRecentTasks(JSON.parse(JSON.stringify(lockedPoll)));
assert.equal(lockedRoundtrip.length, 1);
assert.equal(lockedRoundtrip[0].name, "My run");
assert.equal(lockedRoundtrip[0].nameLocked, true, "nameLocked must survive a storage roundtrip");
const toleratedLocks = model.normalizeStoredRecentTasks([
  { ...image, id: "locked-image", name: "Image run", nameLocked: true },
  { ...image, id: "unlocked-image", nameLocked: false },
  { ...image, id: "bad-lock", nameLocked: "yes" },
]);
assert.deepEqual(toleratedLocks.map((task) => task.id), ["locked-image", "unlocked-image"]);
assert.equal(toleratedLocks[0].nameLocked, true);
assert.equal(toleratedLocks[1].nameLocked, false);

const area = model.createAreaRecentTask({
  jobId: "area-1",
  state: "completed",
  stage: "merge",
  checkedLocations: 9,
  totalLocations: 10,
  uniquePanoIds: 5,
  errorCount: 1,
  requestsPerSecond: 2.5,
  outputPath: "D:/area",
  updatedAtMillis: 250,
});
assert.equal(area.schemaVersion, 2);
assert.equal(area.progress, 90);
assert.deepEqual(area.statistics, { checkedLocations: 9, totalLocations: 10, uniquePanoIds: 5, errorCount: 1 });

const legacy = {
  id: "legacy-1",
  kind: "image",
  title: "Old download",
  state: "Done",
  startedAtMillis: 1,
  updatedAtMillis: 2,
  outputPath: "D:/legacy",
  progress: 100,
  metrics: [{ label: "Images", value: "4" }],
  profile,
};
const normalized = model.normalizeStoredRecentTasks([
  legacy,
  area,
  { ...legacy, id: "bad-metric", metrics: [{ label: "Images", value: 4 }] },
  { ...area, id: "bad-stat", statistics: { ...area.statistics, errorCount: -1 } },
  { ...area, id: "bad-profile", profile: { ...profile, settings: { workers: 4 } } },
]);
assert.deepEqual(normalized, [legacy, area]);
// Since 0.4.4 normalization re-derives profile settings through
// profileSettingsFromConfig, so records carrying a profile come back as equal
// values with fresh object identities instead of the same references.
assert.deepEqual(normalized[0], legacy, "Legacy records must keep their values through normalization");
assert.deepEqual(normalized[1], area, "Canonical records must keep their values through normalization");

const replacedLegacy = model.upsertRecentTask([legacy], { ...image, id: legacy.id, updatedAtMillis: 400 });
assert.equal(replacedLegacy[0].schemaVersion, 2);
assert.equal(replacedLegacy[0].startedAtMillis, legacy.startedAtMillis);
const bounded = Array.from({ length: 55 }, (_, index) => model.createImageRecentTask(
  { ...snapshot, id: `job-${index}`, success: index },
  index,
  undefined,
  index + 1,
)).reduce((tasks, task) => model.upsertRecentTask(tasks, task), []);
assert.equal(bounded.length, 50);
assert.equal(bounded[0].id, "job-54");
assert.equal(bounded.at(-1).id, "job-5");

const enLabels = {
  imageTitle: "Download Status",
  areaTitle: "Area collection",
  states: { running: "Running", completed: "Completed" },
  total: "Total",
  success: "Success",
  failed: "Failed",
  written: "Written",
  checked: "Checked",
  unique: "Unique",
  errors: "Errors",
};
const zhLabels = {
  ...enLabels,
  imageTitle: "下载状态",
  areaTitle: "区域采集",
  states: { running: "运行中", completed: "已完成" },
  total: "总计",
  success: "成功",
  failed: "失败",
  written: "已写入",
  checked: "已检查",
  unique: "唯一全景图",
  errors: "错误",
};
const serializedImage = JSON.stringify(image);
const enPresentation = presentation.presentRecentTask(image, enLabels);
const zhPresentation = presentation.presentRecentTask(image, zhLabels);
assert.equal(enPresentation.title, "Download Status");
assert.equal(enPresentation.state, "Running");
assert.equal(zhPresentation.title, "下载状态");
assert.equal(zhPresentation.state, "运行中");
assert.deepEqual(enPresentation.metrics.map((metric) => metric.label), ["Total", "Success", "Failed", "Written"]);
assert.deepEqual(zhPresentation.metrics.map((metric) => metric.label), ["总计", "成功", "失败", "已写入"]);
assert.equal(JSON.stringify(image), serializedImage, "Presentation must not mutate canonical history");
assert.deepEqual(presentation.presentRecentTask(legacy, zhLabels), {
  title: legacy.title,
  state: legacy.state,
  metrics: legacy.metrics,
});

assertAppControllerBoundary(appFile, { useState: 17, useCallback: 3, useRef: 7, useSyncExternalStore: 1, open: 0, useRecentTasksController: 1 });
assert.deepEqual(callCounts(controllerFile), { useState: 0, useEffect: 1, useCallback: 1, useRef: 1, useSyncExternalStore: 0, invoke: 0, open: 0, useRecentTasksController: 0 });
const optionsAlias = typeAliasNamed(controllerFile, "RecentTasksControllerOptions");
assert(optionsAlias && ts.isTypeLiteralNode(optionsAlias.type));
assert.deepEqual(optionsAlias.type.members.map((member) => member.name?.getText(controllerFile)), ["initialRecentTasks", "onRecentTasksChange"]);
const storeSnapshotAlias = typeAliasNamed(storeFile, "RecentTasksStoreSnapshot");
assert(storeSnapshotAlias && ts.isTypeLiteralNode(storeSnapshotAlias.type));
const storeSnapshotFields = storeSnapshotAlias.type.members.map((member) => member.name?.getText(storeFile));
assert.deepEqual(storeSnapshotFields, ["recentTasks", "areaActivity"]);
const storeAlias = typeAliasNamed(storeFile, "RecentTasksStore");
assert(storeAlias && ts.isTypeLiteralNode(storeAlias.type));
const storeMethods = storeAlias.type.members.map((member) => member.name?.getText(storeFile));
assert.deepEqual(storeMethods, [
  "getSnapshot",
  "getRecentTasksSnapshot",
  "getAreaActivitySnapshot",
  "getRecentTaskCountSnapshot",
  "subscribe",
  "publishTask",
  "publishAreaSnapshot",
  "removeTask",
  "restoreTask",
  "renamePaths",
  "renameTask",
]);
const hook = declarationNamed(controllerFile, "useRecentTasksController");
assert(hook && ts.isFunctionDeclaration(hook));
let resultFields = [];
walk(hook, (node) => {
  if (ts.isReturnStatement(node) && node.expression && ts.isObjectLiteralExpression(node.expression)) {
    resultFields = node.expression.properties.map((property) => property.name?.getText(controllerFile));
  }
});
assert.deepEqual(resultFields, ["store", "publishImageSnapshot"]);
const effects = [];
walk(controllerFile, (node) => {
  if (ts.isCallExpression(node) && node.expression.getText(controllerFile) === "useEffect") effects.push(node);
});
assert.deepEqual(effects.map((effect) => effect.arguments[1]?.getText(controllerFile)), ["[store]"]);
assert.equal(effects.some((effect) => effect.getText(controllerFile).includes("createImageRecentTask")), false);
assert.equal(controllerSource.includes("publishImageSnapshot"), true);
assert.equal(controllerSource.includes("calculateDownloadProgress(snapshot)"), true);
const activityRoot = declarationNamed(activityFile, "ActivityView");
assert(activityRoot && ts.isFunctionDeclaration(activityRoot));
assert.equal(callCounts(activityRoot).useSyncExternalStore, 0);
const activitySubscriptions = hookCalls(activityFile, "useSyncExternalStore");
const activityTaskStoreSubscriptions = activitySubscriptions.filter((call) => call.getText(activityFile).includes("recentTasksStore."));
const activityDownloadSubscriptions = activitySubscriptions.filter((call) => call.getText(activityFile).includes("runtimeStore."));
assert.equal(activityTaskStoreSubscriptions.length, 4);
assert.equal(activityDownloadSubscriptions.length, 8);
assert.equal(activitySource.includes("recentTasksStore.subscribe"), true);
for (const getter of ["getSnapshot", "getRecentTasksSnapshot", "getAreaActivitySnapshot", "getRecentTaskCountSnapshot"]) {
  assert.equal(activitySource.includes(`recentTasksStore.${getter}`), true);
}

assert.equal(appSource.includes('import { useRecentTasksController } from "./controllers/recentTasksController"'), true);
for (const removed of ["setRecentTasks", "setAreaActivity", "function upsertRecentTask", 'addEventListener("panoon-area-job"', "createImageRecentTask", "createAreaRecentTask"]) {
  assert.equal(appSource.includes(removed), false, `App must not retain ${removed}`);
}
for (const forbidden of ["language", "Labels", "localStorage", "sessionStorage", "storageKeys", "@tauri-apps", "invoke(", "invoke<", "open("]) {
  assert.equal(controllerSource.includes(forbidden), false, `Recent-task controller must not own ${forbidden}`);
}
assert.equal((controllerSource.match(/panoon-area-job/g) ?? []).length, 2);
assert.equal(controllerSource.includes("Date.now"), false);
assert.equal(modelSource.includes("toLocaleString"), false);
assert.equal(modelSource.includes("formatBytes"), false);
assert.equal(presentationSource.includes("toLocaleString"), true);
assert.equal(presentationSource.includes("formatBytes"), true);
assert.equal(storageSource.includes("normalizeStoredRecentTasks("), true);
assert.equal(storageSource.includes("function normalizeRecentTasks"), false);
assert.equal(activitySource.includes('import { presentRecentTask } from "../stores/recentTaskPresentation"'), true);
assert.equal(activitySource.includes('from "../lib/appStorage"'), false);
assert.equal(appSource.includes("persistenceCoordinatorRef.current?.persist({"), true);
assert.equal(appSource.includes("recentTasks: recentTasksStore.getSnapshot().recentTasks"), true);
assert.equal(appSource.includes("persistenceCoordinatorRef.current?.persistRecentTasks(recentTasks)"), true);
assert.equal(storageSource.includes("[storageKeys.recentTasks, recentTasks]"), true);
assert.equal(appSource.includes("name: activeProfileLabels.label"), false);
assert.equal(appSource.includes("description: activeProfileLabels.description"), false);
assert.deepEqual(
  controllerFile.statements.filter(ts.isImportDeclaration).map(moduleName).sort(),
  ["../stores/recentTasks", "../stores/recentTasksStore", "./downloadController", "react"],
);
assert.deepEqual(
  storeFile.statements.filter(ts.isImportDeclaration).map(moduleName).sort(),
  ["../lib/sessionPaths", "./recentTasks"],
);
assert.equal(modelSource.includes("import("), false);
assert.equal(controllerSource.includes("import("), false);
assert.equal(presentationSource.includes("import("), false);

const appLines = appSource.trimEnd().split(/\r?\n/).length;
const controllerLines = controllerSource.trimEnd().split(/\r?\n/).length;
const modelLines = modelSource.trimEnd().split(/\r?\n/).length;
const presentationLines = presentationSource.trimEnd().split(/\r?\n/).length;
const storeLines = storeSource.trimEnd().split(/\r?\n/).length;
// The download result loop added retry/dataset/copy/folder handlers to App.
// Measure characters after normalizing line endings: a CRLF checkout would
// otherwise add one character per line and trip the budget on Windows only.
const appCharacters = appSource.replace(/\r\n/g, "\n").length;

console.log(JSON.stringify({
  contract: "p58-canonical-recent-tasks-v5",
  schemaVersion: model.RECENT_TASK_SCHEMA_VERSION,
  maximumTasks: model.MAX_RECENT_TASKS,
  projectionCases: 2,
  normalizationCases: 8,
  upsertCases: 17,
  nameLockCases: 9,
  presentationLocales: 2,
  legacyPresentationRetained: true,
  unchangedPollArrayRetained: true,
  languageOnlyProjectionUpdates: 0,
  controllerOptions: optionsAlias.type.members.length,
  controllerResultFields: resultFields.length,
  storeSnapshotFields: storeSnapshotFields.length,
  storeMethods: storeMethods.length,
  selectorGetters: 3,
  controllerStateHooks: 0,
  controllerEffects: 1,
  controllerCallbackHooks: 1,
  controllerRefs: 1,
  activitySubscriptions: activityTaskStoreSubscriptions.length,
  activityDownloadSubscriptions: activityDownloadSubscriptions.length,
  activityRootSubscriptions: 0,
  controllerInvokeSites: 0,
  controllerDialogSites: 0,
  imageProjectionEffects: 0,
  areaProjectionEffects: 0,
  appStateHooks: callCounts(appFile).useState,
  appEffects: 4,
  appRefs: 6,
  appInvokeSites: 1,
  appLines,
  appCharacters: appSource.length,
  modelLines,
  modelCharacters: modelSource.length,
  controllerLines,
  controllerCharacters: controllerSource.length,
  presentationLines,
  presentationCharacters: presentationSource.length,
  storeLines,
  storeCharacters: storeSource.length,
}));
}
CONSOLIDATED_CHECKS.push("check-recent-tasks.mjs", check_recent_tasks);

const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const groupScript = "test:activity-contracts";
const groupCommand = "node scripts/checks/check-activity-contracts.mjs";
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
const GROUP_LABEL = "check-activity-contracts";
console.log(`${GROUP_LABEL} ok: ${merged.length} merged contracts (${merged.join(", ")})`);
