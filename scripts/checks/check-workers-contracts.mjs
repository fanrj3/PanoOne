// Consolidated verification check: check-workers-contracts.
// Merged from: check-workers-controller.mjs, check-workers-runtime-selector-boundary.mjs, check-service-health-demand.mjs, check-toast-controller.mjs, check-preferences-controller.mjs, check-update-runtime.mjs.
// Each contract keeps its original assertions; the shared runner stops at the
// first failing contract and names the module it came from.
import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import path from "node:path";
import { readDesktopRustSource } from "./lib/desktop-rust-source.mjs";
import ts from "typescript";
import { assertAppControllerBoundary } from "./lib/app-controller-check.mjs";
import { build } from "esbuild";
import { pathToFileURL } from "node:url";

const CONSOLIDATED_CHECKS = [];

async function check_workers_controller() {
  // check-workers-controller.mjs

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

function countText(source, value) {
  return source.split(value).length - 1;
}

const repoRoot = process.cwd();
const appPath = path.join(repoRoot, "src", "App.tsx");
const workersPath = path.join(repoRoot, "src", "views", "WorkersView.tsx");
const workersCssPath = path.join(repoRoot, "src", "views", "WorkersView.css");
const nodeWorkbenchPath = path.join(repoRoot, "src", "views", "NodeWorkbench.tsx");
const sessionWorkspacePath = path.join(repoRoot, "src", "views", "SessionWorkspace.tsx");
const controllerPath = path.join(repoRoot, "src", "controllers", "workersController.ts");
const rustPath = path.join(repoRoot, "src-tauri", "src", "lib.rs");
const appSource = fs.readFileSync(appPath, "utf8");
const workersSource = fs.readFileSync(workersPath, "utf8");
const workersCssSource = fs.readFileSync(workersCssPath, "utf8");
const nodeWorkbenchSource = fs.readFileSync(nodeWorkbenchPath, "utf8");
const sessionWorkspaceSource = fs.readFileSync(sessionWorkspacePath, "utf8");
const sessionRunnerPath = path.join(repoRoot, "src", "views", "sessionDownloadRunner.ts");
const sessionRunnerSource = fs.readFileSync(sessionRunnerPath, "utf8");
const controllerSource = fs.readFileSync(controllerPath, "utf8");
const rustSource = readDesktopRustSource(repoRoot);
const appFile = ts.createSourceFile(appPath, appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const workersFile = ts.createSourceFile(workersPath, workersSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const controllerFile = ts.createSourceFile(controllerPath, controllerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

invariant(appFile.parseDiagnostics.length === 0, "App.tsx must parse for the Workers controller check");
invariant(workersFile.parseDiagnostics.length === 0, "WorkersView.tsx must parse for the Workers controller check");
invariant(controllerFile.parseDiagnostics.length === 0, "workersController.ts must parse without diagnostics");

const controllerJavaScript = ts.transpileModule(controllerSource, {
  compilerOptions: {
    module: ts.ModuleKind.ES2022,
    target: ts.ScriptTarget.ES2020,
  },
  fileName: controllerPath,
}).outputText;
const controllerUrl = `data:text/javascript;base64,${Buffer.from(controllerJavaScript).toString("base64")}`;
const {
  WORKERS_POLL_INTERVAL_MS,
  applyDistributedWorkerControlResponse,
  createWorkersRuntimeStore,
  updateWorkersSetup,
} = await import(controllerUrl);

function worker(nodeId, overrides = {}) {
  return {
    nodeId,
    name: `Worker ${nodeId}`,
    version: "0.1.0",
    state: "idle",
    pauseRequested: false,
    controlUpdatedAtMillis: 10,
    online: true,
    heartbeatAgeMillis: 20,
    capacity: { maxWorkers: 8, maxBytesPerSecond: null },
    current: null,
    metrics: {
      bytesPerSecond: 0,
      imagesPerMinute: 0,
      success: 0,
      failed: 0,
      lastHeartbeatMillis: 30,
    },
    ...overrides,
  };
}

function setupState(overrides = {}) {
  return {
    controllerUrl: "http://127.0.0.1:8787",
    pairingCode: "PANOON-DEV-PAIR",
    nodeName: "Local worker",
    maxWorkers: 8,
    proxyPort: 7717,
    storageMode: "shared-folder",
    outputDir: "C:/panoramas",
    storageValidation: { path: "C:/panoramas", exists: true, isDir: true, writable: true, mode: "shared-folder", message: "ready" },
    ...overrides,
  };
}

function runtimeState(overrides = {}) {
  return {
    distributedWorkers: {
      workers: [worker("alpha"), worker("beta", { state: "running" })],
      summary: { total: 2, online: 2, running: 1, paused: 0 },
      compatibility: { workerControl: { pauseResume: true, pauseMode: "graceful" } },
      serverTimeMillis: 100,
    },
    busy: false,
    controlNodeId: null,
    ...overrides,
  };
}

assert.equal(WORKERS_POLL_INTERVAL_MS, 2_000);
const currentSetup = setupState();
const renamedState = updateWorkersSetup(currentSetup, { nodeName: "Renamed" });
assert.notEqual(renamedState, currentSetup);
assert.equal(renamedState.nodeName, "Renamed");
assert.equal(renamedState.storageValidation, currentSetup.storageValidation);
assert.equal(currentSetup.nodeName, "Local worker");
assert.equal(updateWorkersSetup(currentSetup, { storageMode: "upload-back" }).storageValidation, null);
assert.equal(updateWorkersSetup(currentSetup, { outputDir: "D:/shared" }).storageValidation, null);

const controlResponse = {
  changed: true,
  worker: {
    ...worker("alpha", { state: "paused", pauseRequested: true, controlUpdatedAtMillis: 200 }),
  },
  controller: { action: "pause", retryAfterMillis: 0 },
  serverTimeMillis: 300,
};
delete controlResponse.worker.online;
delete controlResponse.worker.heartbeatAgeMillis;
const currentRuntime = runtimeState();
const controlledState = applyDistributedWorkerControlResponse(currentRuntime, controlResponse);
assert.notEqual(controlledState, currentRuntime);
assert.equal(controlledState.distributedWorkers.workers[0].state, "paused");
assert.equal(controlledState.distributedWorkers.workers[0].online, true);
assert.equal(controlledState.distributedWorkers.workers[0].heartbeatAgeMillis, 20);
assert.equal(controlledState.distributedWorkers.workers[1], currentRuntime.distributedWorkers.workers[1]);
assert.deepEqual(controlledState.distributedWorkers.summary, { total: 2, online: 2, running: 1, paused: 1 });
assert.equal(controlledState.distributedWorkers.compatibility, currentRuntime.distributedWorkers.compatibility);
assert.equal(controlledState.distributedWorkers.serverTimeMillis, 300);
const emptyState = runtimeState({ distributedWorkers: null });
assert.equal(applyDistributedWorkerControlResponse(emptyState, controlResponse), emptyState);

const runtimeStore = createWorkersRuntimeStore(currentRuntime);
const stableStoreMethods = ["getSnapshot", "getBusySnapshot", "subscribe", "update"]
  .map((name) => runtimeStore[name]);
let runtimeNotifications = 0;
const unsubscribeRuntime = runtimeStore.subscribe(() => { runtimeNotifications += 1; });
assert.equal(runtimeStore.update((current) => current), false);
assert.equal(runtimeNotifications, 0);
assert.equal(runtimeStore.update((current) => ({ ...current, busy: true })), true);
assert.equal(runtimeNotifications, 1);
assert.equal(runtimeStore.getBusySnapshot(), true);
assert.deepEqual(["getSnapshot", "getBusySnapshot", "subscribe", "update"].map((name) => runtimeStore[name]), stableStoreMethods);
unsubscribeRuntime();

const appControllerImports = appFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "./controllers/workersController",
);
invariant(appControllerImports.length === 1, "App must have exactly one workersController import");
invariant(appControllerImports[0].importClause?.isTypeOnly === true, "App workersController access must remain type-only");
const appControllerNames = appControllerImports[0].importClause?.namedBindings
  && ts.isNamedImports(appControllerImports[0].importClause.namedBindings)
  ? appControllerImports[0].importClause.namedBindings.elements.map((element) => element.name.text)
  : [];
assert.deepEqual(appControllerNames, ["WorkersSetupState"]);

const workersControllerImports = workersFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "../controllers/workersController",
);
invariant(workersControllerImports.length === 1, "WorkersView must own one workersController runtime import");
invariant(workersControllerImports[0].importClause?.isTypeOnly !== true, "Workers transitions must remain inside the lazy runtime boundary");
invariant(
  controllerFile.statements
    .filter((node) => ts.isImportDeclaration(node))
    .every((node) => node.importClause?.isTypeOnly === true),
  "workersController may depend only on erased type imports",
);

const workersSetup = declarationNamed(appFile, "workersSetup");
invariant(workersSetup, "App must retain one workersSetup hook");
invariant(
  ts.isArrayBindingPattern(workersSetup.name)
    && workersSetup.name.elements.map((element) => element.name.getText(appFile)).join(",") === "workersSetup,setWorkersSetup",
  "App must retain Workers setup through one hook pair",
);
invariant(
  workersSetup.initializer?.getText(appFile).startsWith("useState<WorkersSetupState>"),
  "The retained App state must use WorkersSetupState",
);
const initialState = workersSetup.initializer?.arguments[0];
invariant(initialState && ts.isObjectLiteralExpression(initialState), "Workers setup must have an inline auditable initializer");
const initialFields = initialState.properties.map((property) => property.name?.getText(appFile));
assert.deepEqual(initialFields, [
  "nodeMode",
  "controllerUrl",
  "controllerPort",
  "pairingCode",
  "controllerName",
  "nodeName",
  "maxWorkers",
  "proxyPort",
  "storageMode",
  "outputDir",
  "pairedControllers",
  "storageValidation",
]);

for (const legacyName of [
  "setWorkerControllerUrl",
  "setWorkerPairingCode",
  "setWorkerNodeName",
  "setWorkerMaxWorkers",
  "setWorkerStorageMode",
  "setWorkerOutputDir",
  "setWorkerStorageValidation",
  "setDistributedWorkers",
  "setWorkerBusy",
  "setWorkerControlNodeId",
  "chooseWorkerOutput",
  "validateWorkerStorage",
  "refreshDistributedWorkers",
  "controlDistributedWorker",
  "copyWorkerCommand",
]) invariant(!appSource.includes(legacyName), `App must not retain legacy Workers symbol ${legacyName}`);
for (const command of ["validate_worker_storage_path", "get_distributed_workers", "set_distributed_worker_paused"]) {
  invariant(!appSource.includes(`"${command}"`), `App must not own Workers command ${command}`);
}
invariant(countText(workersSource, '"validate_worker_storage_path"') === 1, "Workers must own one validation command call");
invariant(countText(workersSource, '"get_distributed_workers"') === 1, "Workers must own one shared native list transport");
invariant(countText(workersSource, '"set_distributed_worker_paused"') === 1, "Workers must own one control command call");
invariant(workersSource.includes('fetch(distributedEndpoint(controllerUrl, "/v1/distributed/workers")'), "Web Workers list must use the local controller API");
invariant(workersSource.includes("requestDistributedWorkers(controllerUrl)"), "Polling and refresh must share the runtime-aware list transport");
invariant(!workersSource.includes("summary: { total: 0, online: 0, running: 0, paused: 0 }"), "Web refresh must not fabricate an empty Worker response");
for (const commandPart of [
  '"panoon-worker"',
  '"run"',
  '"--server"',
  '"--pairing-code"',
  '"--name"',
  '"--workers"',
  '"--interval-ms"',
  '"--max-tasks"',
  '"--real"',
  '"--proxy-port"',
  '"--output"',
]) invariant(workersSource.includes(commandPart), `Worker command preview must retain ${commandPart}`);

for (const prop of [
  "workersSetup: WorkersSetupState",
  "onSetWorkersSetup: Dispatch<SetStateAction<WorkersSetupState>>",
  "distributedWorkersSupported: boolean",
  "workersUnitLabel: string",
  "workersLabels: WorkersLabels",
  "onShowToast:",
  "onShowError:",
]) invariant(workersSource.includes(prop), `WorkersViewProps must retain ${prop}`);
for (const removedProp of [
  "onSetControllerUrl:",
  "onSetPairingCode:",
  "onSetNodeName:",
  "onSetMaxWorkers:",
  "onSetStorageMode:",
  "onSetOutputDir:",
  "onChooseOutput:",
  "onValidateStorage:",
  "onCopyCommand:",
  "onRefreshWorkers:",
  "onControlWorker:",
]) invariant(!workersSource.includes(removedProp), `Workers must not expose old controller prop ${removedProp}`);

let pollingEffect = null;
walk(workersFile, (node) => {
  if (
    !pollingEffect
    && ts.isCallExpression(node)
    && node.expression.getText(workersFile) === "useEffect"
    && node.getText(workersFile).includes("requestDistributedWorkers(controllerUrl)")
  ) pollingEffect = node;
});
invariant(pollingEffect, "Workers must own the distributed-worker polling effect");
const pollingSource = pollingEffect.getText(workersFile);
invariant(pollingSource.includes("if (!distributedWorkersSupported) return"), "Unsupported controllers must disable polling");
invariant(!pollingSource.includes("if (!isTauri()) return"), "Web preview must retain Worker polling");
invariant(pollingSource.includes("startVisiblePolling"), "Workers polling must use the shared visible scheduler");
invariant(pollingSource.includes("intervalMs: WORKERS_POLL_INTERVAL_MS"), "Workers polling must use the reviewed interval constant");
invariant(pollingSource.includes("if (!cancelled) workersRuntimeStore.update"), "Late polling responses must be suppressed");
invariant(!pollingSource.includes("onError:"), "Background polling errors must remain quiet");
invariant(pollingSource.includes("cancelled = true"), "Polling cleanup must invalidate the active effect");
invariant(pollingSource.includes("stopPolling()"), "Polling cleanup must stop the scheduler");
invariant(
  pollingSource.includes("[controllerUrl, distributedWorkersSupported]"),
  "Polling must restart only for controller or capability changes",
);

invariant(
  appSource.includes("workerControllerUrl: workersSetup.controllerUrl"),
  "Activity diagnostics must receive the retained controller URL",
);
for (const field of ["nodeMode", "controllerUrl", "controllerPort", "pairingCode", "controllerName", "nodeName", "maxWorkers", "proxyPort", "storageMode", "outputDir"]) {
  invariant(appSource.includes(`${field}: workersSetup.${field}`), `Worker setup persistence must retain ${field}`);
}

for (const command of ["get_distributed_workers", "set_distributed_worker_paused", "validate_worker_storage_path"]) {
  invariant(rustSource.includes(`fn ${command}(`), `Native Workers command ${command} must remain defined`);
  invariant(rustSource.includes(`${command},`), `Native Workers command ${command} must remain registered`);
}
invariant(
  rustSource.includes("if let Some(port) = proxy_port") && rustSource.includes("preflight_worker_proxy(port, 15)"),
  "Integrated GUI Workers must preflight their per-device proxy before launch",
);
invariant(
  rustSource.includes('.arg("--proxy-mode")') && rustSource.includes('.arg("--proxy-url")'),
  "Integrated GUI Workers must pass the preflighted proxy settings to the real Worker",
);

invariant(!nodeWorkbenchSource.includes('value="hybrid"'), "The node UI must expose only controller and Worker roles");
invariant(!nodeWorkbenchSource.includes('value="shared-folder"'), "The node UI must not expose Worker-owned storage");
invariant(!nodeWorkbenchSource.includes('storageMode: workersSetup.storageMode'), "Integrated Workers must not send a storage mode");
invariant(!nodeWorkbenchSource.includes('outputDir: workersSetup.outputDir'), "Integrated Workers must not send a final output path");
const clipboardPath = path.join(repoRoot, "src", "lib", "clipboard.ts");
const clipboardSource = fs.readFileSync(clipboardPath, "utf8");
invariant(clipboardSource.includes('document.execCommand("copy")'), "Command copy must retain a WebView fallback");
invariant(clipboardSource.includes("navigator.clipboard"), "Command copy must retain the async clipboard fallback");
const manualCopySource = fs.readFileSync(path.join(repoRoot, "src", "lib", "manualCopy.ts"), "utf8");
invariant(manualCopySource.includes('from "./clipboard"'), "copyOrShowText must wrap the shared clipboard helper");
invariant(nodeWorkbenchSource.includes('from "../lib/clipboard"') || nodeWorkbenchSource.includes('from "../lib/manualCopy"'), "NodeWorkbench must copy through the shared clipboard helper, directly or via copyOrShowText");
invariant(!nodeWorkbenchSource.includes("switchRole"), "The node page must not retain the global role switch");
invariant(!nodeWorkbenchSource.includes('"start_controller_node"'), "The node page must not start a controller using an unverified stored pairing code");
invariant(nodeWorkbenchSource.includes("currentRuntime.controllerManaged") && nodeWorkbenchSource.includes("worker.online"), "Legacy-code restart must check controller ownership and active Workers");
invariant(nodeWorkbenchSource.includes('"ensure_local_service"') && nodeWorkbenchSource.includes('"get_local_controller_pairing"'), "The node page must start or reuse the local controller and read its actual pairing code");
invariant(nodeWorkbenchSource.includes('pairLanController('), "The node management page must verify code-based LAN pairing before contribution starts");
invariant(nodeWorkbenchSource.includes('"start_worker_node"') && nodeWorkbenchSource.includes('"stop_worker_node"'), "The node management page must support starting and independently stopping contribution");
invariant(sessionWorkspaceSource.includes('createSessionDownloadRunner'), "The download page must consume the extracted download runner");
invariant((sessionRunnerSource.match(/"start_worker_node"/g) ?? []).length === 1, "The extracted download runner must own the instance-level Worker start");
invariant(nodeWorkbenchSource.includes("serverUrl: controllerUrl"), "Read-only node requests must target the local controller URL");
invariant(nodeWorkbenchSource.includes("get_node_runtime_status"), "The node page must render the managed Worker connection status");
invariant(nodeWorkbenchSource.includes('"get_distributed_jobs"'), "The node page must list controller jobs read-only");
invariant(nodeWorkbenchSource.includes('"set_distributed_worker_paused"'), "The node page must retain Worker pause/resume");
invariant(!nodeWorkbenchSource.includes("spacing={0}"), "Separated node role buttons must retain all four borders");
invariant(
  /\.node-mode-switch\s*\{[^}]*width:\s*100%;/s.test(workersCssSource),
  "Node role selection must span the available workbench width",
);

console.log(JSON.stringify({
  contract: "p56-workers-controller-v2",
  retainedStateFields: initialFields.length,
  runtimeStateFields: 5,
  runtimeStoreMethods: 4,
  stableRuntimeStoreMethods: stableStoreMethods.length,
  runtimeStoreNotifications: runtimeNotifications,
  persistedSetupFields: 9,
  appRuntimeImports: 0,
  workerCommandCallSites: 4,
  pollIntervalMs: WORKERS_POLL_INTERVAL_MS,
  pollingConsumers: 1,
  quietPollingErrors: true,
  pureTransitionCases: 6,
  appCommitsPerPoll: 0,
  nativeCommandsRegistered: 3,
  exclusiveNodeRoles: 0,
  instanceWorkerConnections: true,
  controllerOwnedOutput: true,
  clipboardFallback: clipboardSource.includes('document.execCommand("copy")') && clipboardSource.includes("navigator.clipboard"),
}));
}
CONSOLIDATED_CHECKS.push("check-workers-controller.mjs", check_workers_controller);

async function check_workers_runtime_selector_boundary() {
  // check-workers-runtime-selector-boundary.mjs

const repoRoot = process.cwd();
const appPath = path.join(repoRoot, "src", "App.tsx");
const workersPath = path.join(repoRoot, "src", "views", "WorkersView.tsx");
const controllerPath = path.join(repoRoot, "src", "controllers", "workersController.ts");
const appSource = fs.readFileSync(appPath, "utf8");
const workersSource = fs.readFileSync(workersPath, "utf8");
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

function declarationNamed(file, name) {
  let match = null;
  walk(file, (node) => {
    if (match) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) match = node;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) match = node;
    if (
      ts.isVariableDeclaration(node)
      && ts.isArrayBindingPattern(node.name)
      && node.name.elements.some((element) => element.name.getText(file) === name)
    ) match = node;
  });
  return match;
}

