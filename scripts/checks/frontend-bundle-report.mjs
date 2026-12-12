import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

// Rebased for P7 wave 2c (delete orphaned Area download subtree). The previous
// baseline predated the P7 workspace refactors, so the startup/feature graphs were
// re-measured on the post-deletion tree and the only-down baseline now starts here.
export const BASELINE_ENTRY_GZIP_BYTES = 164_939;
export const MAX_ENTRY_GZIP_BYTES = 168_238;
export const MIN_ENTRY_GZIP_REDUCTION_RATIO = -0.02;
export const BASELINE_ENTRY_RAW_BYTES = 523_282;
export const MAX_ENTRY_RAW_BYTES = 533_748;
export const MIN_ENTRY_RAW_REDUCTION_RATIO = -0.02;
export const BASELINE_LOCALIZED_STARTUP_GZIP_BYTES = 178_757;
export const MAX_LOCALIZED_STARTUP_GZIP_BYTES = 182_332;
export const MIN_LOCALIZED_STARTUP_GZIP_REDUCTION_RATIO = -0.02;
export const BASELINE_ENTRY_CSS_GZIP_BYTES = 29_166;
export const MAX_ENTRY_CSS_GZIP_BYTES = 29_749;
export const MIN_ENTRY_CSS_GZIP_REDUCTION_RATIO = -0.02;
export const BASELINE_ACTIVITY_GZIP_BYTES = 17_546;
export const MAX_ACTIVITY_GZIP_BYTES = 17_897;
export const BASELINE_PREFERENCES_GZIP_BYTES = 10_314;
export const MAX_PREFERENCES_GZIP_BYTES = 10_520;
export const BASELINE_ABOUT_GZIP_BYTES = 1_814;
export const MAX_ABOUT_GZIP_BYTES = 1_851;
export const BASELINE_WORKERS_GZIP_BYTES = 6_253;
export const MAX_WORKERS_GZIP_BYTES = 6_379;
export const BASELINE_VIEWER_GZIP_BYTES = 189_321;
export const MAX_VIEWER_GZIP_BYTES = 140_000;
export const MIN_VIEWER_GZIP_REDUCTION_RATIO = 0.25;
export const MAX_ENTRY_FONT_RAW_BYTES = 46_000;
export const ENTRY_FONT_MARKERS = [
  "geist-latin-ext-wght-normal-",
  "geist-latin-wght-normal-",
];
export const ERROR_LOCALIZER_KEY = "src/i18n/errors.ts";
export const ACTIVITY_DIAGNOSTICS_KEY = "src/views/activityDiagnostics.ts";
export const ACTIVITY_DATASET_KEY = "src/stores/activityDataset.ts";
export const ACTIVITY_DATASET_VIEW_KEY = "src/views/ActivityDatasetView.tsx";
export const WORKERS_CONTROLLER_KEY = "src/controllers/workersController.ts";
export const PREFERENCES_CONTROLLER_KEY = "src/controllers/preferencesController.ts";
export const RETRYABLE_MODULE_LOADER_KEY = "src/lib/retryableModuleLoader.ts";
export const UI_FORMATTERS_KEY = "src/lib/uiFormatters.ts";
export const DOWNLOAD_CONTROLLER_KEY = "src/controllers/downloadController.ts";
export const DOWNLOAD_SNAPSHOT_KEY = "src/models/downloadSnapshot.ts";
export const DOWNLOAD_VIEW_KEY = "src/views/DownloadView.tsx";
export const PREVIEW_LOADING_KEY = "src/lib/previewLoading.ts";
export const RECENT_TASKS_KEY = "src/stores/recentTasks.ts";
export const RECENT_TASK_PRESENTATION_KEY = "src/stores/recentTaskPresentation.ts";
export const RECENT_TASKS_CONTROLLER_KEY = "src/controllers/recentTasksController.ts";
export const RECENT_TASKS_STORE_KEY = "src/stores/recentTasksStore.ts";
export const SERVICE_HEALTH_CONTROLLER_KEY = "src/controllers/serviceHealthController.ts";
export const TOAST_CONTROLLER_KEY = "src/controllers/toastController.ts";
export const AREA_JOB_SNAPSHOT_KEY = "src/models/areaJobSnapshot.ts";
export const APP_CHROME_KEY = "src/views/AppChrome.tsx";
export const BASELINE_FORMATTER_OWNER_GZIP_BYTES = 340_007;
export const MAX_FORMATTER_OWNER_GZIP_BYTES = 346_808;
export const MIN_FORMATTER_OWNER_GZIP_REDUCTION_RATIO = -0.02;
export const OPTIONAL_LOCALE_KEYS = [
  "src/i18n/locales/zh.json",
  "src/i18n/locales/ja.json",
  "src/i18n/locales/es.json",
];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function loadManifest(distRoot) {
  const manifestPath = path.join(distRoot, ".vite", "manifest.json");
  assert(fs.existsSync(manifestPath), "Vite manifest is missing; run the production manifest build first");
  const bytes = fs.readFileSync(manifestPath);
  assert(bytes.length > 0 && bytes.length <= 1024 * 1024, "Vite manifest size is invalid");
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Vite manifest is not valid JSON");
  }
  assert(manifest && typeof manifest === "object" && !Array.isArray(manifest), "Vite manifest must be an object");
  return { bytes, manifest };
}

function collectStaticImports(manifest, key, seen = new Set()) {
  if (seen.has(key)) return seen;
  seen.add(key);
  for (const imported of manifest[key]?.imports ?? []) collectStaticImports(manifest, imported, seen);
  return seen;
}

function collectFeatureImports(manifest, key, seen = new Set(), blocked = new Set()) {
  if (seen.has(key) || blocked.has(key)) return seen;
  seen.add(key);
  for (const imported of manifest[key]?.imports ?? []) collectFeatureImports(manifest, imported, seen, blocked);
  for (const imported of manifest[key]?.dynamicImports ?? []) collectFeatureImports(manifest, imported, seen, blocked);
  return seen;
}

function emittedFile(distRoot, relativePath) {
  assert(typeof relativePath === "string" && relativePath.length > 0, "Manifest emitted file path is required");
  const resolved = path.resolve(distRoot, relativePath);
  assert(resolved.startsWith(`${distRoot}${path.sep}`), `Manifest path escapes dist: ${relativePath}`);
  assert(fs.existsSync(resolved) && fs.statSync(resolved).isFile(), `Manifest output is missing: ${relativePath}`);
  const bytes = fs.readFileSync(resolved);
  return {
    file: relativePath.replaceAll("\\", "/"),
    rawBytes: bytes.length,
    gzipBytes: zlib.gzipSync(bytes).length,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
  };
}

function emittedFiles(distRoot, relativePaths = []) {
  return relativePaths.map((relativePath) => emittedFile(distRoot, relativePath));
}

function emittedGraphFiles(distRoot, manifest, keys) {
  const files = new Map();
  for (const key of [...keys].sort()) {
    const relativePath = manifest[key]?.file;
    assert(typeof relativePath === "string", `Manifest graph output is missing for ${key}`);
    if (!files.has(relativePath)) files.set(relativePath, { key, ...emittedFile(distRoot, relativePath) });
  }
  return [...files.values()];
}

