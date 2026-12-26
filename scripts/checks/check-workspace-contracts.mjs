// Consolidated verification check: check-workspace-contracts.
// Merged from: check-app-chrome-render-boundary.mjs, check-workspace-contract.mjs, check-project-tree.mjs, check-retained-session-render-boundary.mjs, check-startup-side-effects.mjs, check-ui-formatters.mjs.
// Each contract keeps its original assertions; the shared runner stops at the
// first failing contract and names the module it came from.
import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import path from "node:path";
import { readDesktopRustSource } from "./lib/desktop-rust-source.mjs";
import ts from "typescript";

const CONSOLIDATED_CHECKS = [];

async function check_app_chrome_render_boundary() {
  // check-app-chrome-render-boundary.mjs

const repoRoot = process.cwd();

function parse(relativePath, kind = ts.ScriptKind.TSX) {
  const filePath = path.join(repoRoot, relativePath);
  const source = fs.readFileSync(filePath, "utf8");
  const file = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, kind);
  assert.equal(file.parseDiagnostics.length, 0, `${relativePath} must parse without diagnostics`);
  return { file, source };
}

const { file: appFile, source: appSource } = parse(path.join("src", "App.tsx"));
const { file: chromeFile, source: chromeSource } = parse(path.join("src", "views", "AppChrome.tsx"));
const stylesSource = fs.readFileSync(path.join(repoRoot, "src", "styles.css"), "utf8");
const preferencesStylesSource = fs.readFileSync(path.join(repoRoot, "src", "views", "PreferencesView.css"), "utf8");
const progressOverlaySource = fs.readFileSync(path.join(repoRoot, "src", "views", "DownloadProgressOverlay.tsx"), "utf8");
const tauriSource = readDesktopRustSource(repoRoot);
const { file: downloadControllerFile } = parse(path.join("src", "controllers", "downloadController.ts"), ts.ScriptKind.TS);
const desktopProgressPath = path.join(repoRoot, "src", "models", "desktopTaskProgress.ts");
const desktopProgressSource = fs.readFileSync(desktopProgressPath, "utf8");
const desktopProgressJavaScript = ts.transpileModule(desktopProgressSource, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
  fileName: desktopProgressPath,
}).outputText;
const desktopProgress = await import(`data:text/javascript;base64,${Buffer.from(desktopProgressJavaScript).toString("base64")}`);

const imageProgress = desktopProgress.imageDownloadProgress({
  state: "running",
  stage: "download",
  total: 1_000,
  completed: 421,
});
const areaProgress = desktopProgress.areaDownloadProgress({
  state: "running",
  stage: "metadata",
  progress: { totalLocations: 800, checkedLocations: 200 },
});
assert.deepEqual(imageProgress, {
  kind: "download",
  state: "running",
  stage: "download",
  total: 1_000,
  completed: 421,
  percent: 42,
});
assert.deepEqual(areaProgress, {
  kind: "area",
  state: "running",
  stage: "metadata",
  total: 800,
  completed: 200,
  percent: 25,
});
assert.strictEqual(desktopProgress.selectDesktopTaskProgress(imageProgress, areaProgress, false), imageProgress);
assert.strictEqual(desktopProgress.selectDesktopTaskProgress(imageProgress, areaProgress, true), areaProgress);
assert.strictEqual(desktopProgress.selectDesktopTaskProgress(null, areaProgress, false), areaProgress);
assert.equal(desktopProgress.isActiveDesktopProgress(areaProgress), true);

function walk(node, visit) {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

function declarationNamed(file, name) {
  let found = null;
  walk(file, (node) => {
    if (found) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found = node;
    if (ts.isTypeAliasDeclaration(node) && node.name.text === name) found = node;
  });
  return found;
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

function unwrapExpression(node) {
  let current = node;
  while (
    ts.isSatisfiesExpression(current)
    || ts.isAsExpression(current)
    || ts.isParenthesizedExpression(current)
  ) current = current.expression;
  return current;
}

function memoizedComponent(name) {
  const declaration = declarationNamed(chromeFile, name);
  assert(declaration && ts.isVariableDeclaration(declaration), `${name} declaration is missing`);
  assert(declaration.initializer && ts.isCallExpression(declaration.initializer), `${name} must be initialized by memo`);
  const memoCall = declaration.initializer;
  assert(ts.isIdentifier(memoCall.expression) && memoCall.expression.text === "memo", `${name} must use React memo`);
  assert.equal(memoCall.arguments.length, 1, `${name} must use default shallow comparison`);
  assert(ts.isFunctionExpression(memoCall.arguments[0]), `${name} must retain a named component function`);
  assert.equal(memoCall.arguments[0].name?.text, name);
  return declaration;
}

memoizedComponent("AppSidebar");
memoizedComponent("AppTopbar");

const expectedSidebarProps = [
  "activeView",
  "resource",
  "activeProfileLabel",
  "provider",
  "sourceSizeMode",
  "mapillaryImageSize",
  "zoom",
  "workers",
  "jpegQuality",
  "preloads",
  "onNavigate",
  "workspaceName",
  "workspacePath",
  "onChooseWorkspaceRoot",
  "onOpenWorkspaceFolder",
  "onResetWorkspaceRoot",
];
const expectedTopbarProps = [
  "activeView",
  "resource",
  "viewCopy",
  "runtimeStore",
  "progressOverlayEnabled",
  "preloads",
  "onNavigate",
  "onHome",
];

for (const [name, expected] of [
  ["AppSidebarProps", expectedSidebarProps],
  ["AppTopbarProps", expectedTopbarProps],
]) {
  const alias = declarationNamed(chromeFile, name);
  assert(alias && ts.isTypeAliasDeclaration(alias) && ts.isTypeLiteralNode(alias.type), `${name} must be a type literal`);
  assert.deepEqual(alias.type.members.map((member) => member.name?.getText(chromeFile)), expected, `${name} property surface changed`);
}

const navigationGroups = declarationNamed(chromeFile, "NAVIGATION_GROUPS");
assert(navigationGroups && ts.isVariableDeclaration(navigationGroups) && navigationGroups.initializer, "Static navigation descriptors are missing");
const groupArray = unwrapExpression(navigationGroups.initializer);
assert(ts.isArrayLiteralExpression(groupArray));
const groupProperty = (group, name) => group.properties.find((property) => ts.isPropertyAssignment(property) && property.name.getText(chromeFile) === name);
assert.deepEqual(groupArray.elements.map((group) => {
  assert(ts.isObjectLiteralExpression(group));
  const id = groupProperty(group, "id");
  assert(id && ts.isStringLiteral(id.initializer));
  return id.initializer.text;
}), ["pipeline", "execution", "system"], "Sidebar groups changed");
const navigationArray = { elements: groupArray.elements.flatMap((group) => {
  const items = groupProperty(group, "items");
  assert(items && ts.isArrayLiteralExpression(items.initializer));
  return [...items.initializer.elements];
}) };
const expectedNavigation = [
  ["area", "MapPinned"],
  ["metadata", "Database"],
  ["download", "Download"],
  ["workers", "Server"],
  ["activity", "Activity"],
  ["ai", "Bot"],
  ["plugins", "Puzzle"],
  ["preferences", "Settings2"],
  ["about", "Info"],
];
assert.deepEqual(navigationArray.elements.map((element) => {
  assert(ts.isObjectLiteralExpression(element));
  const [viewProperty, iconProperty] = element.properties;
  assert(ts.isPropertyAssignment(viewProperty) && ts.isStringLiteral(viewProperty.initializer));
  assert(ts.isPropertyAssignment(iconProperty) && iconProperty.name.getText(chromeFile) === "Icon");
  assert(ts.isIdentifier(iconProperty.initializer));
  return [viewProperty.initializer.text, iconProperty.initializer.text];
}), expectedNavigation, "Navigation order or icons changed");

const navigationRenderer = declarationNamed(chromeFile, "NavigationButtons");
assert(navigationRenderer && ts.isFunctionDeclaration(navigationRenderer), "Shared navigation renderer is missing");
const navigationSource = navigationRenderer.getText(chromeFile);
for (const marker of [
  "items.map",
  'aria-current={active ? "page" : undefined}',
  "isActive={active}",
  "tooltip={flow ?",
  "aria-describedby={flowId}",
  "onPointerEnter={preload}",
  "onFocus={preload}",
  "onNavigate(view);",
  '<Icon aria-hidden="true"',
  "navigationLabel(resource, view)",
]) assert(navigationSource.includes(marker), `Navigation renderer must retain ${marker}`);
assert.equal((chromeSource.match(/<NavigationButtons/g) ?? []).length, 1, "Official Sidebar must own one responsive navigation renderer");
for (const marker of [
  "<Sidebar",
  'collapsible="icon"',
  "<SidebarMenuButton",
  '<SidebarHeader className="app-sidebar-header">',
  'className="sidebar-profile"',
  'className="topbar" data-slot="topbar"',
  'className="topbar-progress"',
  'className="topbar-progress-trigger"',
  'className="topbar-progress-orb"',
  'className="topbar-progress-row"',
  'className="topbar-progress-reset"',
  "<Collapsible",
  "<CollapsibleContent",
  'className="sidebar-main-trigger"',
  'className="topbar-title-row"',
  '<ActiveViewIcon aria-hidden="true"',
]) assert(chromeSource.includes(marker), `AppChrome must own ${marker}`);
assert(!chromeSource.includes('className="brand"'), "The native titlebar must be the only PanoOn brand label in application chrome");
assert(chromeSource.includes('className="sidebar-brand"'), "The expanded sidebar must retain the PanoOn brand label");
const desktopTitlebar = declarationNamed(chromeFile, "DesktopTitleBar");
assert(desktopTitlebar && ts.isVariableDeclaration(desktopTitlebar));
assert(!desktopTitlebar.getText(chromeFile).includes("resource.common.appName}</strong>"), "The custom titlebar must not repeat the application name");
assert(chromeSource.includes("useState(false)"), "Task status must start in its compact state");
assert(chromeSource.includes("setIsOpen((current) => !current)"), "The progress orb must toggle explicitly after pointer gesture handling");
assert(!chromeSource.includes("<SidebarRail"), "The collapse control must stay inside the sidebar header, not on its divider");
assert(
  !/\.workspace\[data-slot="workspace"\]\s*\{[^}]*scrollbar-gutter:\s*stable;/s.test(stylesSource) &&
    /\[data-pano-viewport\]\s*\{[^}]*scrollbar-width:\s*none/s.test(readFileSync("src/components/scroll/scroll-indicators.css", "utf8")),
  "Workspace must not reserve a gutter for the overlay scrollbar",
);
assert(
  /\.topbar-actions\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*pointer-events:\s*none;/s.test(stylesSource),
  "Task status hit layer must cover the viewport so repeated drags remain interactive",
);
assert(
  /\.topbar-progress,\s*\.topbar-progress\[data-active="true"\]\s*\{[^}]*position:\s*absolute;[^}]*top:\s*18px;[^}]*right:\s*24px;/s.test(stylesSource),
  "Task status must anchor inside the full-viewport hit layer",
);
assert(
  /html\[data-window-chrome="custom"\] \.desktop-titlebar\s*\{[^}]*z-index:\s*9;[^}]*inset:\s*0 0 auto 0;/s.test(stylesSource),
  "Desktop drag chrome must remain fixed beneath the animated sidebar",
);
assert(
  /html\[data-window-chrome="custom"\] \.workspace\[data-slot="workspace"\]\s*\{[^}]*margin-top:\s*38px;/s.test(stylesSource),
  "Only the workspace, not the sidebar, may be offset below desktop chrome",
);
assert(
  /\.topbar-progress\[data-state="closed"\]\s*\{[^}]*width:\s*40px;/s.test(stylesSource)
    && /<Button\b[^>]*className="topbar-progress-trigger"/s.test(chromeSource),
  "Collapsed task status must retain its 40px footprint and official Button trigger",
);
assert(
  /\.sidebar-brand\s*\{[^}]*width:\s*150px;[^}]*flex:\s*0 0 150px;[^}]*transition:\s*flex-basis 200ms linear, opacity 100ms ease 100ms, width 200ms linear/s.test(stylesSource),
  "Sidebar brand must fade around the shadcn width transition instead of exposing clipped text",
);
assert(!stylesSource.includes('.app-shell:has(> [data-slot="sidebar"][data-state="collapsed"]) .desktop-titlebar'), "Desktop titlebar must not jump with sidebar state");
assert(
  /\.app-shell \[data-view-transition\]\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*none;/s.test(stylesSource),
  "Shared workbenches must follow the sidebar-controlled workspace width without a competing animation",
);
assert(
  /\.app-shell \.download-workbench\s*\{[^}]*width:\s*min\(100%, 1020px\);[^}]*margin-inline:\s*auto;/s.test(stylesSource),
  "The Download workbench must stay centered when the sidebar collapses",
);
assert(
  /\.preferences-workbench\.preferences-card\s*\{[^}]*width:\s*min\(100%, 1020px\);[^}]*margin-inline:\s*auto;/s.test(preferencesStylesSource),
  "The lazy Preferences workbench must stay centered without entering global startup CSS",
);
assert(!stylesSource.includes("transition: max-width 200ms linear"), "Workbench width must not animate independently from the sidebar");
assert(
  /\.download-field-group\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*none;/s.test(stylesSource),
  "Download setup fields must follow the full workbench width",
);
assert(
  /\.topbar-progress-row\s*\{[^}]*grid-template-columns:\s*max-content minmax\(0, 1fr\) max-content;/s.test(stylesSource),
  "Expanded task count, progress bar, and optional reset action must share one row",
);
assert(progressOverlaySource.includes('invoke("show_main_window")'), "Clicking the desktop overlay must restore the main window");
assert(progressOverlaySource.includes("resizeProgressWindow(compact)"), "The desktop overlay must support compact and expanded sizes");
assert(progressOverlaySource.includes('invoke("dismiss_progress_overlay")'), "The desktop overlay must expose a true close action");
const syncProgressBody = tauriSource.match(/fn sync_download_progress\([\s\S]*?\n\}/)?.[0] ?? "";
assert(syncProgressBody.includes("progress_overlay_enabled"), "Desktop overlay visibility must follow the persisted preference");
assert(syncProgressBody.includes("PROGRESS_OVERLAY_DISMISSED"), "A closed overlay must stay hidden for the active task");
assert(!syncProgressBody.includes("position_progress_window"), "Progress refreshes must never reset a user-dragged overlay position");
assert(tauriSource.includes("dismiss_progress_overlay,"), "The overlay close command must be registered with Tauri");
for (const forbidden of ["message", "toast"]) {
  assert(!chromeSource.includes(forbidden), `Chrome must not receive Download-owned ${forbidden}`);
}

