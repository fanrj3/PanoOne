// Consolidated verification check: check-ui-contracts.
// Merged from: check-class-composition.mjs, check-font-subsets.mjs, check-browser-runtime-actions.mjs, check-retryable-module-loader.mjs, check-preview-loading.mjs.
// Each contract keeps its original assertions; the shared runner stops at the
// first failing contract and names the module it came from.
import fs, { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import assert from "node:assert/strict";
import { readDesktopRustSource } from "./lib/desktop-rust-source.mjs";

const CONSOLIDATED_CHECKS = [];

async function check_class_composition() {
  // check-class-composition.mjs

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const repoRoot = process.cwd();
const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const packageLock = JSON.parse(fs.readFileSync(path.join(repoRoot, "package-lock.json"), "utf8"));
const utilsPath = path.join(repoRoot, "src", "lib", "utils.ts");
const utilsSource = fs.readFileSync(utilsPath, "utf8");
const utilsFile = ts.createSourceFile(utilsPath, utilsSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const stylesSource = fs.readFileSync(path.join(repoRoot, "src", "styles.css"), "utf8");
const activityStylesSource = fs.readFileSync(path.join(repoRoot, "src", "views", "ActivityView.css"), "utf8");

assert(utilsFile.parseDiagnostics.length === 0, "src/lib/utils.ts must parse without TypeScript diagnostics");

const runtimeImports = utilsFile.statements
  .filter(ts.isImportDeclaration)
  .map((node) => ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : "");
assert(runtimeImports.includes("clsx"), "The class composer must retain clsx");
assert(!runtimeImports.includes("tailwind-merge"), "The runtime class composer must not import tailwind-merge");
assert(utilsSource.includes("return clsx(inputs)"), "cn() must compose its inputs directly with clsx");
assert(!utilsSource.includes("twMerge"), "cn() must not retain the Tailwind conflict engine");
assert(!packageJson.dependencies?.["tailwind-merge"], "package.json must not declare tailwind-merge as a runtime dependency");
assert(!packageLock.packages?.[""]?.dependencies?.["tailwind-merge"], "The root lockfile package must not depend on tailwind-merge");

// Reviewed Everforest/shadcn composition baseline (2026-11-06).
// Business views now compose official Card/Item primitives; retain static class review
// and the separate 132px/11px/8px layout contracts below.
const expectedClassSurface = [
  "Button:desktop-window-close",
  "Button:details-trigger",
  "Button:diagnostics-details-trigger",
  "Button:error-copy",
  "Button:error-toggle",
  "Button:followed-history-toggle",
  "Button:launch-primary",
  "Button:picker-row",
  "Button:plugin-settings-trigger",
  "Button:preferences-disclosure-trigger",
  "Button:recent-run-delete",
  "Button:recent-run-dialog-delete",
  "Button:recent-run-open-button",
  "Button:sample-button",
  "Button:sidebar-home-button",
  "Button:topbar-home",
  "Button:topbar-progress-reset",
  "Button:topbar-progress-trigger",
  "Button:topbar-update-available",
  "Card:diagnostics-panel",
  "Card:output-verification",
  "Card:panorama-preview",
  "Card:panorama-preview depth-preview",
  "Card:parameter-card",
  "Card:parameter-card image-size-settings",
  "Card:recent-runs activity-followed-runs",
  "Card:recent-runs activity-recent-runs",
  "Card:task-card",
  "Card:template-builder",
  "Card:worker-command-panel",
  "Card:worker-storage-panel",
  "CardContent:diagnostics-content",
  "CardContent:output-verification-content",
  "CardContent:panorama-preview-content",
  "CardContent:parameter-card-content",
  "CardContent:image-size-settings-content",
  "CardContent:recent-runs-content",
  "CardContent:task-card-content",
  "CardContent:template-builder-content",
  "CardContent:worker-command-content",
  "CardContent:worker-storage-content",
  "CardDescription:task-card-description",
  "CardHeader:diagnostics-head",
  "CardHeader:output-verification-head",
  "CardHeader:panorama-preview-head",
  "CardHeader:parameter-head",
  "CardHeader:task-card-head",
  "CardHeader:template-head",
  "CardHeader:worker-storage-head",
  "CardTitle:flex items-center gap-1",
  "CardTitle:flex items-center gap-2",
  "CardTitle:parameter-title",
  "CardTitle:task-card-title",
  "Collapsible:activity-followed-archive",
  "Collapsible:error-line",
  "Collapsible:plugin-settings-section",
  "Collapsible:preferences-disclosure",
  "Collapsible:runtime-details",
  "Collapsible:topbar-progress",
  "CollapsibleContent:plugin-settings-content",
  "CollapsibleContent:runtime-expanded",
  "CollapsibleContent:topbar-progress-content",
  "FieldGroup:download-field-group",
  "FieldGroup:worker-form-grid",
  "Item:about-identity",
  "Item:about-update",
  "Item:activity-empty",
  "Item:activity-message",
  "Item:diagnostics-export-path",
  "Item:diagnostics-summary",
  "Item:error-detail",
  "Item:metric",
  "Item:message compact-message",
  "Item:panorama-preview-empty",
  "Item:readiness-item",
  "Item:recent-run",
  "Item:activity-followed-run",
  "Item:runtime-metric",
  "Item:runtime-stat",
  "Item:stage-step",
  "Item:template-preview",
  "Item:verification-report-path",
  "Item:worker-empty",
  "Item:worker-row",
  "Item:worker-upload-note",
  "Item:worker-validation",
  "ItemGroup:about-links",
  "ItemGroup:diagnostics-readout",
  "ItemGroup:metrics",
  "ItemGroup:preflight-notes",
  "ItemGroup:readiness-list",
  "ItemGroup:runtime-metrics",
  "ItemGroup:runtime-stats",
  "ItemGroup:verification-grid",
  "ItemGroup:worker-list",
  "Progress:run-status-progress",
  "Progress:stage-track",
  "Progress:task-card-progress",
  "Progress:topbar-progress-track",
  "Separator:download-section-separator",
  "Textarea:about-error-details",
  "Textarea:panoid-textarea resize-y",
].sort();
const auditedComponents = new Set([
  "Button",
  "Card",
  "CardContent",
  "CardDescription",
  "CardHeader",
  "CardTitle",
  "Collapsible",
  "CollapsibleContent",
  "FieldGroup",
  "Input",
  "Item",
  "ItemGroup",
  "Label",
  "Progress",
  "Separator",
  "Slider",
  "Switch",
  "Textarea",
]);
const actualClassSurface = new Set();

function walk(node, visit) {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

for (const relativePath of ["src/App.tsx", "src/views/AboutView.tsx", "src/views/ActivityView.tsx", "src/views/AppChrome.tsx", "src/views/DownloadView.tsx", "src/views/PanoramaViewer.tsx", "src/views/PreferencesView.tsx", "src/views/PreferenceNumberField.tsx", "src/views/ImageSizeSettings.tsx", "src/views/WorkersView.tsx"]) {
  const sourcePath = path.join(repoRoot, relativePath);
  const source = fs.readFileSync(sourcePath, "utf8");
  if (relativePath === "src/views/ActivityView.tsx") {
    const details = source.match(/<dl className="recent-run-details">([\s\S]*?)<\/dl>/)?.[1];
    assert(
      details && /<div className="recent-run-detail-wide">\s*<dt>/.test(details) && !/<Item\b/.test(details),
      "Run details must use flat description list rows with full-width paths",
    );
  }
  const file = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  assert(file.parseDiagnostics.length === 0, `${relativePath} must parse without TypeScript diagnostics`);
  walk(file, (node) => {
    if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
    const tag = node.tagName.getText(file);
    if (!auditedComponents.has(tag)) return;
    const className = node.attributes.properties.find(
      (attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(file) === "className",
    );
    if (!className) return;
    assert(
      ts.isJsxAttribute(className) && className.initializer && ts.isStringLiteral(className.initializer),
      `${relativePath} ${tag} className must remain a reviewed static string`,
    );
    const normalized = className.initializer.text.trim().split(/\s+/).join(" ");
    actualClassSurface.add(`${tag}:${normalized}`);
  });
}

assert(
  JSON.stringify([...actualClassSurface].sort()) === JSON.stringify(expectedClassSurface),
  `UI primitive class surface changed without review: ${JSON.stringify([...actualClassSurface].sort())}`,
);
assert(
  /\.panoid-textarea\s*\{[^}]*min-height:\s*132px;/s.test(stylesSource),
  "The PanoID textarea must retain its explicit 132px minimum height",
);
assert(
  /\[data-slot="progress"\]\.task-card-progress\s*\{[^}]*height:\s*11px;/s.test(activityStylesSource),
  "Task card progress must retain its explicit 11px height",
);
assert(
  /\.run-status-progress\[data-slot="progress"\]\s*\{[^}]*height:\s*8px;/s.test(stylesSource),
  "Run status progress must retain its explicit 8px height",
);
assert(
  packageJson.scripts?.["test:ui-contracts"] === "node scripts/checks/check-ui-contracts.mjs",
  "package.json must expose test:ui-contracts",
);
assert(
  packageJson.scripts?.test?.includes("npm run test:ui-contracts"),
  "npm test must include the class composition contract",
);

console.log(JSON.stringify({
  contract: "p11-class-composition-v2",
  auditedClassCombinations: actualClassSurface.size,
  composer: "clsx",
  tailwindMergeRuntimeDependency: false,
}));
}
CONSOLIDATED_CHECKS.push("check-class-composition.mjs", check_class_composition);

async function check_font_subsets() {
  // check-font-subsets.mjs

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function collectCssFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return collectCssFiles(entryPath);
    return entry.isFile() && entry.name.endsWith(".css") ? [entryPath] : [];
  });
}

const repoRoot = process.cwd();
const fontPackageRoot = path.join(repoRoot, "node_modules", "@fontsource-variable", "geist");
const fontCssPath = path.join(repoRoot, "src", "fonts.css");
const stylesPath = path.join(repoRoot, "src", "styles.css");
const i18nPath = path.join(repoRoot, "src", "i18n", "index.ts");
const i18nCheckPath = path.join(repoRoot, "scripts", "checks", "check-i18n.mjs");
const packagePath = path.join(repoRoot, "package.json");
const fontPackagePath = path.join(fontPackageRoot, "package.json");
const unicodePath = path.join(fontPackageRoot, "unicode.json");

for (const requiredPath of [fontCssPath, stylesPath, i18nPath, i18nCheckPath, packagePath, fontPackagePath, unicodePath]) {
  assert(fs.existsSync(requiredPath), `Required font contract input is missing: ${path.relative(repoRoot, requiredPath)}`);
}

const fontCss = fs.readFileSync(fontCssPath, "utf8");
const styles = fs.readFileSync(stylesPath, "utf8");
const i18nCheckSource = fs.readFileSync(i18nCheckPath, "utf8");
const applicationCss = collectCssFiles(path.join(repoRoot, "src"))
  .map((filePath) => fs.readFileSync(filePath, "utf8"))
  .join("\n");
const i18nSource = fs.readFileSync(i18nPath, "utf8");
const packageJson = JSON.parse(fs.readFileSync(packagePath, "utf8"));
const fontPackageJson = JSON.parse(fs.readFileSync(fontPackagePath, "utf8"));
const unicode = JSON.parse(fs.readFileSync(unicodePath, "utf8"));

assert(styles.includes('@import "./fonts.css";'), "Global styles must import the reviewed local font policy");
assert(!/@import\s+["']@fontsource-variable\/geist["']/.test(applicationCss), "Application CSS must not import the broad Fontsource package entry");

const facePattern = /\/\* geist-(latin(?:-ext)?)-wght-normal \*\/\s*@font-face\s*\{([^}]+)\}/g;
const faces = [...fontCss.matchAll(facePattern)].map((match) => ({ subset: match[1], body: match[2] }));
const localFaces = [...fontCss.matchAll(/@font-face\s*\{([^}]+)\}/g)]
  .map((match) => match[1]).filter((body) => body.includes('font-family: "Geist Fallback";'));
assert(localFaces.length === 2 && (fontCss.match(/@font-face/g) ?? []).length === faces.length + localFaces.length,
  "Only the reviewed Geist files and two local metric-matched fallback faces may be used");
for (const [index, family] of ["Arial", "Arial Bold"].entries()) {
  const body = localFaces[index];
  assert(body.includes(`src: local("${family}");`) && !body.includes("url("), `Fallback ${family} must be local`);
  for (const metric of ["size-adjust", "ascent-override", "descent-override", "line-gap-override"]) {
    assert(body.includes(`${metric}:`), `Fallback ${family} is missing ${metric}`);
  }
}
assert(faces.length === 2, "Font policy must contain exactly two reviewed Geist font faces");
assert(
  JSON.stringify(faces.map(({ subset }) => subset)) === JSON.stringify(["latin-ext", "latin"]),
  "Geist faces must preserve the reviewed Latin Extended then Latin order",
);

const normalizeRange = (value) => value.replaceAll(/\s+/g, "").toUpperCase();
const fontAssets = [];
for (const { subset, body } of faces) {
  const fileName = `geist-${subset}-wght-normal.woff2`;
  const filePath = path.join(fontPackageRoot, "files", fileName);
  const range = body.match(/unicode-range:\s*([^;]+);/)?.[1];
  assert(body.includes('font-family: "Geist Variable";'), `${subset} must retain the Geist Variable family`);
  assert(body.includes("font-style: normal;"), `${subset} must retain normal style`);
  assert(body.includes("font-display: optional;"), `${subset} must avoid a late fallback swap`);
  assert(body.includes("font-weight: 100 900;"), `${subset} must retain the complete variable weight range`);
  assert(body.includes(fileName), `${subset} must reference ${fileName}`);
  assert(body.includes('format("woff2-variations")'), `${subset} must retain the variable WOFF2 format`);
  assert(range && normalizeRange(range) === normalizeRange(unicode[subset]), `${subset} Unicode range must match installed Fontsource metadata`);
  assert(fs.existsSync(filePath) && fs.statSync(filePath).size > 0, `${fileName} must exist and be non-empty`);
  fontAssets.push({ subset, fileName, rawBytes: fs.statSync(filePath).size });
}

for (const removedSubset of ["cyrillic-ext", "cyrillic", "vietnamese"]) {
  assert(!applicationCss.includes(`geist-${removedSubset}`), `Application CSS must not reference the removed ${removedSubset} subset`);
  assert(typeof unicode[removedSubset] === "string", `Installed Fontsource metadata is missing ${removedSubset}`);
}

const stack = styles.match(/--app-font-sans:\s*([^;]+);/)?.[1] ?? "";
const expectedStack = [
  '"Geist Variable"',
  '"Geist Fallback"',
  '"HarmonyOS Sans SC"',
  '"MiSans"',
  '"Alibaba PuHuiTi 3.0"',
  '"Noto Sans SC"',
  '"Source Han Sans SC"',
  '"PingFang SC"',
  '"Microsoft YaHei UI"',
  '"Microsoft YaHei"',
  "ui-sans-serif",
  "system-ui",
  "-apple-system",
  "BlinkMacSystemFont",
  '"Segoe UI"',
  "sans-serif",
];
let stackPosition = -1;
for (const family of expectedStack) {
  const nextPosition = stack.indexOf(family, stackPosition + 1);
  assert(nextPosition > stackPosition, `Application font fallback order is missing or moved: ${family}`);
  stackPosition = nextPosition;
}

function parseUnicodeRanges(value) {
  return value.split(",").map((token) => {
    const [start, end = start] = token.trim().replace(/^U\+/i, "").split("-");
    return [Number.parseInt(start, 16), Number.parseInt(end, 16)];
  });
}

function includesCodePoint(ranges, codePoint) {
  return ranges.some(([start, end]) => codePoint >= start && codePoint <= end);
}

function collectStrings(value, output = []) {
  if (typeof value === "string") output.push(value);
  else if (Array.isArray(value)) value.forEach((item) => collectStrings(item, output));
  else if (value && typeof value === "object") Object.values(value).forEach((item) => collectStrings(item, output));
  return output;
}

const supportedLocaleMatch = i18nSource.match(/supportedLocales\s*=\s*\[([^\]]+)\]/);
assert(supportedLocaleMatch, "Supported locale declaration is missing");
const supportedLocales = [...supportedLocaleMatch[1].matchAll(/["']([a-z-]+)["']/g)].map((match) => match[1]);
assert(supportedLocales.length > 0, "Supported locale declaration is empty");

const retainedRanges = ["latin-ext", "latin"].flatMap((subset) => parseUnicodeRanges(unicode[subset]));
const removedRanges = ["cyrillic-ext", "cyrillic", "vietnamese"].flatMap((subset) => parseUnicodeRanges(unicode[subset]));
const localeCoverage = [];

for (const locale of supportedLocales) {
  const localePath = path.join(repoRoot, "src", "i18n", "locales", `${locale}.json`);
  assert(fs.existsSync(localePath), `Supported locale resource is missing: ${locale}`);
  const resource = JSON.parse(fs.readFileSync(localePath, "utf8"));
  const codePoints = new Set();
  for (const character of collectStrings(resource).join("")) codePoints.add(character.codePointAt(0));
  const removedOnly = [...codePoints].filter(
    (codePoint) => includesCodePoint(removedRanges, codePoint) && !includesCodePoint(retainedRanges, codePoint),
  );
  assert(removedOnly.length === 0, `${locale} contains code points that require a removed Geist subset`);
  const outsideGeist = [...codePoints].filter((codePoint) => !includesCodePoint(retainedRanges, codePoint));
  if (locale === "en" || locale === "es") {
    assert(outsideGeist.length === 0, `${locale} locale copy must remain covered by retained Geist subsets`);
  }
  localeCoverage.push({ locale, uniqueCodePoints: codePoints.size, outsideGeist: outsideGeist.length });
}

assert(packageJson.dependencies?.["@fontsource-variable/geist"], "Geist must remain a declared runtime dependency");
// P7 Feature 141 moved the font-subset contract into this consolidated check;
// it is wired through the npm test chain rather than an i18n side-effect import.
assert(!i18nCheckSource.includes('import "./check-font-subsets.mjs";'), "The i18n check must not side-import the removed font subset module");
assert(packageJson.scripts?.test?.includes("npm run test:ui-contracts"), "npm test must include the consolidated font/i18n/preview UI contracts");
assert(packageJson.scripts?.test?.includes("npm run test:i18n"), "npm test must include the i18n contract");

console.log(JSON.stringify({
  contract: "p25-font-subsets-v1",
  fontPackageVersion: fontPackageJson.version,
  fontAssets,
  totalRawBytes: fontAssets.reduce((total, asset) => total + asset.rawBytes, 0),
  localeCoverage,
}));
}
CONSOLIDATED_CHECKS.push("check-font-subsets.mjs", check_font_subsets);

async function check_browser_runtime_actions() {
  // check-browser-runtime-actions.mjs

const repoRoot = process.cwd();
const sourcePaths = [
  "src/controllers/downloadController.ts",
  "src/controllers/serviceHealthController.ts",
  "src/lib/previewLoading.ts",
  "src/views/AboutView.tsx",
  "src/views/ActivityDatasetView.tsx",
  "src/views/ActivityView.tsx",
  "src/views/AppChrome.tsx",
  "src/views/NodeWorkbench.tsx",
  "src/views/WorkersView.tsx",
];
const sources = Object.fromEntries(sourcePaths.map((relativePath) => [
  relativePath,
  fs.readFileSync(path.join(repoRoot, relativePath), "utf8"),
]));
const browserService = fs.readFileSync(path.join(repoRoot, "src/lib/browserServiceHealth.ts"), "utf8");

for (const [relativePath, source] of Object.entries(sources)) {
  assert(source.includes("isTauri"), `${relativePath} must declare an explicit desktop/browser runtime boundary`);
  assert(!source.includes("window.__TAURI__.core.invoke"), `${relativePath} must not reach into the Tauri global directly`);
}

const download = sources["src/controllers/downloadController.ts"];
assert(download.includes('fetch(serviceEndpoint(serviceUrl, "/v1/distributed/jobs")'), "Browser downloads must use the distributed controller API");
assert(download.includes("panoids,"), "Browser downloads must submit the compact panoid list contract");
assert(!download.includes("tasks: panoids.map"), "Browser downloads must not duplicate shared image settings into every task");
assert(download.includes("requestBrowserJobSnapshot(serviceUrl, activeJobId)"), "Browser downloads must poll through HTTP");
assert(download.includes('serviceEndpoint(serviceUrl, "/v1/distributed/workers")'), "Browser downloads must check Worker availability before queueing");
assert(download.includes('serviceEndpoint(serviceUrl, "/v1/distributed/local-worker/start")'), "Browser downloads must be able to start an integrated local Worker");
assert(download.includes("setPendingDownloadLaunch(launch)"), "Zero-Worker downloads must wait for an explicit user choice");
assert(download.includes("chooseBrowserSourceFiles"), "Browser source selection must read real browser files");
assert(download.includes("document.body.append(input)"), "Browser source selection must keep its file input attached until selection completes");
assert(download.includes('input.addEventListener("cancel"'), "Browser source selection must resolve cleanly when selection is cancelled");
assert(download.includes('inlinePanoids: panoids.join("\\n")'), "Browser source selection must normalize large metadata files before rendering them");
assert(download.includes("Desktop operation unavailable: retry or resume"), "Unsupported browser-only retry operations must fail explicitly");

const service = sources["src/controllers/serviceHealthController.ts"];
assert(service.includes("requestBrowserServiceStatus(serverUrl)"), "Service state must delegate to its browser adapter");
assert(browserService.includes('fetch(`${baseUrl}/health`'), "Browser service checks must use the health endpoint");
assert(browserService.includes('fetch(`${baseUrl}/version`'), "Browser service checks must use the version endpoint");

const activity = sources["src/views/ActivityView.tsx"];
const diagnosticAdapter = fs.readFileSync(path.join(repoRoot, "src/lib/diagnosticInvoke.ts"), "utf8");
assert(activity.includes("await exportRuntimeDiagnostics(request)")
  && diagnosticAdapter.includes("downloadBlob(new Blob([JSON.stringify({ bundle, uiContext })]")
  && diagnosticAdapter.includes("URL.createObjectURL(blob)"), "Diagnostics must export through the shared browser download fallback");
assert((activity.match(/disabled=\{[^}]*!isTauri\(\)[^}]*\}/g) ?? []).length >= 2, "Desktop-only activity actions must be disabled in browser previews");

const dataset = sources["src/views/ActivityDatasetView.tsx"];
assert((dataset.match(/Desktop operation unavailable:/g) ?? []).length >= 3, "Dataset filesystem actions must report desktop-only capability");
assert((dataset.match(/!isTauri\(\)/g) ?? []).length >= 6, "Dataset buttons and commands must share the runtime guard");

const preview = sources["src/lib/previewLoading.ts"];
assert(preview.includes("if (enabled && path && isTauri())"), "Preview-image IPC must never start in a browser preview");

const about = sources["src/views/AboutView.tsx"];
assert(about.includes("!isTauri()") && about.includes("version: appPackage.version") && about.includes("aboutLabels.browserPreview"), "About must use package metadata and explicitly identify browser previews outside Tauri");

console.log(JSON.stringify({
  contract: "browser-runtime-actions-v1",
  guardedRuntimeFiles: sourcePaths.length,
  browserDownloadEndpoints: 3,
  browserServiceEndpoints: 2,
  browserDiagnosticsFallback: true,
  desktopDatasetGuards: 3,
  directTauriGlobalAccesses: 0,
}));
}
CONSOLIDATED_CHECKS.push("check-browser-runtime-actions.mjs", check_browser_runtime_actions);

async function check_retryable_module_loader() {
  // check-retryable-module-loader.mjs

const repoRoot = process.cwd();
const loaderPath = path.join(repoRoot, "src", "lib", "retryableModuleLoader.ts");
const loaderSource = fs.readFileSync(loaderPath, "utf8");
const loaderFile = ts.createSourceFile(loaderPath, loaderSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
assert.equal(loaderFile.parseDiagnostics.length, 0, "The retryable module loader must parse");

const loaderJavaScript = ts.transpileModule(loaderSource, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
  fileName: loaderPath,
}).outputText;
const loaderUrl = `data:text/javascript;base64,${Buffer.from(loaderJavaScript).toString("base64")}`;
const { createRetryableModuleLoader } = await import(loaderUrl);
assert.equal(typeof createRetryableModuleLoader, "function", "The retryable module loader export is missing");

let successfulLoads = 0;
let resolveSuccessfulLoad;
const successfulLoader = createRetryableModuleLoader(() => {
  successfulLoads += 1;
  return new Promise((resolve) => { resolveSuccessfulLoad = resolve; });
});
const firstSuccess = successfulLoader();
const joinedSuccess = successfulLoader();
assert.equal(joinedSuccess, firstSuccess, "Concurrent successful callers must share exact promise identity");
assert.equal(successfulLoads, 1, "Concurrent successful callers must invoke the factory once");
const successfulModule = { id: "successful-module" };
resolveSuccessfulLoad(successfulModule);
assert.equal(await firstSuccess, successfulModule);
assert.equal(successfulLoader(), firstSuccess, "A successful module promise must remain cached");
assert.equal(successfulLoads, 1, "A cached successful module must not invoke the factory again");

let retryLoads = 0;
let rejectFirstLoad;
const recoveredModule = { id: "recovered-module" };
const retryingLoader = createRetryableModuleLoader(() => {
  retryLoads += 1;
  if (retryLoads === 1) {
    return new Promise((_resolve, reject) => { rejectFirstLoad = reject; });
  }
  return Promise.resolve(recoveredModule);
});
const firstFailure = retryingLoader();
const joinedFailure = retryingLoader();
assert.equal(joinedFailure, firstFailure, "Concurrent failing callers must share exact promise identity");
const expectedError = new Error("transient chunk failure");
const observedFailures = Promise.allSettled([firstFailure, joinedFailure]);
rejectFirstLoad(expectedError);
const failureResults = await observedFailures;
assert.deepEqual(failureResults.map((result) => result.status), ["rejected", "rejected"]);
assert.equal(failureResults[0].reason, expectedError, "The first caller must receive the original rejection");
assert.equal(failureResults[1].reason, expectedError, "Joined callers must receive the shared rejection");
assert.equal(retryLoads, 1, "A shared failure must invoke the factory once");

const retrySuccess = retryingLoader();
assert.notEqual(retrySuccess, firstFailure, "A failed module promise must be cleared before retry");
assert.equal(await retrySuccess, recoveredModule);
assert.equal(retryLoads, 2, "The first post-failure call must invoke one retry");
assert.equal(retryingLoader(), retrySuccess, "A successful retry must remain cached");
assert.equal(retryLoads, 2, "A cached retry must not invoke the factory again");

assert.equal((loaderSource.match(/let modulePromise:/g) ?? []).length, 1, "The helper must own one mutable promise slot");
assert.equal((loaderSource.match(/modulePromise = null/g) ?? []).length, 1, "The helper must reset its promise slot once after failure");

console.log(JSON.stringify({
  contract: "p36-retryable-module-loader-v1",
  successfulFactoryCalls: successfulLoads,
  retryFactoryCalls: retryLoads,
  concurrentPromiseIdentity: true,
  successfulPromiseRetained: true,
  sharedFailure: true,
  retryAfterFailure: true,
  mutablePromiseSlots: 1,
}));
}
CONSOLIDATED_CHECKS.push("check-retryable-module-loader.mjs", check_retryable_module_loader);

async function check_preview_loading() {
  // check-preview-loading.mjs

const repoRoot = process.cwd();
const paths = {
  app: path.join(repoRoot, "src", "App.tsx"),
  activity: path.join(repoRoot, "src", "views", "ActivityView.tsx"),
  preview: path.join(repoRoot, "src", "lib", "previewLoading.ts"),
};
const sources = Object.fromEntries(Object.entries(paths).map(([key, filePath]) => [key, fs.readFileSync(filePath, "utf8")]));
sources.rust = readDesktopRustSource(repoRoot);
const files = {
  app: ts.createSourceFile(paths.app, sources.app, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX),
  activity: ts.createSourceFile(paths.activity, sources.activity, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX),
  preview: ts.createSourceFile(paths.preview, sources.preview, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
};
for (const [key, file] of Object.entries(files)) {
  assert.equal(file.parseDiagnostics.length, 0, `${key} must parse for preview loading verification`);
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

function callsNamed(node, name) {
  const matches = [];
  walk(node, (candidate) => {
    if (ts.isCallExpression(candidate) && ts.isIdentifier(candidate.expression) && candidate.expression.text === name) matches.push(candidate);
  });
  return matches;
}

function previewConsumers(row) {
  const activity = row.activeView === "activity";
  const defaultViewer = row.panoramaViewerOpen && row.panoramaViewerTarget === null;
  return {
    activityPanorama: activity && !defaultViewer,
    activityDepth: activity,
    viewerPanorama: defaultViewer,
  };
}

const truthTable = [
  { name: "download closed", activeView: "download", panoramaViewerOpen: false, panoramaViewerTarget: null, panorama: 0, depth: 0 },
  { name: "workers closed", activeView: "workers", panoramaViewerOpen: false, panoramaViewerTarget: null, panorama: 0, depth: 0 },
  { name: "preferences closed", activeView: "preferences", panoramaViewerOpen: false, panoramaViewerTarget: null, panorama: 0, depth: 0 },
  { name: "area closed", activeView: "area", panoramaViewerOpen: false, panoramaViewerTarget: null, panorama: 0, depth: 0 },
  { name: "about closed", activeView: "about", panoramaViewerOpen: false, panoramaViewerTarget: null, panorama: 0, depth: 0 },
  { name: "activity closed", activeView: "activity", panoramaViewerOpen: false, panoramaViewerTarget: null, panorama: 1, depth: 1 },
  { name: "default viewer outside activity", activeView: "download", panoramaViewerOpen: true, panoramaViewerTarget: null, panorama: 1, depth: 0 },
  { name: "dataset viewer outside activity", activeView: "download", panoramaViewerOpen: true, panoramaViewerTarget: { path: "row.jpg", src: "asset://row.jpg" }, panorama: 0, depth: 0 },
  { name: "dataset viewer over activity", activeView: "activity", panoramaViewerOpen: true, panoramaViewerTarget: { path: "row.jpg", src: "asset://row.jpg" }, panorama: 1, depth: 1 },
  { name: "default viewer over activity", activeView: "activity", panoramaViewerOpen: true, panoramaViewerTarget: null, panorama: 1, depth: 1 },
];
for (const row of truthTable) {
  const consumers = previewConsumers(row);
  assert.equal(Number(consumers.activityPanorama) + Number(consumers.viewerPanorama), row.panorama, `${row.name} has the wrong panorama reader count`);
  assert.equal(Number(consumers.activityDepth), row.depth, `${row.name} has the wrong depth reader count`);
  assert.ok(row.panorama + row.depth <= 2, `${row.name} must not exceed two active readers`);
}

const previewHook = functionNamed(files.preview, "useThrottledPreviewDataUrl");
assert(previewHook?.body, "The shared useThrottledPreviewDataUrl hook is missing");
const hookSource = previewHook.getText(files.preview);
const refreshIntervalMs = 5_000;
const pathRefIndex = hookSource.indexOf("const pathRef = useRef(path)");
const updatePathIndex = hookSource.indexOf("pathRef.current = path");
const activeGuardIndex = hookSource.indexOf("if (enabled && path && isTauri())");
const schedulerIndex = hookSource.indexOf("startVisiblePolling({", activeGuardIndex);
const intervalIndex = hookSource.indexOf("intervalMs: 5_000", schedulerIndex);
const nextPathIndex = hookSource.indexOf("const nextPath = pathRef.current", intervalIndex);
const dedupeIndex = hookSource.indexOf("if (nextPath && nextPath !== lastRequestedPath)", nextPathIndex);
const recordIndex = hookSource.indexOf("lastRequestedPath = nextPath", dedupeIndex);
const invokeIndex = hookSource.indexOf('readPreviewDataUrl(nextPath)', recordIndex);
const applyIndex = hookSource.indexOf("if (!cancelled) setLoaded([nextPath, dataUrl])", invokeIndex);
const cancelIndex = hookSource.indexOf("cancelled = true", applyIndex);
const stopIndex = hookSource.indexOf("stopPolling()", cancelIndex);
const clearIndex = hookSource.indexOf("setLoaded(undefined)", stopIndex);
const returnIndex = hookSource.indexOf('return loaded?.[0] === path ? loaded[1] : ""', clearIndex);
assert(pathRefIndex >= 0 && updatePathIndex > pathRefIndex, "Preview hook must retain the latest render path in a ref");
assert(activeGuardIndex > updatePathIndex && schedulerIndex > activeGuardIndex, "Preview hook must schedule only while enabled with a path");
assert(hookSource.includes("isTauri()"), "Preview IPC must stay disabled outside the desktop runtime");
assert(intervalIndex > schedulerIndex, "Preview hook must use the reviewed visible refresh interval");
assert(nextPathIndex > intervalIndex, "Preview refresh tasks must read the latest path from the ref");
assert(dedupeIndex > nextPathIndex && recordIndex > dedupeIndex, "Preview refresh tasks must de-duplicate unchanged paths before IPC");
assert(invokeIndex > recordIndex && applyIndex > invokeIndex, "Preview refresh results must retain their requested path");
assert(cancelIndex > applyIndex && stopIndex > cancelIndex, "Preview hook cleanup must discard late results and stop polling");
assert(clearIndex > stopIndex, "Preview hook must release data outside the active scheduling branch");
assert(returnIndex > clearIndex, "Preview hook must expose data only for the exact current path");

const hookEffects = callsNamed(previewHook, "useEffect");
assert.equal(hookEffects.length, 1, "Preview hook must own exactly one lifecycle effect");
const hookDependencies = hookEffects[0].arguments[1];
assert(ts.isArrayLiteralExpression(hookDependencies), "Preview hook effect must declare dependencies");
assert.equal(hookDependencies.elements.map((element) => element.getText()).join(","), "enabled,!!path");

const app = functionNamed(files.app, "App");
const viewer = functionNamed(files.app, "DownloadPreviewPanoramaViewer");
const activity = functionNamed(files.activity, "ActivityPreviewPanels");
assert(app?.body && viewer?.body && activity?.body);
assert.equal(callsNamed(app, "useStickyPreviewImage").length, 0, "App root must own zero preview hook calls");
assert.equal(callsNamed(viewer, "useStickyPreviewImage").length, 1, "Default viewer must own one panorama reader");
assert.equal(callsNamed(activity, "useStickyPreviewImage").length, 1, "Activity preview island must own one panorama reader");
assert.equal(callsNamed(activity, "useThrottledPreviewDataUrl").length, 1, "Activity preview island must own one depth reader");
assert.match(activity.getText(), /useStickyPreviewImage\(previewImagePath, !defaultPanoramaViewerOpen, true\)/);
assert.match(activity.getText(), /useThrottledPreviewDataUrl\(depthMapPreviewPath, true\)/);
assert.match(sources.app, /defaultPanoramaViewerOpen: panoramaViewerOpen && panoramaViewerTarget === null/);
assert.match(sources.app, /if \(target\) return <LazyPanoramaViewer path=\{target\.path\} src=\{target\.src\}/);
assert.equal((sources.preview.match(/"read_preview_image"/g) ?? []).length, 1, "Shared preview module must own one IPC read site");
assert.equal((sources.app.match(/"read_preview_image"/g) ?? []).length, 0);
assert.equal((sources.activity.match(/"read_preview_image"/g) ?? []).length, 0);
assert.match(sources.activity, /const preview = useStickyPreviewImage\(previewImagePath, !defaultPanoramaViewerOpen, true\);/);
assert.match(sources.activity, /const depthPreviewImageSrc = depthPreviewDataUrl \|\| \(depthMapPreviewPath \? convertFileSrc\(depthMapPreviewPath\) : ""\);/);
assert.match(sources.app, /const preview = useStickyPreviewImage\(path, true\);/);
assert.match(sources.preview, /export function useStickyPreviewImage\(path: string, enabled = true, sampleUpdates = false\)/);
assert.match(sources.preview, /new Image\(\)/);
const sticky = functionNamed(files.preview, "useStickyPreviewImage").getText();
assert.match(sticky, /intervalMs: 5_000/);
assert.match(sticky, /sampleUpdates \? latestPath\.current : immediatePath/);
assert.match(sticky, /await readPreviewDataUrl\(nextPath\)/);
assert(sticky.indexOf("await image.decode()") >= 0 && sticky.indexOf("setDisplay({ path: nextPath, src })") > sticky.indexOf("await image.decode()"));
assert.match(sticky, /setFailedPath\(nextPath\)/);

const previewCommand = sources.rust.match(/fn read_preview_image\(path: String\)[\s\S]*?^\}/m)?.[0] ?? "";
assert(previewCommand, "Rust must retain read_preview_image");
assert(previewCommand.includes('"jpg" | "jpeg" => "image/jpeg"'));
assert(previewCommand.includes('"png" => "image/png"'));
assert(previewCommand.includes("bytes.len() > 25 * 1024 * 1024"));
assert(previewCommand.includes("encode_base64(&bytes)"));
assert.equal((sources.rust.match(/\bfn read_preview_image\(/g) ?? []).length, 1, "Native preview has one production implementation");
assert.equal((sources.rust.match(/commands::files::read_preview_image\b/g) ?? []).length, 1, "Native preview command is registered once");

const maxRawBytesPerImage = 25 * 1024 * 1024;
const maxBase64CharsPerImage = 4 * Math.ceil(maxRawBytesPerImage / 3);
const priorMaxCommandsPerMinute = 120;
const previewHookCallSites = 3;
const maxActivePreviewReaders = 2;
const maxCommandsPerMinute = (60_000 / refreshIntervalMs) * maxActivePreviewReaders;
console.log(JSON.stringify({
  contract: "p58-preview-refresh-v3",
  truthTableCases: truthTable.length,
  refreshIntervalMs,
  sharedReadSites: 1,
  previewHookCallSites,
  maxActivePreviewReaders,
  appRootPreviewHookCalls: 0,
  activityPreviewHookCalls: 2,
  viewerPreviewHookCalls: 1,
  priorMaxCommandsPerMinute,
  maxCommandsPerMinute,
  commandRateReductionRatio: 1 - (maxCommandsPerMinute / priorMaxCommandsPerMinute),
  maxRawBytesPerImage,
  maxAvoidedRawBytes: maxRawBytesPerImage * 2,
  maxAvoidedBase64Chars: maxBase64CharsPerImage * 2,
}));
}
CONSOLIDATED_CHECKS.push("check-preview-loading.mjs", check_preview_loading);

const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const groupScript = "test:ui-contracts";
const groupCommand = "node scripts/checks/check-ui-contracts.mjs";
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
const GROUP_LABEL = "check-ui-contracts";
console.log(`${GROUP_LABEL} ok: ${merged.length} merged contracts (${merged.join(", ")})`);