function typeFields(file, name) {
  const alias = file.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === name);
  assert(alias && ts.isTypeLiteralNode(alias.type), `${name} must be a type literal`);
  return alias.type.members.map((member) => member.name?.getText(file));
}

function hookCalls(node, name) {
  const calls = [];
  walk(node, (candidate) => {
    if (ts.isCallExpression(candidate) && candidate.expression.getText() === name) calls.push(candidate);
  });
  return calls;
}

function countText(source, value) {
  return source.split(value).length - 1;
}

function moduleName(node) {
  return ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : "";
}

const appFile = parse(appPath, appSource, ts.ScriptKind.TSX);
const workersFile = parse(workersPath, workersSource, ts.ScriptKind.TSX);
const controllerFile = parse(controllerPath, controllerSource, ts.ScriptKind.TS);

const controllerJavaScript = ts.transpileModule(controllerSource, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
  fileName: controllerPath,
}).outputText;
const controllerUrl = `data:text/javascript;base64,${Buffer.from(controllerJavaScript).toString("base64")}`;
const controller = await import(controllerUrl);

function worker(nodeId, overrides = {}) {
  return {
    nodeId,
    name: `Worker ${nodeId}`,
    version: "0.1.0",
    state: "idle",
    pauseRequested: false,
    controlUpdatedAtMillis: 10,
    online: true,
    heartbeatAgeMillis: 20,
    capacity: { maxWorkers: 8, maxBytesPerSecond: null },
    current: null,
    metrics: {
      bytesPerSecond: 0,
      imagesPerMinute: 0,
      success: 0,
      failed: 0,
      lastHeartbeatMillis: 30,
    },
    ...overrides,
  };
}

function distributedWorkers(overrides = {}) {
  return {
    workers: [worker("alpha"), worker("beta", { state: "running" })],
    summary: { total: 2, online: 2, running: 1, paused: 0 },
    compatibility: { workerControl: { pauseResume: true, pauseMode: "graceful" } },
    serverTimeMillis: 100,
    ...overrides,
  };
}

const initialRuntime = {
  distributedWorkers: null,
  busy: false,
  controlNodeId: null,
};
const runtimeStore = controller.createWorkersRuntimeStore(initialRuntime);
const secondStore = controller.createWorkersRuntimeStore();
assert.notEqual(runtimeStore, secondStore);
assert.equal(runtimeStore.getSnapshot(), initialRuntime);
assert.equal(runtimeStore.getBusySnapshot(), false);
assert.deepEqual(Object.keys(runtimeStore), ["getSnapshot", "getBusySnapshot", "subscribe", "update"]);
const methodNames = ["getSnapshot", "getBusySnapshot", "subscribe", "update"];
const methodReferences = methodNames.map((name) => runtimeStore[name]);

let listenerNotifications = 0;
const unsubscribe = runtimeStore.subscribe(() => { listenerNotifications += 1; });
const initialCombined = runtimeStore.getSnapshot();
const initialBusy = runtimeStore.getBusySnapshot();
assert.equal(runtimeStore.update((current) => current), false);
assert.equal(runtimeStore.getSnapshot(), initialCombined);
assert.equal(runtimeStore.getBusySnapshot(), initialBusy);
assert.equal(listenerNotifications, 0);

const pollResponse = distributedWorkers({ serverTimeMillis: 2_000 });
assert.equal(runtimeStore.update((current) => ({ ...current, distributedWorkers: pollResponse })), true);
const pollCombined = runtimeStore.getSnapshot();
assert.notEqual(pollCombined, initialCombined);
assert.equal(pollCombined.distributedWorkers, pollResponse);
assert.equal(runtimeStore.getBusySnapshot(), initialBusy);
assert.equal(listenerNotifications, 1);