const preloadMap = declarationNamed(appFile, "NAVIGATION_PRELOADS");
assert(preloadMap && ts.isVariableDeclaration(preloadMap) && preloadMap.initializer, "Stable navigation preload map is missing");
const preloadObject = unwrapExpression(preloadMap.initializer);
assert(ts.isObjectLiteralExpression(preloadObject));
assert.deepEqual(preloadObject.properties.map((property) => property.name?.getText(appFile)), [
  "area",
  "metadata",
  "download",
  "workers",
  "activity",
  "ai",
  "plugins",
  "preferences",
  "about",
]);
assert.deepEqual(preloadObject.properties.map((property) => {
  assert(ts.isPropertyAssignment(property));
  return property.initializer.getText(appFile);
}), [
  "preloadSessionWorkspace",
  "preloadSessionWorkspace",
  "preloadSessionWorkspace",
  "preloadWorkers",
  "preloadActivity",
  "preloadAIIntegration",
  "preloadPlugins",
  "preloadPreferences",
  "preloadAbout",
]);

const appFunction = appFile.statements.find(
  (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "App",
);
assert(appFunction?.body, "App function is missing");

function jsxProps(componentName) {
  let element = null;
  walk(appFunction, (node) => {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(appFile) === componentName) {
      assert.equal(element, null, `App must render exactly one ${componentName}`);
      element = node;
    }
  });
  assert(element, `${componentName} call site is missing`);
  return {
    element,
    names: element.attributes.properties.map((property) => property.name?.getText(appFile)),
    source: element.getText(appFile),
  };
}

const sidebarCall = jsxProps("AppSidebar");
const topbarCall = jsxProps("AppTopbar");
assert.deepEqual(sidebarCall.names, expectedSidebarProps);
assert.deepEqual(topbarCall.names, expectedTopbarProps);
for (const call of [sidebarCall, topbarCall]) {
  assert(call.source.includes("preloads={NAVIGATION_PRELOADS}"));
  assert(call.source.includes("onNavigate={setActiveView}"));
  for (const forbidden of ["snapshot", "completed", "message", "toast"]) {
    assert(!call.source.includes(forbidden), `${forbidden} must not invalidate ${call.element.tagName.getText(appFile)}`);
  }
}
for (const marker of [
  'className="sidebar" data-slot="sidebar"',
  'className="topbar" data-slot="topbar"',
  "navigationItems.map",
  "function renderNavigation",
]) assert(!appSource.includes(marker), `App must not retain chrome implementation: ${marker}`);