export function createFrontendBundleReport(distRootInput, options = {}) {
  const distRoot = path.resolve(distRootInput);
  const { bytes: manifestBytes, manifest } = loadManifest(distRoot);
  const entries = Object.entries(manifest).filter(([, chunk]) => chunk?.isEntry === true);
  assert(entries.length === 1, "Vite manifest must contain exactly one startup entry");
  const [entryKey, entry] = entries[0];
  const appEntries = Object.entries(manifest).filter(([, chunk]) => chunk?.name === "App" && chunk.isDynamicEntry === true);
  assert(appEntries.length === 1, "构建结果需要包含一个独立 App 动态入口");
  const [appKey, app] = appEntries[0];
  const windowEntries = { main: appKey, start: "src/StartWindow.tsx", progress: "src/views/DownloadProgressOverlay.tsx" };
  const bootstrapStaticGraph = collectStaticImports(manifest, entryKey);
  const windowStartup = Object.fromEntries(Object.entries(windowEntries).map(([name, key]) => {
    assert(manifest[key]?.isDynamicEntry === true && entry.dynamicImports?.includes(key), `${name} 窗口需要由公共入口按需加载`);
    assert(!bootstrapStaticGraph.has(key), `${name} 窗口组件需要保持独立加载`);
    const graph = new Set([...bootstrapStaticGraph, ...collectStaticImports(manifest, key)]);
    for (const otherKey of Object.values(windowEntries)) {
      if (otherKey !== key) assert(!graph.has(otherKey), `${name} 窗口加载了其他窗口组件`);
    }
    const assets = emittedGraphFiles(distRoot, manifest, graph);
    const css = emittedFiles(distRoot, [...new Set([...graph].flatMap(imported => manifest[imported]?.css ?? []))]);
    return [name, { key, assets, rawBytes: assets.reduce((total, asset) => total + asset.rawBytes, 0),
      gzipBytes: assets.reduce((total, asset) => total + asset.gzipBytes, 0), css,
      cssRawBytes: css.reduce((total, asset) => total + asset.rawBytes, 0),
      cssGzipBytes: css.reduce((total, asset) => total + asset.gzipBytes, 0),
      maxRawBytes: MAX_ENTRY_RAW_BYTES, maxGzipBytes: MAX_ENTRY_GZIP_BYTES,
      maxCssGzipBytes: MAX_ENTRY_CSS_GZIP_BYTES }];
  }));
  const diagnosticsDialogKey = "src/components/RuntimeDiagnosticsDialog.tsx";
  assert(manifest[diagnosticsDialogKey]?.isDynamicEntry === true, "完整诊断界面需要独立动态入口");
  assert(entry.dynamicImports?.includes(diagnosticsDialogKey), "诊断按钮需要按需加载完整界面");
  const deferredDownloadKeys = ["src/views/SourceParseCard.tsx", "src/views/DownloadCurrentItem.tsx", "src/views/DownloadResultCard.tsx"];
  for (const key of deferredDownloadKeys) {
    assert(manifest[key]?.isDynamicEntry === true && app.dynamicImports?.includes(key), `${key} 需要在下载结果可用时动态加载`);
  }
  const mapillarySettingsKey = "src/views/MapillarySourceSettings.tsx";
  assert(manifest[mapillarySettingsKey]?.isDynamicEntry === true && app.dynamicImports?.includes(mapillarySettingsKey), "Mapillary 设置需要在选择来源时动态加载");
  for (const [name, startup] of Object.entries(windowStartup)) {
    assert(!startup.assets.some(asset => asset.key === diagnosticsDialogKey || manifest[asset.key]?.name === "RuntimeDiagnosticsPanel"), `${name} 窗口启动时加载了完整诊断界面`);
    assert(!startup.assets.some(asset => deferredDownloadKeys.includes(asset.key)), `${name} 窗口启动时加载了下载结果组件`);
    assert(!startup.assets.some(asset => asset.key === mapillarySettingsKey), `${name} 窗口启动时加载了 Mapillary 设置`);
    assert(startup.rawBytes <= MAX_ENTRY_RAW_BYTES, `${name} 窗口启动依赖超过 ${MAX_ENTRY_RAW_BYTES} raw bytes：${startup.rawBytes}`);
    assert(startup.gzipBytes <= MAX_ENTRY_GZIP_BYTES, `${name} 窗口启动依赖超过 ${MAX_ENTRY_GZIP_BYTES} gzip bytes：${startup.gzipBytes}`);
    assert(startup.cssGzipBytes <= MAX_ENTRY_CSS_GZIP_BYTES, `${name} 窗口启动 CSS 超过 ${MAX_ENTRY_CSS_GZIP_BYTES} gzip bytes：${startup.cssGzipBytes}`);
  }
  const aboutKey = "src/views/AboutView.tsx";
  const activityKey = "src/views/ActivityView.tsx";
  const preferencesKey = "src/views/PreferencesView.tsx";
  const workersKey = "src/views/WorkersView.tsx";
  const viewerKey = "src/views/PanoramaViewer.tsx";
  const viewerRuntimeKey = "src/views/panoramaThree.ts";
  const errorLocalizerKey = ERROR_LOCALIZER_KEY;
  const activityDiagnosticsKey = ACTIVITY_DIAGNOSTICS_KEY;
  const activityDatasetKey = ACTIVITY_DATASET_KEY;
  const activityDatasetViewKey = ACTIVITY_DATASET_VIEW_KEY;
  const workersControllerKey = WORKERS_CONTROLLER_KEY;
  const preferencesControllerKey = PREFERENCES_CONTROLLER_KEY;
  const retryableModuleLoaderKey = RETRYABLE_MODULE_LOADER_KEY;
  const uiFormattersKey = UI_FORMATTERS_KEY;
  const downloadControllerKey = DOWNLOAD_CONTROLLER_KEY;
  const downloadSnapshotKey = DOWNLOAD_SNAPSHOT_KEY;
  const downloadViewKey = DOWNLOAD_VIEW_KEY;
  const previewLoadingKey = PREVIEW_LOADING_KEY;
  const recentTasksKey = RECENT_TASKS_KEY;
  const recentTaskPresentationKey = RECENT_TASK_PRESENTATION_KEY;
  const recentTasksControllerKey = RECENT_TASKS_CONTROLLER_KEY;
  const recentTasksStoreKey = RECENT_TASKS_STORE_KEY;
  const serviceHealthControllerKey = SERVICE_HEALTH_CONTROLLER_KEY;
  const toastControllerKey = TOAST_CONTROLLER_KEY;
  const areaJobSnapshotKey = AREA_JOB_SNAPSHOT_KEY;
  const appChromeKey = APP_CHROME_KEY;
  const about = manifest[aboutKey];
  const activity = manifest[activityKey];
  const preferences = manifest[preferencesKey];
  const workers = manifest[workersKey];
  const viewer = manifest[viewerKey];
  const viewerRuntime = manifest[viewerRuntimeKey];
  const errorLocalizer = manifest[errorLocalizerKey];
  assert(!manifest[activityDiagnosticsKey], "Activity diagnostics must be bundled with ActivityView instead of adding another chunk");
  assert(!manifest[activityDatasetKey], "Activity dataset logic must be bundled with ActivityView instead of adding another chunk");
  assert(!manifest[activityDatasetViewKey], "Activity dataset view must be bundled with ActivityView instead of adding another chunk");
  assert(!manifest[workersControllerKey], "Workers controller logic must be bundled with WorkersView instead of adding another chunk");
  assert(!manifest[preferencesControllerKey], "Preferences controller logic must be bundled with PreferencesView instead of adding another chunk");
  assert(!manifest[retryableModuleLoaderKey], "The retryable module loader must stay bundled with its owners instead of adding another chunk");
  assert(!manifest[uiFormattersKey], "UI formatters must stay bundled with their owners instead of adding another chunk");
  assert(!manifest[downloadControllerKey], "Download controller must be bundled with the startup entry instead of adding another chunk");
  assert(!manifest[downloadSnapshotKey], "Download snapshot policy must be bundled with its owners instead of adding another chunk");
  assert(!manifest[downloadViewKey], "DownloadView must be bundled with the startup entry instead of adding another chunk");
  assert(!manifest[previewLoadingKey], "Preview loading must be bundled with its owners instead of adding another chunk");
  assert(!manifest[recentTasksKey], "Recent-task model must be bundled with the startup entry instead of adding another chunk");
  assert(!manifest[recentTasksControllerKey], "Recent-task controller must be bundled with the startup entry instead of adding another chunk");
  assert(!manifest[recentTasksStoreKey], "Recent-task store must be bundled with the startup entry instead of adding another chunk");
  assert(!manifest[recentTaskPresentationKey], "Recent-task presentation must be bundled with ActivityView instead of adding another chunk");
  assert(!manifest[serviceHealthControllerKey], "Service health controller must be bundled with the startup entry instead of adding another chunk");
  assert(!manifest[toastControllerKey], "Toast controller must be bundled with the startup entry instead of adding another chunk");
  assert(!manifest[areaJobSnapshotKey], "Area job snapshot policy must not add a separate chunk");
  assert(!manifest[appChromeKey], "App chrome must be bundled with the startup entry instead of adding another chunk");
  assert(about?.isDynamicEntry === true, "AboutView must be emitted as a dynamic entry");
  assert(activity?.isDynamicEntry === true, "ActivityView must be emitted as a dynamic entry");
  assert(preferences?.isDynamicEntry === true, "PreferencesView must be emitted as a dynamic entry");
  assert(workers?.isDynamicEntry === true, "WorkersView must be emitted as a dynamic entry");
  assert(viewer?.isDynamicEntry === true, "PanoramaViewer must be emitted as a dynamic entry");
  assert(viewerRuntime?.isDynamicEntry === true, "The panorama Three adapter must be emitted as a dynamic child entry");
  assert(errorLocalizer?.isDynamicEntry === true, "The error localizer must be emitted as a dynamic entry");
  assert(app.dynamicImports?.includes(aboutKey), "App 需要通过动态导入加载 AboutView");
  assert(app.dynamicImports?.includes(activityKey), "App 需要通过动态导入加载 ActivityView");
  assert(app.dynamicImports?.includes(preferencesKey), "App 需要通过动态导入加载 PreferencesView");
  assert(app.dynamicImports?.includes(workersKey), "App 需要通过动态导入加载 WorkersView");
  assert(app.dynamicImports?.includes(viewerKey), "App 需要通过动态导入加载 PanoramaViewer");
  assert(app.dynamicImports?.includes(errorLocalizerKey), "App 需要通过动态导入加载错误翻译模块");
  assert(viewer.dynamicImports?.includes(viewerRuntimeKey), "PanoramaViewer must reach the narrow Three adapter through a dynamic import");
  assert(!entry.dynamicImports?.includes(viewerRuntimeKey), "The startup entry must not bypass PanoramaViewer to preload the Three adapter");
  assert(!entry.dynamicImports?.includes(activityDiagnosticsKey), "The startup entry must not bypass ActivityView to load diagnostics derivation");
  assert(!entry.dynamicImports?.includes(activityDatasetKey), "The startup entry must not bypass ActivityView to load dataset logic");
  assert(!entry.dynamicImports?.includes(activityDatasetViewKey), "The startup entry must not bypass ActivityView to load the dataset view");
  assert(!entry.dynamicImports?.includes(workersControllerKey), "The startup entry must not bypass WorkersView to load controller logic");
  assert(!entry.dynamicImports?.includes(preferencesControllerKey), "The startup entry must not bypass PreferencesView to load controller logic");
  assert(!entry.dynamicImports?.includes(downloadControllerKey), "The startup entry must not defer its default Download controller");
  assert(!entry.dynamicImports?.includes(downloadSnapshotKey), "The startup entry must not defer the Download snapshot policy");
  assert(!entry.dynamicImports?.includes(downloadViewKey), "The startup entry must not defer its default Download view");
  assert(!entry.dynamicImports?.includes(previewLoadingKey), "The startup entry must not defer shared preview loading");
  assert(!entry.dynamicImports?.includes(recentTasksKey), "The startup entry must not defer its recent-task model");
  assert(!entry.dynamicImports?.includes(recentTasksControllerKey), "The startup entry must not defer its recent-task controller");
  assert(!entry.dynamicImports?.includes(recentTasksStoreKey), "The startup entry must not defer its recent-task store");
  assert(!entry.dynamicImports?.includes(recentTaskPresentationKey), "The startup entry must not bypass ActivityView to load recent-task presentation");
  assert(!entry.dynamicImports?.includes(serviceHealthControllerKey), "The startup entry must not defer its service health controller");
  assert(!entry.dynamicImports?.includes(toastControllerKey), "The startup entry must not defer its toast controller");
  assert(!entry.dynamicImports?.includes(appChromeKey), "The startup entry must not defer its persistent chrome");

  const localeChunks = OPTIONAL_LOCALE_KEYS.map((key) => {
    const chunk = manifest[key];
    assert(chunk?.isDynamicEntry === true, `${key} must be emitted as a dynamic entry`);
    assert(entry.dynamicImports?.includes(key), `The startup entry must reach ${key} through a dynamic import`);
    return { key, chunk };
  });

  const entryStaticGraph = collectStaticImports(manifest, appKey);
  assert(!entryStaticGraph.has(aboutKey), "AboutView must not appear in the startup entry's static graph");
  assert(!entryStaticGraph.has(activityKey), "ActivityView must not appear in the startup entry's static graph");
  assert(!(entry.dynamicImports ?? []).includes(areaJobSnapshotKey), "Area job snapshot policy must stay bundled with the startup entry (AppChrome selector)");
  assert(!entryStaticGraph.has(preferencesKey), "PreferencesView must not appear in the startup entry's static graph");
  assert(!entryStaticGraph.has(workersKey), "WorkersView must not appear in the startup entry's static graph");
  assert(!entryStaticGraph.has(viewerKey), "PanoramaViewer must not appear in the startup entry's static graph");
  assert(!entryStaticGraph.has(viewerRuntimeKey), "The panorama Three adapter must not appear in the startup entry's static graph");
  assert(!entryStaticGraph.has(errorLocalizerKey), "The error localizer must not appear in the startup entry's static graph");
  assert(!entryStaticGraph.has(activityDatasetKey), "Activity dataset logic must not appear in the startup entry's static graph");
  assert(!entryStaticGraph.has(workersControllerKey), "Workers controller logic must not appear in the startup entry's static graph");
  assert(!entryStaticGraph.has(preferencesControllerKey), "Preferences controller logic must not appear in the startup entry's static graph");
  for (const { key } of localeChunks) {
    assert(!entryStaticGraph.has(key), `${key} must not appear in the startup entry's static graph`);
  }
  assert(entry.file !== about.file, "AboutView must not share the startup entry file");
  assert(entry.file !== activity.file, "ActivityView must not share the startup entry file");
  assert(entry.file !== preferences.file, "PreferencesView must not share the startup entry file");
  assert(entry.file !== workers.file, "WorkersView must not share the startup entry file");
  assert(entry.file !== viewer.file, "PanoramaViewer must not share the startup entry file");
  assert(entry.file !== errorLocalizer.file, "The error localizer must not share the startup entry file");
  for (const { key, chunk } of localeChunks) {
    assert(entry.file !== chunk.file, `${key} must not share the startup entry file`);
  }

  const entryAsset = emittedFile(distRoot, entry.file);
  const entryFontPaths = (entry.assets ?? []).filter((asset) => asset.endsWith(".woff2"));
  for (const removedSubset of ["cyrillic-ext", "cyrillic-wght", "vietnamese"]) {
    assert(
      entryFontPaths.every((asset) => !asset.includes(`geist-${removedSubset}`)),
      `Startup font assets must not include the removed ${removedSubset} subset`,
    );
  }
  assert(entryFontPaths.length === ENTRY_FONT_MARKERS.length, "Startup must emit exactly two reviewed Geist font assets");
  for (const marker of ENTRY_FONT_MARKERS) {
    assert(entryFontPaths.filter((asset) => asset.includes(marker)).length === 1, `Startup font assets must include exactly one ${marker} file`);
  }
  const entryFontAssets = emittedFiles(distRoot, entryFontPaths);
  assert(entryFontAssets.every((asset) => asset.rawBytes > 0), "Startup font assets must be non-empty");
  const entryFontRawBytes = entryFontAssets.reduce((total, asset) => total + asset.rawBytes, 0);
  const entryFontGzipBytes = entryFontAssets.reduce((total, asset) => total + asset.gzipBytes, 0);
  assert(entryFontRawBytes <= MAX_ENTRY_FONT_RAW_BYTES, `Startup fonts exceed ${MAX_ENTRY_FONT_RAW_BYTES} raw bytes`);
  const aboutAsset = emittedFile(distRoot, about.file);
  const activityAsset = emittedFile(distRoot, activity.file);
  const preferencesAsset = emittedFile(distRoot, preferences.file);
  const workersAsset = emittedFile(distRoot, workers.file);
  const errorLocalizerAsset = emittedFile(distRoot, errorLocalizer.file);
  const viewerFeatureGraph = collectFeatureImports(manifest, viewerKey, new Set(), entryStaticGraph);
  const viewerIncrementalGraph = new Set(
    [...viewerFeatureGraph].filter((key) => !entryStaticGraph.has(key)),
  );
  assert(viewerIncrementalGraph.has(viewerKey), "PanoramaViewer must remain in its incremental feature graph");
  assert(viewerIncrementalGraph.has(viewerRuntimeKey), "The narrow Three adapter must remain in the complete viewer graph");
  const viewerAssets = emittedGraphFiles(distRoot, manifest, viewerIncrementalGraph);
  const viewerAsset = emittedFile(distRoot, viewer.file);
  const viewerRawBytes = viewerAssets.reduce((total, asset) => total + asset.rawBytes, 0);
  const viewerGzipBytes = viewerAssets.reduce((total, asset) => total + asset.gzipBytes, 0);
  const viewerGraphSha256 = crypto.createHash("sha256")
    .update(JSON.stringify(viewerAssets.map(({ file, sha256 }) => ({ file, sha256 }))))
    .digest("hex");
  const localeAssets = localeChunks.map(({ key, chunk }) => ({ key, ...emittedFile(distRoot, chunk.file) }));
  const entryCss = emittedFiles(distRoot, entry.css);
  const aboutCss = emittedFiles(distRoot, about.css);
  const activityCss = emittedFiles(distRoot, activity.css);
  const preferencesCss = emittedFiles(distRoot, preferences.css);
  const workersCss = emittedFiles(distRoot, workers.css);
  const viewerCss = emittedFiles(distRoot, viewer.css);
  const entryCssRawBytes = windowStartup.main.cssRawBytes;
  const entryCssGzipBytes = windowStartup.main.cssGzipBytes;
  const entryGzipReductionBytes = BASELINE_ENTRY_GZIP_BYTES - windowStartup.main.gzipBytes;
  const entryGzipReductionRatio = entryGzipReductionBytes / BASELINE_ENTRY_GZIP_BYTES;
  const entryRawReductionBytes = BASELINE_ENTRY_RAW_BYTES - windowStartup.main.rawBytes;
  const entryRawReductionRatio = entryRawReductionBytes / BASELINE_ENTRY_RAW_BYTES;
  const entryCssGzipReductionBytes = BASELINE_ENTRY_CSS_GZIP_BYTES - entryCssGzipBytes;
  const entryCssGzipReductionRatio = entryCssGzipReductionBytes / BASELINE_ENTRY_CSS_GZIP_BYTES;
  const viewerGzipReductionBytes = BASELINE_VIEWER_GZIP_BYTES - viewerGzipBytes;
  const viewerGzipReductionRatio = viewerGzipReductionBytes / BASELINE_VIEWER_GZIP_BYTES;
  const largestLocale = localeAssets.reduce((largest, locale) => (
    locale.gzipBytes > largest.gzipBytes ? locale : largest
  ));
  for (const [name, startup] of Object.entries(windowStartup)) {
    startup.localizedGzipBytes = startup.gzipBytes + largestLocale.gzipBytes;
    startup.maxLocalizedGzipBytes = MAX_LOCALIZED_STARTUP_GZIP_BYTES;
    assert(startup.localizedGzipBytes <= MAX_LOCALIZED_STARTUP_GZIP_BYTES, `${name} 窗口本地化启动依赖超过 ${MAX_LOCALIZED_STARTUP_GZIP_BYTES} gzip bytes：${startup.localizedGzipBytes}`);
  }
  const localizedStartupGzipBytes = windowStartup.main.localizedGzipBytes;
  const localizedStartupGzipReductionBytes = BASELINE_LOCALIZED_STARTUP_GZIP_BYTES - localizedStartupGzipBytes;
  const localizedStartupGzipReductionRatio = localizedStartupGzipReductionBytes / BASELINE_LOCALIZED_STARTUP_GZIP_BYTES;
  const formatterOwnerGzipBytes = windowStartup.main.gzipBytes
    + activityAsset.gzipBytes
    + preferencesAsset.gzipBytes
    + workersAsset.gzipBytes
    + viewerGzipBytes;
  const formatterOwnerGzipReductionBytes = BASELINE_FORMATTER_OWNER_GZIP_BYTES - formatterOwnerGzipBytes;
  const formatterOwnerGzipReductionRatio = formatterOwnerGzipReductionBytes / BASELINE_FORMATTER_OWNER_GZIP_BYTES;

  assert(entryAsset.rawBytes <= MAX_ENTRY_RAW_BYTES, `Startup entry exceeds ${MAX_ENTRY_RAW_BYTES} raw bytes`);
  assert(
    entryRawReductionRatio >= MIN_ENTRY_RAW_REDUCTION_RATIO,
    `Startup entry raw reduction is below ${MIN_ENTRY_RAW_REDUCTION_RATIO * 100}%`,
  );
  assert(entryAsset.gzipBytes <= MAX_ENTRY_GZIP_BYTES, `Startup entry exceeds ${MAX_ENTRY_GZIP_BYTES} gzip bytes`);
  assert(
    entryGzipReductionRatio >= MIN_ENTRY_GZIP_REDUCTION_RATIO,
    `Startup entry gzip reduction is below ${MIN_ENTRY_GZIP_REDUCTION_RATIO * 100}%`,
  );
  assert(entryCss.length > 0, "The startup entry must retain its base stylesheet");
  assert(entryCssGzipBytes <= MAX_ENTRY_CSS_GZIP_BYTES, `Startup CSS exceeds ${MAX_ENTRY_CSS_GZIP_BYTES} gzip bytes`);
  assert(
    entryCssGzipReductionRatio >= MIN_ENTRY_CSS_GZIP_REDUCTION_RATIO,
    `Startup CSS gzip reduction is below ${MIN_ENTRY_CSS_GZIP_REDUCTION_RATIO * 100}%`,
  );
  assert(aboutAsset.rawBytes > 0 && aboutAsset.gzipBytes > 0, "AboutView dynamic output must not be empty");
  assert(aboutAsset.gzipBytes <= MAX_ABOUT_GZIP_BYTES, `AboutView exceeds ${MAX_ABOUT_GZIP_BYTES} gzip bytes`);
  assert(aboutCss.length > 0, "AboutView must own its feature CSS boundary");
  assert(activityAsset.rawBytes > 0 && activityAsset.gzipBytes > 0, "ActivityView dynamic output must not be empty");
  assert(activityAsset.gzipBytes <= MAX_ACTIVITY_GZIP_BYTES, `ActivityView exceeds ${MAX_ACTIVITY_GZIP_BYTES} gzip bytes`);
  assert(activityCss.length > 0, "ActivityView must own its feature CSS boundary");
  assert(preferencesAsset.rawBytes > 0 && preferencesAsset.gzipBytes > 0, "PreferencesView dynamic output must not be empty");
  assert(preferencesAsset.gzipBytes <= MAX_PREFERENCES_GZIP_BYTES, `PreferencesView exceeds ${MAX_PREFERENCES_GZIP_BYTES} gzip bytes`);
  assert(preferencesCss.length > 0, "PreferencesView must own its feature CSS boundary");
  assert(workersAsset.rawBytes > 0 && workersAsset.gzipBytes > 0, "WorkersView dynamic output must not be empty");
  assert(workersAsset.gzipBytes <= MAX_WORKERS_GZIP_BYTES, `WorkersView exceeds ${MAX_WORKERS_GZIP_BYTES} gzip bytes`);
  assert(workersCss.length > 0, "WorkersView must own its feature CSS boundary");
  assert(errorLocalizerAsset.rawBytes > 0 && errorLocalizerAsset.gzipBytes > 0, "The error-localizer dynamic output must not be empty");
  assert(
    viewerCss.length > 0 && viewerCss.every((asset) => asset.rawBytes > 0 && asset.gzipBytes > 0),
    "PanoramaViewer must own a non-empty feature CSS boundary",
  );
  const entryCssFiles = new Set(entryCss.map((asset) => asset.file));
  assert(
    viewerCss.every((asset) => !entryCssFiles.has(asset.file)),
    "PanoramaViewer feature CSS must not share the startup stylesheet",
  );
  assert(
    localizedStartupGzipBytes <= MAX_LOCALIZED_STARTUP_GZIP_BYTES,
    `Localized startup exceeds ${MAX_LOCALIZED_STARTUP_GZIP_BYTES} gzip bytes`,
  );
  assert(
    localizedStartupGzipReductionRatio >= MIN_LOCALIZED_STARTUP_GZIP_REDUCTION_RATIO,
    `Localized startup gzip reduction is below ${MIN_LOCALIZED_STARTUP_GZIP_REDUCTION_RATIO * 100}%`,
  );
  assert(viewerGzipBytes <= MAX_VIEWER_GZIP_BYTES, `Panorama viewer exceeds ${MAX_VIEWER_GZIP_BYTES} gzip bytes`);
  assert(
    viewerGzipReductionRatio >= MIN_VIEWER_GZIP_REDUCTION_RATIO,
    `Panorama viewer gzip reduction is below ${MIN_VIEWER_GZIP_REDUCTION_RATIO * 100}%`,
  );
  assert(
    formatterOwnerGzipBytes <= MAX_FORMATTER_OWNER_GZIP_BYTES,
    `Formatter-owner graph exceeds ${MAX_FORMATTER_OWNER_GZIP_BYTES} gzip bytes`,
  );
  assert(
    formatterOwnerGzipReductionRatio >= MIN_FORMATTER_OWNER_GZIP_REDUCTION_RATIO,
    `Formatter-owner graph gzip reduction is below ${MIN_FORMATTER_OWNER_GZIP_REDUCTION_RATIO * 100}%`,
  );

  const createdAtMillis = options.createdAtMillis ?? Date.now();
  assert(Number.isInteger(createdAtMillis) && createdAtMillis >= 0, "Bundle report timestamp must be a non-negative integer");
  return {
    schemaVersion: 48,
    reportType: "frontend-bundle-boundaries",
    contractVersion: "p58-frontend-bundle-v52",
    createdAtMillis,
    manifestSha256: crypto.createHash("sha256").update(manifestBytes).digest("hex"),
    windowStartup,
    entry: {
      key: entryKey,
      ...entryAsset,
      css: entryCss,
    },
    startup: {
      ...windowStartup.main,
      baselineGzipBytes: BASELINE_ENTRY_GZIP_BYTES,
      maxGzipBytes: MAX_ENTRY_GZIP_BYTES,
      gzipReductionBytes: entryGzipReductionBytes,
      gzipReductionRatio: Number(entryGzipReductionRatio.toFixed(6)),
      baselineRawBytes: BASELINE_ENTRY_RAW_BYTES,
      maxRawBytes: MAX_ENTRY_RAW_BYTES,
      rawReductionBytes: entryRawReductionBytes,
      rawReductionRatio: Number(entryRawReductionRatio.toFixed(6)),
    },
    initialCss: {
      assets: windowStartup.main.css,
      rawBytes: entryCssRawBytes,
      gzipBytes: entryCssGzipBytes,
      baselineGzipBytes: BASELINE_ENTRY_CSS_GZIP_BYTES,
      maxGzipBytes: MAX_ENTRY_CSS_GZIP_BYTES,
      gzipReductionBytes: entryCssGzipReductionBytes,
      gzipReductionRatio: Number(entryCssGzipReductionRatio.toFixed(6)),
    },
    entryFonts: {
      assets: entryFontAssets,
      rawBytes: entryFontRawBytes,
      gzipBytes: entryFontGzipBytes,
      maxRawBytes: MAX_ENTRY_FONT_RAW_BYTES,
      subsets: ["latin-ext", "latin"],
    },
    about: {
      key: aboutKey,
      ...aboutAsset,
      css: aboutCss,
      baselineGzipBytes: BASELINE_ABOUT_GZIP_BYTES,
      maxGzipBytes: MAX_ABOUT_GZIP_BYTES,
      gzipChangeBytes: aboutAsset.gzipBytes - BASELINE_ABOUT_GZIP_BYTES,
    },
    activity: {
      key: activityKey,
      ...activityAsset,
      css: activityCss,
      baselineGzipBytes: BASELINE_ACTIVITY_GZIP_BYTES,
      maxGzipBytes: MAX_ACTIVITY_GZIP_BYTES,
      gzipChangeBytes: activityAsset.gzipBytes - BASELINE_ACTIVITY_GZIP_BYTES,
    },
    activityDiagnostics: {
      key: activityDiagnosticsKey,
      ownerKey: activityKey,
      bundledWithOwner: true,
      extraChunk: false,
    },
    activityDataset: {
      key: activityDatasetKey,
      ownerKey: activityKey,
      bundledWithOwner: true,
      extraChunk: false,
    },
    activityDatasetRenderBoundary: {
      key: activityDatasetViewKey,
      ownerKey: activityKey,
      props: 9,
      stateHooks: 0,
      effects: 1,
      refs: 1,
      storeSubscriptions: 0,
      identityCases: 10,
      relevantInvalidations: 9,
      unrelatedAreaInvalidations: 0,
      pageSize: 50,
      rowActionButtons: 4,
      priorDatasetRendersPerAreaEvent: 1,
      datasetRendersPerAreaEvent: 0,
      maxAvoidedDatasetRendersPerMinute: 60,
      maxAvoidedDatasetRowRendersPerMinute: 3_000,
      maxAvoidedDatasetRowButtonRendersPerMinute: 12_000,
      defaultShallowMemo: true,
      staticActivityOwner: true,
      bundledWithOwner: true,
      extraChunk: false,
    },
    activityOperations: {
      ownerKey: activityKey,
      retainedStateFields: 4,
      commandNames: ["verify_output", "open_path", "export_diagnostics_bundle", "open_diagnostics_folder"],
      extraChunk: false,
    },
    areaJobSnapshot: {
      key: areaJobSnapshotKey,
      ownerKey: appKey,
      revisionField: "revision",
      bundledWithOwner: true,
      extraChunk: false,
    },
    appChromeRenderBoundary: {
      key: appChromeKey,
      ownerKey: appKey,
      memoizedSurfaces: 2,
      sidebarProps: 9,
      topbarProps: 7,
      navigationDestinations: 6,
      navigationSurfaces: 2,
      navigationButtons: 12,
      stableNavigationCallbacks: 1,
      latestDependencyFields: 2,
      latestDependencyVersions: 2,
      appStateHooks: 15,
      appEffects: 3,
      appRefs: 5,
      appCallbackHooks: 4,
      pollIntervalMs: 1_000,
      maxPollingUpdatesPerMinute: 60,
      countOnlyChromeInvalidations: 0,
      sidebarIdentityCases: 10,
      topbarIdentityCases: 8,
      sidebarRelevantInvalidations: 9,
      topbarRelevantInvalidations: 7,
      topbarRootSubscriptions: 0,
      topbarStatusSubscriptions: 2,
      defaultShallowMemo: true,
      stablePreloadMap: true,
      authoritativeViewTransition: true,
      bundledWithOwner: true,
      extraChunk: false,
    },
    preferences: {
      key: preferencesKey,
      ...preferencesAsset,
      css: preferencesCss,
      baselineGzipBytes: BASELINE_PREFERENCES_GZIP_BYTES,
      maxGzipBytes: MAX_PREFERENCES_GZIP_BYTES,
      gzipChangeBytes: preferencesAsset.gzipBytes - BASELINE_PREFERENCES_GZIP_BYTES,
    },
    preferencesController: {
      key: preferencesControllerKey,
      ownerKey: preferencesKey,
      retainedStateFields: 2,
      bundledWithOwner: true,
      extraChunk: false,
    },
    serviceHealth: {
      key: serviceHealthControllerKey,
      ownerKey: appKey,
      retainedStateFields: 4,
      effects: 0,
      refs: 1,
      options: 4,
      resultFields: 2,
      invokeSites: 1,
      dialogSites: 0,
      automaticStartupChecks: 0,
      demandViewKinds: 5,
      inFlightCoalesced: true,
      bundledWithOwner: true,
      extraChunk: false,
    },
    recentTasks: {
      modelKey: recentTasksKey,
      controllerKey: recentTasksControllerKey,
      storeKey: recentTasksStoreKey,
      presentationKey: recentTaskPresentationKey,
      controllerOwnerKey: appKey,
      storeOwnerKey: appKey,
      presentationOwnerKey: activityKey,
      schemaVersion: 2,
      maximumRecords: 50,
      retainedStateFields: 2,
      storeSnapshotFields: 2,
      storeMethods: 8,
      selectorGetters: 3,
      selectorPublicationCases: 6,
      selectorIdentityAssertions: 24,
      stableStoreMethodAssertions: 8,
      selectorEmptyStateCases: 4,
      stateHooks: 0,
      effects: 1,
      callbackHooks: 1,
      refs: 1,
      options: 2,
      resultFields: 2,
      activitySubscriptions: 3,
      activityDownloadSubscriptions: 8,
      activityRootSubscriptions: 0,
      hiddenSubscriptions: 0,
      invokeSites: 0,
      dialogSites: 0,
      localizedStoredFields: 0,
      unchangedPollUpdates: 0,
      imageProjectionEffects: 0,
      areaProjectionEffects: 0,
      snapshotPublicationSites: 3,
      launchProfilePublicationSites: 1,
      priorMeaningfulSnapshotCommits: 1,
      meaningfulSnapshotCommits: 0,
      unchangedSnapshotCommits: 0,
      priorAreaEventCommits: 1,
      areaEventCommits: 0,
      hiddenAreaReactCommits: 0,
      visibleAreaStorePublications: 1,
      steadyAreaSelectorRenders: 2,
      steadyAreaCountRenders: 0,
      maxAvoidedActivityRootRendersPerMinute: 60,
      stableSurfaceGroupsAvoidedPerAreaEvent: 6,
      maxAvoidedStableActivitySurfaceRendersPerMinute: 360,
      listenerCleanupCases: 3,
      maxAvoidedAppCommitsPerMinute: 60,
      stableImagePublisher: true,
      mergedAreaPublication: true,
      profileRetention: true,
      legacyCompatible: true,
      controllerBundledWithOwner: true,
      storeBundledWithOwner: true,
      modelBundledWithOwner: true,
      presentationBundledWithOwner: true,
      extraChunk: false,
    },
    startupSideEffects: {
      persistedValueKinds: 6,
      persistenceEffects: 2,
      canonicalStartupStorageWrites: 0,
      removedNativeLicenseCommands: 3,
      reviewedControllerEffects: 6,
      urgencyLevels: 3,
      immediateDomains: 6,
      quietDelayMs: 2_000,
      maxDelayMs: 15_000,
      priorContinuousWritesPerMinute: 60,
      continuousWritesPerMinute: 4,
      priorContinuousSerializationsPerMinute: 420,
      continuousSerializationsPerMinute: 4,
      writeReductionRatio: Number((1 - 4 / 60).toFixed(6)),
      serializationReductionRatio: Number((1 - 4 / 420).toFixed(6)),
      lifecycleFlushEvents: 2,
      stableDomainSerializationsPerTaskUpdate: 0,
      stableDomainsInspectedPerTaskUpdate: 0,
      directRecentTaskPersistence: true,
    },
    downloadController: {
      key: downloadControllerKey,
      ownerKey: appKey,
      retainedStateFields: 5,
      sharedBusyFields: 1,
      effects: 2,
      memoHooks: 1,
      readinessMemoized: true,
      invokeSites: 8,
      dialogSites: 2,
      pollingIntervalMs: 1_000,
      preflightDelayMs: 450,
      snapshotFields: 27,
      snapshotRequiredFields: 17,
      snapshotNullishFields: 8,
      stageProgressFields: 6,
      snapshotRetentionCases: 49,
      unchangedPollSnapshotUpdates: 0,
      snapshotPublicationSites: 3,
      directSnapshotWriteSites: 0,
      runtimeStoreUpdateSites: 1,
      refs: 1,
      options: 11,
      exhaustiveSnapshotComparison: true,
      storeBackedPublication: true,
      generatedNavigationDestinations: 6,
      generatedNavigationSurfaces: 2,
      bundledWithOwner: true,
      extraChunk: false,
    },
    downloadRuntime: {
      snapshotKey: downloadSnapshotKey,
      previewLoadingKey,
      ownerKey: appKey,
      snapshotFields: 27,
      stageProgressFields: 6,
      runtimeStoreMethods: 8,
      runtimeStorePublicationCases: 4,
      runtimeStoreNotifications: 3,
      selectorIdentityAssertions: 10,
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
      activitySelectorSubscriptions: 8,
      activityRootStateHooks: 0,
      activityTaskStateHooks: 2,
      previewHookCallSites: 3,
      maxActivePreviewReaders: 2,
      previewIntervalMs: 5_000,
      maxPreviewCommandsPerMinute: 24,
      priorAppCommitsPerPoll: 1,
      appCommitsPerPoll: 0,
      priorDownloadRootRendersPerPoll: 1,
      downloadRootRendersPerPoll: 0,
      downloadRuntimeRendersPerPoll: 1,
      priorActivityRootRendersPerPoll: 1,
      activityRootRendersPerPoll: 0,
      stableActivitySurfaces: 6,
      pollIntervalMs: 1_000,
      maxPollEventsPerMinute: 60,
      maxAvoidedAppCommitsPerMinute: 60,
      maxAvoidedDownloadRootRendersPerMinute: 60,
      maxAvoidedActivityRootRendersPerMinute: 60,
      maxAvoidedStableActivitySurfaceRendersPerMinute: 360,
      hiddenCounterPollReactRenders: 0,
      frameworkNeutralStore: true,
      appScopedStore: true,
      snapshotBundledWithOwner: true,
      previewLoadingBundledWithOwner: true,
      extraChunk: false,
    },
    downloadView: {
      key: downloadViewKey,
      ownerKey: appKey,
      adapterProperties: 8,
      controllerFields: 13,
      visibleControllerFields: 8,
      stableCommandProxies: 5,
      adapterIdentityCases: 9,
      controllerRelevantInvalidations: 8,
      identityCases: 9,
      relevantPropInvalidations: 8,
      latestCommandVersions: 2,
      snapshotSequenceAppCommits: 0,
      snapshotInvalidations: 0,
      runtimeCardInvalidations: 1,
      recentTaskInvalidations: 0,
      pollingIntervalMs: 1_000,
      maxAvoidedRendersPerMinute: 60,
      maxAvoidedAppCommitsPerMinute: 60,
      retainedStateFields: 0,
      effects: 0,
      refs: 1,
      memoHooks: 2,
      storeSubscriptions: 1,
      invokeSites: 0,
      dialogSites: 0,
      readinessMemoized: true,
      defaultShallowMemo: true,
      bundledWithOwner: true,
      extraChunk: false,
    },
    downloadSetupRenderBoundaries: {
      ownerKey: appKey,
      featureKey: downloadViewKey,
      memoizedSurfaces: 2,
      totalDownloadMemoizedSurfaces: 4,
      coreProps: 5,
      launchProps: 14,
      coreSteps: 3,
      launchButtons: 7,
      launchInputs: 2,
      coreIdentityCases: 6,
      launchIdentityCases: 15,
      coreRelevantInvalidations: 5,
      launchRelevantInvalidations: 14,
      runtimeProps: 10,
      snapshotDownloadViewInvalidations: 0,
      snapshotRuntimeCardInvalidations: 1,
      snapshotCoreInvalidations: 0,
      snapshotLaunchInvalidations: 0,
      avoidedSurfaceRendersPerSnapshot: 2,
      pollingIntervalMs: 1_000,
      maxSnapshotUpdatesPerMinute: 60,
      maxAvoidedSurfaceRendersPerMinute: 120,
      viewStateHooks: 0,
      viewEffects: 0,
      viewRefs: 1,
      viewMemoHooks: 2,
      defaultShallowMemo: true,
      statusOwnershipRetained: true,
      bundledWithOwner: true,
      extraChunk: false,
    },
    toastController: {
      key: toastControllerKey,
      ownerKey: appKey,
      retainedStateFields: 1,
      effects: 1,
      refs: 1,
      options: 1,
      resultFields: 4,
      invokeSites: 0,
      dialogSites: 0,
      dismissAfterMs: 10_000,
      latestRequestGuard: true,
      errorLocalizerOwner: true,
      bundledWithOwner: true,
      extraChunk: false,
    },
    retryableModuleLoader: {
      moduleInstances: 11,
      appInstances: 6,
      toastControllerInstances: 1,
      viewerInstances: 1,
      localeInstances: 3,
      implementations: 1,
      mutablePromiseSlotsPerInstance: 1,
      legacyPromiseCaches: 0,
      extraChunk: false,
    },
    uiFormatters: {
      key: uiFormattersKey,
      consumerModules: 9,
      importedBindings: 21,
      priorDefinitions: 20,
      currentDefinitions: 6,
      duplicateDefinitionsRemoved: 14,
      extraChunk: false,
      ownerGzipBytes: formatterOwnerGzipBytes,
      baselineOwnerGzipBytes: BASELINE_FORMATTER_OWNER_GZIP_BYTES,
      maxOwnerGzipBytes: MAX_FORMATTER_OWNER_GZIP_BYTES,
      gzipReductionBytes: formatterOwnerGzipReductionBytes,
      gzipReductionRatio: Number(formatterOwnerGzipReductionRatio.toFixed(6)),
    },
    workers: {
      key: workersKey,
      ...workersAsset,
      css: workersCss,
      baselineGzipBytes: BASELINE_WORKERS_GZIP_BYTES,
      maxGzipBytes: MAX_WORKERS_GZIP_BYTES,
      gzipChangeBytes: workersAsset.gzipBytes - BASELINE_WORKERS_GZIP_BYTES,
      retainedSessionFields: 10,
      setupStateFields: 7,
      runtimeSnapshotFields: 3,
      runtimeStoreMethods: 4,
      stableRuntimeStoreMethodAssertions: 4,
      runtimeStorePublicationCases: 4,
      runtimeStoreSelectorIdentityAssertions: 8,
      runtimeStoreListenerNotifications: 3,
      rootStoreSubscriptions: 0,
      selectorSubscriptions: 2,
      setupBusySubscriptions: 1,
      runtimeSnapshotSubscriptions: 1,
      pollAppCommits: 0,
      pollRootRenders: 0,
      pollSetupRenders: 0,
      pollRuntimeRenders: 1,
      pollIntervalMs: 2_000,
      maxPollEventsPerMinute: 30,
      maxAvoidedAppCommitsPerMinute: 30,
      maxAvoidedRootRendersPerMinute: 30,
      maxAvoidedSetupRendersPerMinute: 30,
      stableSetupSurfaceGroups: 4,
      maxAvoidedStableSetupSurfaceRendersPerMinute: 120,
    },
    workersController: {
      key: workersControllerKey,
      ownerKey: workersKey,
      bundledWithOwner: true,
      extraChunk: false,
    },
    errorLocalizer: { key: errorLocalizerKey, ...errorLocalizerAsset },
    locales: localeAssets,
    localizedStartup: {
      entryGzipBytes: windowStartup.main.gzipBytes,
      largestLocaleKey: largestLocale.key,
      largestLocaleGzipBytes: largestLocale.gzipBytes,
      gzipBytes: localizedStartupGzipBytes,
      baselineGzipBytes: BASELINE_LOCALIZED_STARTUP_GZIP_BYTES,
      maxGzipBytes: MAX_LOCALIZED_STARTUP_GZIP_BYTES,
      gzipReductionBytes: localizedStartupGzipReductionBytes,
      gzipReductionRatio: Number(localizedStartupGzipReductionRatio.toFixed(6)),
    },
    viewer: {
      key: viewerKey,
      runtimeKey: viewerRuntimeKey,
      file: viewerAsset.file,
      entryRawBytes: viewerAsset.rawBytes,
      entryGzipBytes: viewerAsset.gzipBytes,
      rawBytes: viewerRawBytes,
      gzipBytes: viewerGzipBytes,
      graphSha256: viewerGraphSha256,
      assets: viewerAssets,
      css: viewerCss,
      baselineGzipBytes: BASELINE_VIEWER_GZIP_BYTES,
      maxGzipBytes: MAX_VIEWER_GZIP_BYTES,
      gzipReductionBytes: viewerGzipReductionBytes,
      gzipReductionRatio: Number(viewerGzipReductionRatio.toFixed(6)),
    },
    boundaries: {
      aboutDynamic: true,
      aboutStatic: false,
      activityDynamic: true,
      activityStatic: false,
      activityDiagnosticsBundledWithActivity: true,
      activityDatasetBundledWithActivity: true,
      activityDatasetRenderMemoized: true,
      activityDatasetRenderBundledWithActivity: true,
      activityOperationsOwnedByActivity: true,
      previewReadsConsumerGated: true,
      previewRefreshThrottled: true,
      inactiveViewAdaptersGated: true,
      serviceHealthDemandGated: true,
      serviceHealthControllerBundledWithApp: true,
      canonicalRecentTasks: true,
      recentTasksControllerBundledWithApp: true,
      recentTasksStoreBundledWithApp: true,
      activityTaskSelectorIslands: true,
      recentTasksModelBundledWithApp: true,
      recentTaskPresentationBundledWithActivity: true,
      batchedRecentTaskPublication: true,
      directAreaTaskPublication: true,
      activityScopedRecentTaskSubscription: true,
      stableDownloadSnapshotPublisher: true,
      changeAwareAppPersistence: true,
      boundedRecentTaskPersistence: true,
      directRecentTaskPersistence: true,
      lifecyclePersistenceFlush: true,
      startupSideEffectsBudgeted: true,
      retryableModuleLoaderBundledWithOwners: true,
      uiFormattersBundledWithOwners: true,
      downloadControllerBundledWithApp: true,
      stableDownloadSnapshots: true,
      downloadRuntimeStoreBundledWithApp: true,
      previewLoadingBundledWithOwners: true,
      downloadRuntimeSelectorBoundary: true,
      consumerOwnedPreviewResults: true,
      stableDownloadViewAdapter: true,
      downloadViewRenderMemoized: true,
      downloadViewLatestCommands: true,
      downloadSetupRenderMemoized: true,
      downloadSetupSnapshotIsolated: true,
      downloadSetupBundledWithApp: true,
      stableAreaJobSnapshots: true,
      areaJobRevisioned: true,
      areaElapsedHeartbeatRemoved: true,
      areaJobSnapshotBundledWithEntry: true,
      appChromeRenderMemoized: true,
      stableNavigationCommand: true,
      appChromeBundledWithEntry: true,
      downloadViewBundledWithApp: true,
      toastControllerBundledWithApp: true,
      workersControllerBundledWithWorkers: true,
      workersRuntimeStoreBundledWithWorkers: true,
      workersRuntimeSelectorBoundary: true,
      preferencesDynamic: true,
      preferencesStatic: false,
      preferencesControllerBundledWithPreferences: true,
      workersDynamic: true,
      workersStatic: false,
      viewerDynamic: true,
      viewerStatic: false,
      viewerRuntimeDynamic: true,
      viewerRuntimeStatic: false,
      errorLocalizerDynamic: true,
      errorLocalizerStatic: false,
      optionalLocalesDynamic: true,
      optionalLocalesStatic: false,
    },
    passed: true,
  };
}

export function writeFrontendBundleReport(report, reportRootInput) {
  const reportRoot = path.resolve(reportRootInput);
  fs.mkdirSync(reportRoot, { recursive: true });
  const reportName = `frontend-bundle-report-${new Date(report.createdAtMillis).toISOString().replaceAll(":", "-")}.json`;
  const reportPath = path.join(reportRoot, reportName);
  const temporaryPath = `${reportPath}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  fs.renameSync(temporaryPath, reportPath);
  return reportPath;
}