assert.equal(runtimeStore.update((current) => ({ ...current, controlNodeId: "alpha" })), true);
const controlCombined = runtimeStore.getSnapshot();
assert.notEqual(controlCombined, pollCombined);
assert.equal(runtimeStore.getBusySnapshot(), initialBusy);
assert.equal(listenerNotifications, 2);

assert.equal(runtimeStore.update((current) => ({ ...current, busy: true })), true);
const busyCombined = runtimeStore.getSnapshot();
assert.notEqual(busyCombined, controlCombined);
assert.notEqual(runtimeStore.getBusySnapshot(), initialBusy);
assert.equal(listenerNotifications, 3);
assert.deepEqual(methodNames.map((name) => runtimeStore[name]), methodReferences);
unsubscribe();
runtimeStore.update((current) => ({ ...current, busy: false }));
assert.equal(listenerNotifications, 3);

const setup = {
  controllerUrl: "http://127.0.0.1:8787",
  pairingCode: "PANOON-DEV-PAIR",
  nodeName: "Local worker",
  maxWorkers: 8,
  proxyPort: 7717,
  storageMode: "shared-folder",
  outputDir: "C:/panoramas",
  storageValidation: { path: "C:/panoramas", writable: true },
};
assert.equal(controller.updateWorkersSetup(setup, { nodeName: "Renamed" }).storageValidation, setup.storageValidation);
assert.equal(controller.updateWorkersSetup(setup, { controllerUrl: "http://127.0.0.1:9000" }).storageValidation, setup.storageValidation);
assert.equal(controller.updateWorkersSetup(setup, { storageMode: "upload-back" }).storageValidation, null);
assert.equal(controller.updateWorkersSetup(setup, { outputDir: "D:/shared" }).storageValidation, null);

const controlResponse = {
  changed: true,
  worker: {
    ...worker("alpha", { state: "paused", pauseRequested: true, controlUpdatedAtMillis: 200 }),
  },
  controller: { action: "pause", retryAfterMillis: 0 },
  serverTimeMillis: 300,
};
delete controlResponse.worker.online;
delete controlResponse.worker.heartbeatAgeMillis;
const beforeControl = { distributedWorkers: distributedWorkers(), busy: false, controlNodeId: "alpha" };
const afterControl = controller.applyDistributedWorkerControlResponse(beforeControl, controlResponse);
assert.notEqual(afterControl, beforeControl);
assert.equal(afterControl.busy, false);
assert.equal(afterControl.controlNodeId, "alpha");
assert.equal(afterControl.distributedWorkers.workers[0].state, "paused");
assert.equal(afterControl.distributedWorkers.workers[1], beforeControl.distributedWorkers.workers[1]);
assert.equal(afterControl.distributedWorkers.compatibility, beforeControl.distributedWorkers.compatibility);
assert.deepEqual(afterControl.distributedWorkers.summary, { total: 2, online: 2, running: 1, paused: 1 });
assert.equal(afterControl.distributedWorkers.serverTimeMillis, 300);

const setupFields = typeFields(controllerFile, "WorkersSetupState");
assert.deepEqual(setupFields, [
  "nodeMode",
  "controllerUrl",
  "controllerPort",
  "pairingCode",
  "controllerName",
  "nodeName",
  "maxWorkers",
  "proxyPort",
  "storageMode",
  "outputDir",
  "pairedControllers",
  "storageValidation",
]);
const runtimeFields = typeFields(controllerFile, "WorkersRuntimeSnapshot");
assert.deepEqual(runtimeFields, ["distributedWorkers", "nodeRuntime", "channel", "busy", "controlNodeId"]);
const storeMethods = typeFields(controllerFile, "WorkersRuntimeStore");
assert.deepEqual(storeMethods, methodNames);
assert.equal(controllerFile.statements.filter((node) => ts.isImportDeclaration(node)).every((node) => node.importClause?.isTypeOnly), true);
assert.equal(controllerSource.includes('from "react"'), false);
assert.equal(controllerSource.includes("export const workersRuntimeStore = createWorkersRuntimeStore()"), true);

const appControllerImports = appFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "./controllers/workersController",
);
assert.equal(appControllerImports.length, 1);
assert.equal(appControllerImports[0].importClause?.isTypeOnly, true);
assert.equal(appControllerImports[0].importClause?.namedBindings.elements[0].name.text, "WorkersSetupState");
const appSetup = declarationNamed(appFile, "workersSetup");
assert(appSetup && ts.isVariableDeclaration(appSetup));
assert.equal(appSetup.initializer?.getText(appFile).startsWith("useState<WorkersSetupState>"), true);
const appSetupInitializer = appSetup.initializer.arguments[0];
assert(appSetupInitializer && ts.isObjectLiteralExpression(appSetupInitializer));
assert.deepEqual(appSetupInitializer.properties.map((property) => property.name?.getText(appFile)), setupFields);
for (const runtimeField of runtimeFields) {
  assert.equal(appSetupInitializer.getText(appFile).includes(runtimeField), false);
}
assert.equal(appSource.includes("workersRuntimeStore"), false);
assert.equal(appSource.includes("workerControllerUrl: workersSetup.controllerUrl"), true);
for (const persistedField of ["nodeMode", "controllerUrl", "controllerPort", "pairingCode", "controllerName", "nodeName", "maxWorkers", "proxyPort", "storageMode", "outputDir"]) {
  assert.equal(appSource.includes(`${persistedField}: workersSetup.${persistedField}`), true);
}
for (const excludedField of ["storageValidation", ...runtimeFields]) {
  assert.equal(appSource.includes(`${excludedField}: workersSetup.${excludedField}`), false);
}

const workersRoot = declarationNamed(workersFile, "WorkersView");
const setupPanel = declarationNamed(workersFile, "WorkersSetupPanel");
const runtimePanel = declarationNamed(workersFile, "WorkersRuntimePanel");
assert(workersRoot && setupPanel && runtimePanel);
assert.equal(hookCalls(workersRoot, "useSyncExternalStore").length, 0);
assert.equal(hookCalls(workersRoot, "useEffect").length, 0);
assert.equal(hookCalls(setupPanel, "useSyncExternalStore").length, 1);
assert.equal(hookCalls(setupPanel, "useEffect").length, 0);
assert.equal(hookCalls(runtimePanel, "useSyncExternalStore").length, 1);
assert.equal(hookCalls(runtimePanel, "useEffect").length, 1);
assert.equal(hookCalls(workersFile, "useSyncExternalStore").length, 2);
assert.equal(hookCalls(workersFile, "useEffect").length, 1);
assert.equal(setupPanel.getText(workersFile).includes("workersRuntimeStore.getBusySnapshot"), true);
assert.equal(runtimePanel.getText(workersFile).includes("workersRuntimeStore.getSnapshot"), true);

const rootSource = workersRoot.getText(workersFile);
assert.equal(countText(rootSource, "<NodeWorkbench"), 1);
assert.equal(countText(rootSource, "<WorkersSetupPanel"), 0);
assert.equal(countText(rootSource, "<WorkersRuntimePanel"), 0);
assert.equal(countText(workersSource, 'className="worker-setup-section"'), 1);
assert.equal(countText(workersSource, 'className="worker-runtime-section"'), 1);
assert.equal(countText(workersSource, 'className="worker-workbench worker-layout"'), 0);
assert.equal(countText(workersSource, 'className="worker-form-grid"'), 1);
assert.equal(countText(workersSource, 'className="worker-storage-panel"'), 1);
assert.equal(countText(workersSource, 'className="worker-command-panel"'), 1);
assert.equal(countText(workersSource, 'className="worker-list"'), 1);
assert.equal(countText(workersSource, 'className="worker-empty"'), 1);

const pollingEffect = hookCalls(runtimePanel, "useEffect")[0];
const pollingSource = pollingEffect.getText(workersFile);
assert.equal(pollingSource.includes("if (!distributedWorkersSupported) return"), true);
assert.equal(pollingSource.includes("if (!isTauri()) return"), false);
assert.equal(pollingSource.includes("startVisiblePolling"), true);
assert.equal(pollingSource.includes("intervalMs: WORKERS_POLL_INTERVAL_MS"), true);
assert.equal(pollingSource.includes("if (!cancelled) workersRuntimeStore.update"), true);
assert.equal(pollingSource.includes("cancelled = true"), true);
assert.equal(pollingSource.includes("stopPolling()"), true);
assert.equal(pollingSource.includes("onError:"), false);
assert.equal(pollingSource.includes("[controllerUrl, distributedWorkersSupported]"), true);
assert.equal(countText(workersSource, '"get_distributed_workers"'), 1);
assert.equal(countText(workersSource, '"validate_worker_storage_path"'), 1);
assert.equal(countText(workersSource, '"set_distributed_worker_paused"'), 1);
assert.equal(workersSource.includes('fetch(distributedEndpoint(controllerUrl, "/v1/distributed/workers")'), true);
assert.equal(workersSource.includes("summary: { total: 0, online: 0, running: 0, paused: 0 }"), false);
assert.equal(workersSource.includes("onSetWorkersState"), false);
assert.equal(workersSource.includes("WorkersState"), false);

const pollIntervalMs = controller.WORKERS_POLL_INTERVAL_MS;
const maxPollEventsPerMinute = 60_000 / pollIntervalMs;
const stableSetupSurfaceGroups = 4;

console.log(JSON.stringify({
  contract: "p56-workers-runtime-selector-boundary-v1",
  setupStateFields: setupFields.length,
  runtimeSnapshotFields: runtimeFields.length,
  runtimeStoreMethods: storeMethods.length,
  stableRuntimeStoreMethodAssertions: methodReferences.length,
  storeInstances: 2,
  publicationCases: 4,
  selectorIdentityAssertions: 8,
  listenerNotifications,
  setupTransitionCases: 4,
  controlTransitionCases: 7,
  appRuntimeStoreImports: 0,
  workersRootSubscriptions: 0,
  workersSelectorSubscriptions: 2,
  setupBusySubscriptions: 1,
  runtimeSnapshotSubscriptions: 1,
  workersRootEffects: 0,
  runtimePanelEffects: 1,
  priorAppCommitsPerPoll: 1,
  appCommitsPerPoll: 0,
  priorWorkersRootRendersPerPoll: 1,
  workersRootRendersPerPoll: 0,
  priorSetupRendersPerPoll: 1,
  setupRendersPerPoll: 0,
  runtimePanelRendersPerPoll: 1,
  stableSetupSurfaceGroups,
  pollIntervalMs,
  maxPollEventsPerMinute,
  maxAvoidedAppCommitsPerMinute: maxPollEventsPerMinute,
  maxAvoidedWorkersRootRendersPerMinute: maxPollEventsPerMinute,
  maxAvoidedSetupRendersPerMinute: maxPollEventsPerMinute,
  maxAvoidedStableSetupSurfaceRendersPerMinute: maxPollEventsPerMinute * stableSetupSurfaceGroups,
  persistedSetupFields: 9,
  runtimeRetainedAcrossNavigation: true,
  hiddenReactSubscriptions: 0,
  frameworkNeutralStore: true,
  staticWorkersOwner: true,
}));
}
CONSOLIDATED_CHECKS.push("check-workers-runtime-selector-boundary.mjs", check_workers_runtime_selector_boundary);

async function check_service_health_demand() {
  // check-service-health-demand.mjs

function invariant(condition, message) {
  if (!condition) throw new Error(message);
}

function walk(node, visit) {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

function declarationNamed(file, name) {
  let match = null;
  walk(file, (node) => {
    if (match) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) match = node;
    if (ts.isVariableDeclaration(node)) {
      if (ts.isIdentifier(node.name) && node.name.text === name) match = node;
      if (
        ts.isArrayBindingPattern(node.name)
        && node.name.elements.some((element) => element.name.getText(file) === name)
      ) match = node;
    }
  });
  return match;
}

function typeAliasNamed(file, name) {
  return file.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === name);
}

function moduleName(node) {
  return ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : "";
}

function importedNames(node) {
  return node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
    ? node.importClause.namedBindings.elements.map((element) => element.name.text).sort()
    : [];
}