const dependenciesRef = declarationNamed(appFunction, "navigationDependenciesRef");
assert(dependenciesRef && ts.isVariableDeclaration(dependenciesRef) && dependenciesRef.initializer, "Navigation dependency ref is missing");
assert(ts.isCallExpression(dependenciesRef.initializer));
assert(ts.isIdentifier(dependenciesRef.initializer.expression) && dependenciesRef.initializer.expression.text === "useRef");
const dependenciesObject = dependenciesRef.initializer.arguments[0];
assert(dependenciesObject && ts.isObjectLiteralExpression(dependenciesObject));
assert.deepEqual(dependenciesObject.properties.map((property) => property.name?.getText(appFile)), [
  "serviceAttempted",
  "refreshServiceStatus",
]);
for (const assignment of [
  "navigationDependenciesRef.current.serviceAttempted = serviceHealth.attempted;",
  "navigationDependenciesRef.current.refreshServiceStatus = refreshServiceStatus;",
]) assert.equal((appSource.match(new RegExp(assignment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length, 1, `Latest navigation update is missing: ${assignment}`);

const setActiveView = declarationNamed(appFunction, "setActiveView");
assert(setActiveView && ts.isVariableDeclaration(setActiveView) && setActiveView.initializer, "Stable authoritative navigation callback is missing");
assert(ts.isCallExpression(setActiveView.initializer));
assert(ts.isIdentifier(setActiveView.initializer.expression) && setActiveView.initializer.expression.text === "useCallback");
const callbackDependencies = setActiveView.initializer.arguments[1];
assert(callbackDependencies && ts.isArrayLiteralExpression(callbackDependencies));
assert.equal(callbackDependencies.elements.length, 0, "Navigation callback must keep exact identity");
const setActiveViewSource = setActiveView.getText(appFile);
for (const marker of [
  "navigationDependenciesRef.current",
  'nextView === "area" || nextView === "workers" || nextView === "activity"',
  "needsService && !dependencies.serviceAttempted",
  "void dependencies.refreshServiceStatus(true)",
  'nextView === "area"',
  "setActiveViewState(nextView)",
]) assert(setActiveViewSource.includes(marker), `Navigation callback must retain ${marker}`);
assert(
  setActiveViewSource.indexOf("dependencies.refreshServiceStatus") < setActiveViewSource.indexOf("setActiveViewState"),
  "Service demand must precede active-view publication",
);
assert.equal((appSource.match(/setActiveViewState\(/g) ?? []).length, 1, "All view transitions must retain one authoritative state write");

assert.equal(hookCalls(appFunction, "useState").length, 17, "App 保存项目选择身份，表单状态继续由 SessionWorkspace 管理");
assert.equal(hookCalls(appFunction, "useEffect").length, 7, "App 必须保留本地服务启动、关闭错误通知、配置保存、启动选择同步与更新检查所需的七个 effect");
assert.equal(hookCalls(appFunction, "useRef").length, 7, "App 必须保留 session 下载控制、本地服务启动、导航和插件设置定位所需的 ref");
assert.equal(hookCalls(appFunction, "useCallback").length, 3, "App must own three stable callbacks");
assert.equal(hookCalls(appFile, "useState").length, 17, "App 保存项目选择身份，预览状态继续由 SessionWorkspace 管理");
assert.equal(hookCalls(appFile, "useEffect").length, 7, "App 必须保留本地服务启动、关闭错误通知、配置保存、启动选择同步与更新检查所需的七个 effect");
assert.equal(hookCalls(appFile, "useRef").length, 7, "App 必须保留 session 下载控制、本地服务启动、导航和插件设置定位所需的 ref");
assert.equal(hookCalls(appFile, "useCallback").length, 3, "The App file must own three callbacks");

const shutdownDialog = readFileSync(path.join(repoRoot, "src/components/DesktopCloseDialog.tsx"), "utf8");
assert.equal((appSource.match(/<DesktopCloseDialog\b/g) ?? []).length, 1, "主窗口必须只挂载一个退出对话框");
for (const marker of ["useDesktopClose(", "desktop-close-error", "confirmAppClose()", "cancelAppClose()"]) {
  assert.ok(shutdownDialog.includes(marker), `退出对话框必须处理 ${marker}`);
}

const topbarStatus = declarationNamed(chromeFile, "AppDownloadStatus");
assert(topbarStatus && ts.isFunctionDeclaration(topbarStatus), "Nested Download status selector is missing");
const topbarDeclaration = declarationNamed(chromeFile, "AppTopbar");
const topbarFunction = topbarDeclaration.initializer.arguments[0];
assert.equal(hookCalls(topbarFunction, "useSyncExternalStore").length, 0, "Topbar root must stay subscription-free");
assert.equal(hookCalls(topbarStatus, "useSyncExternalStore").length, 2, "Topbar progress must own Download and Area snapshot selectors");
assert(topbarStatus.getText(chromeFile).includes("runtimeStore.getSnapshot"));
assert(topbarStatus.getText(chromeFile).includes("areaJobStore.getSnapshot"));
assert(topbarStatus.getText(chromeFile).includes('invoke("sync_download_progress"'));
assert(topbarStatus.getText(chromeFile).includes("progressOverlayEnabled"));

const pollIntervalDeclaration = declarationNamed(downloadControllerFile, "DOWNLOAD_POLL_INTERVAL_MS");
assert(pollIntervalDeclaration && ts.isVariableDeclaration(pollIntervalDeclaration) && pollIntervalDeclaration.initializer);
const pollIntervalMs = Number(pollIntervalDeclaration.initializer.getText(downloadControllerFile).replaceAll("_", ""));
assert.equal(pollIntervalMs, 1_000);
const maxPollingUpdatesPerMinute = 60_000 / pollIntervalMs;

function shallowEqual(left, right) {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key) => Object.is(left[key], right[key]));
}

function identityContract(keys) {
  const baseline = Object.fromEntries(keys.map((key) => [key, { key }]));
  assert.equal(shallowEqual(baseline, { ...baseline }), true);
  let relevantInvalidations = 0;
  for (const key of keys) {
    assert.equal(shallowEqual(baseline, { ...baseline, [key]: { changed: key } }), false, `${key} must invalidate its chrome boundary`);
    relevantInvalidations += 1;
  }
  return { baseline, relevantInvalidations };
}

const sidebarIdentity = identityContract(expectedSidebarProps);
const topbarIdentity = identityContract(expectedTopbarProps);
const countOnlyBefore = { completed: 1, sidebar: sidebarIdentity.baseline, topbar: topbarIdentity.baseline };
const countOnlyAfter = { completed: 2, sidebar: { ...sidebarIdentity.baseline }, topbar: { ...topbarIdentity.baseline } };
assert.notEqual(countOnlyBefore.completed, countOnlyAfter.completed);
assert.equal(shallowEqual(countOnlyBefore.sidebar, countOnlyAfter.sidebar), true);
assert.equal(shallowEqual(countOnlyBefore.topbar, countOnlyAfter.topbar), true);

const navigationEvents = [];
const latestNavigation = {
  current: {
    serviceAttempted: false,
    refresh: () => navigationEvents.push("refresh-v1"),
  },
};
const stableNavigate = (view) => {
  const current = latestNavigation.current;
  const needsService = view === "area" || view === "workers" || view === "activity";
  if (needsService && !current.serviceAttempted) current.refresh();
  if (view === "area") navigationEvents.push("mount-area");
  navigationEvents.push(`view:${view}`);
};
const stableNavigateIdentity = stableNavigate;
stableNavigate("preferences");
stableNavigate("about");
stableNavigate("area");
latestNavigation.current = {
  serviceAttempted: true,
  refresh: () => navigationEvents.push("refresh-v2"),
};
assert.strictEqual(stableNavigate, stableNavigateIdentity);
stableNavigate("activity");
assert.deepEqual(navigationEvents, [
  "view:preferences",
  "view:about",
  "refresh-v1",
  "mount-area",
  "view:area",
  "view:activity",
]);

console.log(JSON.stringify({
  contract: "p58-app-chrome-render-boundary-v5",
  memoizedChromeSurfaces: 2,
  sidebarProps: expectedSidebarProps.length,
  topbarProps: expectedTopbarProps.length,
  navigationDestinations: expectedNavigation.length,
  responsiveNavigationSurfaces: 2,
  navigationRendererInstances: 1,
  navigationButtons: expectedNavigation.length,
  stableNavigationCallbacks: 1,
  latestDependencyFields: dependenciesObject.properties.length,
  latestDependencyVersions: 2,
  appStateHooks: hookCalls(appFile, "useState").length,
  appEffects: hookCalls(appFile, "useEffect").length,
  appRefs: hookCalls(appFile, "useRef").length,
  appCallbackHooks: hookCalls(appFile, "useCallback").length,
  pollIntervalMs,
  maxPollingUpdatesPerMinute,
  countOnlyChromeInvalidations: 0,
  sidebarIdentityCases: expectedSidebarProps.length + 1,
  topbarIdentityCases: expectedTopbarProps.length + 1,
  sidebarRelevantInvalidations: sidebarIdentity.relevantInvalidations,
  topbarRelevantInvalidations: topbarIdentity.relevantInvalidations,
  topbarRootSubscriptions: 0,
  topbarStatusSubscriptions: 2,
  defaultShallowMemo: true,
  stablePreloadMap: true,
  authoritativeViewTransition: true,
  staticEntryOwner: true,
}));
}
CONSOLIDATED_CHECKS.push("check-app-chrome-render-boundary.mjs", check_app_chrome_render_boundary);

async function check_workspace_contract() {
  // check-workspace-contract.mjs

const repoRoot = process.cwd();
const workspacePath = path.join(repoRoot, "src", "lib", "workspace.ts");
const workspaceSource = fs.readFileSync(workspacePath, "utf8");
const workspaceFile = ts.createSourceFile(workspacePath, workspaceSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
assert.equal(workspaceFile.parseDiagnostics.length, 0, "src/lib/workspace.ts must parse without TypeScript diagnostics");

const workspaceJavaScript = ts.transpileModule(workspaceSource, {
  compilerOptions: { module: ts.ModuleKind.ES2020, target: ts.ScriptTarget.ES2020 },
  fileName: workspacePath,
}).outputText;
const workspace = await import(`data:text/javascript;base64,${Buffer.from(workspaceJavaScript).toString("base64")}`);

assert.equal(workspace.fallbackWorkspaceName, "workspace", "A blank workspace name must fall back to the reviewed folder name");
assert.deepEqual(
  [...workspace.workspaceFolders],
  ["images", "processed", "thumbnails", "metadata", "exports"],
  "A workspace must keep its five reviewed folders",
);
assert.equal(workspace.sanitizeWorkspaceName("  Beijing/street  "), "Beijing-street", "Unsafe folder characters must be replaced");
assert.equal(workspace.sanitizeWorkspaceName("trailing..."), "trailing", "Trailing dots must be trimmed");
assert.equal(workspace.workspaceFolderName(""), workspace.fallbackWorkspaceName, "A blank name must use the fallback folder");
assert.equal(workspace.workspaceFolderName("..."), workspace.fallbackWorkspaceName, "A dots-only name must use the fallback folder");
assert.equal(workspace.workspaceImageDir("D:\\data", "Beijing"), "D:\\data\\Beijing\\images", "Windows roots must keep the backslash separator");
assert.equal(workspace.workspaceImageDir("D:\\data\\", "Beijing"), "D:\\data\\Beijing\\images", "A trailing Windows separator must be dropped");
assert.equal(workspace.workspaceImageDir("/mnt/data/", "Beijing"), "/mnt/data/Beijing/images", "Unix roots must keep the forward slash separator");
assert.equal(workspace.workspaceImageDir("   ", "Beijing"), "", "An unset root must not produce an image directory");
assert.equal(workspace.workspaceImageDir("D:\\data", "北京/街景"), "D:\\data\\北京-街景\\images", "Non-ASCII names must sanitize like the desktop backend");
assert.equal(workspace.workspaceDir("D:\\data", "Beijing"), "D:\\data\\Beijing", "The workspace folder must stay above the section folders");
assert.equal(workspace.workspaceDir("   ", "Beijing"), "", "An unset root must not produce a workspace folder");
assert.deepEqual([...workspace.workspaceSections], ["images", "metadata", "exports"], "Each output kind must own one workspace section");
for (const section of workspace.workspaceSections) {
  assert(
    workspace.workspaceFolders.includes(section),
    `The desktop backend must create the ${section} section folder`,
  );
  assert.equal(
    workspace.workspaceSectionDir("D:\\data", "Beijing", section),
    `D:\\data\\Beijing\\${section}`,
    `The ${section} section must resolve below the workspace folder`,
  );
}
assert.equal(
  workspace.workspaceSectionDir("/mnt/data", "Beijing", "metadata"),
  "/mnt/data/Beijing/metadata",
  "Unix workspaces must keep the forward slash separator",
);
assert.equal(workspace.workspaceImageDir("D:\\data", "Beijing"), workspace.workspaceSectionDir("D:\\data", "Beijing", "images"), "Image output must use the images section");

const rustSource = readDesktopRustSource(repoRoot);
const rustFolders = rustSource.match(/const WORKSPACE_FOLDERS: \[&str; \d+\] = \[([^\]]+)\];/)?.[1] ?? "";
assert.deepEqual(
  rustFolders.split(",").map((entry) => entry.trim().replaceAll('"', "")).filter(Boolean),
  [...workspace.workspaceFolders],
  "The Rust workspace layout must match the TypeScript contract",
);
assert(
  rustSource.includes('const DEFAULT_WORKSPACE_NAME: &str = "workspace";'),
  "The Rust blank-name fallback must match the TypeScript contract",
);
assert(rustSource.includes("fn workspace_folder_name(name: &str) -> String"), "The desktop backend must own the folder derivation");
assert(rustSource.includes("for subfolder in WORKSPACE_FOLDERS"), "ensure_workspace must create the reviewed folders");
assert(rustSource.includes('"schemaVersion": 1'), "ensure_workspace must write the reviewed descriptor");
assert(rustSource.includes("const DEFAULT_WORKSPACE_FOLDER_NAME: &str = \"PanoOn\";"), "The default workspace root must stay under PanoOn");
assert(rustSource.includes("fn default_workspace_root() -> Result<String, String>"), "The desktop backend must resolve the default workspace root");
assert(rustSource.includes("document_dir()"), "The default workspace root must be resolved from the user documents directory");
assert(rustSource.includes("default_workspace_root,"), "The default workspace root command must be registered");

const workspaceControllerSource = fs.readFileSync(path.join(repoRoot, "src", "controllers", "workspaceController.ts"), "utf8");
assert(
  workspaceControllerSource.includes('invoke<string>("default_workspace_root")'),
  "The workspace controller must resolve the default root through the desktop backend",
);
assert.equal(
  (workspaceControllerSource.match(/invoke<string>\("ensure_workspace"/g) ?? []).length,
  1,
  "The workspace controller must materialize the workspace exactly once",
);
for (const action of ["chooseRoot", "openFolder", "resetRoot"]) {
  assert(workspaceControllerSource.includes(`${action}:`), `The workspace controller must expose ${action}`);
}

const appSource = fs.readFileSync(path.join(repoRoot, "src", "App.tsx"), "utf8");
assert(appSource.includes("useWorkspaceController({ config, defaultWorkspaceRoot, onSetConfig: setConfig })"), "App must own one workspace controller");
assert(appSource.includes("defaultWorkspaceRoot,"), "App startup must receive the resolved default workspace root");
const sessionSource = fs.readFileSync(path.join(repoRoot, "src", "views", "SessionWorkspace.tsx"), "utf8");
assert(
  sessionSource.includes("workspaceDir(config.workspaceRoot, config.workspaceName) || config.outputDir"),
  "session 默认父目录必须采用当前 workspace 目录",
);
assert(
  sessionSource.includes("current === previous ? defaultParentDir : current"),
  "workspace 目录变化时必须保留用户选择的 session 父目录",
);
const storageSource = fs.readFileSync(path.join(repoRoot, "src", "lib", "appStorage.ts"), "utf8");
assert(
  storageSource.includes("outputDir: workspaceImageDir(workspaceRoot, storedConfig.workspaceName)"),
  "启动时必须根据当前 workspace 设置影像输出目录",
);
assert.equal((appSource.match(/workspaceName=\{activeWorkspace\.name\}/g) ?? []).length, 1, "App must pass the workspace label to the sidebar");

const chromeSource = fs.readFileSync(path.join(repoRoot, "src", "views", "AppChrome.tsx"), "utf8");
for (const marker of [
  'className="sidebar-workspace"',
  "resource.appShell.changeWorkspaceRoot",
  "resource.appShell.openWorkspaceFolder",
  "resource.appShell.resetWorkspaceRoot",
]) {
  assert(chromeSource.includes(marker), `The sidebar workspace label must retain ${marker}`);
}

const bootstrapSource = fs.readFileSync(path.join(repoRoot, "src", "main.tsx"), "utf8");
assert.equal((bootstrapSource.match(/\bresolveDefaultWorkspaceRoot\(\)/g) ?? []).length, 1, "Bootstrap must resolve the default workspace root once");
assert(bootstrapSource.includes("const [{ default: App }, defaultWorkspaceRoot] = await Promise.all(["), "Bootstrap must await the workspace root alongside the main application");
assert(bootstrapSource.includes("defaultWorkspaceRoot={defaultWorkspaceRoot}"), "Bootstrap must pass the default workspace root to App");

const preferencesSource = fs.readFileSync(path.join(repoRoot, "src", "controllers", "preferencesController.ts"), "utf8");
assert(
  preferencesSource.includes("workspaceRoot: config.workspaceRoot") && preferencesSource.includes("workspaceName: config.workspaceName"),
  "A Preferences reset must keep the active workspace",
);

const controllerSource = fs.readFileSync(path.join(repoRoot, "src", "controllers", "downloadController.ts"), "utf8");
assert.equal(
  (controllerSource.match(/invoke\("ensure_workspace"/g) ?? []).length,
  1,
  "The controller must prepare the workspace exactly once",
);
assert(
  controllerSource.includes('if (isTauri() && config.workspaceRoot.trim()) {'),
  "Workspace preparation must be gated on a desktop run with a chosen root",
);
assert.equal(
  (controllerSource.match(/workspaceImageDir\(/g) ?? []).length,
  1,
  "Choosing a root must derive the image directory through the shared helper",
);

const viewSource = fs.readFileSync(path.join(repoRoot, "src", "views", "DownloadView.tsx"), "utf8");
assert(
  viewSource.includes('import type { JobConfig } from "../lib/appStorage";'),
  "DownloadView must keep its type-only storage import",
);
assert(viewSource.includes('from "./DownloadWorkspaceField"'), "DownloadView must render the workspace field from its own module");
assert.equal((viewSource.match(/<DownloadWorkspaceField/g) ?? []).length, 1, "DownloadView must render exactly one workspace field");
assert(
  viewSource.includes("config.workspaceRoot ? null : ("),
  "A chosen workspace must hide the manual output picker",
);

const fieldSource = fs.readFileSync(path.join(repoRoot, "src", "views", "DownloadWorkspaceField.tsx"), "utf8");
for (const marker of [
  "workspaceImageDir",
  "download.workspaceRoot",
  "download.workspaceRootPlaceholder",
  "download.workspaceName",
  "download.workspaceHint",
  "download.workspaceHintEmpty",
  "chooseWorkspaceRoot",
]) {
  assert(fieldSource.includes(marker), `The workspace field must retain ${marker}`);
}
assert.equal(
  (fieldSource.match(/readOnly/g) ?? []).length,
  1,
  "The workspace root must be a read-only path display",
);

const aggregateSource = fs.readFileSync(path.join(repoRoot, "scripts", "checks", "check-frontend-loading.mjs"), "utf8");
// P7 Feature 141 split the aggregate frontend gate into domain checks: the
// workspace contract now proves it is wired into the npm test chain instead of
// being side-imported by check-frontend-loading.mjs.
assert(
  !aggregateSource.includes('import "./check-workspace-contract.mjs";'),
  "The consolidated frontend loading gate must not re-import the removed workspace check",
);
assert(
  packageJson.scripts.test.includes("npm run test:workspace-contracts"),
  "npm test must execute the workspace contract",
);

console.log(JSON.stringify({
  contract: "panoon-workspace-layout-v2",
  folders: [...workspace.workspaceFolders],
  sections: [...workspace.workspaceSections],
  fallbackName: workspace.fallbackWorkspaceName,
  backendInvokeSites: 1,
  desktopGated: true,
  defaultRootCommand: "default_workspace_root",
}));
}
CONSOLIDATED_CHECKS.push("check-workspace-contract.mjs", check_workspace_contract);

async function check_project_tree() {
  // check-project-tree.mjs

const repoRoot = process.cwd();
const panelPath = path.join(repoRoot, "src", "views", "ProjectTreePanel.tsx");
const panelCssPath = path.join(repoRoot, "src", "views", "ProjectTreePanel.css");
const libPath = path.join(repoRoot, "src", "lib", "projectTree.ts");
const sessionPath = path.join(repoRoot, "src", "views", "SessionWorkspace.tsx");
const sessionCssPath = path.join(repoRoot, "src", "views", "SessionWorkspace.css");
const rustPath = path.join(repoRoot, "src-tauri", "src", "lib.rs");
const localeDir = path.join(repoRoot, "src", "i18n", "locales");

for (const file of [panelPath, panelCssPath, libPath, sessionPath, sessionCssPath, rustPath]) {
  assert(fs.existsSync(file), `${path.relative(repoRoot, file)} is missing`);
}

const panelSource = fs.readFileSync(panelPath, "utf8");
const panelFile = ts.createSourceFile(panelPath, panelSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
assert.equal(panelFile.parseDiagnostics.length, 0, "ProjectTreePanel.tsx must parse without diagnostics");

assert(panelSource.includes('invoke<ProjectTreeDirectoryPage>("list_project_directory_page"'), "The tree must load paginated directory listings");
assert(panelSource.includes('invoke<string>("read_text_file"'), "Text previews must reuse read_text_file");
assert(panelSource.includes('invoke<string>("read_preview_image"'), "Image previews must reuse read_preview_image");
assert(panelSource.includes('invoke("open_path"'), "Preview must offer reveal-in-folder through open_path");
assert(panelSource.includes('className="project-tree-panel"'), "The panel root class must remain project-tree-panel");
assert(panelSource.includes("PROJECT_TREE_TEXT_PREVIEW_MAX_BYTES"), "Text previews must respect the readable size cap");
assert(panelSource.includes("PROJECT_TREE_IMAGE_PREVIEW_MAX_BYTES"), "Image previews must respect the readable size cap");
assert(panelSource.includes('from "@/components/ui/textarea"') && panelSource.includes("<Textarea"), "Text files must use the official shadcn Textarea");
assert(panelSource.includes('className="project-tree-editor-gutter"'), "The editor must render a line-number gutter");
assert(panelSource.includes("value={displayContent}") && panelSource.includes("updateTextPreview(event.target.value)") && panelSource.includes("readOnly={!editing}"), "Preview must default to viewing and preserve controlled source edits");
assert(panelSource.includes('invoke("write_text_file"'), "Saving an edited file must use the native write_text_file command");

const sessionSource = fs.readFileSync(sessionPath, "utf8");
assert(sessionSource.includes('import { ProjectTreePanel } from "./ProjectTreePanel"'), "SessionWorkspace must statically own the project tree panel");
assert(sessionSource.includes("<ProjectTreePanel"), "The project shell must render the project tree panel");
assert(sessionSource.includes('rootDir={workspace?.workspaceDir || initialWorkspaceDir || ""}'), "The panel must follow the live project directory immediately");
assert(sessionSource.includes('className="session-shell"'), "The project shell must keep the flex shell wrapper");
assert(sessionSource.includes('activeView === "download" && downloadFeedback(activeFollowed ? null : activeDownload?.jobId ?? null, busy || metadataPending || !!projectLoad)'), "Shared feedback must identify the current project run and exclude followed remote job ownership");
assert(sessionSource.indexOf("<SessionDownloadRegion") < sessionSource.indexOf('downloadFeedback(activeFollowed ? null'));
assert(sessionSource.indexOf('downloadFeedback(activeFollowed ? null') < sessionSource.indexOf('className="session-card session-external-card"'));
assert(sessionSource.includes('hidden={!active}'), "The session shell must hide while preserving state");

const sessionCss = fs.readFileSync(sessionCssPath, "utf8");
assert(sessionCss.includes(".session-shell > .session-workspace"), "The shell CSS must size the workspace column");
const panelCss = fs.readFileSync(panelCssPath, "utf8");
assert(panelCss.includes(".project-tree-panel[hidden]"), "The panel must stay hidden through the HTML hidden attribute");

const rustSource = readDesktopRustSource(repoRoot);
assert(rustSource.includes("fn list_project_directory_page("), "The native paginated directory listing command must remain defined");
assert(rustSource.includes("list_project_directory_page,"), "The native paginated directory listing command must remain registered");
assert(rustSource.includes('kind: if file_type.is_dir() { "directory".to_string() } else { "file".to_string() }'), "Entries must carry the directory/file kind");

const expectedKeys = [
  "title", "refresh", "hide", "show", "loading", "empty", "loadFailed",
  "previewTooLarge", "previewUnsupported", "previewError", "revealInFolder", "truncated",
];
for (const locale of ["en", "zh", "ja", "es"]) {
  const resource = JSON.parse(fs.readFileSync(path.join(localeDir, `${locale}.json`), "utf8"));
  assert(resource.projectTree, `${locale}.json must expose projectTree strings`);
  for (const key of expectedKeys) {
    const value = resource.projectTree[key];
    assert(typeof value === "string" && value.trim().length > 0, `${locale}.projectTree.${key} must be a non-empty string`);
  }
}

console.log(JSON.stringify({ contract: "project-tree-v2", locales: 4, rustCommand: "list_project_directory_page" }));
}
CONSOLIDATED_CHECKS.push("check-project-tree.mjs", check_project_tree);

async function check_retained_session_render_boundary() {
  // check-retained-session-render-boundary.mjs

const appPath = path.join(process.cwd(), "src", "App.tsx");
const appSource = fs.readFileSync(appPath, "utf8");
const appFile = ts.createSourceFile(appPath, appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const sessionPath = path.join(process.cwd(), "src", "views", "SessionWorkspace.tsx");
const sessionSource = fs.readFileSync(sessionPath, "utf8");
const sessionFile = ts.createSourceFile(sessionPath, sessionSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
assert.equal(appFile.parseDiagnostics.length, 0);
assert.equal(sessionFile.parseDiagnostics.length, 0);
assert(appSource.includes("expectedJobId={projectJobId}") && appSource.includes("externalJobId={activeJobId}"), "Feedback must distinguish selected project identity from external input ownership");
assert(appSource.includes("retryDisabled={busy || retryDisabled}"), "Retry readiness must include external busy and workspace persistence locks");


function walk(node, visit) {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

let sessionMount = null;
let sessionImports = 0;
walk(appFile, (node) => {
  if (ts.isImportDeclaration(node) && node.moduleSpecifier.text === "./views/SessionWorkspace") {
    assert(node.importClause?.isTypeOnly, "SessionWorkspace runtime must remain behind React.lazy");
  }
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
    && node.arguments[0]?.text === "./views/SessionWorkspace") sessionImports += 1;
  if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(appFile) === "LazySessionWorkspace") {
    assert.equal(sessionMount, null, "App must retain one shared session component");
    sessionMount = node;
  }
});
assert.equal(sessionImports, 1, "SessionWorkspace must have one dynamic import");
assert(sessionMount, "The shared session component must be mounted");
assert.match(appSource, /createRetryableModuleLoader\(\(\) => import\("\.\/views\/SessionWorkspace"\)\)/);
assert.match(appSource, /lazy\(async \(\) => \(\{ default: \(await loadSessionWorkspaceModule\(\)\)\.SessionWorkspace \}\)\)/);
let ancestor = sessionMount.parent;
let suspended = false;
while (ancestor) {
  assert(!ts.isConditionalExpression(ancestor), "Navigation must retain session task and form state");
  assert(!ts.isBinaryExpression(ancestor) || ancestor.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken,
    "Navigation must keep the session component mounted");
  if (ts.isJsxElement(ancestor) && ancestor.openingElement.tagName.getText(appFile) === "Suspense") suspended = true;
  ancestor = ancestor.parent;
}
assert(suspended, "SessionWorkspace must render within Suspense");
const props = sessionMount.attributes.properties.map((item) => item.name.getText(appFile));
for (const key of ["activeView", "config", "serviceUrl", "controllerUrl", "onBeforeFetch", "onNavigate", "externalDownload", "downloadFeedback"]) {
  assert(props.includes(key), `SessionWorkspace must receive ${key}`);
}
for (const view of ["area", "metadata", "download"]) {
  assert(appSource.includes(`${view}: preloadSessionWorkspace`), `${view} must preload the shared session module`);
}
assert(sessionSource.includes('hidden={!active}'), "The session component must hide while preserving state");
assert(sessionSource.includes('["area", "metadata", "download"].includes(activeView)'), "All three workflow pages must share session state");
assert(sessionSource.includes('import "./SessionWorkspace.css"'), "The session module must own its stylesheet");
assert(sessionSource.indexOf('import "./SessionWorkspace.css"') > sessionSource.indexOf('import "leaflet/dist/leaflet.css"'));
assert(sessionSource.includes('workspaceRef.current'), "Asynchronous tasks must retain their current session reference");
assert(sessionSource.includes('requestBusy.current'), "Session mutations must serialize frontend requests");
assert(sessionSource.includes('window.clearTimeout(timer)'), "Task polling must clean up scheduled callbacks");
// Feature 140 structural contract: the session root stays a readable region composer,
// the polling/preview lifecycles keep their own named modules, and render regions are
// statically imported siblings with explicit props.
const sessionLines = sessionSource.split(/\r?\n/).length - 1;
const sessionRegionFiles = ["SessionStatusRegion.tsx", "SessionAreaRegion.tsx", "SessionImportRegion.tsx", "SessionDownloadRegion.tsx"];
for (const regionFile of sessionRegionFiles) {
  const regionPath = path.join(process.cwd(), "src", "views", regionFile);
  assert(fs.existsSync(regionPath), `Session region module ${regionFile} is missing`);
  const regionSource = fs.readFileSync(regionPath, "utf8");
  assert(/export function Session\w+Region\(props: Session\w+RegionProps\)/.test(regionSource), `${regionFile} must expose explicit props`);
  assert(sessionSource.includes(`./${regionFile.replace(/\.tsx$/, "")}`), `SessionWorkspace must statically import ${regionFile}`);
}
for (const moduleFile of ["useSessionDownloadPolling.ts", "useSessionPreviewPipeline.ts", "sessionWorkspaceActions.ts", "sessionDownloadRunner.ts"]) {
  assert(fs.existsSync(path.join(process.cwd(), "src", "views", moduleFile)), `Session lifecycle module ${moduleFile} is missing`);
}
assert(sessionSource.includes('from "./useSessionDownloadPolling"'), "SessionWorkspace must consume the extracted download poller");
assert(sessionSource.includes('from "./useSessionPreviewPipeline"'), "SessionWorkspace must consume the extracted preview pipeline");
assert(sessionSource.includes('from "./sessionWorkspaceActions"'), "SessionWorkspace must consume the extracted command actions");
assert.match(sessionSource, /<SessionStatusRegion[\s\S]*?<SessionAreaRegion[\s\S]*?<SessionImportRegion[\s\S]*?<SessionDownloadRegion/, "Session regions must render in the reviewed order");
console.log(JSON.stringify({ contract: "retained-session-workflow-v1", lazyImports: sessionImports, retainedMounts: 1, sharedPages: 3 }));
}
CONSOLIDATED_CHECKS.push("check-retained-session-render-boundary.mjs", check_retained_session_render_boundary);

async function check_startup_side_effects() {
  // check-startup-side-effects.mjs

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

function countText(source, value) {
  return source.split(value).length - 1;
}

const repoRoot = process.cwd();
const appPath = path.join(repoRoot, "src", "App.tsx");
const downloadControllerPath = path.join(repoRoot, "src", "controllers", "downloadController.ts");
const recentTasksControllerPath = path.join(repoRoot, "src", "controllers", "recentTasksController.ts");
const serviceHealthControllerPath = path.join(repoRoot, "src", "controllers", "serviceHealthController.ts");
const toastControllerPath = path.join(repoRoot, "src", "controllers", "toastController.ts");
const storagePath = path.join(repoRoot, "src", "lib", "appStorage.ts");
const i18nPath = path.join(repoRoot, "src", "i18n", "index.ts");
const mainPath = path.join(repoRoot, "src", "main.tsx");
const rustPath = path.join(repoRoot, "src-tauri", "src", "lib.rs");
const appSource = fs.readFileSync(appPath, "utf8");
const downloadControllerSource = fs.readFileSync(downloadControllerPath, "utf8");
const recentTasksControllerSource = fs.readFileSync(recentTasksControllerPath, "utf8");
const serviceHealthControllerSource = fs.readFileSync(serviceHealthControllerPath, "utf8");
const toastControllerSource = fs.readFileSync(toastControllerPath, "utf8");
const storageSource = fs.readFileSync(storagePath, "utf8");
const i18nSource = fs.readFileSync(i18nPath, "utf8");
const mainSource = fs.readFileSync(mainPath, "utf8");
const rustSource = readDesktopRustSource(repoRoot);
const appFile = ts.createSourceFile(appPath, appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const downloadControllerFile = ts.createSourceFile(downloadControllerPath, downloadControllerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const recentTasksControllerFile = ts.createSourceFile(recentTasksControllerPath, recentTasksControllerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const serviceHealthControllerFile = ts.createSourceFile(serviceHealthControllerPath, serviceHealthControllerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const toastControllerFile = ts.createSourceFile(toastControllerPath, toastControllerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const storageFile = ts.createSourceFile(storagePath, storageSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const i18nFile = ts.createSourceFile(i18nPath, i18nSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const mainFile = ts.createSourceFile(mainPath, mainSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

for (const [name, file] of [
  ["App.tsx", appFile],
  ["downloadController.ts", downloadControllerFile],
  ["recentTasksController.ts", recentTasksControllerFile],
  ["serviceHealthController.ts", serviceHealthControllerFile],
  ["toastController.ts", toastControllerFile],
  ["appStorage.ts", storageFile],
  ["i18n/index.ts", i18nFile],
  ["main.tsx", mainFile],
]) invariant(file.parseDiagnostics.length === 0, `${name} must parse for the startup side-effect check`);

const appStorageBaseline = typeAliasNamed(storageFile, "AppStorageBaseline");
invariant(
  appStorageBaseline?.type?.getText(storageFile).includes('Record<(typeof storageKeys)[keyof typeof storageKeys], string | null>'),
  "AppStorageBaseline must cover every exact App storage key",
);
const appStartupState = typeAliasNamed(storageFile, "AppStartupState")?.getText(storageFile) ?? "";
invariant(appStartupState.includes("storageBaseline: AppStorageBaseline"), "The startup snapshot must expose raw serialized baselines");
assert.equal(countText(storageSource, "readJson(source, storageKeys."), 5, "App storage must retain exactly five single reads");
const readJson = declarationNamed(storageFile, "readJson")?.getText(storageFile) ?? "";
assert.equal(countText(readJson, ".getItem("), 1, "Each stored JSON snapshot must perform one storage read");
for (const marker of ["serialized = storage.getItem(key)", "baseline[key] = serialized", "return JSON.parse(serialized)"]) {
  invariant(readJson.includes(marker), `Stored JSON reading must retain ${marker}`);
}

const writeChangedStorage = declarationNamed(storageFile, "writeChangedStorage");
invariant(writeChangedStorage && ts.isFunctionDeclaration(writeChangedStorage), "The changed-only storage writer is missing");
const writeSource = writeChangedStorage.getText(storageFile);
for (const marker of [
  "JSON.stringify(value)",
  "baseline[key] === serialized",
  "target.setItem(key, serialized)",
  "baseline[key] = serialized",
  "writes += 1",
]) invariant(writeSource.includes(marker), `Changed-only storage must retain ${marker}`);
invariant(
  writeSource.indexOf("target.setItem(key, serialized)") < writeSource.indexOf("baseline[key] = serialized"),
  "The storage baseline must advance only after a successful write",
);
const persistenceCoordinator = declarationNamed(storageFile, "createAppPersistenceCoordinator");
invariant(persistenceCoordinator && ts.isFunctionDeclaration(persistenceCoordinator), "The P52 persistence coordinator is missing");
const persistenceCoordinatorSource = persistenceCoordinator.getText(storageFile);
for (const marker of [
  "recentTaskPersistenceUrgency(previousRecentTasks, recentTasks)",
  "scheduleRecentTasks(recentTasks, urgency === \"immediate\")",
  "previousRecentTasks = recentTasks",
  "clock.setTimeout(flush, quietDelayMs)",
  "clock.setTimeout(flush, maxDelayMs)",
  "writeChangedStorage(entries, baseline, storage)",
  "writeChangedStorage([[storageKeys.recentTasks, recentTasks]], baseline, storage)",
  'target.addEventListener("pagehide", flushPending)',
  'target.addEventListener("beforeunload", flushPending)',
]) invariant(persistenceCoordinatorSource.includes(marker), `The P53 persistence coordinator must retain ${marker}`);

const harnessTypeScript = `
${writeSource}
export { writeChangedStorage };
`;
const harnessJavaScript = ts.transpileModule(harnessTypeScript, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
  fileName: "startup-side-effects-harness.ts",
}).outputText;
const harnessUrl = `data:text/javascript;base64,${Buffer.from(harnessJavaScript).toString("base64")}`;
const harness = await import(harnessUrl);

const persistedEntries = Array.from({ length: 6 }, (_, index) => [`key-${index}`, { index }]);
const canonicalBaseline = Object.fromEntries(persistedEntries.map(([key, value]) => [key, JSON.stringify(value)]));
const storageWrites = [];
const storage = { setItem: (key, value) => storageWrites.push([key, value]) };
assert.equal(harness.writeChangedStorage(persistedEntries, canonicalBaseline, storage), 0);
assert.equal(harness.writeChangedStorage(persistedEntries, canonicalBaseline, storage), 0);
assert.equal(storageWrites.length, 0, "Canonical startup and Strict Mode replay must perform zero writes");

const missingBaseline = Object.fromEntries(persistedEntries.map(([key]) => [key, null]));
assert.equal(harness.writeChangedStorage(persistedEntries, missingBaseline, storage), 6);
assert.equal(harness.writeChangedStorage(persistedEntries, missingBaseline, storage), 0);
assert.equal(storageWrites.length, 6, "Missing values must be repaired exactly once");

const changedEntries = persistedEntries.map(([key, value], index) => [key, index === 3 ? { index, changed: true } : value]);
assert.equal(harness.writeChangedStorage(changedEntries, missingBaseline, storage), 1);
assert.equal(storageWrites.length, 7, "One changed value must produce one storage write");

const failedBaseline = { failed: null };
assert.equal(harness.writeChangedStorage([["failed", true]], failedBaseline, { setItem() { throw new Error("blocked"); } }), 0);
assert.equal(failedBaseline.failed, null, "A failed write must not advance its baseline");

const effects = [];
walk(appFile, (node) => {
  if (ts.isCallExpression(node) && node.expression.getText(appFile) === "useEffect") effects.push(node);
});
const downloadControllerEffects = [];
walk(downloadControllerFile, (node) => {
  if (ts.isCallExpression(node) && node.expression.getText(downloadControllerFile) === "useEffect") downloadControllerEffects.push(node);
});
const toastControllerEffects = [];
walk(toastControllerFile, (node) => {
  if (ts.isCallExpression(node) && node.expression.getText(toastControllerFile) === "useEffect") toastControllerEffects.push(node);
});
const recentTasksControllerEffects = [];
walk(recentTasksControllerFile, (node) => {
  if (ts.isCallExpression(node) && node.expression.getText(recentTasksControllerFile) === "useEffect") recentTasksControllerEffects.push(node);
});
const serviceHealthControllerEffects = [];
walk(serviceHealthControllerFile, (node) => {
  if (ts.isCallExpression(node) && node.expression.getText(serviceHealthControllerFile) === "useEffect") serviceHealthControllerEffects.push(node);
});
assert.equal(effects.length, 7, "App 必须保留控制器启动、服务启动、配置保存、关闭错误通知、生命周期、启动选择和更新检查所需的七个 effect");
assert.equal(downloadControllerEffects.length, 2, "P38 must retain the two moved Download effects");
assert.equal(recentTasksControllerEffects.length, 1, "P51 must retain only the recent-task event subscription effect");
assert.equal(toastControllerEffects.length, 1, "P41 must move the toast effect into its controller");
assert.equal(serviceHealthControllerEffects.length, 0, "P42 service health must remain demand-driven without an effect");
assert.equal(effects.length + downloadControllerEffects.length + recentTasksControllerEffects.length + toastControllerEffects.length + serviceHealthControllerEffects.length, 11, "启动与通知流程必须保留已经检查的十一个 effect");
const controllerStartupEffects = effects.filter((effect) => effect.getText(appFile).includes("ensureWorkerConnectionPolling(workersSetup.controllerPort)"));
const persistenceSyncEffects = effects.filter((effect) => effect.getText(appFile).includes("persistenceCoordinatorRef.current?.persist"));
const persistenceLifecycleEffects = effects.filter((effect) => effect.getText(appFile).includes("persistenceCoordinatorRef.current?.attachLifecycle()"));
assert.equal(controllerStartupEffects.length, 1, "App must own exactly one guarded startup effect that only starts Worker-connection polling");
for (const marker of ["autoControllerStartRef.current", "ensureWorkerConnectionPolling(workersSetup.controllerPort)", "[workersSetup.controllerPort]"]) {
  invariant(controllerStartupEffects[0].getText(appFile).includes(marker), `Startup must retain ${marker}`);
}
invariant(!controllerStartupEffects[0].getText(appFile).includes("ensureLocalController"), "The Worker-polling startup effect must not start the local service; the Area page and on-demand paths do");
invariant(appSource.includes('activeView !== "area"'), "The Area page must ensure the local service when it needs it");
invariant(appSource.includes("onBeforeFetch={ensureSessionController}"), "Controller startup must remain on-demand through the session fetch path");
invariant(appSource.includes("await ensureLocalController()"), "On-demand controller startup must reuse the retained ensureLocalController");
assert.equal(persistenceSyncEffects.length, 1, "P52 must retain one change-aware persistence synchronization effect");
assert.equal(persistenceLifecycleEffects.length, 1, "P52 must retain one persistence lifecycle flush effect");
const persistenceSource = persistenceSyncEffects[0].getText(appFile);
for (const marker of [
  "persistenceCoordinatorRef.current?.persist({",
  "config",
  "savedProfiles",
  "language",
  "recentTasks",
  "workerSetup",
  "areaCalibrationSamples",
]) invariant(persistenceSource.includes(marker), `The persistence effect must retain ${marker}`);
const persistenceDependencies = persistenceSyncEffects[0].arguments[1]?.getText(appFile) ?? "";
invariant(!persistenceDependencies.includes("recentTasks"), "Task-store publications must not be an App effect dependency");
invariant(
  appSource.includes("persistenceCoordinatorRef.current?.persistRecentTasks(recentTasks)"),
  "The recent-task store must publish directly to the persistence coordinator",
);
invariant(
  persistenceLifecycleEffects[0].getText(appFile).includes("persistenceCoordinatorRef.current?.attachLifecycle()"),
  "The App lifecycle effect must delegate listener ownership to the persistence coordinator",
);
assert.equal(countText(appSource, "writeChangedStorage("), 0, "App must delegate changed-only writes to the coordinator");
assert.equal(countText(appSource, "createAppPersistenceCoordinator("), 1, "App must create one persistence coordinator");
assert.equal(countText(appSource, "writeStorage("), 0, "App must not retain unconditional storage calls");
invariant(appSource.includes("...startupState.storageBaseline"), "App must initialize the five App baselines from its startup snapshot");
invariant(appSource.includes("[languageStorageKey]: initialLanguageStorageValue"), "App must retain the locale baseline without rereading");

const localeSnapshot = declarationNamed(i18nFile, "readStoredLocaleSnapshot")?.getText(i18nFile) ?? "";
for (const marker of ["languageStorageKey", "isSupportedLocale(stored)", "serializedValue"]) {
  invariant(localeSnapshot.includes(marker), `Locale snapshot reading must retain ${marker}`);
}
assert.equal(countText(localeSnapshot, ".getItem("), 1, "Locale bootstrap must read its key once");
const localeHarnessTypeScript = `
const fallbackLocale = "en";
const supportedLocales = ["en", "zh", "ja", "es"];
const languageStorageKey = "panoon.language.v1";
function isSupportedLocale(value) {
  return typeof value === "string" && supportedLocales.some((locale) => locale === value);
}
${localeSnapshot}
export { readStoredLocaleSnapshot };
`;
const localeHarnessJavaScript = ts.transpileModule(localeHarnessTypeScript, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
  fileName: "stored-locale-harness.ts",
}).outputText;
const localeHarnessUrl = `data:text/javascript;base64,${Buffer.from(localeHarnessJavaScript).toString("base64")}`;
const localeHarness = await import(localeHarnessUrl);
const previousWindow = globalThis.window;
try {
  let localeReads = 0;
  globalThis.window = { localStorage: { getItem() { localeReads += 1; return '"ja"'; } } };
  assert.deepEqual(localeHarness.readStoredLocaleSnapshot(), { locale: "ja", serializedValue: '"ja"' });
  assert.equal(localeReads, 1);
  globalThis.window = { localStorage: { getItem() { return "{"; } } };
  assert.deepEqual(localeHarness.readStoredLocaleSnapshot(), { locale: "en", serializedValue: "{" });
  globalThis.window = { localStorage: { getItem() { return null; } } };
  assert.deepEqual(localeHarness.readStoredLocaleSnapshot(), { locale: "en", serializedValue: null });
} finally {
  if (previousWindow === undefined) delete globalThis.window;
  else globalThis.window = previousWindow;
}
invariant(mainSource.includes("const storedLocaleSnapshot = readStoredLocaleSnapshot()"), "Bootstrap must create one locale snapshot");
invariant(mainSource.includes("initialLanguageStorageValue={storedLocaleSnapshot.serializedValue}"), "Bootstrap must pass the locale baseline to App");

invariant(!appSource.includes('"check_service_status"'), "App must not retain the service health command");
invariant(serviceHealthControllerSource.includes('invoke<ServiceStatus>("check_service_status", { serverUrl })'), "Service health controller must own the demand command");
for (const command of ["activate_license", "get_license_status", "clear_license"]) {
  invariant(!rustSource.includes(`${command},`), `Removed native command ${command} must stay unregistered`);
}

console.log(JSON.stringify({
  contract: "p58-startup-side-effects-v10",
  appStorageReads: 5,
  localeStorageReads: 1,
  persistedValueKinds: 6,
  priorPersistenceEffects: 7,
  currentPersistenceEffects: 2,
  priorTotalAppEffects: 15,
  currentAppEffects: effects.length,
  controllerStartupEffects: 1,
  downloadControllerEffects: 2,
  recentTasksControllerEffects: 1,
  toastControllerEffects: 1,
  serviceHealthControllerEffects: 0,
  currentTotalAppEffects: effects.length + downloadControllerEffects.length + recentTasksControllerEffects.length + toastControllerEffects.length + serviceHealthControllerEffects.length,
  recentTaskQuietDelayMs: 2_000,
  recentTaskMaxDelayMs: 15_000,
  priorContinuousWritesPerMinute: 60,
  continuousWritesPerMinute: 4,
  directRecentTaskPersistence: true,
  stableDomainsInspectedPerTaskUpdate: 0,
  lifecycleFlushEvents: 2,
  canonicalStartupWrites: 0,
  strictReplayWrites: 0,
  missingRepairWrites: 6,
  changedValueWrites: 1,
  executedLocaleCases: 3,
  removedNativeLicenseCommands: 3,
}));
}
CONSOLIDATED_CHECKS.push("check-startup-side-effects.mjs", check_startup_side_effects);

async function check_ui_formatters() {
  // check-ui-formatters.mjs

const repoRoot = process.cwd();
const formatterPath = path.join(repoRoot, "src", "lib", "uiFormatters.ts");
const formatterSource = fs.readFileSync(formatterPath, "utf8");
const formatterFile = ts.createSourceFile(formatterPath, formatterSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
assert.equal(formatterFile.parseDiagnostics.length, 0, "uiFormatters.ts must parse");

function moduleName(node) {
  return ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : "";
}

function importedNames(node) {
  return node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
    ? node.importClause.namedBindings.elements.map((element) => element.name.text).sort()
    : [];
}

const expectedExports = [
  "compactPath",
  "formatBytes",
  "formatDateTime",
  "formatDuration",
  "formatSpeed",
  "formatTemplate",
];
const exportedFunctions = formatterFile.statements
  .filter((node) => ts.isFunctionDeclaration(node) && node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword))
  .map((node) => node.name?.text)
  .filter(Boolean)
  .sort();
assert.deepEqual(exportedFunctions, expectedExports, "The shared formatter export allowlist changed");
assert.equal(formatterFile.statements.filter((node) => ts.isImportDeclaration(node)).length, 0, "The shared formatters must remain dependency-free");
for (const forbidden of ["React", "window", "document", "invoke(", "getI18nResource", "localStorage", "node:fs"]) {
  assert.equal(formatterSource.includes(forbidden), false, `The shared formatter module must not depend on ${forbidden}`);
}

const formatterJavaScript = ts.transpileModule(formatterSource, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
  fileName: formatterPath,
}).outputText;
const formatterUrl = `data:text/javascript;base64,${Buffer.from(formatterJavaScript).toString("base64")}`;
const formatters = await import(formatterUrl);

assert.equal(formatters.formatTemplate("plain", {}), "plain");
assert.equal(formatters.formatTemplate("{first}/{second}/{first}", { first: "{second}", second: 7 }), "7/7/7");
assert.equal(formatters.formatTemplate("{known} {unknown}", { known: 3 }), "3 {unknown}");

const shortPath = "s".repeat(57);
const exactThresholdPath = "0123456789".repeat(5) + "abcdefgh";
const longPath = "0123456789".repeat(8);
assert.equal(exactThresholdPath.length, 58);
assert.equal(formatters.compactPath(""), "");
assert.equal(formatters.compactPath(shortPath), shortPath);
assert.equal(formatters.compactPath(exactThresholdPath), `${exactThresholdPath.slice(0, 24)}…${exactThresholdPath.slice(-30)}`);
assert.equal(formatters.compactPath(longPath), `${longPath.slice(0, 24)}…${longPath.slice(-30)}`);

assert.equal(formatters.formatBytes(0), "0 B");
assert.equal(formatters.formatBytes(Number.NaN), "0 B");
assert.equal(formatters.formatBytes(-1), "-1 B");
assert.equal(formatters.formatBytes(1), "1 B");
assert.equal(formatters.formatBytes(1023), "1023 B");
assert.equal(formatters.formatBytes(1024), "1.0 KB");
assert.equal(formatters.formatBytes(1536), "1.5 KB");
assert.equal(formatters.formatBytes(1024 ** 2), "1.0 MB");
assert.equal(formatters.formatBytes(1024 ** 3), "1.0 GB");
assert.equal(formatters.formatBytes(1024 ** 4), "1024.0 GB");
assert.equal(formatters.formatSpeed(1536), "1.5 KB/s");

for (const [seconds, expected] of [
  [Number.NaN, "—"],
  [Number.POSITIVE_INFINITY, "—"],
  [-1, "—"],
  [0, "—"],
  [0.1, "1 sec"],
  [59, "59 sec"],
  [59.1, "1 min"],
  [60, "1 min"],
  [61, "1 min 1 sec"],
  [3599, "59 min 59 sec"],
  [3600, "1 hr"],
  [3660, "1 hr 1 min"],
  [86400, "1 day"],
  [90000, "1 day 1 hr"],
]) assert.equal(formatters.formatDuration(seconds), expected, `Unexpected duration output for ${seconds}`);
// The download page passes the UI language; units then follow it.
assert.equal(formatters.formatDuration(61, "zh"), "1分钟 1秒");
assert.equal(formatters.formatDuration(61, "es"), "1 min 1 s");
assert.equal(formatters.formatSpeed(1536, "es"), "1,5 KB/s");

const dateMillis = 1_700_000_123_456;
const expectedDate = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
}).format(dateMillis);
assert.equal(formatters.formatDateTime(dateMillis), expectedDate);

const consumers = new Map([
  ["src/App.tsx", ["formatTemplate"]],
  ["src/views/DownloadView.tsx", ["formatDuration", "formatSpeed", "formatTemplate"]],
  ["src/views/ActivityView.tsx", ["compactPath", "formatBytes", "formatDateTime", "formatSpeed", "formatTemplate"]],
  ["src/views/ActivityDatasetView.tsx", ["compactPath", "formatBytes", "formatTemplate"]],
  ["src/views/WorkersView.tsx", ["formatBytes", "formatSpeed", "formatTemplate"]],
  ["src/views/PreferencesView.tsx", ["compactPath", "formatTemplate"]],
  ["src/views/activityDiagnostics.ts", ["compactPath", "formatDateTime"]],
  ["src/stores/recentTaskPresentation.ts", ["formatBytes"]],
]);
let importedBindings = 0;
for (const [relativePath, names] of consumers) {
  const sourcePath = path.join(repoRoot, relativePath);
  const source = fs.readFileSync(sourcePath, "utf8");
  const file = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true, relativePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  assert.equal(file.parseDiagnostics.length, 0, `${relativePath} must parse for the formatter contract`);
  const expectedSpec = path.dirname(relativePath) === "src" ? "./lib/uiFormatters" : "../lib/uiFormatters";
  const imports = file.statements.filter((node) => ts.isImportDeclaration(node) && moduleName(node) === expectedSpec);
  assert.equal(imports.length, 1, `${relativePath} must own one uiFormatters import`);
  assert.equal(imports[0].importClause?.isTypeOnly, false, `${relativePath} must runtime-import its formatters`);
  assert.deepEqual(importedNames(imports[0]), [...names].sort(), `${relativePath} formatter allowlist changed`);
  importedBindings += names.length;
  const localFunctions = new Set(file.statements
    .filter((node) => ts.isFunctionDeclaration(node))
    .map((node) => node.name?.text));
  for (const name of names) assert.equal(localFunctions.has(name), false, `${relativePath} must not redefine imported formatter ${name}`);
}

// The orphaned Area download subtree was deleted, so its formatter consumers left the allowlist.
// Preferences shows the exported profile path in its "Show in folder" toast.
// The download page and the panorama viewer show full, wrapping paths, so they no longer import compactPath.
assert.equal(importedBindings, 20, "The eight live owners must import 20 reviewed formatter bindings");

console.log(JSON.stringify({
  contract: "p54-ui-formatters-v2",
  formatterKinds: expectedExports.length,
  consumerModules: consumers.size,
  priorDefinitions: 20,
  currentDefinitions: 6,
  duplicateDefinitionsRemoved: 14,
  importedBindings,
  templateCases: 3,
  pathCases: 4,
  byteAndSpeedCases: 11,
  durationCases: 14,
  dateCases: 1,
  areaDistinctPathPolicyRetained: true,
}));
}
CONSOLIDATED_CHECKS.push("check-ui-formatters.mjs", check_ui_formatters);

const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const groupScript = "test:workspace-contracts";
const groupCommand = "node scripts/checks/check-workspace-contracts.mjs";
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
const GROUP_LABEL = "check-workspace-contracts";
console.log(`${GROUP_LABEL} ok: ${merged.length} merged contracts (${merged.join(", ")})`);
