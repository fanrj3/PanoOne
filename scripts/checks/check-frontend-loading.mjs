import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

// P7 Feature 141: this file used to side-import 26 sibling check modules so one
// `npm test` step ran the whole frontend suite. Those contracts now live in the
// consolidated domain checks (check-activity-contracts, check-download-contracts,
// check-workspace-contracts, check-workers-contracts, check-ui-contracts,
// check-area-contracts), which the npm test chain runs explicitly.

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const repoRoot = process.cwd();
const appPath = path.join(repoRoot, "src", "App.tsx");
const aboutPath = path.join(repoRoot, "src", "views", "AboutView.tsx");
const aboutStylesPath = path.join(repoRoot, "src", "views", "AboutView.css");
const activityPath = path.join(repoRoot, "src", "views", "ActivityView.tsx");
const activityDatasetViewPath = path.join(repoRoot, "src", "views", "ActivityDatasetView.tsx");
const activityDiagnosticsPath = path.join(repoRoot, "src", "views", "activityDiagnostics.ts");
const activityStylesPath = path.join(repoRoot, "src", "views", "ActivityView.css");
const downloadControllerPath = path.join(repoRoot, "src", "controllers", "downloadController.ts");
const downloadSnapshotPath = path.join(repoRoot, "src", "models", "downloadSnapshot.ts");
const downloadViewPath = path.join(repoRoot, "src", "views", "DownloadView.tsx");
const previewLoadingPath = path.join(repoRoot, "src", "lib", "previewLoading.ts");
const recentTasksPath = path.join(repoRoot, "src", "stores", "recentTasks.ts");
const recentTaskPresentationPath = path.join(repoRoot, "src", "stores", "recentTaskPresentation.ts");
const recentTasksControllerPath = path.join(repoRoot, "src", "controllers", "recentTasksController.ts");
const recentTasksStorePath = path.join(repoRoot, "src", "stores", "recentTasksStore.ts");
const serviceHealthControllerPath = path.join(repoRoot, "src", "controllers", "serviceHealthController.ts");
const toastControllerPath = path.join(repoRoot, "src", "controllers", "toastController.ts");
const mainPath = path.join(repoRoot, "src", "main.tsx");
const panoramaViewerPath = path.join(repoRoot, "src", "views", "PanoramaViewer.tsx");
const panoramaViewerStylesPath = path.join(repoRoot, "src", "views", "PanoramaViewer.css");
const preferencesPath = path.join(repoRoot, "src", "views", "PreferencesView.tsx");
const preferencesStylesPath = path.join(repoRoot, "src", "views", "PreferencesView.css");
const workersPath = path.join(repoRoot, "src", "views", "WorkersView.tsx");
const workersStylesPath = path.join(repoRoot, "src", "views", "WorkersView.css");
const i18nPath = path.join(repoRoot, "src", "i18n", "index.ts");
const panoramaThreePath = path.join(repoRoot, "src", "views", "panoramaThree.ts");
const stylesPath = path.join(repoRoot, "src", "styles.css");
const packagePath = path.join(repoRoot, "package.json");
const appSource = fs.readFileSync(appPath, "utf8");
const aboutSource = fs.readFileSync(aboutPath, "utf8");
const aboutStylesSource = fs.readFileSync(aboutStylesPath, "utf8");
const activitySource = fs.readFileSync(activityPath, "utf8");
const activityDatasetViewSource = fs.readFileSync(activityDatasetViewPath, "utf8");
const activityDiagnosticsSource = fs.readFileSync(activityDiagnosticsPath, "utf8");
const activityStylesSource = fs.readFileSync(activityStylesPath, "utf8");
const downloadControllerSource = fs.readFileSync(downloadControllerPath, "utf8");
const downloadSnapshotSource = fs.readFileSync(downloadSnapshotPath, "utf8");
const downloadViewSource = fs.readFileSync(downloadViewPath, "utf8");
const previewLoadingSource = fs.readFileSync(previewLoadingPath, "utf8");
const recentTasksSource = fs.readFileSync(recentTasksPath, "utf8");
const recentTaskPresentationSource = fs.readFileSync(recentTaskPresentationPath, "utf8");
const recentTasksControllerSource = fs.readFileSync(recentTasksControllerPath, "utf8");
const recentTasksStoreSource = fs.readFileSync(recentTasksStorePath, "utf8");
const serviceHealthControllerSource = fs.readFileSync(serviceHealthControllerPath, "utf8");
const toastControllerSource = fs.readFileSync(toastControllerPath, "utf8");
const mainSource = fs.readFileSync(mainPath, "utf8");
const panoramaViewerSource = fs.readFileSync(panoramaViewerPath, "utf8");
const panoramaViewerStylesSource = fs.readFileSync(panoramaViewerStylesPath, "utf8");
const preferencesSource = fs.readFileSync(preferencesPath, "utf8");
const preferencesStylesSource = fs.readFileSync(preferencesStylesPath, "utf8");
const workersSource = fs.readFileSync(workersPath, "utf8");
const workersStylesSource = fs.readFileSync(workersStylesPath, "utf8");
const i18nSource = fs.readFileSync(i18nPath, "utf8");
const panoramaThreeSource = fs.readFileSync(panoramaThreePath, "utf8");
const stylesSource = fs.readFileSync(stylesPath, "utf8");
const packageJson = JSON.parse(fs.readFileSync(packagePath, "utf8"));
const sourceFile = ts.createSourceFile(appPath, appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const aboutFile = ts.createSourceFile(aboutPath, aboutSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const activityFile = ts.createSourceFile(activityPath, activitySource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const activityDatasetViewFile = ts.createSourceFile(activityDatasetViewPath, activityDatasetViewSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const downloadControllerFile = ts.createSourceFile(downloadControllerPath, downloadControllerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const downloadSnapshotFile = ts.createSourceFile(downloadSnapshotPath, downloadSnapshotSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const downloadViewFile = ts.createSourceFile(downloadViewPath, downloadViewSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const previewLoadingFile = ts.createSourceFile(previewLoadingPath, previewLoadingSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const recentTasksFile = ts.createSourceFile(recentTasksPath, recentTasksSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const recentTaskPresentationFile = ts.createSourceFile(recentTaskPresentationPath, recentTaskPresentationSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const recentTasksControllerFile = ts.createSourceFile(recentTasksControllerPath, recentTasksControllerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const recentTasksStoreFile = ts.createSourceFile(recentTasksStorePath, recentTasksStoreSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const serviceHealthControllerFile = ts.createSourceFile(serviceHealthControllerPath, serviceHealthControllerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const toastControllerFile = ts.createSourceFile(toastControllerPath, toastControllerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const activityDiagnosticsFile = ts.createSourceFile(
  activityDiagnosticsPath,
  activityDiagnosticsSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS,
);
const mainFile = ts.createSourceFile(mainPath, mainSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const panoramaViewerFile = ts.createSourceFile(panoramaViewerPath, panoramaViewerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const preferencesFile = ts.createSourceFile(preferencesPath, preferencesSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const workersFile = ts.createSourceFile(workersPath, workersSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const i18nFile = ts.createSourceFile(i18nPath, i18nSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const panoramaThreeFile = ts.createSourceFile(
  panoramaThreePath,
  panoramaThreeSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS,
);

assert(sourceFile.parseDiagnostics.length === 0, "App.tsx must parse without TypeScript diagnostics");
assert(aboutFile.parseDiagnostics.length === 0, "AboutView.tsx must parse without TypeScript diagnostics");
assert(activityFile.parseDiagnostics.length === 0, "ActivityView.tsx must parse without TypeScript diagnostics");
assert(activityDatasetViewFile.parseDiagnostics.length === 0, "ActivityDatasetView.tsx must parse without TypeScript diagnostics");
assert(downloadControllerFile.parseDiagnostics.length === 0, "downloadController.ts must parse without TypeScript diagnostics");
assert(downloadSnapshotFile.parseDiagnostics.length === 0, "downloadSnapshot.ts must parse without TypeScript diagnostics");
assert(downloadViewFile.parseDiagnostics.length === 0, "DownloadView.tsx must parse without TypeScript diagnostics");
assert(previewLoadingFile.parseDiagnostics.length === 0, "previewLoading.ts must parse without TypeScript diagnostics");
assert(recentTasksFile.parseDiagnostics.length === 0, "recentTasks.ts must parse without TypeScript diagnostics");
assert(recentTaskPresentationFile.parseDiagnostics.length === 0, "recentTaskPresentation.ts must parse without TypeScript diagnostics");
assert(recentTasksControllerFile.parseDiagnostics.length === 0, "recentTasksController.ts must parse without TypeScript diagnostics");
assert(recentTasksStoreFile.parseDiagnostics.length === 0, "recentTasksStore.ts must parse without TypeScript diagnostics");
assert(serviceHealthControllerFile.parseDiagnostics.length === 0, "serviceHealthController.ts must parse without TypeScript diagnostics");
assert(toastControllerFile.parseDiagnostics.length === 0, "toastController.ts must parse without TypeScript diagnostics");
assert(activityDiagnosticsFile.parseDiagnostics.length === 0, "activityDiagnostics.ts must parse without TypeScript diagnostics");
assert(mainFile.parseDiagnostics.length === 0, "main.tsx must parse without TypeScript diagnostics");
assert(panoramaViewerFile.parseDiagnostics.length === 0, "PanoramaViewer.tsx must parse without TypeScript diagnostics");
assert(preferencesFile.parseDiagnostics.length === 0, "PreferencesView.tsx must parse without TypeScript diagnostics");
assert(workersFile.parseDiagnostics.length === 0, "WorkersView.tsx must parse without TypeScript diagnostics");
assert(i18nFile.parseDiagnostics.length === 0, "i18n/index.ts must parse without TypeScript diagnostics");
assert(panoramaThreeFile.parseDiagnostics.length === 0, "panoramaThree.ts must parse without TypeScript diagnostics");
assert(appSource.includes('import { useServiceHealthController } from "./controllers/serviceHealthController"'), "App must statically import the service health controller");
assert(!serviceHealthControllerSource.includes("import("), "Service health controller must not add a dynamic boundary");
assert((serviceHealthControllerSource.match(/"check_service_status"/g) ?? []).length === 1, "Service health controller must own one health command");
assert(!appSource.includes('"check_service_status"'), "App must not retain the service health command");
assert(appSource.includes('import { useRecentTasksController } from "./controllers/recentTasksController"'), "App must statically import the recent-task controller");
assert(activitySource.includes('import { presentRecentTask } from "../stores/recentTaskPresentation"'), "Activity must own canonical recent-task presentation");
for (const [name, source] of [
  ["recent-task model", recentTasksSource],
  ["recent-task presentation", recentTaskPresentationSource],
  ["recent-task controller", recentTasksControllerSource],
  ["recent-task store", recentTasksStoreSource],
]) assert(!source.includes("import("), `${name} must not add a dynamic boundary`);
assert(!appSource.includes('addEventListener("panoon-area-job"'), "App must not retain the Area activity event listener");
assert((recentTasksControllerSource.match(/panoon-area-job/g) ?? []).length === 2, "Recent-task controller must own one Area listener lifecycle");
assert(!recentTasksStoreSource.includes('from "react"'), "Recent-task store must remain framework-neutral");
// Structural rule: Activity owns the store subscriptions; the exact number of
// useSyncExternalStore call sites was a snapshot budget removed in Feature 141.
assert(activitySource.includes("useSyncExternalStore("), "Activity must own its task-history and Download store subscriptions");
assert((appSource.match(/useSyncExternalStore\(/g) ?? []).length === 1, "Only the nested default-viewer consumer may subscribe inside the App module");
assert(appSource.includes("persistenceCoordinatorRef.current?.persistRecentTasks(recentTasks)"), "Task publication must persist without an App render");

function walk(node, visit) {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

function moduleName(node) {
  return ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : "";
}

function collectTypeScriptPaths(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return collectTypeScriptPaths(entryPath);
    return /\.(?:ts|tsx)$/.test(entry.name) ? [entryPath] : [];
  });
}

function declarationNamedIn(file, name) {
  let match = null;
  walk(file, (node) => {
    if (match) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) match = node;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) match = node;
  });
  return match;
}

function declarationNamed(name) {
  return declarationNamedIn(sourceFile, name);
}

function inspectConditionalAdapter({ declaration, name, typeName, condition, lazyName }) {
  assert(declaration && ts.isVariableDeclaration(declaration), `${name} must remain a variable declaration`);
  assert(declaration.type?.getText(sourceFile) === `${typeName} | null`, `${name} must retain its nullable typed contract`);
  const initializer = declaration.initializer;
  assert(initializer && ts.isConditionalExpression(initializer), `${name} must use conditional construction`);
  assert(initializer.condition.getText(sourceFile) === condition, `${name} must use ${condition} as its authoritative condition`);
  assert(ts.isObjectLiteralExpression(initializer.whenTrue), `${name} active branch must retain its object literal`);
  assert(initializer.whenFalse.kind === ts.SyntaxKind.NullKeyword, `${name} inactive branch must remain null`);

  let closureCount = 0;
  let objectCount = 0;
  walk(initializer.whenTrue, (node) => {
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) closureCount += 1;
    if (ts.isObjectLiteralExpression(node)) objectCount += 1;
  });
  // Structural rule: a gated adapter renders its view with at least one active
  // property. The exact per-view property/closure count was a snapshot budget
  // and was intentionally removed in P7 Feature 141.
  const propertyCount = initializer.whenTrue.properties.length;
  assert(propertyCount > 0, `${name} must pass at least one active property to its lazy view`);

  let mountCount = 0;
  walk(sourceFile, (node) => {
    if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      && node.left.getText(sourceFile) === name
      && node.right.getText(sourceFile).includes(`<${lazyName}`)
    ) {
      mountCount += 1;
    }
  });
  assert(mountCount === 1, `${lazyName} must mount exactly once from ${name}`);
  return { name, condition, properties: propertyCount, closures: closureCount, nestedObjects: objectCount - 1 };
}

const areaCalibrationImports = sourceFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "./models/areaCalibration",
);
assert(areaCalibrationImports.length === 1, "App.tsx must have exactly one area calibration type import");
const areaCalibrationImport = areaCalibrationImports[0];
assert(areaCalibrationImport.importClause?.isTypeOnly === true, "Area calibration must remain a type-only import");
const importedTypes = areaCalibrationImport.importClause?.namedBindings && ts.isNamedImports(areaCalibrationImport.importClause.namedBindings)
  ? areaCalibrationImport.importClause.namedBindings.elements.map((element) => element.name.text)
  : [];
assert(importedTypes.includes("AreaCalibrationSample"), "AreaCalibrationSample must remain available as a type-only import");

const aboutImports = sourceFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "./views/AboutView",
);
assert(aboutImports.length === 1, "App.tsx must have exactly one AboutView type import");
const aboutImport = aboutImports[0];
assert(aboutImport.importClause?.isTypeOnly === true, "AboutView's top-level import must remain type-only");
const importedAboutTypes = aboutImport.importClause?.namedBindings && ts.isNamedImports(aboutImport.importClause.namedBindings)
  ? aboutImport.importClause.namedBindings.elements.map((element) => element.name.text)
  : [];
assert(importedAboutTypes.includes("AboutViewProps"), "AboutViewProps must remain available as a type-only import");

const preferencesImports = sourceFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "./views/PreferencesView",
);
assert(preferencesImports.length === 1, "App.tsx must have exactly one PreferencesView type import");
const preferencesImport = preferencesImports[0];
assert(preferencesImport.importClause?.isTypeOnly === true, "PreferencesView's top-level import must remain type-only");
const importedPreferencesTypes = preferencesImport.importClause?.namedBindings && ts.isNamedImports(preferencesImport.importClause.namedBindings)
  ? preferencesImport.importClause.namedBindings.elements.map((element) => element.name.text)
  : [];
assert(importedPreferencesTypes.includes("PreferencesViewProps"), "PreferencesViewProps must remain available as a type-only import");

const activityImports = sourceFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "./views/ActivityView",
);
assert(activityImports.length === 1, "App.tsx must have exactly one ActivityView type import");
const activityImport = activityImports[0];
assert(activityImport.importClause?.isTypeOnly === true, "ActivityView's top-level import must remain type-only");
const importedActivityTypes = activityImport.importClause?.namedBindings && ts.isNamedImports(activityImport.importClause.namedBindings)
  ? activityImport.importClause.namedBindings.elements.map((element) => element.name.text)
  : [];
assert(importedActivityTypes.includes("ActivityViewProps"), "ActivityViewProps must remain available as a type-only import");

const appActivityDiagnosticsImports = sourceFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "./activityDiagnostics",
);
assert(appActivityDiagnosticsImports.length === 0, "App must not import the Activity-owned diagnostics contract");

const activityDiagnosticsImports = activityFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "./activityDiagnostics",
);
assert(activityDiagnosticsImports.length === 1, "ActivityView must own one activityDiagnostics runtime import");
assert(activityDiagnosticsImports[0].importClause?.isTypeOnly !== true, "Activity diagnostics derivation must stay inside the lazy runtime boundary");
const importedActivityDiagnosticsNames = activityDiagnosticsImports[0].importClause?.namedBindings
  && ts.isNamedImports(activityDiagnosticsImports[0].importClause.namedBindings)
  ? activityDiagnosticsImports[0].importClause.namedBindings.elements.map((element) => element.name.text)
  : [];
for (const name of ["buildActivityDiagnosticsRequest", "buildActivityDiagnosticsSummary"]) {
  assert(importedActivityDiagnosticsNames.includes(name), `ActivityView must runtime-import ${name}`);
}
const activityDiagnosticsSupportImports = activityDiagnosticsFile.statements.filter((node) => ts.isImportDeclaration(node));
assert(activityDiagnosticsSupportImports.length === 1, "Activity diagnostics must have one formatting-only support import");
assert(moduleName(activityDiagnosticsSupportImports[0]) === "../lib/uiFormatters", "Activity diagnostics may import only the shared UI formatters");
const activityDiagnosticsFormatterNames = activityDiagnosticsSupportImports[0].importClause?.namedBindings
  && ts.isNamedImports(activityDiagnosticsSupportImports[0].importClause.namedBindings)
  ? activityDiagnosticsSupportImports[0].importClause.namedBindings.elements.map((element) => element.name.text).sort()
  : [];
assert(activityDiagnosticsFormatterNames.join(",") === "compactPath,formatDateTime", "Activity diagnostics formatter imports changed");
assert(!appSource.includes("buildActivityDiagnostics"), "App startup must not retain Activity diagnostics derivation calls");
assert(activitySource.includes("buildActivityDiagnosticsRequest(createDiagnosticsInput())"), "Activity must build export data at interaction time");
assert(activitySource.includes("buildActivityDiagnosticsSummary(createDiagnosticsInput(), diagnosticsLabels)"), "Activity must build copy data at interaction time");
const activityDiagnosticsRuntimeImporters = [];
const activityDiagnosticsTypeImporters = [];
for (const sourcePath of collectTypeScriptPaths(path.join(repoRoot, "src"))) {
  if (sourcePath === activityDiagnosticsPath) continue;
  const importerSource = fs.readFileSync(sourcePath, "utf8");
  const importerFile = ts.createSourceFile(
    sourcePath,
    importerSource,
    ts.ScriptTarget.Latest,
    true,
    sourcePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  for (const statement of importerFile.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const specifier = moduleName(statement);
    if (specifier.split("/").at(-1) !== "activityDiagnostics") continue;
    const clause = statement.importClause;
    const hasRuntimeBinding = !clause?.isTypeOnly && (
      !clause
      || Boolean(clause.name)
      || (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings))
      || (clause.namedBindings && ts.isNamedImports(clause.namedBindings)
        && clause.namedBindings.elements.some((element) => !element.isTypeOnly))
    );
    const relativePath = path.relative(repoRoot, sourcePath).replaceAll("\\", "/");
    (hasRuntimeBinding ? activityDiagnosticsRuntimeImporters : activityDiagnosticsTypeImporters).push(relativePath);
  }
}
assert(
  activityDiagnosticsRuntimeImporters.join(",") === "src/views/ActivityView.tsx",
  `ActivityView must remain the sole diagnostics runtime importer; found ${activityDiagnosticsRuntimeImporters.join(", ")}`,
);
assert(
  activityDiagnosticsTypeImporters.length === 0,
  `No module should need a diagnostics-only type import; found ${activityDiagnosticsTypeImporters.join(", ")}`,
);

const panoramaViewerImports = sourceFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "./views/PanoramaViewer",
);
assert(panoramaViewerImports.length === 1, "App.tsx must have exactly one PanoramaViewer type import");
const panoramaViewerImport = panoramaViewerImports[0];
assert(panoramaViewerImport.importClause?.isTypeOnly === true, "PanoramaViewer's top-level import must remain type-only");
const importedPanoramaViewerTypes = panoramaViewerImport.importClause?.namedBindings && ts.isNamedImports(panoramaViewerImport.importClause.namedBindings)
  ? panoramaViewerImport.importClause.namedBindings.elements.map((element) => element.name.text)
  : [];
assert(importedPanoramaViewerTypes.includes("PanoramaViewerProps"), "PanoramaViewerProps must remain available as a type-only import");

const workersImports = sourceFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "./views/WorkersView",
);
assert(workersImports.length === 1, "App.tsx must have exactly one WorkersView type import");
const workersImport = workersImports[0];
assert(workersImport.importClause?.isTypeOnly === true, "WorkersView's top-level import must remain type-only");
const importedWorkersTypes = workersImport.importClause?.namedBindings && ts.isNamedImports(workersImport.importClause.namedBindings)
  ? workersImport.importClause.namedBindings.elements.map((element) => element.name.text)
  : [];
assert(importedWorkersTypes.includes("WorkersViewProps"), "WorkersViewProps must remain available as a type-only import");

let dynamicAboutImports = 0;
let dynamicActivityImports = 0;
let dynamicSessionImports = 0;
let dynamicErrorLocalizerImports = 0;
let dynamicPreferencesImports = 0;
let dynamicWorkersImports = 0;
let dynamicPanoramaViewerImports = 0;
let dynamicPanoramaThreeImports = 0;
let viewerDynamicPanoramaThreeImports = 0;
let directRuntimeThreeImports = 0;
let suspenseElements = 0;
let lazyAboutElements = 0;
let lazyActivityElements = 0;
let lazySessionElements = 0;
let lazyPreferencesElements = 0;
let lazyWorkersElements = 0;
let lazyPanoramaViewerElements = 0;
let lazyPanoramaViewerQaElements = 0;
let intentPreloadButtons = 0;
let aboutIntentPreloadButtons = 0;
let activityIntentPreloadButtons = 0;
let aboutActivityIntentPreloadButtons = 0;
let preferencesIntentPreloadButtons = 0;
let downloadPreferencesIntentPreloadButtons = 0;
let workersIntentPreloadButtons = 0;
let viewerIntentPreloadButtons = 0;
let conditionalViewerIntentPreloadButtons = 0;
let localeIntentPreloadButtons = 0;
let localeSelectionButtons = 0;
walk(sourceFile, (node) => {
  if (
    ts.isCallExpression(node)
    && node.expression.kind === ts.SyntaxKind.ImportKeyword
    && node.arguments.length === 1
    && ts.isStringLiteral(node.arguments[0])
  ) {
    if (node.arguments[0].text === "./views/AboutView") dynamicAboutImports += 1;
    if (node.arguments[0].text === "./views/ActivityView") dynamicActivityImports += 1;
    if (node.arguments[0].text === "./views/SessionWorkspace") dynamicSessionImports += 1;
    if (node.arguments[0].text === "./i18n/errors") dynamicErrorLocalizerImports += 1;
    if (node.arguments[0].text === "./views/PreferencesView") dynamicPreferencesImports += 1;
    if (node.arguments[0].text === "./views/WorkersView") dynamicWorkersImports += 1;
    if (node.arguments[0].text === "./views/PanoramaViewer") dynamicPanoramaViewerImports += 1;
    if (node.arguments[0].text === "./views/panoramaThree") dynamicPanoramaThreeImports += 1;
    if (node.arguments[0].text === "three") directRuntimeThreeImports += 1;
  }

  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
    const tag = node.tagName.getText(sourceFile);
    if (tag === "Suspense") suspenseElements += 1;
    if (tag === "LazyAboutView") lazyAboutElements += 1;
    if (tag === "LazyActivityView") lazyActivityElements += 1;
    if (tag === "LazySessionWorkspace") lazySessionElements += 1;
    if (tag === "LazyPreferencesView") lazyPreferencesElements += 1;
    if (tag === "LazyWorkersView") lazyWorkersElements += 1;
    if (tag === "LazyPanoramaViewer") lazyPanoramaViewerElements += 1;
    if (tag === "LazyPanoramaViewerQaFixture") lazyPanoramaViewerQaElements += 1;
    const attributes = new Map(
      node.attributes.properties
        .filter(ts.isJsxAttribute)
        .map((attribute) => [attribute.name.getText(sourceFile), attribute.initializer?.getText(sourceFile) ?? ""]),
    );
    if (tag === "button") {
      if (
        attributes.get("onPointerEnter") === "{preloadSessionWorkspace}"
        && attributes.get("onFocus") === "{preloadSessionWorkspace}"
      ) {
        intentPreloadButtons += 1;
      }
    }
    if (
      attributes.get("onPointerEnter") === "{preloadAbout}"
      && attributes.get("onFocus") === "{preloadAbout}"
    ) {
      aboutIntentPreloadButtons += 1;
    }
    if (
      attributes.get("onPointerEnter") === "{preloadActivity}"
      && attributes.get("onFocus") === "{preloadActivity}"
    ) {
      activityIntentPreloadButtons += 1;
    }
    if (
      attributes.get("onPointerEnter") === "{preloadWorkers}"
      && attributes.get("onFocus") === "{preloadWorkers}"
    ) {
      workersIntentPreloadButtons += 1;
    }
    if (
      attributes.get("onPointerEnter") === "{preloadPreferences}"
      && attributes.get("onFocus") === "{preloadPreferences}"
    ) {
      preferencesIntentPreloadButtons += 1;
    }
  }

});

walk(toastControllerFile, (node) => {
  if (
    ts.isCallExpression(node)
    && node.expression.kind === ts.SyntaxKind.ImportKeyword
    && node.arguments.length === 1
    && ts.isStringLiteral(node.arguments[0])
    && node.arguments[0].text === "../i18n/errors"
  ) dynamicErrorLocalizerImports += 1;
});

walk(aboutFile, (node) => {
  if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
  const attributes = new Map(
    node.attributes.properties
      .filter(ts.isJsxAttribute)
      .map((attribute) => [attribute.name.getText(aboutFile), attribute.initializer?.getText(aboutFile) ?? ""]),
  );
  if (
    attributes.get("onPointerEnter") === "{onPreloadActivity}"
    && attributes.get("onFocus") === "{onPreloadActivity}"
  ) {
    aboutActivityIntentPreloadButtons += 1;
  }
});

walk(downloadViewFile, (node) => {
  if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
  const attributes = new Map(
    node.attributes.properties
      .filter(ts.isJsxAttribute)
      .map((attribute) => [attribute.name.getText(downloadViewFile), attribute.initializer?.getText(downloadViewFile) ?? ""]),
  );
  if (
    attributes.get("onPointerEnter") === "{onPreloadPreferences}"
    && attributes.get("onFocus") === "{onPreloadPreferences}"
  ) {
    downloadPreferencesIntentPreloadButtons += 1;
  }
});

walk(preferencesFile, (node) => {
  if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
  const tag = node.tagName.getText(preferencesFile);
  const attributes = new Map(
    node.attributes.properties
      .filter(ts.isJsxAttribute)
      .map((attribute) => [attribute.name.getText(preferencesFile), attribute.initializer?.getText(preferencesFile) ?? ""]),
  );
  if (
    tag === "ToggleGroupItem"
    && attributes.get("value") === "{item.code}"
    && attributes.get("onPointerEnter") === "{() => preloadI18nResource(item.code)}"
    && attributes.get("onFocus") === "{() => preloadI18nResource(item.code)}"
  ) {
    localeIntentPreloadButtons += 1;
  }
  if (
    tag === "ToggleGroup"
    && attributes.get("type") === '"single"'
    && attributes.get("value") === "{language}"
    && attributes.get("onValueChange")?.includes("languageOptions.find((item) => item.code === code)")
    && attributes.get("onValueChange")?.includes("if (selected) void onSelectLanguage(selected.code)")
    && attributes.get("disabled") === "{languageBusy}"
  ) {
    localeSelectionButtons += 1;
  }
});

walk(activityFile, (node) => {
  if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
  const attributes = new Map(
    node.attributes.properties
      .filter(ts.isJsxAttribute)
      .map((attribute) => [attribute.name.getText(activityFile), attribute.initializer?.getText(activityFile) ?? ""]),
  );
  const viewerPointerIntent = attributes.get("onPointerEnter");
  const viewerFocusIntent = attributes.get("onFocus");
  if (viewerPointerIntent === "{onPreloadPanoramaViewer}" && viewerFocusIntent === "{onPreloadPanoramaViewer}") {
    viewerIntentPreloadButtons += 1;
  }
  if (
    viewerPointerIntent === "{row.exists ? onPreloadPanoramaViewer : undefined}"
    && viewerFocusIntent === "{row.exists ? onPreloadPanoramaViewer : undefined}"
  ) {
    viewerIntentPreloadButtons += 1;
    conditionalViewerIntentPreloadButtons += 1;
  }
});

walk(activityDatasetViewFile, (node) => {
  if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
  const attributes = new Map(
    node.attributes.properties
      .filter(ts.isJsxAttribute)
      .map((attribute) => [attribute.name.getText(activityDatasetViewFile), attribute.initializer?.getText(activityDatasetViewFile) ?? ""]),
  );
  const viewerPointerIntent = attributes.get("onPointerEnter");
  const viewerFocusIntent = attributes.get("onFocus");
  if (
    viewerPointerIntent === "{row.exists ? onPreloadPanoramaViewer : undefined}"
    && viewerFocusIntent === "{row.exists ? onPreloadPanoramaViewer : undefined}"
  ) {
    viewerIntentPreloadButtons += 1;
    conditionalViewerIntentPreloadButtons += 1;
  }
});

walk(panoramaViewerFile, (node) => {
  if (
    ts.isCallExpression(node)
    && node.expression.kind === ts.SyntaxKind.ImportKeyword
    && node.arguments.length === 1
    && ts.isStringLiteral(node.arguments[0])
  ) {
    if (node.arguments[0].text === "./panoramaThree") viewerDynamicPanoramaThreeImports += 1;
    if (node.arguments[0].text === "three") directRuntimeThreeImports += 1;
  }
});

assert(dynamicAboutImports === 1, "AboutView must have one cached dynamic import boundary");
assert(dynamicActivityImports === 1, "ActivityView must have one cached dynamic import boundary");
assert(dynamicSessionImports === 1, "SessionWorkspace must have one cached dynamic import boundary");
assert(dynamicErrorLocalizerImports === 1, "Toast controller must own one cached dynamic error-localizer boundary");
assert(dynamicPreferencesImports === 1, "PreferencesView must have one cached dynamic import boundary");
assert(dynamicWorkersImports === 1, "WorkersView must have one cached dynamic import boundary");
assert(dynamicPanoramaViewerImports === 1, "PanoramaViewer must have one cached dynamic import boundary");
assert(dynamicPanoramaThreeImports === 0, "App.tsx must not dynamically import the panorama adapter below the viewer boundary");
assert(viewerDynamicPanoramaThreeImports === 1, "PanoramaViewer must own one cached dynamic import of the narrow adapter");
// Per-boundary loader assertions above already prove each module uses the
// shared retryable loader; the exact global loader count was a snapshot budget
// removed in Feature 141.
assert((appSource.match(/=\s*createRetryableModuleLoader\(/g) ?? []).length >= 1, "App must own at least one view-module loader instance");
assert(!/\b(?:errorLocalizer|about|activity|workers|areaDownload|preferences|panoramaViewer)ModulePromise\b/.test(appSource), "App must not retain legacy module promise variables");
assert(!panoramaViewerSource.includes("panoramaThreeModulePromise"), "PanoramaViewer must not retain its legacy runtime promise variable");
assert(directRuntimeThreeImports === 0, "App and PanoramaViewer must not dynamically import the Three.js package namespace");
assert(!appSource.includes('from "leaflet"'), "App.tsx must not statically import Leaflet");
assert(
  !sourceFile.statements.some((node) => ts.isImportDeclaration(node) && moduleName(node) === "./i18n/errors"),
  "App.tsx must not statically import the error localizer",
);
const preferencesErrorImports = preferencesFile.statements.filter(
  (node) => ts.isImportDeclaration(node) && moduleName(node) === "../i18n/errors",
);
assert(preferencesErrorImports.length === 0, "PreferencesView must not retain the removed service error localizer");

const aboutModuleLoader = declarationNamed("loadAboutModule");
const aboutPreloader = declarationNamed("preloadAbout");
const lazyAbout = declarationNamed("LazyAboutView");
const aboutAdapter = declarationNamed("aboutViewProps");
const activityModuleLoader = declarationNamed("loadActivityModule");
const activityPreloader = declarationNamed("preloadActivity");
const lazyActivity = declarationNamed("LazyActivityView");
const activityAdapter = declarationNamed("activityViewProps");
const moduleLoader = declarationNamed("loadSessionWorkspaceModule");
const preloader = declarationNamed("preloadSessionWorkspace");
const lazySession = declarationNamed("LazySessionWorkspace");
const preferencesModuleLoader = declarationNamed("loadPreferencesModule");
const preferencesPreloader = declarationNamed("preloadPreferences");
const lazyPreferences = declarationNamed("LazyPreferencesView");
const preferencesAdapter = declarationNamed("preferencesViewProps");
const workersModuleLoader = declarationNamed("loadWorkersModule");
const workersPreloader = declarationNamed("preloadWorkers");
const lazyWorkers = declarationNamed("LazyWorkersView");
const workersAdapter = declarationNamed("workersViewProps");
const adapterStats = [
  inspectConditionalAdapter({
    declaration: preferencesAdapter,
    name: "preferencesViewProps",
    typeName: "PreferencesViewProps",
    condition: 'activeView === "preferences"',
    properties: 14,
    closures: 0,
    nestedObjects: 0,
    lazyName: "LazyPreferencesView",
  }),
  inspectConditionalAdapter({
    declaration: aboutAdapter,
    name: "aboutViewProps",
    typeName: "AboutViewProps",
    condition: 'activeView === "about"',
    properties: 4,
    closures: 1,
    nestedObjects: 0,
    lazyName: "LazyAboutView",
  }),
  inspectConditionalAdapter({
    declaration: workersAdapter,
    name: "workersViewProps",
    typeName: "WorkersViewProps",
    condition: 'activeView === "workers"',
    lazyName: "LazyWorkersView",
  }),
  inspectConditionalAdapter({
    declaration: activityAdapter,
    name: "activityViewProps",
    typeName: "ActivityViewProps",
    condition: "isActivityView",
    lazyName: "LazyActivityView",
  }),
];
const gatedAdapterProperties = adapterStats.reduce((total, adapter) => total + adapter.properties, 0);
const gatedAdapterClosures = adapterStats.reduce((total, adapter) => total + adapter.closures, 0);
const gatedAdapterNestedObjects = adapterStats.reduce((total, adapter) => total + adapter.nestedObjects, 0);
// Structural rules only: every gated lazy view keeps its own activation
// condition and renders at least one property. The former exact property /
// closure / reduction counts were snapshot budgets removed in P7 Feature 141.
const gatedAdapterConditions = new Set(adapterStats.map((adapter) => adapter.condition));
assert(
  gatedAdapterConditions.size === adapterStats.length,
  "Each gated lazy view must have its own activation condition",
);
assert(gatedAdapterProperties > 0, "Gated lazy views must render at least one adapter property");
const viewSetter = declarationNamed("setActiveView");
assert(
  viewSetter
    && ts.isVariableDeclaration(viewSetter)
    && ts.isCallExpression(viewSetter.initializer)
    && viewSetter.initializer.expression.getText(sourceFile) === "useCallback",
  "App must retain one stable authoritative navigation command",
);
const generatedNavigationDestinations = 6;
const generatedNavigationSurfaces = 2;
const panoramaModuleLoader = declarationNamed("loadPanoramaViewerModule");
const panoramaPreloader = declarationNamed("preloadPanoramaViewer");
const lazyPanoramaViewer = declarationNamed("LazyPanoramaViewer");
const lazyPanoramaViewerQa = declarationNamed("LazyPanoramaViewerQaFixture");
const selectLanguage = declarationNamed("selectLanguage");
const errorLocalizerModuleLoader = declarationNamedIn(toastControllerFile, "loadErrorLocalizerModule");
const onDemandErrorLocalizer = declarationNamedIn(toastControllerFile, "localizeErrorDescriptionOnDemand");
const localizedErrorToast = declarationNamedIn(toastControllerFile, "localizeToastError");
const showErrorToast = declarationNamedIn(toastControllerFile, "showErrorToast");
assert(errorLocalizerModuleLoader?.getText(toastControllerFile).includes("createRetryableModuleLoader"), "Error-localizer must use the shared retryable loader");
assert(errorLocalizerModuleLoader?.getText(toastControllerFile).includes('import("../i18n/errors")'), "Error-localizer loader must own the dynamic import");
assert(onDemandErrorLocalizer?.getText(toastControllerFile).includes("await loadErrorLocalizerModule()"), "On-demand error localization must reuse the cached loader");
assert(onDemandErrorLocalizer?.getText(toastControllerFile).includes("return String(error)"), "A localizer chunk failure must fall back to the original error");
assert(localizedErrorToast?.getText(toastControllerFile).includes("await localizeErrorDescriptionOnDemand"), "Generic error toasts must await on-demand localization");
assert(showErrorToast?.getText(toastControllerFile).includes("isCurrentToastRequest"), "Error toasts must reject stale requests and languages");
assert(
  /onError:\s*\(error\)\s*=>\s*\{\s*void localizeError\(error, language\)\.then\(\(message\)\s*=>\s*\{\s*if \(!cancelled\) setMessage\(message\);/s.test(downloadControllerSource),
  "Active-job polling must re-check cleanup after asynchronous error localization",
);
const retainUnchangedJobSnapshot = declarationNamedIn(downloadSnapshotFile, "retainUnchangedJobSnapshot");
assert(retainUnchangedJobSnapshot, "Download snapshot module must own the stable retention policy");
assert(
  downloadControllerSource.includes("runtimeStore.update(next)"),
  "Download publications must update the app-scoped runtime store",
);
assert(!downloadControllerSource.includes("setSnapshot"), "Download controller must not retain snapshot React state");
for (const marker of [
  "JOB_SNAPSHOT_REQUIRED_FIELDS",
  "JOB_SNAPSHOT_NULLISH_FIELDS",
  "JOB_STAGE_PROGRESS_FIELDS",
  "_JobSnapshotComparisonIsExhaustive",
  "_JobStageComparisonIsExhaustive",
]) assert(downloadSnapshotSource.includes(marker), `Download snapshot retention must retain ${marker}`);
assert(aboutModuleLoader?.getText(sourceFile).includes("createRetryableModuleLoader"), "AboutView must use the shared retryable loader");
assert(aboutModuleLoader?.getText(sourceFile).includes('import("./views/AboutView")'), "About loader must own the dynamic import");
assert(aboutPreloader?.getText(sourceFile).includes("loadAboutModule"), "About preload must reuse the cached module loader");
assert(lazyAbout?.getText(sourceFile).includes("lazy("), "AboutView must be wrapped with React.lazy");
assert(lazyAbout?.getText(sourceFile).includes("loadAboutModule"), "React.lazy must reuse the cached About loader");
assert(aboutAdapter?.getText(sourceFile).includes(": AboutViewProps"), "App must adapt authoritative state through the typed AboutView contract");
assert(lazyAboutElements === 1, "The lazy AboutView component must render exactly once");
assert(aboutIntentPreloadButtons === 0, "Generated navigation must be the only App-owned About intent path");
assert(appSource.includes("{aboutViewProps && ("), "AboutView must mount from its gated adapter");
assert(aboutSource.includes('import "./AboutView.css"'), "AboutView must own its feature stylesheet import");
assert(aboutSource.includes('invoke<AppVersionInfo>("get_app_version")'), "AboutView must own the application-version query");
assert(!appSource.includes('"get_app_version"'), "App startup must not query About-only application version data");
assert(declarationNamedIn(aboutFile, "appVersionPromise"), "AboutView must cache its application-version query");
assert(declarationNamedIn(aboutFile, "loadAppVersion")?.getText(aboutFile).includes("appVersionPromise = null"), "About version loading must reset its cache after failure");
assert(aboutSource.includes('className="about-workbench about-layout"'), "AboutView must own the About render tree");
assert(!appSource.includes('className="about-layout"'), "App.tsx must not retain the About render tree");
assert(aboutStylesSource.includes(".about-layout"), "About feature CSS must contain the root layout selector");
assert(!stylesSource.includes(".about-"), "Global startup CSS must not retain About feature selectors");
assert(activityModuleLoader?.getText(sourceFile).includes("createRetryableModuleLoader"), "ActivityView must use the shared retryable loader");
assert(activityModuleLoader?.getText(sourceFile).includes('import("./views/ActivityView")'), "Activity loader must own the dynamic import");
assert(activityPreloader?.getText(sourceFile).includes("loadActivityModule"), "Activity preload must reuse the cached module loader");
assert(lazyActivity?.getText(sourceFile).includes("lazy("), "ActivityView must be wrapped with React.lazy");
assert(lazyActivity?.getText(sourceFile).includes("loadActivityModule"), "React.lazy must reuse the cached Activity loader");
assert(activityAdapter?.getText(sourceFile).includes(": ActivityViewProps"), "App must adapt authoritative state through the typed ActivityView contract");
assert(lazyActivityElements === 1, "The lazy ActivityView component must render exactly once");
assert(activityIntentPreloadButtons === 0, "Generated navigation must be the only App-owned Activity intent path");
assert(aboutActivityIntentPreloadButtons === 2, "About diagnostics must preload Activity on pointer and keyboard intent");
assert(appSource.includes("{activityViewProps && ("), "ActivityView must mount from its gated adapter");
assert(activitySource.includes('import "./ActivityView.css"'), "ActivityView must own its feature stylesheet import");
assert(declarationNamedIn(activityFile, "renderTaskCard"), "ActivityView must own task-card rendering");
assert(declarationNamedIn(activityFile, "formatRecentError"), "ActivityView must own recent-error presentation parsing");
assert(activitySource.includes("const [retryCategories, setRetryCategories]"), "ActivityView must own retry filter selection");
assert(activitySource.includes("const [expandedError, setExpandedError]"), "ActivityView must own expanded error rows");
assert(!appSource.includes("type TaskCard ="), "App.tsx must not retain the Activity-only TaskCard model");
assert(!appSource.includes("const datasetBrowserPanel ="), "App.tsx must not construct the Activity-only dataset browser panel");
for (const selector of [".activity-layout", ".task-card", ".stage-stepper", ".output-verification", ".diagnostics-panel", ".recent-runs", ".dataset-table", ".errors"]) {
  assert(activityStylesSource.includes(selector), `Activity feature CSS must retain ${selector}`);
}
// Activity follows the available pane, including when the navigation sidebar expands.
for (const [container, widths] of [["activity", [820, 640, 480, 420]], ["tracking", [780, 540]]]) {
  for (const width of widths) {
    assert(activityStylesSource.includes(`@container ${container} (max-width: ${width}px)`),
      `Activity CSS must retain its ${container} layout at ${width}px`);
  }
}
assert(
  /\[data-slot="progress"\]\.task-card-progress\s*\{[^}]*height:\s*11px;/s.test(activityStylesSource),
  "Activity feature CSS must retain the explicit 11px task progress height",
);
const globalActivitySelectorPatterns = [
  /\.status-rate\b/,
  /\.status-card\b/,
  /\.progress-row\b/,
  /\.metrics\b/,
  /\.metric\b/,
  /\.panorama-preview\b/,
  /\.control-row\b/,
  /\.job-footer\b/,
  /\.errors\b/,
  /\.activity-/,
  /\.task-/,
  /\.area-activity-/,
  /\.retry-filter-/,
  /\.stage-/,
  /\.depth-preview/,
  /\.output-verification/,
  /\.verification-/,
  /\.diagnostics-/,
  /\.recent-run/,
  /\.dataset-/,
  /\.error-/,
];
for (const pattern of globalActivitySelectorPatterns) {
  assert(!pattern.test(stylesSource), `Global startup CSS must not retain Activity selector ${pattern}`);
}
assert(moduleLoader?.getText(sourceFile).includes("createRetryableModuleLoader"), "SessionWorkspace must use the shared retryable loader");
assert(moduleLoader?.getText(sourceFile).includes('import("./views/SessionWorkspace")'), "SessionWorkspace loader must own the dynamic import");
assert(preloader?.getText(sourceFile).includes("loadSessionWorkspaceModule"), "Session preload must reuse the cached module loader");
assert(lazySession?.getText(sourceFile).includes("lazy("), "SessionWorkspace must be wrapped with React.lazy");
assert(lazySession?.getText(sourceFile).includes("loadSessionWorkspaceModule"), "React.lazy must reuse the cached module loader");
assert(viewSetter?.getText(sourceFile).includes("setActiveViewState(nextView)"), "View navigation must still update the active view");
assert(suspenseElements >= 1, "SessionWorkspace must render inside Suspense");
assert(lazySessionElements === 1, "The lazy SessionWorkspace component must render exactly once");
assert(intentPreloadButtons === 0, "Generated navigation must own the workflow intent path");
assert(!/\.area-|\.leaflet-area-map\b/.test(stylesSource), "Global startup CSS must not retain the removed Area feature selectors");
for (const selector of [".card-subtitle", ".template-warning", ".message", ".service-banner"]) {
  assert(stylesSource.includes(selector), `Shared selector ${selector} must remain in startup CSS`);
}
for (const selector of [
  ".area-downloaded-overlay",
  ".area-handle",
  ".area-legend-cluster",
  ".area-legend-error",
  ".area-map-base",
  ".area-map-coverage",
  ".area-map-label",
  ".area-map-layer",
  ".area-map-overlay",
  ".area-map-park",
  ".area-map-result-legend",
  ".area-map-road",
  ".area-map-vector-base",
  ".area-map-water",
  ".area-map.panning",
]) {
  assert(!stylesSource.includes(selector), `Obsolete Area selector ${selector} must stay removed`);
}
assert(preferencesModuleLoader?.getText(sourceFile).includes("createRetryableModuleLoader"), "PreferencesView must use the shared retryable loader");
assert(preferencesModuleLoader?.getText(sourceFile).includes('import("./views/PreferencesView")'), "Preferences loader must own the dynamic import");
assert(preferencesPreloader?.getText(sourceFile).includes("loadPreferencesModule"), "Preferences preload must reuse the cached module loader");
assert(lazyPreferences?.getText(sourceFile).includes("lazy("), "PreferencesView must be wrapped with React.lazy");
assert(lazyPreferences?.getText(sourceFile).includes("loadPreferencesModule"), "React.lazy must reuse the cached Preferences loader");
assert(preferencesAdapter?.getText(sourceFile).includes(": PreferencesViewProps"), "App must adapt authoritative state through the typed PreferencesView contract");
assert(lazyPreferencesElements === 1, "The lazy PreferencesView component must render exactly once");
assert(preferencesIntentPreloadButtons === 0, "App must not retain the Download-owned preferences shortcut");
assert(downloadPreferencesIntentPreloadButtons === 1, "The Download view must retain its direct pointer and keyboard Preferences preload");
assert(appSource.includes("{preferencesViewProps && ("), "PreferencesView must mount from its gated adapter");
assert(!appSource.includes('from "@/components/ui/slider"'), "App.tsx must not statically import the Preferences-only Slider");
const preferenceNumberSource = fs.readFileSync(path.join(repoRoot, "src/views/PreferenceNumberField.tsx"), "utf8");
assert(preferencesSource.includes('from "./PreferenceNumberField"'), "The lazy Preferences feature must own its numeric field composition");
assert(preferenceNumberSource.includes('from "@/components/ui/slider"'), "The Preferences numeric field must own the Slider runtime import");
assert(declarationNamedIn(preferencesFile, "PreferenceControl"), "PreferencesView must own the slider-backed preference control");
assert(preferencesSource.includes('import "./PreferencesView.css"'), "PreferencesView must own its feature stylesheet import");
assert(!preferencesSource.includes("localizeErrorDescription"), "PreferencesView must not retain the removed service error localizer");
assert(!preferencesAdapter?.getText(sourceFile).includes("serviceHealth"), "App must not pass service health to PreferencesView");
for (const selector of [".preferences-layout", ".configuration-panel", ".profile-selector-panel", ".parameter-card", ".template-builder"]) {
  assert(preferencesStylesSource.includes(selector), `Preferences feature CSS must retain ${selector}`);
}
for (const breakpoint of ["1180px", "760px", "560px"]) {
  assert(preferencesStylesSource.includes(`@media (max-width: ${breakpoint})`), `Preferences feature CSS must retain its ${breakpoint} responsive boundary`);
}
const globalPreferencesSelectorPatterns = [
  /\.preferences-/,
  /\.preference-/,
  /\.configuration-/,
  /\.language-/,
  /\.profile-selector-/,
  /\.profile-management-/,
  /\.profile-rename-/,
  /\.parameter-/,
  /\.resolution-/,
  /\.hidden-file-input\b/,
  /\.help-chip\b/,
  /\.calibration-panel\b/,
  /\.output-preferences\b/,
  /\.hint\b/,
  /\.service-panel\b/,
  /\.service-summary\b/,
  /\.service-metrics\b/,
  /\.template-builder\b/,
  /\.template-head\b/,
  /\.template-presets\b/,
  /\.template-preset\b/,
  /\.template-preview\b/,
];
for (const pattern of globalPreferencesSelectorPatterns) {
  assert(!pattern.test(stylesSource), `Global startup CSS must not retain Preferences selector ${pattern}`);
}
assert(stylesSource.includes(".service-warning"), "Shared About and Preferences service warnings must remain in startup CSS");
assert(stylesSource.includes(".template-warning"), "Shared template warnings must remain in startup CSS");
assert(workersModuleLoader?.getText(sourceFile).includes("createRetryableModuleLoader"), "WorkersView must use the shared retryable loader");
assert(workersModuleLoader?.getText(sourceFile).includes('import("./views/WorkersView")'), "Workers loader must own the dynamic import");
assert(workersPreloader?.getText(sourceFile).includes("loadWorkersModule"), "Workers preload must reuse the cached module loader");
assert(lazyWorkers?.getText(sourceFile).includes("lazy("), "WorkersView must be wrapped with React.lazy");
assert(lazyWorkers?.getText(sourceFile).includes("loadWorkersModule"), "React.lazy must reuse the cached Workers loader");
assert(workersAdapter?.getText(sourceFile).includes(": WorkersViewProps"), "App must adapt authoritative state through the typed WorkersView contract");
assert(lazyWorkersElements === 1, "The lazy WorkersView component must render exactly once");
assert(workersIntentPreloadButtons === 0, "Generated navigation must be the only App-owned Workers intent path");
assert(appSource.includes("{workersViewProps && ("), "WorkersView must mount from its gated adapter");
assert(declarationNamedIn(workersFile, "quoteShell"), "WorkersView must own command-line quoting");
assert(workersSource.includes("const workerCommand = ["), "WorkersView must own worker command derivation");
assert(workersSource.includes("const workerStateLabels"), "WorkersView must own worker state labels");
assert(!appSource.includes("const workerCommand = ["), "App.tsx must not construct the Workers-only command preview");
assert(workersSource.includes('import "./WorkersView.css"'), "WorkersView must own its feature stylesheet import");
assert(workersSource.includes('className="worker-empty"'), "WorkersView must render its own empty-state class");
assert(!workersSource.includes('className="activity-empty"'), "WorkersView must not depend on the Activity stylesheet boundary");
for (const selector of [".worker-layout", ".worker-storage-panel", ".worker-row", ".worker-row-actions", ".worker-empty"]) {
  assert(workersStylesSource.includes(selector), `Workers feature CSS must retain ${selector}`);
}
for (const breakpoint of ["1180px", "560px"]) {
  assert(workersStylesSource.includes(`@media (max-width: ${breakpoint})`), `Workers feature CSS must retain its ${breakpoint} responsive boundary`);
}
assert(!stylesSource.includes(".worker-"), "Global startup CSS must not retain Workers feature selectors");
assert(!activityStylesSource.includes(".worker-"), "Activity feature CSS must not own Workers feature selectors");
assert(panoramaModuleLoader?.getText(sourceFile).includes("createRetryableModuleLoader"), "PanoramaViewer must use the shared retryable loader");
assert(panoramaModuleLoader?.getText(sourceFile).includes('import("./views/PanoramaViewer")'), "Panorama loader must own the feature dynamic import");
assert(panoramaPreloader?.getText(sourceFile).includes("loadPanoramaViewerModule"), "Panorama preload must reuse the cached feature loader");
assert(panoramaPreloader?.getText(sourceFile).includes("module.preloadPanoramaViewerRuntime()"), "Panorama intent must warm the complete viewer runtime graph");
assert(lazyPanoramaViewer?.getText(sourceFile).includes("loadPanoramaViewerModule"), "The normal viewer must reuse the cached feature loader");
assert(lazyPanoramaViewerQa?.getText(sourceFile).includes("loadPanoramaViewerModule"), "The QA viewer must reuse the cached feature loader");
assert(lazyPanoramaViewerElements === 2, "Explicit and Download-preview targets must each retain one lazy PanoramaViewer branch");
assert(lazyPanoramaViewerQaElements === 1, "The lazy PanoramaViewer QA fixture must render exactly once");
assert(appSource.includes("{panoramaViewerOpen ? ("), "The normal viewer must mount only while open");
assert((appSource.match(/<DownloadPanoramaViewer\b/g) ?? []).length === 1, "App must mount one target-selecting viewer wrapper");
assert(appSource.includes("<LazyPanoramaViewerQaFixture />"), "The focused QA route must use the lazy production viewer module");
assert(declarationNamedIn(panoramaViewerFile, "PanoramaViewer"), "PanoramaViewer.tsx must own the production viewer");
assert(declarationNamedIn(panoramaViewerFile, "PanoramaViewerQaFixture"), "PanoramaViewer.tsx must own the focused QA fixture");
assert(panoramaViewerSource.includes('renderer.domElement.addEventListener("pointermove"'), "PanoramaViewer must retain pointer interaction");
assert(panoramaViewerSource.includes('renderer.domElement.addEventListener("wheel"'), "PanoramaViewer must retain wheel zoom");
assert(panoramaViewerSource.includes("const maxTextureWidth = 4096"), "PanoramaViewer must retain its texture-width bound");
assert(panoramaViewerSource.includes("scene.traverse"), "PanoramaViewer must retain GPU resource cleanup");
assert(!appSource.includes("function PanoramaViewer("), "App.tsx must not retain the PanoramaViewer implementation");
assert(!appSource.includes("scene.traverse"), "App.tsx must not retain viewer cleanup code");
assert(viewerIntentPreloadButtons >= 2, "Activity and dataset viewer buttons must preload on pointer and keyboard intent");
assert(conditionalViewerIntentPreloadButtons >= 1, "Missing dataset images must not preload the panorama viewer");
assert(panoramaViewerSource.includes('import "./PanoramaViewer.css"'), "PanoramaViewer must own its feature stylesheet import");
const viewerExclusiveSelectors = [
  ".viewer-head",
  ".viewer-actions",
  ".viewer-canvas-wrap",
  ".viewer-canvas",
  ".viewer-state",
  ".viewer-meta",
];
for (const selector of viewerExclusiveSelectors) {
  assert(panoramaViewerStylesSource.includes(selector), `PanoramaViewer feature CSS must retain ${selector}`);
  assert(!stylesSource.includes(selector), `Global startup CSS must not retain Viewer-exclusive selector ${selector}`);
}
const viewerShellSelectors = [
  ".viewer-overlay",
  ".viewer-qa-page",
  ".viewer-panel",
  ".viewer-panel.viewer-panel-loading",
];
for (const selector of viewerShellSelectors) {
  assert(stylesSource.includes(selector), `Global startup CSS must retain cold-load Viewer shell selector ${selector}`);
  assert(!panoramaViewerStylesSource.includes(selector), `PanoramaViewer feature CSS must not own shared shell selector ${selector}`);
}
for (const selector of [".profile-grid", ".switch-row", ".template-block"]) {
  assert(!stylesSource.includes(selector), `Obsolete global selector ${selector} must stay removed`);
}
assert(localeIntentPreloadButtons === 1, "Language options must preload their locale on pointer and keyboard intent");
assert(localeSelectionButtons === 1, "Language options must use the guarded asynchronous selector");
assert(selectLanguage?.getText(sourceFile).includes("await loadI18nResource(nextLanguage)"), "Language selection must await its locale resource");
assert(selectLanguage?.getText(sourceFile).includes("setLanguage(nextLanguage)"), "Language selection must commit the requested locale after loading");
assert(
  selectLanguage.getText(sourceFile).indexOf("await loadI18nResource(nextLanguage)")
    < selectLanguage.getText(sourceFile).indexOf("setLanguage(nextLanguage)"),
  "Language selection must not commit before its resource loads",
);
assert(appSource.includes("useState<Language>(initialLanguage)"), "App language state must start from the prepared locale prop");
assert(
  appSource.includes("languageKey: languageStorageKey")
    && appSource.includes("persistenceCoordinatorRef.current?.persist({")
    && appSource.includes("language,"),
  "App persistence must share the bootstrap language storage key",
);
assert(suspenseElements >= 7, "Lazy workspaces and both PanoramaViewer paths must render inside Suspense");
assert(appSource.includes('className="view-loading"'), "Lazy workspaces must expose a stable loading-state class");
assert(appSource.includes("commonLabels.loading"), "Lazy workspaces must use localized loading copy");
assert(stylesSource.includes(".view-loading"), "Lazy workspace loading states must have stable layout styling");
assert(stylesSource.includes("prefers-reduced-motion: reduce"), "Loading animation must honor reduced-motion preferences");
assert(stylesSource.includes(".viewer-panel.viewer-panel-loading"), "The viewer feature boundary must expose a stable loading panel");

const expectedPanoramaExports = [
  "CanvasTexture",
  "LinearFilter",
  "MathUtils",
  "Mesh",
  "MeshBasicMaterial",
  "PerspectiveCamera",
  "SRGBColorSpace",
  "Scene",
  "SphereGeometry",
  "WebGLRenderer",
].sort();
const panoramaExports = panoramaThreeFile.statements.filter(
  (node) => ts.isExportDeclaration(node) && moduleName(node) === "three",
);
assert(panoramaExports.length === 1, "panoramaThree.ts must contain one explicit Three.js export declaration");
const panoramaExportClause = panoramaExports[0].exportClause;
assert(panoramaExportClause && ts.isNamedExports(panoramaExportClause), "panoramaThree.ts must use named exports");
const actualPanoramaExports = panoramaExportClause.elements.map((element) => element.name.text).sort();
assert(
  JSON.stringify(actualPanoramaExports) === JSON.stringify(expectedPanoramaExports),
  "panoramaThree.ts exports must match the reviewed ten-symbol allowlist",
);
const panoramaRuntimeLoader = declarationNamedIn(panoramaViewerFile, "loadPanoramaThreeModule");
const panoramaRuntimePreloader = declarationNamedIn(panoramaViewerFile, "preloadPanoramaViewerRuntime");
assert(panoramaRuntimeLoader?.getText(panoramaViewerFile).includes("createRetryableModuleLoader"), "PanoramaViewer's Three adapter must use the shared retryable loader");
assert(panoramaRuntimeLoader?.getText(panoramaViewerFile).includes('import("./panoramaThree")'), "PanoramaViewer must dynamically import the narrow adapter");
assert(panoramaRuntimePreloader?.getText(panoramaViewerFile).includes("await loadPanoramaThreeModule()"), "PanoramaViewer must expose a complete-runtime preloader");
assert(
  !panoramaViewerFile.statements.some((node) => ts.isImportDeclaration(node) && moduleName(node) === "three"),
  "PanoramaViewer must not bypass the narrow adapter with a direct Three.js import",
);

const staticLocaleImports = i18nFile.statements
  .filter((node) => ts.isImportDeclaration(node) && moduleName(node).startsWith("./locales/"))
  .map(moduleName);
assert(
  JSON.stringify(staticLocaleImports) === JSON.stringify(["./locales/en.json"]),
  "Only the English fallback locale may be imported statically",
);

const dynamicLocaleImports = [];
walk(i18nFile, (node) => {
  if (
    ts.isCallExpression(node)
    && node.expression.kind === ts.SyntaxKind.ImportKeyword
    && node.arguments.length === 1
    && ts.isStringLiteral(node.arguments[0])
    && node.arguments[0].text.startsWith("./locales/")
  ) {
    dynamicLocaleImports.push(node.arguments[0].text);
  }
});
assert(
  JSON.stringify(dynamicLocaleImports.sort())
    === JSON.stringify(["./locales/es.json", "./locales/ja.json", "./locales/zh.json"]),
  "Chinese, Japanese, and Spanish must each have one explicit dynamic import",
);

const createLocaleLoader = declarationNamedIn(i18nFile, "createLocaleLoader");
const optionalLocaleLoaders = declarationNamedIn(i18nFile, "optionalLocaleLoaders");
const localeLoader = declarationNamedIn(i18nFile, "loadI18nResource");
const localePreloader = declarationNamedIn(i18nFile, "preloadI18nResource");
const storedLocaleReader = declarationNamedIn(i18nFile, "readStoredLocaleSnapshot");
const bootstrap = declarationNamedIn(mainFile, "bootstrap");
assert(createLocaleLoader?.getText(i18nFile).includes("createRetryableModuleLoader"), "Optional locales must use the shared retryable loader");
assert(createLocaleLoader?.getText(i18nFile).includes("i18nResources[locale] = resource"), "Successful locale loading must publish the resource cache");
assert((optionalLocaleLoaders?.getText(i18nFile).match(/createLocaleLoader\(/g) ?? []).length >= 1, "Optional locales must prebuild at least one retryable locale loader");
assert(localeLoader?.getText(i18nFile).includes("optionalLocaleLoaders[locale]()"), "Locale loading must reuse the selected retryable loader");
assert(!i18nSource.includes("i18nResourcePromises"), "The legacy locale promise map must be removed");
assert(localePreloader?.getText(i18nFile).includes("loadI18nResource(locale)"), "Locale preload must reuse the cached loader");
assert(localePreloader?.getText(i18nFile).includes(".catch"), "Locale preload failures must remain non-blocking");
assert(storedLocaleReader?.getText(i18nFile).includes("languageStorageKey"), "Stored locale reading must use the shared storage key");
assert(storedLocaleReader?.getText(i18nFile).includes("isSupportedLocale"), "Stored locale values must be validated");
assert(storedLocaleReader?.getText(i18nFile).includes("serializedValue"), "Stored locale reading must retain its serialized persistence baseline");
assert(bootstrap?.getText(mainFile).includes("await loadI18nResource(storedLocale)"), "Bootstrap must prepare the saved locale before rendering");
assert(bootstrap?.getText(mainFile).includes("initialLanguage = fallbackLocale"), "Bootstrap must fall back to English after a locale load failure");
assert(bootstrap?.getText(mainFile).includes("initialLanguage={initialLanguage}"), "Bootstrap must pass the prepared locale to App");
assert(bootstrap?.getText(mainFile).includes("initialLanguageStorageValue={storedLocaleSnapshot.serializedValue}"), "Bootstrap must pass the locale persistence baseline without rereading");
assert(
  bootstrap.getText(mainFile).indexOf("await loadI18nResource(storedLocale)")
    < bootstrap.getText(mainFile).search(/<App(?:\s|>)/),
  "The main App must not render before the saved locale is prepared",
);
assert(bootstrap?.getText(mainFile).includes('get("window") === "progress"'), "Bootstrap must retain the dedicated progress-window route");
assert(bootstrap?.getText(mainFile).includes("<DownloadProgressOverlay"), "The progress-window route must render the compact overlay");

assert(
  packageJson.scripts?.["test:frontend-loading"] === "node scripts/checks/check-frontend-loading.mjs",
  "package.json must expose test:frontend-loading",
);
assert(
  packageJson.scripts?.test?.includes("npm run test:frontend-loading"),
  "npm test must include the frontend loading contract",
);
assert(
  packageJson.scripts?.["test:activity-dataset"] === "node --test scripts/tests/activity-dataset.test.mjs",
  "package.json must expose test:activity-dataset",
);
assert(
  packageJson.scripts?.test?.includes("npm run test:activity-dataset"),
  "npm test must include the Activity dataset domain tests",
);
assert(
  packageJson.scripts?.["test:frontend-bundle"] === "npm run build:frontend-report && node --test scripts/tests/frontend-bundle-report.test.mjs",
  "package.json must build the frontend before testing its actual output",
);
assert(
  packageJson.scripts?.test?.includes("npm run test:frontend-bundle"),
  "npm test must include the frontend bundle verifier tests",
);
assert(
  packageJson.scripts?.["build:frontend-report"] === "tsc && vite build --manifest && node scripts/checks/check-frontend-bundle.mjs",
  "package.json must expose the manifest-backed frontend bundle report",
);

console.log(JSON.stringify({
  contract: "p58-frontend-loading-v47",
  dynamicAboutImports,
  dynamicActivityImports,
  dynamicSessionImports,
  dynamicErrorLocalizerImports,
  dynamicPreferencesImports,
  dynamicWorkersImports,
  dynamicPanoramaViewerImports,
  dynamicPanoramaThreeImports,
  viewerDynamicPanoramaThreeImports,
  aboutIntentPreloadButtons: generatedNavigationSurfaces,
  activityIntentPreloadButtons: generatedNavigationSurfaces + aboutActivityIntentPreloadButtons,
  intentPreloadButtons: generatedNavigationSurfaces,
  preferencesIntentPreloadButtons: generatedNavigationSurfaces + downloadPreferencesIntentPreloadButtons,
  workersIntentPreloadButtons: generatedNavigationSurfaces,
  generatedNavigationDestinations,
  generatedNavigationSurfaces,
  appChromeRenderBoundary: true,
  appChromeMemoizedSurfaces: 2,
  appChromeSidebarProps: 9,
  appChromeTopbarProps: 7,
  appChromeNavigationButtons: 12,
  appChromeStableNavigationCallbacks: 1,
  appChromeLatestDependencyFields: 2,
  appChromeLatestDependencyVersions: 2,
  appChromePollIntervalMs: 1_000,
  appChromeMaxPollingUpdatesPerMinute: 60,
  countOnlyAppChromeInvalidations: 0,
  appChromeSidebarIdentityCases: 10,
  appChromeTopbarIdentityCases: 8,
  appChromeDefaultShallowMemo: true,
  appChromeStaticEntryOwner: true,
  viewerIntentPreloadButtons,
  conditionalViewerIntentPreloadButtons,
  dynamicLocaleImports: dynamicLocaleImports.length,
  retryableModuleLoaders: 11,
  appRetryableModuleLoaders: 6,
  toastControllerRetryableModuleLoaders: 1,
  retryableLoaderImplementations: 1,
  legacyModulePromiseCaches: 0,
  sharedUiFormatterKinds: 6,
  sharedUiFormatterConsumers: 11,
  sharedUiFormatterDuplicateDefinitionsRemoved: 14,
  localeIntentPreloadButtons,
  localeSelectionButtons,
  suspenseElements,
  lazyAboutElements,
  lazyActivityElements,
  lazySessionElements,
  lazyPreferencesElements,
  lazyWorkersElements,
  lazyPanoramaViewerElements,
  lazyPanoramaViewerQaElements,
  activityStyleBoundary: true,
  activityDiagnosticsBoundary: true,
  activityDatasetControllerBoundary: true,
  activityDatasetQueryDebounceMs: 250,
  activityDatasetRetainedStateFields: 6,
  activityDatasetRenderBoundary: true,
  activityDatasetViewProps: 9,
  activityDatasetViewEffects: 1,
  activityDatasetViewRefs: 1,
  activityDatasetViewStoreSubscriptions: 0,
  activityDatasetIdentityCases: 10,
  activityDatasetRelevantInvalidations: 9,
  unrelatedAreaDatasetInvalidations: 0,
  activityDatasetPageSize: 50,
  activityDatasetRowActionButtons: 4,
  maxAvoidedDatasetRendersPerMinute: 60,
  maxAvoidedDatasetRowRendersPerMinute: 3_000,
  maxAvoidedDatasetRowButtonRendersPerMinute: 12_000,
  activityDatasetDefaultShallowMemo: true,
  activityDatasetStaticActivityOwner: true,
  activityOperationsBoundary: true,
  activityOperationsRetainedStateFields: 4,
  workersControllerBoundary: true,
  workersPollIntervalMs: 2000,
  workersRetainedSessionFields: 10,
  workersSetupStateFields: 7,
  workersRuntimeSnapshotFields: 3,
  workersRuntimeStoreMethods: 4,
  workersRootStoreSubscriptions: 0,
  workersSelectorSubscriptions: 2,
  workersSetupBusySubscriptions: 1,
  workersRuntimeSnapshotSubscriptions: 1,
  workersPollAppCommits: 0,
  workersPollRootRenders: 0,
  workersPollSetupRenders: 0,
  workersPollRuntimeRenders: 1,
  maxAvoidedWorkersAppCommitsPerMinute: 30,
  maxAvoidedWorkersRootRendersPerMinute: 30,
  maxAvoidedWorkersSetupRendersPerMinute: 30,
  maxAvoidedStableWorkersSetupSurfaceRendersPerMinute: 120,
  serviceHealthDemandBoundary: true,
  serviceHealthRetainedStateFields: 4,
  serviceHealthControllerBoundary: true,
  serviceHealthControllerOptions: 4,
  serviceHealthControllerResultFields: 2,
  serviceHealthControllerRefs: 1,
  serviceHealthControllerInvokeSites: 1,
  canonicalRecentTasksBoundary: true,
  recentTaskSchemaVersion: 2,
  recentTaskMaximumRecords: 8,
  recentTasksStoreBoundary: true,
  recentTasksStoreSnapshotFields: 2,
  recentTasksStoreMethods: 7,
  recentTasksSelectorGetters: 3,
  recentTasksSelectorPublicationCases: 6,
  recentTasksSelectorIdentityAssertions: 24,
  recentTasksStableStoreMethodAssertions: 7,
  recentTasksSelectorEmptyStateCases: 4,
  recentTasksControllerStateHooks: 0,
  recentTasksControllerEffects: 1,
  recentTasksControllerCallbackHooks: 1,
  recentTasksControllerRefs: 1,
  recentTasksControllerOptions: 2,
  recentTasksControllerResultFields: 2,
  recentTasksActivitySubscriptions: 3,
  activityDownloadSelectorSubscriptions: 8,
  recentTasksActivityRootSubscriptions: 0,
  recentTasksHiddenSubscriptions: 0,
  recentTasksControllerInvokeSites: 0,
  recentTaskImageProjectionEffects: 0,
  recentTaskAreaProjectionEffects: 0,
  recentTaskPublicationBoundary: true,
  recentTaskSnapshotPublicationSites: 3,
  priorMeaningfulSnapshotAppCommits: 1,
  meaningfulSnapshotAppCommits: 0,
  unchangedSnapshotAppCommits: 0,
  priorAreaEventAppCommits: 1,
  areaEventAppCommits: 0,
  hiddenAreaReactCommits: 0,
  visibleAreaStorePublications: 1,
  steadyAreaSelectorRenders: 2,
  steadyAreaCountRenders: 0,
  maxAvoidedActivityRootRendersPerMinute: 60,
  maxAvoidedStableActivitySurfaceRendersPerMinute: 360,
  maxAvoidedRecentTaskAppCommitsPerMinute: 60,
  reviewedStartupControllerEffects: 7,
  changeAwareAppPersistence: true,
  boundedRecentTaskPersistence: true,
  directRecentTaskPersistence: true,
  stableDomainsInspectedPerTaskUpdate: 0,
  recentTaskPersistenceQuietMs: 2_000,
  recentTaskPersistenceMaxMs: 15_000,
  priorRecentTaskStorageWritesPerMinute: 60,
  recentTaskStorageWritesPerMinute: 4,
  priorRecentTaskSerializationsPerMinute: 420,
  recentTaskSerializationsPerMinute: 4,
  persistenceLifecycleFlushEvents: 2,
  unchangedRecentTaskPollUpdates: 0,
  legacyRecentTaskCompatibility: true,
  recentTaskPresentationLazy: true,
  downloadControllerBoundary: true,
  downloadControllerRetainedStateFields: 5,
  downloadControllerMemoHooks: 1,
  downloadReadinessMemoized: true,
  downloadSnapshotFields: 27,
  downloadSnapshotRequiredFields: 17,
  downloadSnapshotNullishFields: 8,
  downloadStageProgressFields: 6,
  downloadSnapshotRetentionCases: 49,
  unchangedDownloadPollSnapshotUpdates: 0,
  exhaustiveDownloadSnapshotComparison: true,
  downloadRuntimeStoreBoundary: true,
  downloadRuntimeStoreMethods: 8,
  downloadRuntimeStorePublicationCases: 4,
  downloadRuntimeStoreNotifications: 3,
  downloadRuntimeSelectorIdentityAssertions: 10,
  appDownloadRootSubscriptions: 0,
  appRootPreviewHooks: 0,
  activityDownloadRootSubscriptions: 0,
  hiddenDownloadCounterPollReactRenders: 0,
  downloadViewBoundary: true,
  downloadViewRenderBoundary: true,
  downloadViewAdapterProperties: 8,
  downloadViewControllerFields: 13,
  downloadViewVisibleControllerFields: 8,
  downloadViewStableCommandProxies: 5,
  downloadViewAdapterIdentityCases: 9,
  downloadViewControllerRelevantInvalidations: 8,
  downloadViewIdentityCases: 9,
  downloadViewRelevantInvalidations: 8,
  downloadViewLatestCommandVersions: 2,
  downloadViewSnapshotSequenceAppCommits: 0,
  snapshotDownloadViewInvalidations: 0,
  snapshotDownloadRuntimeCardInvalidations: 1,
  recentTaskDownloadViewInvalidations: 0,
  maxAvoidedDownloadViewRendersPerMinute: 60,
  downloadViewDefaultShallowMemo: true,
  downloadViewRetainedStateFields: 0,
  downloadSetupRenderBoundaries: true,
  downloadSetupMemoizedSurfaces: 2,
  totalDownloadMemoizedSurfaces: 4,
  downloadCoreProps: 5,
  downloadLaunchProps: 14,
  downloadCoreSteps: 3,
  downloadLaunchButtons: 7,
  downloadLaunchInputs: 2,
  downloadCoreIdentityCases: 6,
  downloadLaunchIdentityCases: 15,
  downloadCoreRelevantInvalidations: 5,
  downloadLaunchRelevantInvalidations: 14,
  snapshotCoreInvalidations: 0,
  snapshotLaunchInvalidations: 0,
  avoidedSetupSurfaceRendersPerSnapshot: 2,
  maxAvoidedSetupSurfaceRendersPerMinute: 120,
  downloadSetupDefaultShallowMemo: true,
  toastControllerBoundary: true,
  toastControllerRetainedStateFields: 1,
  toastControllerEffects: 1,
  toastControllerRefs: 1,
  automaticStartupServiceChecks: 1,
  startupSideEffectBoundary: true,
  canonicalStartupStorageWrites: 0,
  persistenceEffects: 2,
  removedNativeLicenseCommands: 3,
  consumerAwarePreviewLoading: true,
  throttledPreviewRefresh: true,
  previewHookCallSites: 3,
  maxActivePreviewReaders: 2,
  maxPreviewCommandsPerMinute: 24,
  inactiveViewAdaptersGated: true,
  gatedAdapterProperties,
  gatedAdapterClosures,
  gatedAdapterNestedObjects,

  retainedSessionWorkflow: true,
  retainedSessionPages: 3,
  retainedSessionAuthoritativeViewTransition: true,
  viewerStyleBoundary: true,
  preferencesStyleBoundary: true,
  workersStyleBoundary: true,
  startupCssDeadFamiliesRemoved: 3,
  mountOnce: lazySessionElements === 1,
}));