function callCounts(file) {
  const counts = { useState: 0, useEffect: 0, useRef: 0, invoke: 0, useServiceHealthController: 0 };
  walk(file, (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    if (Object.prototype.hasOwnProperty.call(counts, node.expression.text)) counts[node.expression.text] += 1;
  });
  return counts;
}

function countText(source, value) {
  return source.split(value).length - 1;
}

const repoRoot = process.cwd();
const appPath = path.join(repoRoot, "src", "App.tsx");
const serviceHealthControllerPath = path.join(repoRoot, "src", "controllers", "serviceHealthController.ts");
const storagePath = path.join(repoRoot, "src", "lib", "appStorage.ts");
const preferencesPath = path.join(repoRoot, "src", "views", "PreferencesView.tsx");
const aboutPath = path.join(repoRoot, "src", "views", "AboutView.tsx");
const activityPath = path.join(repoRoot, "src", "views", "ActivityView.tsx");
const rustPath = path.join(repoRoot, "src-tauri", "src", "lib.rs");
const appSource = fs.readFileSync(appPath, "utf8");
const serviceHealthControllerSource = fs.readFileSync(serviceHealthControllerPath, "utf8");
const storageSource = fs.readFileSync(storagePath, "utf8");
const preferencesSource = fs.readFileSync(preferencesPath, "utf8");
const aboutSource = fs.readFileSync(aboutPath, "utf8");
const activitySource = fs.readFileSync(activityPath, "utf8");
const rustSource = readDesktopRustSource(repoRoot);
const appFile = ts.createSourceFile(appPath, appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const serviceHealthControllerFile = ts.createSourceFile(serviceHealthControllerPath, serviceHealthControllerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const storageFile = ts.createSourceFile(storagePath, storageSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const preferencesFile = ts.createSourceFile(preferencesPath, preferencesSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const aboutFile = ts.createSourceFile(aboutPath, aboutSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const activityFile = ts.createSourceFile(activityPath, activitySource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

for (const [name, file] of [
  ["App.tsx", appFile],
  ["serviceHealthController.ts", serviceHealthControllerFile],
  ["appStorage.ts", storageFile],
  ["PreferencesView.tsx", preferencesFile],
  ["AboutView.tsx", aboutFile],
  ["ActivityView.tsx", activityFile],
]) invariant(file.parseDiagnostics.length === 0, `${name} must parse for the service health demand check`);

const serviceStatusType = typeAliasNamed(serviceHealthControllerFile, "ServiceStatus");
invariant(serviceStatusType?.type && ts.isTypeLiteralNode(serviceStatusType.type), "ServiceStatus must move to the service health controller");
assert.equal(serviceStatusType.type.members.length, 17);
const serviceHealthType = typeAliasNamed(serviceHealthControllerFile, "ServiceHealthState");
invariant(serviceHealthType?.type && ts.isTypeLiteralNode(serviceHealthType.type), "ServiceHealthState must remain an explicit type literal");
assert.deepEqual(
  serviceHealthType.type.members.map((member) => [member.name?.getText(serviceHealthControllerFile), member.type?.getText(serviceHealthControllerFile)]),
  [
    ["status", "ServiceStatus | null"],
    ["error", "string"],
    ["busy", "boolean"],
    ["attempted", "boolean"],
  ],
);
assert.equal(typeAliasNamed(storageFile, "ServiceStatus"), undefined, "Storage must not own ServiceStatus");
assert.equal(typeAliasNamed(storageFile, "ServiceHealthState"), undefined, "Storage must not own ServiceHealthState");

const serviceHealth = declarationNamed(serviceHealthControllerFile, "serviceHealth");
invariant(serviceHealth, "The controller must retain one serviceHealth hook");
invariant(
  ts.isArrayBindingPattern(serviceHealth.name)
    && serviceHealth.name.elements.map((element) => element.name.getText(serviceHealthControllerFile)).join(",") === "serviceHealth,setServiceHealth",
  "Service health must use one state hook pair",
);
invariant(
  serviceHealth.initializer?.getText(serviceHealthControllerFile).startsWith("useState<ServiceHealthState>"),
  "Service health state must use ServiceHealthState",
);
const initialState = serviceHealth.initializer?.arguments[0];
invariant(initialState && ts.isObjectLiteralExpression(initialState), "Service health must have an inline auditable initializer");
assert.deepEqual(
  initialState.properties.map((property) => [property.name?.getText(serviceHealthControllerFile), property.initializer?.getText(serviceHealthControllerFile)]),
  [["status", "null"], ["error", '\"\"'], ["busy", "false"], ["attempted", "false"]],
);
for (const removed of ["setServiceHealth", "setServiceStatus", "setServiceError", "setServiceBusy", "serviceStatusRequestRef", "function refreshServiceStatus("]) {
  invariant(!appSource.includes(removed), `App must not retain ${removed}`);
}

const requestRef = declarationNamed(serviceHealthControllerFile, "requestRef");
invariant(
  requestRef?.initializer?.getText(serviceHealthControllerFile) === "useRef<Promise<ServiceStatus> | null>(null)",
  "The controller must retain one typed in-flight service request ref",
);
const refreshServiceStatus = declarationNamed(serviceHealthControllerFile, "refreshServiceStatus");
invariant(refreshServiceStatus && ts.isFunctionDeclaration(refreshServiceStatus), "The controller must own refreshServiceStatus");
const refreshSource = refreshServiceStatus.getText(serviceHealthControllerFile);
for (const marker of [
  "if (requestRef.current)",
  "await requestRef.current",
  'busy: true, error: "", attempted: true',
  'invoke<ServiceStatus>("check_service_status", { serverUrl })',
  "requestRef.current = request",
  "const status = await request",
  'status, error: ""',
  "error: messageText",
  "requestRef.current = null",
  "busy: false",
]) invariant(refreshSource.includes(marker), `Service refresh must retain ${marker}`);
invariant(
  refreshSource.indexOf("if (requestRef.current)") < refreshSource.indexOf('invoke<ServiceStatus>("check_service_status"'),
  "In-flight checks must be coalesced before another command can start",
);
invariant(
  refreshSource.indexOf("requestRef.current = request") < refreshSource.indexOf("const status = await request"),
  "The service request must be published before awaiting it",
);
invariant(!refreshSource.includes("status: null"), "Refresh failures must not clear the last successful status");
invariant(refreshSource.includes("if (!silent && status.ok)"), "A manual service check must confirm success");
for (const marker of ["if (!silent && !status.ok)", "feedback.showErrorToast(error)"]) {
  invariant(!refreshSource.includes(marker), `Service problems stay on the service status instead of a toast: ${marker}`);
}

const optionsType = typeAliasNamed(serviceHealthControllerFile, "ServiceHealthControllerOptions");
invariant(optionsType?.type && ts.isTypeLiteralNode(optionsType.type), "The controller options must be an explicit type literal");
assert.deepEqual(optionsType.type.members.map((member) => member.name?.getText(serviceHealthControllerFile)), [
  "serverUrl", "language", "serviceLabels", "feedback",
]);
const hook = declarationNamed(serviceHealthControllerFile, "useServiceHealthController");
invariant(hook && ts.isFunctionDeclaration(hook), "The service health hook must be declared");
let resultFields = [];
walk(hook, (node) => {
  if (!ts.isReturnStatement(node) || !node.expression || !ts.isObjectLiteralExpression(node.expression)) return;
  resultFields = node.expression.properties.map((property) => property.name?.getText(serviceHealthControllerFile));
});
assert.deepEqual(resultFields, ["serviceHealth", "refreshServiceStatus", "ensureServiceRunning", "stopService"]);
assertAppControllerBoundary(appFile, { useState: 17, useRef: 7, useServiceHealthController: 1 });
assert.deepEqual(callCounts(serviceHealthControllerFile), { useState: 1, useEffect: 0, useRef: 1, invoke: 3, useServiceHealthController: 0 });

const controllerAdapter = declarationNamed(appFile, "serviceHealthController");
invariant(controllerAdapter?.initializer && ts.isCallExpression(controllerAdapter.initializer), "App must call the service health controller once");
invariant(ts.isObjectLiteralExpression(controllerAdapter.initializer.arguments[0]), "The controller adapter must be an object literal");
assert.deepEqual(controllerAdapter.initializer.arguments[0].properties.map((property) => property.name?.getText(appFile)), [
  "serverUrl", "language", "serviceLabels", "feedback",
]);

const harnessTypeScript = `
export function createServiceHealthHarness(deps) {
  let serviceHealth = { status: null, error: "stale error", busy: false, attempted: false };
  const requestRef = { current: null };
  const feedbackLog = { toasts: [], errors: [] };
  const serverUrl = "http://127.0.0.1:8787";
  const language = "en";
  const serviceLabels = { connected: "Connected", needsAttention: "Needs attention" };
  const invoke = deps.invoke;
  const isTauri = () => true;
  const requestBrowserServiceStatus = () => { throw new Error("browser branch must not run in the desktop harness"); };
  const localizeErrorDescriptionOnDemand = deps.localize;
  const setServiceHealth = (update) => {
    serviceHealth = typeof update === "function" ? update(serviceHealth) : update;
  };
  const feedback = {
    showToast: (...args) => feedbackLog.toasts.push(args),
    showErrorToast: (error) => feedbackLog.errors.push(error),
  };
  ${refreshSource}
  return {
    refreshServiceStatus,
    getState: () => serviceHealth,
    getFeedback: () => feedbackLog,
    getInFlight: () => requestRef.current,
  };
}
`;
const harnessJavaScript = ts.transpileModule(harnessTypeScript, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
  fileName: "service-health-harness.ts",
}).outputText;
const harnessUrl = `data:text/javascript;base64,${Buffer.from(harnessJavaScript).toString("base64")}`;
const { createServiceHealthHarness } = await import(harnessUrl);

function deferredRequest() {
  let resolve;
  let reject;
  const promise = new Promise((resolveRequest, rejectRequest) => {
    resolve = resolveRequest;
    reject = rejectRequest;
  });
  return { promise, resolve, reject };
}

const requests = [];
const harness = createServiceHealthHarness({
  invoke() {
    const request = deferredRequest();
    requests.push(request);
    return request.promise;
  },
  localize: async (error) => `localized: ${error instanceof Error ? error.message : error}`,
});
const healthyStatus = { ok: true, message: "ready", warnings: [] };
const firstCheck = harness.refreshServiceStatus(true);
const coalescedCheck = harness.refreshServiceStatus(true);
assert.equal(requests.length, 1, "Concurrent automatic consumers must share one command");
assert.deepEqual(harness.getState(), { status: null, error: "", busy: true, attempted: true });
assert.equal(harness.getInFlight(), requests[0].promise);
requests[0].resolve(healthyStatus);
await Promise.all([firstCheck, coalescedCheck]);
assert.deepEqual(harness.getState(), { status: healthyStatus, error: "", busy: false, attempted: true });
assert.deepEqual(harness.getFeedback(), { toasts: [], errors: [] });
assert.equal(harness.getInFlight(), null);

const failedRefresh = harness.refreshServiceStatus(false);
assert.equal(requests.length, 2, "A manual refresh after settlement must start a new command");
requests[1].reject(new Error("offline"));
await failedRefresh;
assert.equal(harness.getState().status, healthyStatus, "A failed refresh must preserve the last successful status");
assert.equal(harness.getState().error, "localized: offline");
assert.equal(harness.getState().busy, false);
assert.equal(harness.getFeedback().errors.length, 0, "A failed refresh is shown on the service status, not as a toast");

const manualSuccess = harness.refreshServiceStatus(false);
assert.equal(requests.length, 3);
requests[2].resolve(healthyStatus);
await manualSuccess;
assert.deepEqual(harness.getFeedback().toasts, [["success", "Connected", "ready"]]);

const unhealthyStatus = { ok: false, message: "degraded", warnings: ["quota"] };
const manualWarning = harness.refreshServiceStatus(false);
assert.equal(requests.length, 4);
requests[3].resolve(unhealthyStatus);
await manualWarning;
assert.deepEqual(harness.getState(), { status: unhealthyStatus, error: "", busy: false, attempted: true });
assert.deepEqual(harness.getFeedback().toasts, [["success", "Connected", "ready"]], "An unhealthy result is shown on the service status, not as a toast");

assert.equal(countText(appSource, '"check_service_status"'), 0, "App must not retain a health command site");
assert.equal(countText(serviceHealthControllerSource, '"check_service_status"'), 1, "The controller must own one health command site");

const setActiveView = declarationNamed(appFile, "setActiveView");
invariant(
  setActiveView
    && ts.isVariableDeclaration(setActiveView)
    && ts.isCallExpression(setActiveView.initializer)
    && setActiveView.initializer.expression.getText(appFile) === "useCallback",
  "App must retain the stable authoritative view transition",
);
const viewTransitionSource = setActiveView.getText(appFile);
for (const marker of [
  'nextView === "area" || nextView === "workers" || nextView === "activity"',
  "needsService && !dependencies.serviceAttempted",
  "void dependencies.refreshServiceStatus(true)",
  "setActiveViewState(nextView)",
]) invariant(viewTransitionSource.includes(marker), `The demand transition must retain ${marker}`);
invariant(
  viewTransitionSource.indexOf("void dependencies.refreshServiceStatus(true)") < viewTransitionSource.indexOf("setActiveViewState(nextView)"),
  "Service demand must start before the target view is committed",
);
assert.equal(countText(appSource, "setActiveViewState("), 1, "All view changes must use the authoritative transition wrapper");
assert.equal(countText(appSource, "refreshServiceStatus(true)"), 2, "Only controller startup and the first-demand boundary may start silent checks");
const controllerStartup = declarationNamed(appFile, "ensureLocalController");
invariant(controllerStartup, "App must retain a shared local controller startup boundary");
const controllerStartupSource = controllerStartup.getText(appFile);
const serviceReadyIndex = controllerStartupSource.indexOf('await invoke("ensure_local_service"');
const pairingReadyIndex = controllerStartupSource.indexOf('"get_local_controller_pairing"');
const healthRefreshIndex = controllerStartupSource.indexOf("await refreshServiceStatus(true)");
invariant(
  serviceReadyIndex >= 0 && pairingReadyIndex > serviceReadyIndex && healthRefreshIndex > pairingReadyIndex,
  "Controller startup must refresh service status only after the service and its actual pairing code are ready",
);

function propsSource(file, name) {
  const type = typeAliasNamed(file, name);
  invariant(type, `${name} must remain an explicit type alias`);
  return type.getText(file);
}

const preferencesProps = propsSource(preferencesFile, "PreferencesViewProps");
for (const removedProp of ["serviceHealth:", "serviceLabels:", "onRefreshService:"]) {
  invariant(!preferencesProps.includes(removedProp), `Preferences must not expose service prop ${removedProp}`);
}
for (const marker of ["serviceHealth", "serviceStatus", "serviceError", "serviceBusy", "localizeErrorDescription"]) {
  invariant(!preferencesSource.includes(marker), `Preferences must not retain service logic ${marker}`);
}

const aboutProps = propsSource(aboutFile, "AboutViewProps");
for (const removedProp of ["serviceHealth:", "serviceLabels:", "onRefreshService:"]) {
  invariant(!aboutProps.includes(removedProp), `About must not expose service prop ${removedProp}`);
}
for (const marker of ["serviceHealth", "serviceStatus", "serviceError", "serviceBusy", "localizeErrorDescription"]) {
  invariant(!aboutSource.includes(marker), `About must not retain service logic ${marker}`);
}

const preferencesAdapter = declarationNamed(appFile, "preferencesViewProps")?.getText(appFile) ?? "";
const aboutAdapter = declarationNamed(appFile, "aboutViewProps")?.getText(appFile) ?? "";
for (const adapter of [preferencesAdapter, aboutAdapter]) {
  for (const removedProjection of ["serviceHealth", "serviceLabels", "onRefreshService", "serviceStatus", "serviceError", "serviceBusy"]) {
    invariant(!adapter.includes(removedProjection), `Non-service adapters must not retain ${removedProjection}`);
  }
}

const activityAdapter = declarationNamed(appFile, "activityViewProps")?.getText(appFile) ?? "";
for (const marker of ["serviceStatus", "serviceError", "serviceBusy", "serviceStateLabel"]) {
  invariant(activityAdapter.includes(marker), `Activity diagnostics must retain ${marker}`);
}
invariant(
  appSource.includes("serviceUrl={sessionServiceUrl}"),
  "Session collection must receive the current service address",
);
invariant(
  appSource.includes("onBeforeFetch={ensureSessionController}"),
  "Session collection must start the configured local controller before requesting Google metadata",
);
invariant(
  appSource.replace(/\s+/g, " ").includes(
    "distributedWorkersSupported: serviceStatus ? serviceStatus.distributedWorkersSupported !== false : !serviceBusy",
  ),
  "Workers must pause during first demand and preserve the permissive failure fallback",
);
invariant(!activitySource.includes("onClick={onRefreshService}"), "Activity must not expose the removed backend health control");
invariant(!activitySource.includes("diagnosticsLabels.service}:"), "Activity must not expose backend service status");
invariant(rustSource.includes("async fn check_service_status("), "The native service health command must remain defined");
invariant(rustSource.includes("check_service_status,"), "The native service health command must remain registered");

for (const [file, module] of [[preferencesFile, "PreferencesView.tsx"], [aboutFile, "AboutView.tsx"]]) {
  const imports = file.statements.filter((node) => ts.isImportDeclaration(node) && moduleName(node) === "../controllers/serviceHealthController");
  assert.equal(imports.length, 0, `${module} must not import the service health controller`);
}
assert.equal(storageSource.includes("ServiceStatus"), false, "Storage must not retain service status types");
assert.equal(storageSource.includes("ServiceHealthState"), false, "Storage must not retain service health types");

const appLines = appSource.trimEnd().split(/\r?\n/).length;
const controllerLines = serviceHealthControllerSource.trimEnd().split(/\r?\n/).length;
// Includes the plugin navigation and user settings adapters, the
// first-download tour slot (2026-11-26; the tour itself is in its own modules),
// and following a moved controller port (2026-11-27; see lib/controllerPort.ts).
assert.ok(appSource.replaceAll("\r\n", "\n").length <= 40_500, `App must stay at or below 40,500 characters, found ${appSource.replaceAll("\r\n", "\n").length}`);
assert.ok(serviceHealthControllerSource.replaceAll("\r\n", "\n").length <= 3_900, `Service health controller must stay at or below 3,900 characters, found ${serviceHealthControllerSource.replaceAll("\r\n", "\n").length}`);
assert.ok(appSource.replaceAll("\r\n", "\n").length + serviceHealthControllerSource.replaceAll("\r\n", "\n").length <= 44_000,
  "The App + service health controller text boundary grew beyond the reviewed limit");

console.log(JSON.stringify({
  contract: "p58-service-health-controller-v4",
  retainedStateFields: 4,
  priorStateHooks: 3,
  currentStateHooks: 1,
  controllerOptions: optionsType.type.members.length,
  controllerResultFields: resultFields.length,
  controllerStateHooks: 1,
  controllerEffects: 0,
  controllerRefs: 1,
  controllerInvokeSites: 1,
  controllerDialogSites: 0,
  appStateHooks: callCounts(appFile).useState,
  appEffects: 4,
  appRefs: 6,
  appInvokeSites: 1,
  automaticStartupServiceChecks: 1,
  controllerStartupRefreshes: 1,
  firstDemandViewKinds: 3,
  commandSites: 1,
  inFlightRequests: 1,
  executedRefreshCases: 5,
  preferencesServicePropsRemoved: 3,
  aboutServicePropsRemoved: 3,
  lastStatusRetainedOnFailure: true,
  nativeCommandsRegistered: 1,
  appLines,
  appCharacters: appSource.length,
  controllerLines,
  controllerCharacters: serviceHealthControllerSource.length,
  combinedLines: appLines + controllerLines,
  combinedCharacters: appSource.length + serviceHealthControllerSource.length,
}));
}
CONSOLIDATED_CHECKS.push("check-service-health-demand.mjs", check_service_health_demand);

async function check_toast_controller() {
  // check-toast-controller.mjs

const repoRoot = process.cwd();
const controllerPath = path.join(repoRoot, "src", "controllers", "toastController.ts");
const contextPath = path.join(repoRoot, "src", "controllers", "toastContext.ts");
const appPath = path.join(repoRoot, "src", "App.tsx");
const presenterPath = path.join(repoRoot, "src", "components", "feedback", "AppToast.tsx");
const feedbackLayerPath = path.join(repoRoot, "src", "views", "AppFeedback.tsx");
const feedbackCssPath = path.join(repoRoot, "src", "components", "feedback", "feedback.css");
const downloadControllerPath = path.join(repoRoot, "src", "controllers", "downloadController.ts");
const controllerSource = fs.readFileSync(controllerPath, "utf8").replace(/\r\n/g, "\n");
const contextSource = fs.readFileSync(contextPath, "utf8");
const appSource = fs.readFileSync(appPath, "utf8");
const presenterSource = fs.readFileSync(presenterPath, "utf8");
const feedbackLayerSource = fs.readFileSync(feedbackLayerPath, "utf8");
const feedbackCssSource = fs.readFileSync(feedbackCssPath, "utf8");
const downloadControllerSource = fs.readFileSync(downloadControllerPath, "utf8");
const presenterFile = parse(presenterPath, presenterSource, ts.ScriptKind.TSX);
const feedbackLayerFile = parse(feedbackLayerPath, feedbackLayerSource, ts.ScriptKind.TSX);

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
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) match = node;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) match = node;
  });
  return match;
}

