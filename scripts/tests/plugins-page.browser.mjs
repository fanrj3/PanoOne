// The real Plugins page against a real service (design §16.2, §7.4). The page's
// kernel_request goes through a fixture route that adds the CLI token, which is
// the shell's job, to an in-process service with fake-source installed. Checks
// plugin states, contributions, disable and enable, the user's profile overlay
// and its warning, remembered approvals and their withdrawal, and the trusted
// module directories (F-034), at desktop and phone widths in both themes.
//
// Needs the built frontend (`npm run build`) for the app's stylesheet, and an
// installed Chrome or Edge (or PANOON_BROWSER_PATH).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

import { createKernelService } from "../../service-runtime/kernel-api/kernel-api.js";
import { listenOnFetchablePort } from "../../service-runtime/listen-support.mjs";
import { PluginInstaller } from "../../service-runtime/plugins/plugin-installer.js";
import { writePanoplugin } from "../../service-runtime/plugins/panoplugin.js";
import { sha256 } from "../../service-runtime/plugins/plugin-package.js";
import { installedEntryId, PluginService, userProfilePath } from "../../service-runtime/plugins/plugin-service.js";
import { createServer } from "../../service-runtime/server.js";
import { buildPackage } from "../fixtures/plugins/install-fixtures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const output = path.join(root, ".integration/plugins-page");
mkdirSync(output, { recursive: true });
const FAKE = "test.fake-source";

// --- The service, with fake-source installed -------------------------------------------------
const work = mkdtempSync(path.join(tmpdir(), "panoone-plugins-page-"));
const kernel = createKernelService({ configDir: path.join(work, "config") });
const pluginsDir = path.join(work, "plugins");
// Keep the actual installer and approval flow; only GitHub's release API and assets are local.
const optionalId = "panoone.gsv-depth";
const depthDir = path.join(root, "plugins", optionalId);
const depthManifest = readFileSync(path.join(depthDir, "plugin.json"));
const depthVersion = JSON.parse(depthManifest).version;
const asset = `${optionalId}-${depthVersion}-any.panoplugin`;
await writePanoplugin(depthDir, path.join(work, asset));
const payload = readFileSync(path.join(work, asset));
let simulatedDisconnects = 0;
const installer = new PluginInstaller({
  dir: pluginsDir,
  async fetch(url) {
    const release = `https://api.github.com/repos/the-bluespace/${optionalId}/releases/`;
    if (url === release + "latest" || url === release + "tags/v" + depthVersion) {
      return Response.json({
        tag_name: `v${depthVersion}`,
        assets: [asset, asset + ".sha256"].map(name => ({ name, browser_download_url: "https://fixture.invalid/" + name })),
      });
    }
    if (url === "https://fixture.invalid/" + asset) {
      if (simulatedDisconnects > 0) {
        simulatedDisconnects--;
        throw new TypeError("fetch failed");
      }
      return new Response(payload);
    }
    if (url === "https://fixture.invalid/" + asset + ".sha256") return new Response(sha256(payload));
    throw new Error("Unexpected market download: " + url);
  },
});
const plugins = new PluginService({
  installer,
  stateDir: pluginsDir,
  configDir: kernel.configDir,
  bundledDir: path.join(root, "plugins"),
  runtimes: { node: process.execPath },
  timing: { idleMs: 60_000, initializeTimeoutMs: 15_000, shutdownTimeoutMs: 2_000 },
});
const service = createServer({
  areaJobStateFile: path.join(work, "area.json"),
  distributedStateFile: path.join(work, "jobs.json"),
  kernel,
  pluginsDir,
  pluginInstaller: installer,
  pluginService: plugins,
});
const servicePort = await listenOnFetchablePort(service);