function typeAliasNamed(file, name) {
  return file.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === name);
}

function callCounts(file) {
  const counts = { useState: 0, useEffect: 0, useRef: 0, invoke: 0, open: 0, useToastController: 0 };
  walk(file, (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    if (Object.prototype.hasOwnProperty.call(counts, node.expression.text)) counts[node.expression.text] += 1;
  });
  return counts;
}

const controllerFile = parse(controllerPath, controllerSource, ts.ScriptKind.TS);
const appFile = parse(appPath, appSource, ts.ScriptKind.TSX);
const outputDirectory = path.join(repoRoot, ".integration", "toast-controller-check");
await build({ entryPoints: { controller: controllerPath, i18n: path.join(repoRoot, "src", "i18n", "index.ts") },
  outdir: outputDirectory, bundle: true, splitting: true, format: "esm", platform: "node", packages: "external",
  outExtension: { ".js": ".mjs" } });
const controller = await import(pathToFileURL(path.join(outputDirectory, "controller.mjs")).href);
const i18n = await import(pathToFileURL(path.join(outputDirectory, "i18n.mjs")).href);
await i18n.loadI18nResource("ja");

assert.equal(controller.isCurrentToastRequest(2, 2, "en", "en"), true);
assert.equal(controller.isCurrentToastRequest(1, 2, "en", "en"), false);
assert.equal(controller.isCurrentToastRequest(2, 2, "en", "ja"), false);
assert.equal(controller.isCurrentToastRequest(1, 2, "en", "ja"), false);

// An error toast states what went wrong as its one line; a caller's title keeps the detail below it.
const genericToast = await controller.localizeToastError("offline", "ja");
assert.equal(genericToast.tone, "error");
assert.equal(genericToast.title, "offline");
assert.equal(genericToast.description, undefined);
const titledToast = await controller.localizeToastError("offline", "ja", "Export failed");
assert.equal(titledToast.title, "Export failed");
assert.equal(titledToast.description, "offline");
const emptyToast = await controller.localizeToastError("", "ja");
assert.ok(emptyToast.title, "An error toast is never blank");
assert.equal(emptyToast.title, await controller.localizeErrorDescriptionOnDemand("", "ja"), "An empty error falls back to the localized generic message");