async function kernelCall(method, route, body, token = kernel.tokens.cli) {
  const response = await fetch(`http://127.0.0.1:${servicePort}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

// --- The page, bundled from source with only the native IPC replaced -----------------------
const invokeFile = path.join(root, "src/lib/invoke").replaceAll("\\", "/");
const mockFile = path.join(output, "invoke-mock.ts");
writeFileSync(mockFile, `
export const isTauri = () => true;
import catalog from "../../src/lib/plugin-index.json";
export const convertFileSrc = (file: string) => file;
export async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (command === "get_mapillary_credential_status") return "absent" as T;
  if (command === "open_external_url") {
    window.__pluginsQA.links.push(args.url);
    return;
  }
  if (command === "resolve_network_proxy") {
    window.__pluginsQA.resolutions++;
    return { proxyUrl: args.config.mode === "manual" ? args.config.url : null } as T;
  }
  if (command === "fetch_plugin_catalog") {
    window.__pluginsQA.catalogProxy = args.config?.url;
    window.__pluginsQA.catalogRequests++;
    if (window.__pluginsQA.offline) throw new Error("catalog offline");
    const result = structuredClone(catalog);
    result.plugins.find(entry => entry.id === "${optionalId}").packageHash =
      window.__pluginsQA.wrongHash ? "0".repeat(64) : "${sha256(depthManifest)}";
    return result as T;
  }
  if (command !== "kernel_request") throw new Error("unexpected command " + command);
  if (args.path === "/v2/plugins/installs" && args.method === "POST") window.__pluginsQA.installBody = args.body;
  const response = await fetch("/__kernel", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });
  if (!response.ok) throw new Error(await response.text());
  return response.json() as Promise<T>;
}
`);
writeFileSync(path.join(output, "fixture.tsx"), `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppThemeProvider } from "../../src/components/AppThemeProvider";
import { PluginsView } from "../../src/views/PluginsView";
import { PreferencesView } from "../../src/views/PreferencesView";
import { usePluginFeatures } from "../../src/hooks/usePluginFeatures";
import { useUserSettingsFile } from "../../src/hooks/useUserSettingsFile";
import { UserSettingsFileControl } from "../../src/components/UserSettingsFileControl";
import { defaultConfig } from "../../src/lib/appStorage";
import { applyReloadedSettingsConfig } from "../../src/lib/userSettings";
import en from "../../src/i18n/locales/en.json";
import zh from "../../src/i18n/locales/zh.json";
const language = new URLSearchParams(location.search).get("language") === "zh" ? "zh" : "en";
const port = Number(new URLSearchParams(location.search).get("port"));
const qa = window.__pluginsQA = { toasts: [], errors: [], links: [], resolutions: 0, catalogRequests: 0, offline: false, wrongHash: false };
const ensure = async () => {};
const file = { path: "settings.json", revision: "initial", document: { version: 1 }, invalid: false };
function Fixture() {
  const [view, setView] = useState<"plugins" | "preferences">("plugins");
  const [target, setTarget] = useState();
  const [config, setConfig] = useState(defaultConfig);
  const [profileState, setProfileState] = useState({ activeProfileId: "balanced", savedProfiles: [] });
  const { sourcePlugins, settingsPlugins, invalidatePlugins } = usePluginFeatures(view, port, ensure);
  return <AppThemeProvider><FixtureView {...{ view, setView, target, setTarget, config, setConfig, profileState, setProfileState,
    sourcePlugins, settingsPlugins, invalidatePlugins }} /></AppThemeProvider>;
}
function FixtureView({ view, setView, target, setTarget, config, setConfig, profileState, setProfileState,
  sourcePlugins, settingsPlugins, invalidatePlugins }: any) {
  const settings = useUserSettingsFile(file, config, profileState.savedProfiles, "en", ({ config: values, profiles }) => {
    setConfig((current: typeof defaultConfig) => applyReloadedSettingsConfig(current, values));
    setProfileState((current: typeof profileState) => ({ ...current, savedProfiles: profiles }));
  });
  return (
    <main className="plugins-fixture">
      <button type="button" onClick={() => setView("plugins")}>Show plugins</button>
      <button type="button" onClick={() => { setTarget(undefined); setView("preferences"); }}>Show preferences</button>
      {view === "plugins" ? <PluginsView language={language} controllerPort={port} network={{ mode:"manual", url:"http://127.0.0.1:7001" }} pluginsLabels={language === "zh" ? zh.plugins : en.plugins}
        onEnsureService={ensure} onPluginsChanged={invalidatePlugins}
        onOpenSettings={(id) => { setTarget(id); setView("preferences"); }}
        onShowToast={(tone, title, description) => { qa.toasts.push(tone + ": " + title); qa.lastDescription = description; }}
        onShowError={(error) => qa.errors.push(error instanceof Error ? error.message : String(error))} /> :
        <PreferencesView config={config} sourcePlugins={sourcePlugins} settingsPlugins={settingsPlugins} pluginSettingsTarget={target} progressOverlayEnabled
          settingsFile={settings && <UserSettingsFileControl language="en" settings={settings} onError={() => {}} />}
          unknownTemplateTokens={[]} profileState={profileState} language="en" languageBusy={false}
          areaCalibrationCount={0} preferencesLabels={en.preferences}
          onSetConfig={setConfig} onSetProfileState={setProfileState} onOpenPlugins={() => setView("plugins")}
          onCheckMapillaryCredential={async () => "absent"} onShowToast={() => {}}
          onSelectLanguage={() => {}} onClearAreaCalibration={() => {}} />}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
`);
const assets = path.join(root, "dist/assets");
assert(existsSync(assets), "Build the frontend (npm run build) before running the Plugins page check");
const appCss = readdirSync(assets).filter((name) => /^index-.*\.css$/.test(name));
assert(appCss.length, "Build the frontend (npm run build) before running the Plugins page check");
const css = [
  ...appCss.map((name) => readFileSync(path.join(assets, name), "utf8")),
  readFileSync(path.join(root, "src/views/PluginsView.css"), "utf8"),
  readFileSync(path.join(root, "src/views/PluginMarket.css"), "utf8"),
  readFileSync(path.join(root, "src/views/PreferencesView.css"), "utf8"),
  readFileSync(path.join(root, "src/views/NetworkProxySettings.css"), "utf8"),
  ".plugins-fixture { box-sizing: border-box; padding: 24px 16px; } body { margin: 0; background: var(--background); color: var(--foreground); }",
].join("\n");
const bundle = await build({
  absWorkingDir: root,
  entryPoints: [path.join(output, "fixture.tsx")],
  bundle: true, write: false, format: "esm", platform: "browser", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"development"', __PANOON_BUILD_ID__: '"plugins-page-qa"' },
  loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
  plugins: [{ name: "native-boundary", setup(bundler) {
    bundler.onResolve({ filter: /invoke$/ }, ({ path: source, importer }) => {
      if (!importer) return undefined;
      const resolved = path.resolve(path.dirname(importer), source).replaceAll("\\", "/");
      return resolved === invokeFile || source === "@/lib/invoke" ? { path: mockFile } : undefined;
    });
  } }],
});
const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>';
const fixture = createHttpServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/__kernel" && request.method === "POST") {
    let text = "";
    for await (const chunk of request) text += chunk;
    const { method, path: route, body } = JSON.parse(text);
    const result = await kernelCall(method, route, body ?? undefined);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(result));
    return;
  }
  const files = { "/": ["text/html", html], "/fixture.js": ["text/javascript", bundle.outputFiles[0].text], "/fixture.css": ["text/css", css] };
  const file = files[url.pathname];
  if (!file) { response.statusCode = 404; response.end(); return; }
  response.setHeader("content-type", file[0]);
  response.end(file[1]);
});
await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
const pageUrl = `http://127.0.0.1:${fixture.address().port}/?port=${servicePort}`;

// --- The checks ------------------------------------------------------------------------------
const executablePath = process.env.PANOON_BROWSER_PATH
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync);
assert(executablePath, "Use the installed Chrome or Edge; do not download a browser");
const pageErrors = [];
let browser;
const pass = (message) => console.log(`PASS ${message}`);

try {
  const { file } = await buildPackage(work, { vendorSdk: true });
  const asked = await kernelCall("POST", "/v2/plugins/installs", { source: file });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  const accepted = await kernelCall("POST", `/v2/plugins/installs/${asked.body.id}/accept`, {});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));

  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript(() => {
    globalThis.isTauri = true;
    window.__settingsTest = { file: { path: "settings.json", revision: "initial", document: { version: 1 }, invalid: false }, writes: [] };
    window.__TAURI_INTERNALS__ = {
      async invoke(command, args) {
        if (command === "read_user_settings") return window.__settingsTest.file;
        if (command === "write_user_settings") {
          window.__settingsTest.writes.push(args);
          if (args.expectedRevision !== window.__settingsTest.file.revision) return null;
          window.__settingsTest.file = { ...window.__settingsTest.file, revision: "saved", document: args.document };
          return "saved";
        }
        throw new Error(`Unexpected Tauri command ${command}`);
      },
    };
  });
  await page.goto(pageUrl);

  const item = page.locator(`[data-plugin-id="${FAKE}"]`);
  const stateOf = () => item.getAttribute("data-plugin-state");
  const until = async (state) => page.waitForFunction(([id, want]) =>
    [...document.querySelectorAll("[data-plugin-id]")].some((node) => node.dataset.pluginId === id && node.dataset.pluginState === want), [FAKE, state]);

  await until("resolved");
  await item.getByText("Ready", { exact: true }).waitFor();
  const details = item.getByRole("button", { name: "Details", exact: true });
  assert.equal(await details.getAttribute("aria-expanded"), "false");
  assert.equal(await item.getByText("AI tools", { exact: true }).isVisible(), false);
  await details.click();
  await item.getByText("AI tools", { exact: true }).waitFor();
  await item.getByText("fake.echo, fake.search", { exact: true }).waitFor();
  await details.click();
  pass("installed plugins show status immediately and reveal declared tools on demand");

  const builtIn = page.locator('[data-plugin-id="panoone.gsv-depth"]');
  const recommendedGsv = page.locator('[data-recommended-plugin="panoone.gsv"]');
  assert.equal(await recommendedGsv.count(), 0, "an installed GSV should not be recommended again");
  for (const id of ["panoone.gsv", "panoone.mapillary"]) {
    const link = page.locator(`[data-plugin-id="${id}"] a.plugins-link`);
    assert.equal(await link.getAttribute("href"), `https://github.com/the-bluespace/${id}`);
    assert.equal(await link.innerText(), `GitHub: the-bluespace/${id}@v0.1.0`);
    await link.click();
    assert.equal(await page.evaluate(() => window.__pluginsQA.links.at(-1)), `https://github.com/the-bluespace/${id}`);
  }
  assert.equal(context.pages().length, 1, "desktop links delegate to the system browser");
  pass("installed repository links preserve href and open the system browser");
  await builtIn.getByRole("button", { name: "Details", exact: true }).click();
  await builtIn.getByText("Built-in · panoone.gsv-depth", { exact: true }).waitFor();
  await builtIn.getByRole("button", { name: "Details", exact: true }).click();
  assert.match(await builtIn.locator('[data-slot="item-title"]').textContent(), /^Street View depth/);
  const showPreferences = () => page.getByRole("button", { name: "Show preferences", exact: true }).click();
  const showPlugins = () => page.getByRole("button", { name: "Show plugins", exact: true }).click();
  const preferences = page.locator(".preferences-workbench");
  const preferencesLabels = JSON.parse(readFileSync(path.join(root, "src/i18n/locales/en.json"), "utf8")).preferences;
  const depth = preferences.getByRole("button", { name: "GSV depth decoder", exact: true });
  const mapillarySettings = preferences.getByRole("button", { name: "Mapillary", exact: true });
  const googleSettings = preferences.getByRole("button", { name: "Google Street View", exact: true });
  const remote = page.locator('[data-plugin-id="panoone.autoremote"]');
  await remote.getByRole("button", { name: "Settings", exact: true }).click();
  await preferences.getByLabel("SSH host alias", { exact: true }).fill("test-nas");
  await preferences.getByLabel("Remote directory", { exact: true }).fill("/photos");
  await preferences.getByLabel("Local cache directory", { exact: true }).fill(work);
  await preferences.getByRole("button", { name: "Choose folder", exact: true }).waitFor();
  await preferences.getByRole("button", { name: "Save settings", exact: true }).click();
  await preferences.getByText("Settings saved", { exact: true }).waitFor();
  const savedRemote = (await kernelCall("GET", "/v2/plugins/panoone.autoremote/settings")).body.config;
  assert.equal(savedRemote.host, "test-nas");
  assert.equal(savedRemote.remoteRoot, "/photos");
  assert.equal(savedRemote.cacheRoot, work);
  await showPlugins();
  pass("AutoRemote settings open from the built-in plugin and persist the remote and cache folders");
  const mapillary = page.locator('[data-plugin-id="panoone.mapillary"]');
  await item.getByRole("button", { name: "Settings", exact: true }).click();
  const fakeSettings = preferences.getByRole("button", { name: "Fake source", exact: true });
  const pageSize = preferences.getByRole("textbox", { name: "pageSize", exact: true });
  await pageSize.waitFor();
  assert.equal(await fakeSettings.getAttribute("aria-expanded"), "true");
  await pageSize.fill("0");
  await preferences.getByRole("button", { name: "Save settings", exact: true }).click();
  await preferences.getByText(/Check the plugin settings/).waitFor();
  await pageSize.fill("64");
  await preferences.getByRole("button", { name: "Save settings", exact: true }).click();
  await preferences.getByText("Settings saved", { exact: true }).waitFor();
  assert.deepEqual((await kernelCall("GET", `/v2/plugins/${FAKE}/settings`)).body.config, { pageSize: 64 });
  await page.screenshot({ path: path.join(output, "plugin-settings-open.png"), animations: "disabled" });
  await page.setViewportSize({ width: 375, height: 760 });
  await page.screenshot({ path: path.join(output, "plugin-settings-open-375.png"), animations: "disabled" });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await page.setViewportSize({ width: 1180, height: 900 });
  const appearance = preferences.getByRole("radio", { name: preferencesLabels.appearanceCategory });
  const reloadSettings = preferences.getByRole("button", { name: "Reload", exact: true });
  await page.evaluate(() => {
    window.__settingsTest.file = { path: "settings.json", revision: "invalid", document: null, invalid: true };
  });
  await reloadSettings.click();
  await preferences.getByText(/Could not parse settings.json/).waitFor();
  await page.evaluate(() => {
    window.__settingsTest.file = {
      path: "settings.json", revision: "external", invalid: false,
      document: { version: 1, appearance: { theme: "dark" }, extra: { preserved: true } },
    };
  });
  await reloadSettings.click();
  await preferences.getByText("Settings applied", { exact: true }).waitFor();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
  assert.deepEqual(await page.evaluate(() => window.__settingsTest.writes), []);
  await appearance.click();
  await preferences.getByText("Light", { exact: true }).click();
  await page.waitForFunction(() => window.__settingsTest.file.revision === "saved");
  const recoveredWrite = await page.evaluate(() => window.__settingsTest.writes.at(-1));
  assert.equal(recoveredWrite.expectedRevision, "external");
  assert.equal(recoveredWrite.document.appearance.theme, "light");
  assert.deepEqual(recoveredWrite.document.extra, { preserved: true });
  pass("settings.json reload recovers from invalid JSON and resumes saving with the new revision");
  await showPlugins();
  pass("third-party settings deep-link into Preferences, reject invalid values, and save valid values");
  await showPreferences();
  await depth.waitFor();
  await mapillarySettings.waitFor();
  assert.equal(await mapillarySettings.getAttribute("aria-expanded"), "false");
  assert.equal(await preferences.getByLabel("Mapillary access token", { exact: true }).count(), 0);
  await showPlugins();
  await mapillary.getByRole("button", { name: "Settings", exact: true }).click();
  await preferences.getByLabel("Mapillary access token", { exact: true }).waitFor();
  assert.equal(await mapillarySettings.getAttribute("aria-expanded"), "true");
  const images = preferences.getByRole("button", { name: preferencesLabels.image, exact: true });
  assert.equal(await images.getAttribute("aria-expanded"), "false");
  await images.click();
  assert.equal(await images.getAttribute("aria-expanded"), "true");
  await preferences.getByLabel(preferencesLabels.jpegQuality).first().waitFor();
  assert.equal(await preferences.getByRole("heading", { name: preferencesLabels.configurationPreview, exact: true }).count(), 0);
  await preferences.getByRole("button", { name: `Help: ${preferencesLabels.jpegQuality}`, exact: true }).hover();
  await page.getByRole("tooltip").getByText(preferencesLabels.jpegHelp, { exact: true }).waitFor();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: path.join(output, "mapillary-settings-open.png"), animations: "disabled" });
  await preferences.getByRole("button", { name: preferencesLabels.output, exact: true }).click();
  await preferences.getByRole("button", { name: preferencesLabels.requestSettings, exact: true }).press("Enter");
  const parameters = preferences.locator('[data-parameters="request"] .parameter-card');
  await parameters.first().waitFor();
  for (const width of [1180, 375]) {
    await page.setViewportSize({ width, height: 900 });
    const rows = await parameters.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
    assert.equal(rows.length, 4);
    assert.equal(rows[0] === rows[1], width === 1180, "numeric controls share a row only when space permits");
    const sources = await preferences.locator(".image-size-settings .source-select").evaluateAll(nodes => nodes.map(node => node.clientWidth));
    assert.equal(sources.length, 2);
    assert.equal(sources[0], sources[1], "both source selectors fill their column");
    assert.ok(await preferences.evaluate(node => node.scrollWidth <= node.clientWidth), `settings overflow at ${width}px`);
    await preferences.screenshot({ path: path.join(output, `plugin-parameters-${width}.png`), animations: "disabled" });
  }
  await page.setViewportSize({ width: 1180, height: 900 });
  pass("download parameters reflow to a single column and all expanded sections fit the preferences panel");
  await showPlugins();
  await mapillary.getByRole("button", { name: "Disable", exact: true }).click();
  await mapillary.getByRole("button", { name: "Enable", exact: true }).waitFor();
  await showPreferences();
  await googleSettings.waitFor();
  assert.equal(await mapillarySettings.count(), 0);
  await showPlugins();
  await mapillary.getByRole("button", { name: "Enable", exact: true }).click();
  await mapillary.getByRole("button", { name: "Disable", exact: true }).waitFor();
  await showPreferences();
  await mapillarySettings.waitFor();
  await showPlugins();
  pass("source preferences and credentials follow actual plugin disable and enable operations");
  await page.screenshot({ path: path.join(output, "bundled-plugins-light.png"), animations: "disabled" });
  assert.equal(await builtIn.getByRole("button", { name: "Uninstall", exact: true }).isVisible(), false);
  await builtIn.getByRole("button", { name: "Details", exact: true }).press("Enter");
  await builtIn.getByRole("button", { name: "Uninstall", exact: true }).click();
  const uninstallDialog = page.getByRole("alertdialog");
  await uninstallDialog.getByRole("heading", { name: /^Uninstall Street View depth/ }).waitFor();
  await uninstallDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await uninstallDialog.waitFor({ state: "detached" });
  assert.equal(await builtIn.count(), 1, "Cancel keeps the plugin");
  await builtIn.getByRole("button", { name: "Uninstall", exact: true }).and(page.locator(":focus")).waitFor();
  await builtIn.getByRole("button", { name: "Uninstall", exact: true }).click();
  await uninstallDialog.getByRole("button", { name: "Uninstall plugin", exact: true }).click();
  await builtIn.waitFor({ state: "detached" });
  assert.equal((await kernelCall("GET", "/v2/postprocessors")).body.postprocessors.some(({ pluginId }) => pluginId === "panoone.gsv-depth"), false);
  await showPreferences();
  await googleSettings.waitFor();
  assert.equal(await depth.count(), 0);
  await showPlugins();
  pass("a bundled plugin is labeled, and uninstalling it asks first and can be cancelled");

  const market = page.locator("[data-plugin-market-tab]");
  const manager = page.locator("[data-plugin-manager-tab]");
  const entry = id => page.locator(`[data-catalog-id="${id}"]`);
  const installDepth = entry(optionalId).locator("[data-catalog-install]");
  await market.click();
  await installDepth.waitFor();
  await page.waitForFunction(() => window.__pluginsQA.catalogRequests > 0);
  for (const id of ["panoone.gsv", "panoone.mapillary", "panoone.autoremote", "panoone.ops-core"]) {
    await entry(id).waitFor();
    assert.equal(await entry(id).locator("[data-catalog-install]").count(), 0, `${id} must not offer a second install`);
  }
  const marketShot = name => page.screenshot({ path: path.join(output, name), fullPage: true, animations: "disabled",
    style: ".plugins-fixture > button { display: none; }" });
  await marketShot("market-en.png");
  const index = page.locator("[data-catalog-index]");
  const indexRepository = await index.getAttribute("title");
  await index.click();
  assert.equal(await page.evaluate(() => window.__pluginsQA.links.at(-1)), "https://github.com/" + indexRepository);
  const search = page.locator("[data-catalog-search]");
  await search.fill("AUTOREMOTE");
  await entry(optionalId).waitFor({ state: "hidden" });
  assert.equal(await page.locator("[data-catalog-id]").count(), 1);
  await entry("panoone.autoremote").locator("[data-catalog-repo]").click();
  assert.equal(await page.evaluate(() => window.__pluginsQA.links.at(-1)), "https://github.com/the-bluespace/panoone.autoremote");
  await search.fill("no-matching-plugin");
  await page.locator("[data-catalog-reset]").click();
  await installDepth.waitFor();
  await page.locator("[data-catalog-category]").click();
  await page.getByRole("option", { name: "Sources", exact: true }).click();
  await entry(optionalId).waitFor({ state: "hidden" });
  await entry("panoone.gsv").waitFor();
  await page.locator("[data-catalog-category]").click();
  await page.getByRole("option", { name: "All categories", exact: true }).click();
  await installDepth.waitFor();
  pass("market filters, resets, opens repositories and avoids duplicate installs");

  await page.evaluate(() => { window.__pluginsQA.offline = true; });
  await page.locator("[data-catalog-refresh]").click();
  await page.locator("[data-catalog-error]").waitFor();
  await entry("panoone.gsv").waitFor();
  await page.evaluate(() => { window.__pluginsQA.offline = false; });
  await page.locator("[data-catalog-refresh]").click();
  await page.locator("[data-catalog-error]").waitFor({ state: "hidden" });
  pass("an offline catalog retains entries and can recover");

  simulatedDisconnects = 3;
  await installDepth.click();
  const issue = page.locator("[data-plugin-download-error]");
  await issue.waitFor();
  assert.equal(simulatedDisconnects, 0);
  assert.match(await issue.innerText(), /GitHub.*proxy.*\.panoplugin/i);
  assert.doesNotMatch(await issue.innerText(), /KernelApiError|fetch failed/);
  assert.equal(await page.evaluate(() => window.__pluginsQA.catalogProxy), "http://127.0.0.1:7001");
  assert.deepEqual(await page.evaluate(() => window.__pluginsQA.installBody), {
    source: "github:the-bluespace/" + optionalId + "@v" + depthVersion, proxyUrl: "http://127.0.0.1:7001",
  });
  await marketShot("retry-en.png");
  await issue.getByRole("button", { name: "Retry" }).click();
  await issue.waitFor({ state: "hidden" });
  const review = page.getByRole("dialog").filter({ hasText: optionalId });
  await review.waitFor();
  for (const width of [375, 1180]) {
    await page.setViewportSize({ width, height: width === 375 ? 640 : 900 });
    const body = review.locator(".plugins-warning-body");
    await page.screenshot({ path: path.join(output, `plugin-review-${width}.png`), animations: "disabled" });
    assert.ok(await body.evaluate(node => node.scrollWidth <= node.clientWidth), `install details overflow at ${width}px`);
    if (width === 375) {
      // Finish keyboard scrolling before sending the next key. On macOS the final
      // scroll event can still be pending when the last pixel first comes into view.
      await body.focus();
      await body.evaluate(node => {
        node.addEventListener("scrollend", () => { node.dataset.endReached = "true"; }, { once: true });
      });
      await page.keyboard.press("End");
      await page.waitForFunction(() => {
        const node = document.querySelector(".plugins-warning-body");
        return node?.dataset.endReached && node.scrollTop > 0 && node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
      });
      await page.keyboard.press("Home");
      await page.waitForFunction(() => document.querySelector(".plugins-warning-body")?.scrollTop === 0);
    }
    assert.ok(await review.locator('[data-slot="dialog-footer"]').evaluate(node => node.getBoundingClientRect().bottom <= innerHeight),
      `install actions should remain visible at ${width}px`);
  }
  pass("the review keeps installation actions visible while permission details can scroll");
  const pending = async () => (await kernelCall("GET", "/v2/plugins/installs?state=pending")).body.installs;
  const requests = await pending();
  assert.deepEqual(requests.map(install => install.source.repository), ["the-bluespace/" + optionalId]);
  assert.equal(requests[0].packageHash, sha256(depthManifest));
  await review.locator("a.plugins-link").first().click();
  assert.equal(await page.evaluate(() => window.__pluginsQA.links.at(-1)), "https://github.com/the-bluespace/" + optionalId);
  await review.getByRole("button", { name: "Don’t install", exact: true }).click();
  await review.waitFor({ state: "detached" });
  assert.deepEqual(await pending(), []);
  await manager.click();
  await remote.waitFor();
  assert.equal(await builtIn.count(), 0);
  pass("market installation verifies a local GitHub release, waits for approval and respects rejection");

  await page.evaluate(() => { window.__pluginsQA.wrongHash = true; });
  await market.click();
  await page.locator("[data-catalog-refresh]:enabled").waitFor();
  await installDepth.click();
  await page.waitForFunction(() => window.__pluginsQA.lastDescription?.includes("does not match the catalog"));
  assert.deepEqual(await pending(), []);
  assert.equal(await review.count(), 0);
  await manager.click();
  await remote.waitFor();
  assert.equal(await builtIn.count(), 0);
  pass("an unexpected package hash cancels the request before review");
  await remote.getByRole("button", { name: "Disable", exact: true }).click();
  await remote.getByRole("button", { name: "Enable", exact: true }).waitFor();
  await page.evaluate(() => { window.__pluginsQA.toasts.length = 0; });

  await item.getByRole("button", { name: "Disable" }).click();
  await until("disabled");
  await item.getByRole("button", { name: "Enable" }).waitFor();
  assert.deepEqual((await kernelCall("GET", "/v2/tools")).body.tools, []);
  assert.equal(await item.getByRole("button", { name: "Settings", exact: true }).count(), 0);
  await showPreferences();
  await preferences.getByText("No enabled plugins provide settings.", { exact: true }).waitFor({ state: "attached" });
  assert.equal(await fakeSettings.count(), 0);
  await showPlugins();
  await item.getByRole("button", { name: "Enable" }).click();
  await until("resolved");
  await item.getByRole("button", { name: "Disable" }).waitFor();
  const toasts = await page.evaluate(() => window.__pluginsQA.toasts);
  assert.deepEqual(toasts, [`success: Disabled ${FAKE}`, `success: Enabled ${FAKE}`]);
  pass("Disable and Enable change the state and the tool list");

  const called = await kernelCall("POST", "/v2/tools/fake.echo/call", { arguments: { from: "qa" } });
  assert.equal(called.status, 200, JSON.stringify(called.body));
  await until("active");
  await item.getByText("Running", { exact: true }).waitFor();
  await details.click();
  await item.getByText("fake.echo, fake.search, fake.runtime", { exact: true }).waitFor();
  pass("a running plugin shows Running with the tool it added at start");
  await page.screenshot({ path: path.join(output, "running-light.png"), fullPage: true, animations: "disabled" });

  const profile = userProfilePath(kernel.configDir);
  mkdirSync(path.dirname(profile), { recursive: true });
  writeFileSync(profile, `- id: ${installedEntryId(FAKE)}\n  disabled: true\n`);
  await plugins.reload();
  await until("disabled");
  await item.getByText("Disabled in profile", { exact: true }).waitFor();
  await item.getByText(/profiles\/user\.yml in PanoOne['’]s config folder/).waitFor();
  assert.equal(await item.getByRole("button", { name: /^(Enable|Disable)$/ }).count(), 0);
  pass("a plugin the user's profile disables says so and offers no Enable");

  writeFileSync(profile, "- remove: " + installedEntryId(FAKE) + "\n");
  await plugins.reload();
  await until("not_in_profile");
  await item.getByRole("button", { name: "Enable" }).click();
  await item.getByText(/Check the remove rules/).waitFor();
  assert.equal(readFileSync(profile, "utf8"), "- remove: " + installedEntryId(FAKE) + "\n");
  writeFileSync(profile, "[]\n");
  await item.getByRole("button", { name: "Enable" }).click();
  await until("resolved");
  pass("Enable reloads an omitted plugin, reports explicit exclusions, and never rewrites the user profile");

  writeFileSync(profile, "- insert: not-a-list\n");
  await plugins.reload();
  await page.getByText("Your plugin profile is not in use", { exact: true }).waitFor();
  await page.getByText(/the user profile is left out/).waitFor();
  await until("resolved");
  pass("a profile that cannot be used is shown as a warning, and plugins run with defaults");
  await page.screenshot({ path: path.join(output, "warning-light.png"), fullPage: true, animations: "disabled" });

  // Trusted directories: an edit to approvals.yml is shown as not in force until a person confirms it.
  await page.getByText("No approvals are remembered.", { exact: true }).waitFor();
  await page.getByText("No trusted directories.", { exact: true }).waitFor();
  writeFileSync(path.join(kernel.configDir, "approvals.yml"), `trustedModuleDirs:\n  - ${JSON.stringify(path.join(work, "modules"))}\n`);
  await page.getByText(/approvals\.yml has changes that are not in force yet/).waitFor();
  const policy = await kernelCall("GET", "/v2/policy");
  const reloaded = await kernelCall("POST", "/v2/policy/reload", { digest: policy.body.file.digest });
  assert.equal(reloaded.status, 200, JSON.stringify(reloaded.body));
  const [trustedDir] = reloaded.body.policy.trustedModuleDirs;
  await page.locator(".plugins-trusted li").filter({ hasText: trustedDir }).waitFor();
  await page.getByText(/approvals\.yml has changes that are not in force yet/).waitFor({ state: "detached" });
  pass("trusted directories are listed, and an edit to approvals.yml is flagged until it is confirmed");

  // A module approved once is remembered by its SHA-256 until a person withdraws it.
  const SHA = "ab".repeat(32);
  const load = { action: "module.load", summary: "Load capture-year.py", subject: { sha256: SHA, path: path.join(work, "scripts", "capture-year.py") } };
  const requested = await kernelCall("POST", "/v2/approvals", load, kernel.tokens.mcp);
  assert.equal(requested.status, 201, JSON.stringify(requested.body));
  assert.equal((await kernelCall("POST", `/v2/approvals/${requested.body.id}/approve`, {})).status, 200);
  const record = page.locator(`[data-recorded-approval="${SHA}"]`);
  await record.waitFor();
  assert.match(await record.locator('[data-slot="item-title"]').innerText(), /^capture-year\.py\s+Load a code module$/);
  await record.getByText(load.subject.path, { exact: true }).waitFor();
  await record.getByText("panoon-tui", { exact: true }).waitFor();
  await record.getByText(SHA, { exact: true }).waitFor();
  pass("a remembered module approval shows the file, who approved it and its SHA-256");
  await page.screenshot({ path: path.join(output, "approvals-light.png"), fullPage: true, animations: "disabled" });

  await record.getByRole("button", { name: "Withdraw" }).click();
  await record.getByRole("button", { name: "Click again to withdraw" }).click();
  await record.waitFor({ state: "detached" });
  assert.deepEqual((await kernelCall("GET", "/v2/approvals/recorded")).body.recorded, []);
  assert.equal((await page.evaluate(() => window.__pluginsQA.toasts)).at(-1),
    "success: Withdrew the approval for capture-year.py. PanoOne will ask before loading it again.");
  const again = await kernelCall("POST", "/v2/approvals", load, kernel.tokens.mcp);
  assert.equal(again.body.state, "pending");
  assert.equal((await kernelCall("POST", `/v2/approvals/${again.body.id}/deny`, {})).status, 200);
  pass("Withdraw asks for a second click, forgets the approval, and the next load asks again");

  await page.evaluate(() => { localStorage.setItem("panoon.theme.v2", "dark"); });
  await page.reload();
  await until("resolved");
  await page.screenshot({ path: path.join(output, "warning-dark.png"), fullPage: true, animations: "disabled" });

  await page.setViewportSize({ width: 375, height: 812 });
  await page.reload();
  await until("resolved");
  await page.locator(".plugins-trusted li").first().waitFor();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 0, `the page scrolls sideways by ${overflow}px at 375px`);
  await page.screenshot({ path: path.join(output, "warning-dark-375.png"), fullPage: true, animations: "disabled" });
  pass("no sideways scrolling at phone width");

  const installedGsv = page.locator('[data-plugin-id="panoone.gsv"]');
  await installedGsv.getByRole("button", { name: "Details", exact: true }).click();
  await installedGsv.getByRole("button", { name: "Uninstall", exact: true }).click();
  await uninstallDialog.getByRole("button", { name: "Uninstall plugin", exact: true }).click();
  await installedGsv.waitFor({ state: "detached" });
  await recommendedGsv.waitFor();
  await page.goto(pageUrl + "&language=zh");
  await until("resolved");
  await recommendedGsv.waitFor();
  await market.click();
  await installDepth.waitFor();
  await entry("panoone.gsv").locator("[data-catalog-install]").waitFor();
  assert.equal(await page.locator("[data-catalog-id]").first().getAttribute("data-catalog-id"), "panoone.gsv");
  await page.getByRole("searchbox", { name: "搜索插件" }).waitFor();
  for (const width of [375, 1180]) {
    await page.setViewportSize({ width, height: 900 });
    await marketShot(`market-zh-${width}.png`);
    const excess = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(excess <= 0, `the market scrolls sideways by ${excess}px at ${width}px`);
  }
  pass("Chinese market fits desktop and phone widths");
  simulatedDisconnects = 3;
  await installDepth.click();
  await issue.waitFor();
  assert.match(await issue.innerText(), /GitHub.*网络代理.*\.panoplugin/);
  await marketShot("retry-zh.png");
  await manager.click();
  await recommendedGsv.waitFor();
  await recommendedGsv.screenshot({ path: path.join(output, "recommended-gsv-zh.png"), animations: "disabled" });
  pass("GSV is recommended only when missing and listed first in the marketplace");

  assert.deepEqual(await page.evaluate(() => window.__pluginsQA.errors), []);
  assert.deepEqual(pageErrors, []);
  console.log(`Screenshots in ${output}`);
} finally {
  await browser?.close();
  await new Promise((resolve) => { fixture.closeAllConnections?.(); fixture.close(resolve); });
  await plugins.shutdown();
  await service.shutdownAreaJobs();
  service.closeAllConnections();
  await new Promise((resolve) => service.close(resolve));
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