const runtimeExports = controllerFile.statements.flatMap((node) => {
  if (!node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return [];
  if (ts.isFunctionDeclaration(node)) return [node.name?.text].filter(Boolean);
  return [];
}).sort();
assert.deepEqual(runtimeExports, [
  "isCurrentToastRequest",
  "localizeErrorDescriptionOnDemand",
  "localizeToastError",
  "toastDuration",
  "useToastController",
]);

const controllerImports = controllerFile.statements.filter(ts.isImportDeclaration);
assert.deepEqual(controllerImports.map(moduleName).sort(), ["../i18n", "../lib/retryableModuleLoader", "react"]);
for (const forbidden of [
  "@tauri-apps", "invoke(", "invoke<", "localStorage", "sessionStorage", "appStorage",
  "ActivityView", "DownloadView", "licenseController", "serviceHealth",
]) assert.equal(controllerSource.includes(forbidden), false, `Toast controller must not own ${forbidden}`);

const optionsAlias = typeAliasNamed(controllerFile, "ToastControllerOptions");
assert(optionsAlias && ts.isTypeLiteralNode(optionsAlias.type));
assert.deepEqual(optionsAlias.type.members.map((member) => member.name?.getText(controllerFile)), ["language"]);
assert.deepEqual(
  typeAliasNamed(controllerFile, "ToastKind")?.type.getText(controllerFile),
  '"status" | "action" | "progress"',
  "Toasts come in three kinds: status, action and progress",
);
const hook = declarationNamed(controllerFile, "useToastController");
assert(hook && ts.isFunctionDeclaration(hook));
let resultFields = [];
walk(hook, (node) => {
  if (!ts.isReturnStatement(node) || !node.expression || !ts.isObjectLiteralExpression(node.expression)) return;
  resultFields = node.expression.properties.map((property) => property.name?.getText(controllerFile));
});
assert.deepEqual(resultFields, ["toast", "showToast", "showActionToast", "showProgressToast", "showErrorToast", "holdToast", "clearToast"]);

assertAppControllerBoundary(appFile, { useState: 17, useRef: 7, open: 0, useToastController: 1 });
assert.deepEqual(callCounts(controllerFile), { useState: 1, useEffect: 1, useRef: 1, invoke: 0, open: 0, useToastController: 0 });
const appImports = appFile.statements.filter((node) => ts.isImportDeclaration(node) && moduleName(node) === "./controllers/toastController");
assert.equal(appImports.length, 1);
assert.equal(appImports[0].importClause?.isTypeOnly, false);
assert.deepEqual(importedNames(appImports[0]), ["localizeErrorDescriptionOnDemand", "useToastController"]);
const adapter = declarationNamed(appFile, "toastController");
assert(adapter && ts.isCallExpression(adapter.initializer));
assert.equal(adapter.initializer.expression.getText(appFile), "useToastController");
assert.equal(adapter.initializer.arguments.length, 1);
assert(ts.isObjectLiteralExpression(adapter.initializer.arguments[0]));
assert.deepEqual(adapter.initializer.arguments[0].properties.map((property) => property.name?.getText(appFile)), ["language"]);
// Views reach the one controller through context instead of new App props.
assert.ok(appSource.includes("<ToastContext.Provider value={toastController}>"), "App must provide the toast controller to views");
assert.ok(contextSource.includes("createContext<ToastController | null>(null)"));
assert.ok(contextSource.includes("export function useToast()"));

for (const removed of [
  "type ToastState =", "const [toast, setToast]", "function localizeError(", "function showToast(",
  "function showErrorToast(", "loadErrorLocalizerModule", "setToast(", 'import("./i18n/errors")', "localizeFeatureList",
]) assert.equal(appSource.includes(removed), false, `App must remove ${removed}`);
assert.equal((controllerSource.match(/requestRef\.current\.id \+= 1/g) ?? []).length, 2);
assert.equal((controllerSource.match(/\+\+requestRef\.current\.id/g) ?? []).length, 1);
assert.ok(controllerSource.includes("requestRef.current.language = language"));
assert.ok(controllerSource.includes("isCurrentToastRequest("));
assert.ok(controllerSource.includes("requestedLanguage,\n        requestRef.current.language"));
assert.equal(controllerSource.includes("Pro License"), false);
assert.ok(controllerSource.includes("await localizeErrorDescriptionOnDemand(raw, language)"));
assert.ok(controllerSource.includes('createRetryableModuleLoader(() => import("../i18n/errors"))'));
assert.ok(controllerSource.includes("return String(error)"));

const effects = [];
walk(controllerFile, (node) => {
  if (ts.isCallExpression(node) && node.expression.getText(controllerFile) === "useEffect") effects.push(node);
});
assert.equal(effects.length, 1);
assert.equal(effects[0].arguments[1].getText(controllerFile), "[toast]");
for (const marker of [
  "if (!toast) return",
  "const duration = toastDuration(toast)",
  "window.setTimeout(clearToast, duration)",
  "window.clearTimeout(timing.timer || timer)",
]) {
  assert.ok(effects[0].getText(controllerFile).includes(marker), `Dismissal effect must retain ${marker}`);
}
// Reviewed timing policy: status toasts stay 3-5 s by length (warnings up to 8 s), error toasts stay until
// dismissed so the recovery step can be read (decided 2026-12-09), action toasts stay at least 6 s so the
// button can be used, progress toasts stay while the work runs.
const short = "Saved";
const long = "x".repeat(200);
for (const [toast, duration] of [
  [{ kind: "status", tone: "success", title: short }, 3_000],
  [{ kind: "status", tone: "info", title: long }, 5_000],
  [{ kind: "status", tone: "warning", title: long }, 8_000],
  [{ kind: "status", tone: "error", title: long }, Number.POSITIVE_INFINITY],
  [{ kind: "status", tone: "error", title: short }, Number.POSITIVE_INFINITY],
  [{ kind: "action", tone: "success", title: short }, 6_000],
  [{ kind: "action", tone: "success", title: long }, 10_000],
  [{ kind: "progress", tone: "info", title: short }, Number.POSITIVE_INFINITY],
  [{ kind: "status", tone: "success", title: short, durationMs: 1_500 }, 1_500],
]) assert.equal(controller.toastDuration(toast), duration, `${toast.kind}/${toast.tone}/${toast.title.length} chars must stay ${duration}ms`);
// Hover or focus pauses the countdown; the remaining time resumes afterwards.
for (const marker of ["function holdToast(held: boolean)", "timing.remaining = Math.max(0, timing.deadline - Date.now())", "timing.timer = window.setTimeout(clearToast, remaining)"]) {
  assert.ok(controllerSource.includes(marker), `Toast hold must retain ${marker}`);
}
// A progress toast turns into its result or its error in place, and only while it is still the current toast.
for (const marker of ['setToast({ id, kind: "progress", tone: "info", title })', "if (stillShown())", "setToast({ ...failure, id })", "throw error;"]) {
  assert.ok(controllerSource.includes(marker), `Progress toast must retain ${marker}`);
}

assert.ok(appSource.includes("<AppFeedback toast={toast} onDismiss={clearToast} onHold={holdToast}"), "App must mount the feedback layer once");
assert.ok(feedbackLayerSource.includes("<AppToast toast={toast}"), "The feedback layer must mount the toast presenter");
assert.ok(feedbackLayerSource.includes("<NotificationStack"), "The feedback layer must mount the notification stack");
for (const name of ["invoke", "open", "useToastController"]) assert.equal(callCounts(presenterFile)[name], 0, `The toast presenter must not call ${name}`);
assert.equal(callCounts(feedbackLayerFile).useToastController, 0);
for (const marker of [
  'role="status"', 'aria-live="polite"', "onDismiss", "onPointerEnter={() => hold(true)}", "onFocus={() => hold(true)}", "onHold(next)",
  'event.key === "Escape"', "closeLabel",
]) assert.ok(presenterSource.includes(marker), `Toast presenter must retain ${marker}`);
for (const marker of ["prefers-reduced-motion", "var(--popover)", ".dark"]) {
  assert.ok(feedbackCssSource.includes(marker), `Feedback styles must retain ${marker}`);
}
assert.equal(presenterSource.includes("sonner"), false, "The presenter no longer depends on Sonner");
assert.equal((appSource.match(/onShowToast: showToast/g) ?? []).length, 5);
assert.equal((appSource.match(/onShowError: showErrorToast/g) ?? []).length, 3);
assert.ok(appSource.includes("onError: showErrorToast"));
assert.ok(appSource.includes("localizeError: localizeErrorDescriptionOnDemand"));
assert.ok(appSource.includes("onLocalizeError: (error) => localizeErrorDescriptionOnDemand(error, language)"));
assert.ok(/onError:\s*\(error\)\s*=>\s*\{\s*void localizeError\(error, language\)\.then\(\(message\)\s*=>\s*\{\s*if \(!cancelled\) setMessage\(message\);/s.test(downloadControllerSource));

const appLines = appSource.trimEnd().split(/\r?\n/).length;
const controllerLines = controllerSource.trimEnd().split(/\r?\n/).length;
const presenterLines = presenterSource.trimEnd().split(/\r?\n/).length;
// Includes the plugin navigation and user settings adapters, the
// first-download tour slot (2026-11-26; the tour itself is in its own modules),
// and following a moved controller port (2026-11-27; see lib/controllerPort.ts).
assert.ok(appSource.replaceAll("\r\n", "\n").length <= 40_500, `App must stay at or below 40,500 characters, found ${appSource.replaceAll("\r\n", "\n").length}`);
// The controller now owns status, action (Undo) and progress toasts plus hover hold; presentation lives in AppToast.
assert.ok(controllerSource.length <= 7_600, `Toast controller must stay at or below 7,600 characters, found ${controllerSource.length}`);
// The combined App + controller budget is the sum of the two budgets above; the presenter is measured on its own.
assert.ok(appSource.replaceAll("\r\n", "\n").length + controllerSource.replaceAll("\r\n", "\n").length <= 48_100,
  "The App + toast controller text boundary grew beyond 48,100 characters");
assert.ok(presenterSource.replaceAll("\r\n", "\n").length <= 11_000, `Toast presenter must stay at or below 11,000 characters, found ${presenterSource.replaceAll("\r\n", "\n").length}`);

console.log(JSON.stringify({
  contract: "p58-toast-controller-v4",
  currentRequestCases: 4,
  localizationCases: 3,
  controllerOptions: optionsAlias.type.members.length,
  controllerResultFields: resultFields.length,
  controllerStateHooks: 1,
  controllerEffects: 1,
  controllerRefs: 1,
  controllerInvokeSites: 0,
  controllerDialogSites: 0,
  durationCases: 8,
  appStateHooks: callCounts(appFile).useState,
  appLines,
  appCharacters: appSource.length,
  controllerLines,
  controllerCharacters: controllerSource.length,
  presenterLines,
  presenterCharacters: presenterSource.length,
}));
}
CONSOLIDATED_CHECKS.push("check-toast-controller.mjs", check_toast_controller);

async function check_preferences_controller() {
  // check-preferences-controller.mjs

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

function importNames(node) {
  return node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
    ? node.importClause.namedBindings.elements.map((element) => element.name.text)
    : [];
}

const repoRoot = process.cwd();
const appPath = path.join(repoRoot, "src", "App.tsx");
const preferencesPath = path.join(repoRoot, "src", "views", "PreferencesView.tsx");
const controllerPath = path.join(repoRoot, "src", "controllers", "preferencesController.ts");
const profilesPath = path.join(repoRoot, "src", "lib", "profiles.ts");
const storagePath = path.join(repoRoot, "src", "lib", "appStorage.ts");
const appSource = fs.readFileSync(appPath, "utf8");
const preferencesSource = fs.readFileSync(preferencesPath, "utf8");
const controllerSource = fs.readFileSync(controllerPath, "utf8");
const storageSource = fs.readFileSync(storagePath, "utf8");
const profilesSource = fs.readFileSync(profilesPath, "utf8");
const appFile = ts.createSourceFile(appPath, appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const preferencesFile = ts.createSourceFile(preferencesPath, preferencesSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const controllerFile = ts.createSourceFile(controllerPath, controllerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

invariant(appFile.parseDiagnostics.length === 0, "App.tsx must parse for the Preferences controller check");
invariant(preferencesFile.parseDiagnostics.length === 0, "PreferencesView.tsx must parse for the controller check");
invariant(controllerFile.parseDiagnostics.length === 0, "preferencesController.ts must parse without diagnostics");

const transpileOptions = {
  compilerOptions: {
    module: ts.ModuleKind.ES2022,
    target: ts.ScriptTarget.ES2020,
  },
};
const profilesJavaScript = ts.transpileModule(profilesSource, {
  ...transpileOptions,
  fileName: profilesPath,
}).outputText;
const profilesUrl = `data:text/javascript;base64,${Buffer.from(profilesJavaScript).toString("base64")}`;
const controllerJavaScript = ts.transpileModule(controllerSource, {
  ...transpileOptions,
  fileName: controllerPath,
}).outputText.replaceAll('"../lib/profiles"', JSON.stringify(profilesUrl));
const controllerUrl = `data:text/javascript;base64,${Buffer.from(controllerJavaScript).toString("base64")}`;
const profiles = await import(profilesUrl);
const controller = await import(controllerUrl);

function jobConfig(overrides = {}) {
  return {
    ...profiles.defaultProfileSettings,
    inputPaths: ["C:/inputs.txt"],
    inlinePanoids: "alpha\nbeta",
    outputDir: "D:/panoramas",
    ...overrides,
  };
}

function savedProfile(overrides = {}) {
  return {
    schemaVersion: profiles.PROFILE_SCHEMA_VERSION,
    id: "field-profile",
    name: "Field profile",
    description: "Saved settings",
    kind: "custom",
    locked: false,
    settings: { ...profiles.defaultProfileSettings, zoom: 4, workers: 24 },
    createdAtMillis: 10,
    updatedAtMillis: 10,
    ...overrides,
  };
}

const retainedProfile = savedProfile();
const initialState = { activeProfileId: "balanced", savedProfiles: [retainedProfile] };
const initialConfig = jobConfig({ jpegQuality: 91, workers: 20 });

const customSelection = controller.selectPreferencesProfile(initialState, "custom");
assert.equal(customSelection.profileState.activeProfileId, "custom");
assert.equal(customSelection.profileState.savedProfiles, initialState.savedProfiles);
assert.equal(customSelection.settings, null);
const builtInSelection = controller.selectPreferencesProfile(initialState, "high-quality");
assert.equal(builtInSelection.profileState.activeProfileId, "high-quality");
assert.deepEqual(builtInSelection.settings, profiles.findBuiltInProfile("high-quality").settings);
assert.notEqual(builtInSelection.settings, profiles.findBuiltInProfile("high-quality").settings);
const savedSelection = controller.selectPreferencesProfile(initialState, retainedProfile.id);
assert.equal(savedSelection.profileState.activeProfileId, retainedProfile.id);
assert.deepEqual(savedSelection.settings, retainedProfile.settings);
assert.notEqual(savedSelection.settings, retainedProfile.settings);
assert.equal(controller.selectPreferencesProfile(initialState, "missing-profile"), null);

const appliedConfig = controller.applyPreferencesProfileSettings(initialConfig, retainedProfile.settings);
assert.notEqual(appliedConfig, initialConfig);
assert.equal(appliedConfig.zoom, 4);
assert.equal(appliedConfig.workers, 24);
assert.equal(appliedConfig.inputPaths, initialConfig.inputPaths);
assert.equal(appliedConfig.inlinePanoids, initialConfig.inlinePanoids);
assert.equal(appliedConfig.outputDir, initialConfig.outputDir);

const edited = controller.updatePreferencesSettings(initialState, initialConfig, { jpegQuality: 88, autoWorkers: true });
assert.equal(edited.profileState.activeProfileId, "custom");
assert.equal(edited.profileState.savedProfiles, initialState.savedProfiles);
assert.equal(edited.config.jpegQuality, 88);
assert.equal(edited.config.autoWorkers, true);
assert.equal(edited.config.outputDir, initialConfig.outputDir);
assert.equal(initialConfig.jpegQuality, 91);

const duplicated = controller.duplicatePreferencesProfile(
  initialState,
  initialConfig,
  " Field profile ",
  " Duplicate settings ",
  100,
);
assert.equal(duplicated.profile.id, "field-profile-2");
assert.equal(duplicated.profile.name, "Field profile");
assert.equal(duplicated.profile.description, "Duplicate settings");
assert.equal(duplicated.profile.kind, "custom");
assert.equal(duplicated.profile.createdAtMillis, 100);
assert.equal(duplicated.profile.updatedAtMillis, 100);
assert.deepEqual(duplicated.profile.settings, profiles.profileSettingsFromConfig(initialConfig));
assert.equal(duplicated.profileState.activeProfileId, duplicated.profile.id);
assert.deepEqual(duplicated.profileState.savedProfiles, [duplicated.profile, retainedProfile]);

const renamed = controller.renamePreferencesProfile(duplicated.profileState, " Renamed ", " Updated description ", 101);
assert.equal(renamed.renamedProfile.name, "Renamed");
assert.equal(renamed.renamedProfile.description, "Updated description");
assert.equal(renamed.renamedProfile.updatedAtMillis, 101);
assert.equal(renamed.profileState.savedProfiles[1], retainedProfile);
assert.equal(duplicated.profile.name, "Field profile");
const invalidRename = controller.renamePreferencesProfile(duplicated.profileState, "   ", "ignored", 102);
assert.equal(invalidRename.profileState, duplicated.profileState);
assert.equal(invalidRename.renamedProfile, null);
const unavailableRename = controller.renamePreferencesProfile(initialState, "No target", "ignored", 102);
assert.equal(unavailableRename.profileState, initialState);
assert.equal(unavailableRename.renamedProfile, null);

const builtInExport = controller.preferencesProfileForExport(
  { ...initialState, activeProfileId: "balanced" },
  initialConfig,
  "Custom",
  "Custom description",
  200,
);
assert.equal(builtInExport.id, "balanced");
assert.equal(builtInExport.locked, true);
assert.notEqual(builtInExport.settings, profiles.findBuiltInProfile("balanced").settings);
const savedExport = controller.preferencesProfileForExport(
  { ...initialState, activeProfileId: retainedProfile.id },
  initialConfig,
  "Custom",
  "Custom description",
  200,
);
assert.equal(savedExport, retainedProfile);
const customExport = controller.preferencesProfileForExport(
  { ...initialState, activeProfileId: "custom" },
  initialConfig,
  "Custom",
  "Custom description",
  200,
);
assert.equal(customExport.id, "custom");
assert.equal(customExport.name, "Custom");
assert.equal(customExport.createdAtMillis, 200);
assert.deepEqual(customExport.settings, profiles.profileSettingsFromConfig(initialConfig));
assert.equal(controller.preferencesProfileFileName(customExport), "panoon-profile-custom.json");
assert.equal(
  controller.preferencesProfileFileName(savedProfile({ id: "fallback-id", name: "\u6570\u636e\u914d\u7f6e" })),
  "panoon-profile-fallback-id.json",
);

const importFixture = {
  schemaVersion: 1,
  id: retainedProfile.id,
  name: "Imported field",
  description: "First import",
  kind: "builtin",
  locked: true,
  settings: { ...profiles.defaultProfileSettings, zoom: 5 },
  createdAtMillis: 300,
  updatedAtMillis: 301,
};
const importedProfiles = controller.parsePreferencesProfileImport(
  [importFixture, {}, { ...importFixture, name: "Imported field two" }],
  initialState,
  400,
);
assert.equal(importedProfiles.length, 2);
assert.deepEqual(importedProfiles.map((profile) => profile.id), ["field-profile-2", "field-profile-3"]);
assert.deepEqual(importedProfiles.map((profile) => profile.name), ["Imported field", "Imported field two"]);
assert.equal(importedProfiles[0].kind, "imported");
assert.equal(importedProfiles[0].locked, false);
assert.equal(importedProfiles[0].createdAtMillis, 300);
assert.equal(importedProfiles[0].settings.zoom, 5);
assert.equal(controller.parsePreferencesProfileImport({}, initialState, 400).length, 0);
const importedSelection = controller.applyImportedPreferencesProfiles(initialState, importedProfiles);
assert.equal(importedSelection.profileState.activeProfileId, importedProfiles[0].id);
assert.deepEqual(importedSelection.profileState.savedProfiles, [...importedProfiles, retainedProfile]);
assert.equal(importedSelection.settings, importedProfiles[0].settings);
assert.equal(controller.applyImportedPreferencesProfiles(initialState, []), null);

const reset = controller.resetPreferencesProfile(
  { ...initialState, activeProfileId: retainedProfile.id },
  initialConfig,
  jobConfig({ inputPaths: [], inlinePanoids: "", outputDir: "", zoom: 2, jpegQuality: 95 }),
);
assert.equal(reset.profileState.activeProfileId, "balanced");
assert.equal(reset.profileState.savedProfiles, initialState.savedProfiles);
assert.equal(reset.config.inputPaths, initialConfig.inputPaths);
assert.equal(reset.config.inlinePanoids, initialConfig.inlinePanoids);
assert.equal(reset.config.outputDir, initialConfig.outputDir);
assert.equal(reset.config.zoom, 3);
assert.equal(reset.config.jpegQuality, 80);

const appControllerImports = appFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "./controllers/preferencesController",
);
invariant(appControllerImports.length === 1, "App must have exactly one preferencesController import");
invariant(appControllerImports[0].importClause?.isTypeOnly !== true, "App must import the preferences runtime helpers for session profile selection");
assert.deepEqual(importNames(appControllerImports[0]), ["applyPreferencesProfileSettings", "selectPreferencesProfile", "PreferencesProfileState"]);

const preferencesControllerImports = preferencesFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "../controllers/preferencesController",
);
invariant(preferencesControllerImports.length === 1, "PreferencesView must own one preferencesController runtime import");
invariant(
  preferencesControllerImports[0].importClause?.isTypeOnly !== true,
  "Profile transitions must remain inside the lazy Preferences runtime boundary",
);
const expectedControllerImports = [
  "applyImportedPreferencesProfiles",
  "applyPreferencesProfileSettings",
  "duplicatePreferencesProfile",
  "parsePreferencesProfileImport",
  "preferencesProfileFileName",
  "preferencesProfileForExport",
  "renamePreferencesProfile",
  "resetPreferencesProfile",
  "selectPreferencesProfile",
  "updatePreferencesSettings",
  "PreferencesProfileState",
].sort();
assert.deepEqual(importNames(preferencesControllerImports[0]).sort(), expectedControllerImports);

const controllerImports = controllerFile.statements.filter((node) => ts.isImportDeclaration(node));
assert.equal(controllerImports.length, 2);
const appStorageImport = controllerImports.find((node) => moduleName(node) === "../lib/appStorage");
invariant(appStorageImport?.importClause?.isTypeOnly === true, "The controller may access appStorage only through erased types");
const profileImport = controllerImports.find((node) => moduleName(node) === "../lib/profiles");
invariant(profileImport?.importClause?.isTypeOnly !== true, "The controller must reuse the profile domain at runtime");
for (const forbiddenIdentifier of ["Blob", "File", "document", "window", "URL", "invoke", "useEffect", "useState"]) {
  let found = false;
  walk(controllerFile, (node) => {
    if (ts.isIdentifier(node) && node.text === forbiddenIdentifier) found = true;
  });
  invariant(!found, `The pure Preferences controller must not access ${forbiddenIdentifier}`);
}

const profileState = declarationNamed(appFile, "profileState");
invariant(profileState, "App must retain one profileState hook");
invariant(
  ts.isArrayBindingPattern(profileState.name)
    && profileState.name.elements.map((element) => element.name.getText(appFile)).join(",") === "profileState,setProfileState",
  "App must retain profile state through one hook pair",
);
invariant(
  profileState.initializer?.getText(appFile).startsWith("useState<PreferencesProfileState>"),
  "The retained App profile state must use PreferencesProfileState",
);
const profileStateInitializer = profileState.initializer?.arguments[0];
invariant(profileStateInitializer && ts.isObjectLiteralExpression(profileStateInitializer), "Profile state must have an inline auditable initializer");
assert.deepEqual(
  profileStateInitializer.properties.map((property) => property.name?.getText(appFile)),
  ["activeProfileId", "savedProfiles"],
);

for (const legacySymbol of [
  "setActiveProfileId",
  "setSavedProfiles",
  "exportProfileFileName",
  "applyWorkflowProfile",
  "updatePreferenceSettings",
  "duplicateActiveProfile",
  "renameActiveProfile",
  "exportActiveProfile",
  "profileForExport",
  "importProfileFile",
  "resetPreferences",
]) invariant(!appSource.includes(legacySymbol), `App must not retain legacy profile symbol ${legacySymbol}`);
for (const removedImport of [
  "applyProfileSettings",
  "builtinProfileIds",
  "createEditableProfile",
  "defaultProfileSettings",
  "normalizeEditableProfile",
  "PROFILE_SCHEMA_VERSION",
  "slugifyProfileName",
  "ProfileSettings",
  "WorkflowProfile",
]) invariant(!new RegExp(`\\b${removedImport}\\b`).test(appSource), `App must not retain controller-only profile import ${removedImport}`);

invariant(
  appSource.includes("persistenceCoordinatorRef.current?.persist({")
    && appSource.includes("savedProfiles,")
    && storageSource.includes("[storageKeys.profiles, current.savedProfiles]"),
  "Saved profile persistence must retain its existing key and array payload",
);
invariant(
  !storageSource.includes("[storageKeys.profiles, current.profileState]"),
  "Active profile selection must remain session-only",
);
const runSnapshot = appSource.slice(
  appSource.indexOf("function createRunProfileSnapshot"),
  appSource.indexOf("return (", appSource.indexOf("function createRunProfileSnapshot")),
);
for (const marker of [
  "id: activeProfileId",
  'name: savedProfile?.name ?? ""',
  'description: savedProfile?.description ?? ""',
  "kind: builtInProfile?.kind ?? savedProfile?.kind ?? \"custom\"",
  "settings: profileSettingsFromConfig(config)",
]) invariant(runSnapshot.includes(marker), `Run profile attribution must retain ${marker}`);
invariant(!runSnapshot.includes("activeProfileLabels"), "Run history must not persist localized built-in/custom profile labels");

const preferencesPropsType = preferencesFile.statements.find(
  (node) => ts.isTypeAliasDeclaration(node) && node.name.text === "PreferencesViewProps",
);
invariant(preferencesPropsType, "PreferencesViewProps must remain an explicit type alias");
const preferencesPropsSource = preferencesPropsType.getText(preferencesFile);
for (const prop of [
  "profileState: PreferencesProfileState",
  "onSetProfileState: Dispatch<SetStateAction<PreferencesProfileState>>",
  "config: JobConfig",
  "onSetConfig: Dispatch<SetStateAction<JobConfig>>",
  "onShowToast:",
]) invariant(preferencesPropsSource.includes(prop), `PreferencesViewProps must retain ${prop}`);
for (const removedProp of [
  "activeProfileId:",
  "activeProfileLabel:",
  "savedProfiles:",
  "selectedSavedProfile:",
  "onApplyWorkflowProfile:",
  "onDuplicateActiveProfile:",
  "onExportActiveProfile:",
  "onImportProfileFile:",
  "onRenameActiveProfile:",
  "onResetPreferences:",
  "onUpdatePreferenceSettings:",
]) invariant(!preferencesPropsSource.includes(removedProp), `Preferences must not expose old profile prop ${removedProp}`);
for (const browserMarker of [
  "await file.text()",
  "new Blob(",
  "URL.createObjectURL(blob)",
  "document.createElement(\"a\")",
  "URL.revokeObjectURL(url)",
]) invariant(preferencesSource.includes(browserMarker), `Preferences must retain browser interaction ${browserMarker}`);
invariant(
  preferencesSource.split("onSetProfileState((current)").length - 1 === 7,
  "All six profile state operations and the reset Undo must preserve concurrent retained-state updates",
);
for (const handler of [
  "onClick={duplicateActiveProfile}",
  "onClick={() => { void exportActiveProfile(); }}",
  "onClick={renameActiveProfile}",
  "onClick={resetPreferences}",
]) invariant(preferencesSource.includes(handler), `Preferences must bind ${handler}`);

console.log(JSON.stringify({
  contract: "p33-preferences-controller-v1",
  retainedStateFields: 2,
  appRuntimeImports: 0,
  preferencesRuntimeImports: 10,
  pureTransitionGroups: 8,
  selectionCases: 4,
  importCases: 5,
  browserOperationsOwnedByPreferences: 2,
  functionalStateUpdates: 7,
  persistedStateFields: 1,
  runSnapshotFields: 5,
}));
}
CONSOLIDATED_CHECKS.push("check-preferences-controller.mjs", check_preferences_controller);

async function check_update_runtime() {
  // check-update-runtime.mjs

const repoRoot = process.cwd();
const readText = (relativePath) => fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
const countText = (source, marker) => source.split(marker).length - 1;

const modelSource = readText("src/models/updateSnapshot.ts");
const controllerSource = readText("src/controllers/updateController.ts");
const mainSource = readText("src/main.tsx");
const appSource = readText("src/App.tsx");
const updateToasterSource = readText("src/views/AppFeedback.tsx");
const aboutSource = readText("src/views/AboutView.tsx");
const chromeSource = readText("src/views/AppChrome.tsx");

const modelJavaScript = ts.transpileModule(modelSource, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
  fileName: "updateSnapshot.ts",
}).outputText;
const modelUrl = `data:text/javascript;base64,${Buffer.from(modelJavaScript).toString("base64")}`;
const { createUpdateRuntimeStore } = await import(modelUrl);

const store = createUpdateRuntimeStore();
const initial = store.getSnapshot();
assert.equal(initial.state, "idle");
assert.equal(initial.revision, 0);
let publications = 0;
const unsubscribe = store.subscribe(() => { publications += 1; });
store.publish({ state: "checking" });
store.publish({ state: "available", version: "9.9.9", checkedAtMillis: 42 });
store.publish({ noticeDismissed: true });
unsubscribe();
store.publish({ state: "current", version: "" });
assert.equal(publications, 3, "Subscribers must receive every update until unsubscribe");
assert.equal(store.getSnapshot().revision, 4, "Every publication must advance the stable revision");
assert.equal(store.getSnapshot().noticeDismissed, true, "Dismissal must survive later state publications");

assert.equal(countText(mainSource, 'checkForUpdates("startup")'), 1, "The regular main window must start exactly one update check");
assert(
  mainSource.indexOf('get("window") === "progress"') < mainSource.indexOf('checkForUpdates("startup")'),
  "The progress overlay guard must precede the startup update check",
);
assert(
  mainSource.indexOf("ReactDOM.createRoot") < mainSource.indexOf('checkForUpdates("startup")'),
  "The startup check must begin only after the main UI render is requested",
);
assert(controllerSource.includes('await import("@tauri-apps/plugin-updater")'), "Updater code must remain dynamically loaded");
assert(controllerSource.includes('await import("@tauri-apps/plugin-process")'), "Relaunch code must remain dynamically loaded");
assert(controllerSource.includes("if (checkPromise) return checkPromise"), "Concurrent update checks must share one flight");
assert(controllerSource.includes("if (checkPromise === operation) checkPromise = null"), "The single-flight guard must reset safely");
assert(controllerSource.includes("downloadAndInstall"), "The shared controller must install signed updates");
assert(!aboutSource.includes('from "@tauri-apps/plugin-updater"'), "About must not create a second updater owner");
assert(aboutSource.includes('checkForUpdates("manual")'), "About must retain manual checks");
assert(aboutSource.includes("installAvailableUpdate"), "About must install through the shared controller");
assert(appSource.includes("<AppFeedback "), "The app shell must mount the update-aware reminder boundary");
assert(updateToasterSource.includes("useSyncExternalStore(updateRuntimeStore.subscribe"), "The reminder must subscribe to update state");
assert(updateToasterSource.includes("dismissUpdateNotice"), "The one-time startup reminder must be dismissible");
assert(updateToasterSource.includes("id: UPDATE_NOTIFICATION_ID") && updateToasterSource.includes("keep: true"), "The update reminder is a kept notification, not a timed toast");
assert.equal(countText(chromeSource, "useUpdateAvailableVersion()"), 3, "The shared hook and both persistent chrome surfaces must retain update state");
assert(chromeSource.includes('data-update-available={view === "about"'), "About navigation must expose an update mark");
assert(chromeSource.includes('className="topbar-update-available"'), "The top bar must expose a global update action");

console.log(JSON.stringify({
  contract: "p63-startup-update-runtime-v1",
  startupChecks: 1,
  lazyUpdater: true,
  singleFlight: true,
  reminder: true,
  persistentMarks: 2,
  storePublications: publications,
}));
}
CONSOLIDATED_CHECKS.push("check-update-runtime.mjs", check_update_runtime);

async function check_controller_port_move() {
  // When another program holds the configured port, the desktop starts the
  // controller elsewhere; the node settings follow and the user is told once.
  const repoRoot = process.cwd();
  const outputDirectory = path.join(repoRoot, ".integration", "controller-port-check");
  await build({
    entryPoints: { controllerPort: path.join(repoRoot, "src", "lib", "controllerPort.ts"), i18n: path.join(repoRoot, "src", "i18n", "index.ts") },
    outdir: outputDirectory, bundle: true, splitting: true, format: "esm", platform: "node", packages: "external",
    outExtension: { ".js": ".mjs" },
  });
  const controllerPort = await import(pathToFileURL(path.join(outputDirectory, "controllerPort.mjs")).href);
  const i18n = await import(pathToFileURL(path.join(outputDirectory, "i18n.mjs")).href);
  await i18n.loadI18nResource("zh");

  const owner = { pid: 4242, name: "iCloudDrive.exe", listening: false };
  const movedResult = { controllerPort: 38787, portFallback: { requestedPort: 8787, port: 38787, owner } };
  const moves = [];
  assert.equal(controllerPort.acceptControllerPort(movedResult, 8787, (fallback) => moves.push(fallback)), 38787);
  assert.deepEqual(moves, [{ requestedPort: 8787, port: 38787, owner }]);
  const keptResults = [{ controllerPort: 8787, portFallback: null }, null, "38787", { portFallback: { port: 80 } }, { portFallback: { port: 8787 } }];
  for (const result of keptResults) {
    assert.equal(controllerPort.acceptControllerPort(result, 8787, () => assert.fail("nothing moved")), 8787);
  }
  assert.equal(controllerPort.acceptControllerPort({ controllerPort: 9000 }, 9000, () => assert.fail("nothing moved")), 9000);

  let setup = { controllerPort: 8787, pairingCode: "123456" };
  const toasts = [];
  const setSetup = (update) => { setup = update(setup); };
  const showToast = (...toast) => toasts.push(toast);
  assert.equal(controllerPort.followControllerPort(movedResult, 8787, setSetup, showToast, "zh"), 38787);
  assert.deepEqual(setup, { controllerPort: 38787, pairingCode: "123456" });
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0][0], "warning");
  assert.match(toasts[0][1], /38787/);
  assert.match(toasts[0][2], /8787.*iCloudDrive\.exe.*4242.*38787/s);
  // A second start that reports the same move keeps a port the user chose
  // since, and does not repeat the notice.
  setup = { ...setup, controllerPort: 9100 };
  assert.equal(controllerPort.followControllerPort(movedResult, 8787, setSetup, showToast, "zh"), 38787);
  assert.equal(setup.controllerPort, 9100);
  assert.equal(toasts.length, 1);
  const notice = controllerPort.controllerPortMovedNotice({ requestedPort: 8787, port: 28787, owner: null }, "en");
  assert.equal(notice.title, "Background service moved to port 28787");
  assert.match(notice.description, /^Port 8787 is in use by another program, so the background service started on port 28787\./);

  console.log(JSON.stringify({
    contract: "controller-port-move-v1",
    movedCases: 1,
    keptCases: keptResults.length + 1,
    settingsFollowMove: true,
    repeatedNotices: 0,
  }));
}
CONSOLIDATED_CHECKS.push("check-controller-port-move.mjs", check_controller_port_move);

const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const groupScript = "test:workers-contracts";
const groupCommand = "node scripts/checks/check-workers-contracts.mjs";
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
const GROUP_LABEL = "check-workers-contracts";
console.log(`${GROUP_LABEL} ok: ${merged.length} merged contracts (${merged.join(", ")})`);
