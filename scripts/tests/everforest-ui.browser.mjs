// Real browser rendering/input. The local Vite run uses a real HTTP fixture for
// health/version, empty worker/job lists and proxy discovery (not a Rust service).
// StartView/feedback props and map tile images are also explicit UI fixtures.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createServer as createHttpServer } from "node:http";
import { chromium } from "playwright-core";
import { createServer } from "vite";
const appVersion = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

// The toast host is always mounted; a shown toast must paint with the active theme's tokens.
async function toastMode(page) {
  await page.locator('[data-slot="app-toast-host"]').waitFor({ state: "attached" });
  return page.evaluate(() => {
    const toast = document.querySelector('.app-toast');
    if (toast) {
      const probe = document.createElement('span');
      probe.style.color = 'var(--foreground)';
      document.body.append(probe);
      const expected = getComputedStyle(probe).color;
      probe.remove();
      if (getComputedStyle(toast).color !== expected) return 'toast ignores theme tokens';
    }
    return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
  });
}

const artifacts = path.resolve(".integration/everforest-ui");
mkdirSync(artifacts, { recursive: true });
writeFileSync(path.resolve(".integration/theme-feedback.html"), `<!doctype html><html lang="en"><head><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/.integration/theme-feedback.tsx"></script></body></html>`);
writeFileSync(path.resolve(".integration/theme-feedback.tsx"), `import React,{useState} from 'react';
import {createRoot} from 'react-dom/client'; import {useToastController} from '../src/controllers/toastController';
import {AppThemeProvider} from '../src/components/AppThemeProvider';
import {AppToast} from '../src/components/feedback/AppToast'; import {Button} from '../src/components/ui/button';
import {Dialog,DialogContent,DialogTitle,DialogDescription} from '../src/components/ui/dialog';
import '../src/styles.css';
function Fixture(){const[open,setOpen]=useState(false);const t=useToastController({language:'en'});return <main style={{padding:32}}><Button onClick={()=>{t.showToast('success','Theme saved','All windows use the selected colors.');t.holdToast(true);}}>Show success</Button><Button variant="outline" onClick={()=>setOpen(true)}>Open details</Button><AppToast toast={t.toast} closeLabel='Close' onDismiss={t.clearToast} onHold={t.holdToast}/><Dialog open={open} onOpenChange={setOpen}><DialogContent><DialogTitle>Project details</DialogTitle><DialogDescription>Readable text and keyboard focus follow the selected theme.</DialogDescription><Button onClick={()=>setOpen(false)}>Done</Button></DialogContent></Dialog></main>}
createRoot(document.getElementById('root')).render(<AppThemeProvider><Fixture/></AppThemeProvider>);`);
writeFileSync(path.resolve(".integration/theme-start.html"), `<!doctype html><html lang="en" data-window="start"><head><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/.integration/theme-start.tsx"></script></body></html>`);
writeFileSync(path.resolve(".integration/theme-start.tsx"), `import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';import {AppThemeProvider} from '../src/components/AppThemeProvider';
import {StartView,StartBusyOverlay} from '../src/views/StartView';import {Button} from '../src/components/ui/button';import {X} from 'lucide-react';import '../src/styles.css';
// Props fixture exercises the real components/CSS, not native project IPC or
// StartWindow's inert/focus lifecycle. Its busy state supplies public props only.
const noop=()=>{};function Fixture(){const[busy,setBusy]=useState(false);return <div className="start-window-shell"><Button className="start-window-close" variant="ghost" size="icon-sm" aria-label="Close"><X size={15}/></Button><div className="start-window-content"><StartView language="en" disabled={busy} onNewProject={()=>setBusy(true)} onOpenProject={noop} onOpenProjectFile={noop} onOpenRecentProject={noop} onRemoveRecentProject={noop} onShowError={noop} recentProjects={[{path:'D:/Projects/Berlin',name:'Berlin streets',openedAt:Date.now()}]}/></div>{busy&&<StartBusyOverlay label="Opening project…" detail="Reading the project…" elapsedSeconds={3} progress={{completed:42,total:100}}/>}</div>};createRoot(document.getElementById('root')).render(<AppThemeProvider><Fixture/></AppThemeProvider>);`);
const fixtureRequests = [], unexpectedFixtureRequests = [];
const backend = createHttpServer((request, response) => {
  const entry = { method: request.method, path: request.url };
  fixtureRequests.push(entry);
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Content-Type", "application/json");
  const payload = request.method === "GET" ? {
    "/health": { ok: true },
    "/version": { name: "panoon-ui-fixture", version: appVersion, buildId: "ui-fixture", features: ["distributed-worker-protocol"] },
    "/v1/distributed/jobs?limit=20": { jobs: [] },
    "/v1/distributed/workers": { workers: [], summary: { total: 0, online: 0, running: 0, paused: 0 }, serverTimeMillis: Date.now() },
  }[request.url] : undefined;
  if (payload === undefined) {
    unexpectedFixtureRequests.push(entry);
    response.statusCode = 404;
  }
  response.end(JSON.stringify(payload ?? { error: "Unexpected UI fixture endpoint" }));
});
await new Promise((resolve, reject) => { backend.once("error", reject); backend.listen(0, "127.0.0.1", resolve); });
const fixturePort = backend.address().port;
const previousServiceUrl = process.env.VITE_PANOON_SERVICE_URL;
process.env.VITE_PANOON_SERVICE_URL = `http://127.0.0.1:${fixturePort}`;
const server = process.env.PANOON_UI_URL ? null : await createServer({
  plugins: [{ name: "panoon-ui-proxy-fixture", configureServer(vite) {
    vite.middlewares.use("/v1/network/proxy", (request, response) => {
      fixtureRequests.push({ method: request.method, path: "/v1/network/proxy" });
      response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify({ proxyUrl: null }));
    });
  } }],
  // Allow the real node_modules path so fonts load when it is a junction (worktrees), as start-earth does.
  server: { host: "127.0.0.1", port: 1424, strictPort: true, hmr: false,
    fs: { allow: [process.cwd(), realpathSync(path.resolve("node_modules"))] } },
});
await server?.listen();
const base = process.env.PANOON_UI_URL || "http://127.0.0.1:1424";
const executablePath = process.env.PANOON_BROWSER_PATH || ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
const browser = await chromium.launch({ executablePath, headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce", colorScheme: "dark" });
context.setDefaultNavigationTimeout(120000);
const errors = [], requestFailures = [], results = [];
context.on("page", page => {
  page.on("pageerror", error => errors.push({ page: page.url(), type: "pageerror", message: error.message }));
  page.on("console", message => { if (message.type() === "error") errors.push({ page: page.url(), type: "console", message: message.text(), location: message.location() }); });
  page.on("requestfailed", request => requestFailures.push({ page: page.url(), url: request.url(), method: request.method(), error: request.failure()?.errorText }));
});
await context.addInitScript(({ fixturePort }) => {
  // newPage also runs initialization on about:blank, which has no storage origin.
  if (location.protocol === "http:" || location.protocol === "https:") {
    localStorage.setItem("panoon.language.v1", JSON.stringify("en"));
    localStorage.setItem("panoon.workerSetup.v1", JSON.stringify({ controllerPort: fixturePort, controllerUrl: `http://127.0.0.1:${fixturePort}` }));
  }
}, { fixturePort });
const blankTile = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1EAAAAASUVORK5CYII=", "base64");
await context.route("**/tile.openstreetmap.org/**", route => route.fulfill({ contentType: "image/png", body: blankTile }));
const main = await context.newPage();
async function rootState(page) {
  return page.evaluate(() => ({ mode: document.documentElement.dataset.theme, contrast: document.documentElement.dataset.contrast, dark: document.documentElement.classList.contains("dark"), background: getComputedStyle(document.documentElement).getPropertyValue("--background").trim() }));
}
async function waitTheme(page, mode, contrast) {
  await page.waitForFunction(({ mode, contrast }) => document.documentElement.dataset.theme === mode && document.documentElement.dataset.contrast === contrast && document.documentElement.classList.contains("dark") === (mode === "dark"), { mode, contrast });
}
async function assertWorkbenchSurfaces(page, label) {
  const colors = await page.evaluate(() => {
    const topbar = document.querySelector('[data-slot="topbar"]');
    const workspace = document.querySelector('[data-slot="workspace"]');
    const sidebar = document.querySelector('[data-slot="sidebar-container"][data-side="left"]');
    if (!topbar || !workspace || !sidebar) throw new Error("Desktop AppChrome surfaces are missing");
    const probe = document.createElement("div");
    probe.hidden = true;
    document.documentElement.append(probe);
    const resolve = (token) => {
      probe.style.backgroundColor = `var(${token})`;
      return getComputedStyle(probe).backgroundColor;
    };
    const sidebarStyle = getComputedStyle(sidebar);
    const result = {
      topbar: getComputedStyle(topbar).backgroundColor,
      workspace: getComputedStyle(workspace).backgroundColor,
      background: resolve("--background"),
      separator: sidebarStyle.borderRightColor,
      separatorWidth: parseFloat(sidebarStyle.borderRightWidth),
      separatorStyle: sidebarStyle.borderRightStyle,
      border: resolve("--border"), sidebarBorder: resolve("--sidebar-border"),
      foreground: resolve("--foreground"), currentColor: sidebarStyle.color,
    };
    probe.remove();
    return result;
  });
  assert.equal(colors.topbar, colors.background, `${label}: title surface uses the main background token`);
  assert.equal(colors.topbar, colors.workspace, `${label}: title surface matches its surrounding workspace`);
  assert(colors.separatorWidth > 0 && colors.separatorStyle !== "none", `${label}: desktop sidebar separator is present`);
  assert([colors.border, colors.sidebarBorder].includes(colors.separator), `${label}: sidebar separator uses a semantic border token: ${JSON.stringify(colors)}`);
  assert.notEqual(colors.separator, colors.foreground, `${label}: sidebar separator does not use foreground`);
  assert.notEqual(colors.separator, colors.currentColor, `${label}: sidebar separator does not inherit currentColor`);
}

async function selectItem(page, trigger, label) {
  await trigger.click();
  await page.getByRole("option", {name:label,exact:true}).click();
}

const catppuccinBackgrounds = { latte: "#eff1f5", frappe: "#303446", macchiato: "#24273a", mocha: "#1e1e2e" };
async function waitCatppuccin(page, flavor) {
  const mode = flavor === "latte" ? "light" : "dark";
  await page.waitForFunction(({ flavor, mode, background }) => {
    const root = document.documentElement;
    return root.dataset.palette === "catppuccin" && root.dataset.flavor === flavor
      && root.dataset.theme === mode && root.classList.contains("dark") === (mode === "dark")
      && getComputedStyle(root).getPropertyValue("--background").trim() === background;
  }, { flavor, mode, background: catppuccinBackgrounds[flavor] });
  assert.equal(await page.evaluate(() => document.documentElement.style.colorScheme), mode, `${flavor}: native control color scheme`);
}
async function assertStartSurface(page, { busy = false } = {}) {
  const metrics = await page.evaluate(() => {
    const shell = document.querySelector(".start-window-shell");
    const close = document.querySelector(".start-window-close");
    const overlay = document.querySelector(".start-busy-overlay");
    const rect = (element) => { const { x, y, right, bottom, width, height } = element.getBoundingClientRect(); return { x, y, right, bottom, width, height }; };
    const shellStyle = getComputedStyle(shell);
    return {
      shell: rect(shell), close: rect(close), radius: parseFloat(shellStyle.borderTopLeftRadius), overflow: shellStyle.overflow,
      shellBackground: shellStyle.backgroundColor,
      overlay: overlay ? { ...rect(overlay), background: getComputedStyle(overlay).backgroundColor } : null,
      disabled: [...document.querySelectorAll('.start-window-content [data-slot="button"]')].every(button => button.disabled),
      foregroundHits: overlay ? [...document.querySelectorAll('.start-actions [data-slot="button"]')].map(button => {
        const box = button.getBoundingClientRect();
        return overlay.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      }) : [],
    };
  });
  // Since 30a9cf53 the native start window is shaped with a 32px corner (start_window_shape.rs radius_css).
  assert.equal(metrics.radius, 32, "Start shell matches the native rounded window corners");
  assert.equal(metrics.overflow, "hidden", "Start shell clips surfaces to its rounded corners");
  assert.equal(metrics.shellBackground, "rgba(0, 0, 0, 0)", "Start shell stays transparent at native corner cutouts");
  assert(metrics.close.x >= metrics.shell.x && metrics.close.y >= metrics.shell.y && metrics.close.right <= metrics.shell.right && metrics.close.bottom <= metrics.shell.bottom, "Close button fits inside the native-sized shell");
  assert(metrics.close.right >= metrics.shell.right - 24 && metrics.close.y < metrics.shell.y + 20, "Close button stays in the top-right corner");
  if (busy) {
    assert(metrics.overlay, "Actual StartBusyOverlay is rendered");
    for (const edge of ["x", "y", "right", "bottom"]) assert(Math.abs(metrics.overlay[edge] - metrics.shell[edge]) <= 1, `Busy surface covers shell ${edge}`);
    assert(metrics.overlay.background.includes("rgba"), "Busy surface keeps a translucent media scrim");
    assert(metrics.disabled, "StartView disabled prop blocks all underlying project actions");
    assert(metrics.foregroundHits.length > 0 && metrics.foregroundHits.every(Boolean), "Busy surface visually covers the underlying project actions");
    assert.equal(await page.locator('.start-busy-overlay svg[data-task-motion="reviewing"][aria-hidden="true"]').count(), 1, "Project opening shows a decorative reading indicator");
    assert.equal(await page.getByRole("progressbar", { name: "Opening project…" }).getAttribute("aria-valuenow"), "42");
  }
}
async function nav(label) {
  await main.locator('[data-slot="sidebar-menu-button"]').filter({ hasText: label }).click();
  await main.locator('[data-slot="sidebar-menu-button"][aria-current="page"]').filter({ hasText: label }).waitFor();
  const surface = { "Preferences": ".preferences-workbench", "Nodes": ".node-workbench", "Activity": ".activity-workbench", "About": ".about-identity", "Agent": ".agent-page" }[label]; // Agent opens on its Chat tab
  if (surface) await main.locator(surface).waitFor();
  else await main.getByRole("heading", { name: label, exact: true }).first().waitFor();
  if (label === "Preferences") await main.getByRole("radio", { name: /^Appearance/ }).click(); // "Appearance and language" since 0.6.0
}
function toggleOption(group, label) {
  return group.getByRole("radio", { name: label, exact: true });
}
// Since 0.6.0 (4efd3546) Preferences is split into categories, and each source's
// Workflow profile Select sits in its collapsible section under Download settings.
async function showWorkflowProfile() {
  await main.getByRole("radio", { name: "Download settings", exact: true }).click();
  const google = main.getByRole("region", { name: "Download settings", exact: true }).getByRole("button", { name: "Google Street View", exact: true });
  if (await google.getAttribute("aria-expanded") !== "true") await google.click();
  return main.getByRole("combobox", { name: "Workflow profile", exact: true });
}
async function selectToggleOption(group, label) {
  const option = toggleOption(group, label);
  if (await option.getAttribute("aria-checked") !== "true") await option.click();
  assert.equal(await option.getAttribute("aria-checked"), "true", `${label} is selected`);
}
try {
  await main.goto(base);
  await main.getByRole("heading", { name: "Collect metadata", exact: true }).first().waitFor({ timeout: 120000 });
  assert.deepEqual(await rootState(main), { mode: "dark", contrast: "medium", dark: true, background: "#212121" });
  assert.equal(await main.evaluate(() => document.documentElement.dataset.palette), "calcite");
  assert.equal(await main.evaluate(() => localStorage.getItem("panoon.theme.v2")), "system");
  results.push("fresh Calcite/system/medium main window (dark OS)");
  const batch = main.locator("#area-batch-name");
  await batch.evaluate(element => { element.dataset.qaMounted = "retained"; });
  await nav("Process metadata"); await nav("Download images"); await nav("Collect metadata");
  assert.equal(await batch.getAttribute("data-qa-mounted"), "retained");
  results.push("area DOM input remains mounted across metadata/download navigation");
  const start = await context.newPage(); await start.goto(`${base}/?window=start`); await start.locator(".start-screen").waitFor();
  // Exercise the actual StartView in a props fixture; native IPC stays separate.
  const startView = await context.newPage(); await startView.goto(`${base}/.integration/theme-start.html`);
  await startView.getByRole("button", {name:"New project",exact:true}).waitFor();
  const progress = await context.newPage(); await progress.goto(`${base}/?window=progress`); await progress.locator(".download-progress-overlay").waitFor();
  const feedback = await context.newPage(); await feedback.goto(`${base}/.integration/theme-feedback.html`); await feedback.getByRole("button", { name: "Show success", exact: true }).waitFor();
  await nav("Preferences");
  const paletteGroup = main.getByRole("radiogroup", { name: "Color palette", exact: true });
  const calciteModeGroup = main.getByRole("radiogroup", { name: "Calcite theme", exact: true });
  assert.equal(await main.getByRole("radiogroup", { name: "Background contrast", exact: true }).count(), 0, "Calcite does not expose Everforest contrast controls");
  assert.equal(await main.getByRole("combobox", { name: "Catppuccin flavor", exact: true }).count(), 0, "Calcite does not expose Catppuccin flavor controls");
  for (const mode of ["dark", "light"]) {
    await selectToggleOption(calciteModeGroup, mode === "dark" ? "Dark" : "Light");
    for (const page of [main, start, startView, progress, feedback]) {
      await waitTheme(page, mode, "medium");
      assert.equal((await rootState(page)).background.toLowerCase(), mode === "dark" ? "#212121" : "#f7f7f7");
      assert.equal(await page.evaluate(() => document.documentElement.dataset.palette), "calcite");
    }
    await assertWorkbenchSurfaces(main, `Calcite ${mode}`);
    await feedback.getByRole("button", { name: "Show success", exact: true }).click();
    await feedback.locator('.app-toast[data-tone="success"]').first().waitFor();
    assert.equal(await toastMode(feedback), mode);
    await (await showWorkflowProfile()).click();
    await main.getByRole("option").first().waitFor();
    await main.screenshot({ path: path.join(artifacts, `preferences-calcite-${mode}-select.png`), animations: "disabled" });
    await main.keyboard.press("Escape");
    await main.getByRole("radio", { name: "Appearance and language", exact: true }).click();
    await feedback.screenshot({ path: path.join(artifacts, `feedback-calcite-${mode}.png`), animations: "disabled" });
    results.push(`Calcite ${mode}: official Select opens, neutral source background, multi-window sync and matching toast mode`);
  }
  await selectToggleOption(calciteModeGroup, "System");
  await selectToggleOption(paletteGroup, "Everforest");
  for (const page of [main, start, startView, progress, feedback]) await waitTheme(page, "dark", "medium");
  const modeGroup = main.getByRole("radiogroup", { name: "Everforest theme", exact: true });
  const contrastGroup = main.getByRole("radiogroup", { name: "Background contrast", exact: true });
  const expected = {"dark-hard":"#272e33","dark-medium":"#2d353b","dark-soft":"#333c43","light-hard":"#fffbef","light-medium":"#fdf6e3","light-soft":"#f3ead3"};
  for (const mode of ["dark", "light"]) for (const contrast of ["hard", "medium", "soft"]) {
    await selectToggleOption(modeGroup, mode === "dark" ? "Dark" : "Light");
    const contrastOption = toggleOption(contrastGroup, contrast[0].toUpperCase() + contrast.slice(1));
    await selectToggleOption(contrastGroup, contrast[0].toUpperCase() + contrast.slice(1));
    for (const page of [main,start,startView,progress,feedback]) { await waitTheme(page, mode, contrast); assert.equal((await rootState(page)).background, expected[`${mode}-${contrast}`]); }
    await assertWorkbenchSurfaces(main, `Everforest ${mode}/${contrast}`);
    assert.equal(await contrastOption.getAttribute("aria-checked"), "true");
    await main.screenshot({ path: path.join(artifacts, `preferences-${mode}-${contrast}.png`) });
    await start.screenshot({ path: path.join(artifacts, `start-${mode}-${contrast}.png`) });
    await startView.screenshot({ path: path.join(artifacts, `start-expanded-${mode}-${contrast}.png`), animations:"disabled" });
    await progress.screenshot({ path: path.join(artifacts, `progress-${mode}-${contrast}.png`) });
    await feedback.getByRole("button", { name: "Show success", exact: true }).click();
    await feedback.locator('.app-toast[data-tone="success"]').first().waitFor();
    assert.equal(await toastMode(feedback), mode);
    await feedback.getByRole("button", { name: "Open details", exact: true }).click();
    await feedback.getByRole("dialog").waitFor();
    await feedback.screenshot({ path: path.join(artifacts, `feedback-${mode}-${contrast}.png`), animations:"disabled" });
    await feedback.keyboard.press("Escape");
    await feedback.getByRole("dialog").waitFor({ state: "hidden" });
    results.push(`${mode}/${contrast}: preferences, start landing/expanded fixture, progress, toast/dialog and cross-window storage sync`);
  }
  await selectToggleOption(modeGroup, "System");
  await main.emulateMedia({ colorScheme: "dark" }); await waitTheme(main,"dark","soft");
  await main.emulateMedia({ colorScheme: "light" }); await waitTheme(main,"light","soft");
  results.push("system mode follows live OS media changes without losing contrast");
  // The actual Preferences surface controls all three palette families. Keep an
  // Everforest selection while Catppuccin forces the appropriate light/dark
  // class; it must not overwrite the remembered Everforest mode or contrast.
  await selectToggleOption(modeGroup, "Dark");
  await selectToggleOption(contrastGroup, "Hard");
  await selectToggleOption(paletteGroup, "Catppuccin");
  const flavorSelect = main.getByRole("combobox", { name: "Catppuccin flavor", exact: true });
  await flavorSelect.click();
  assert.deepEqual(await main.getByRole("option").allTextContents(), ["Latte", "Frappé", "Macchiato", "Mocha"]);
  await main.keyboard.press("Escape");
  assert.equal(await modeGroup.count(), 0, "Catppuccin replaces the Everforest-specific controls");
  const busyView = await context.newPage();
  await busyView.setViewportSize({ width: 900, height: 600 });
  await busyView.goto(`${base}/.integration/theme-start.html`);
  await busyView.getByRole("button", { name: "New project", exact: true }).click();
  await busyView.locator(".start-busy-overlay").waitFor();
  for (const flavor of ["mocha", "macchiato", "frappe", "latte"]) {
    await selectItem(main, flavorSelect, {latte:"Latte",frappe:"Frappé",macchiato:"Macchiato",mocha:"Mocha"}[flavor]);
    for (const page of [main, start, startView, progress, feedback, busyView]) await waitCatppuccin(page, flavor);
    await assertWorkbenchSurfaces(main, `Catppuccin ${flavor}`);
    assert.deepEqual(await main.evaluate(() => ({ mode: localStorage.getItem("panoon.theme.v2"), contrast: localStorage.getItem("panoon.contrast.v1") })), { mode: "dark", contrast: "hard" }, "Catppuccin keeps Everforest preferences");
    await feedback.getByRole("button", { name: "Show success", exact: true }).click();
    await feedback.locator('.app-toast[data-tone="success"]').first().waitFor();
    assert.equal(await toastMode(feedback), flavor === "latte" ? "light" : "dark", "The toast follows the forced Catppuccin mode");
    await assertStartSurface(busyView, { busy: true });
    await main.screenshot({ path: path.join(artifacts, `preferences-catppuccin-${flavor}.png`), animations: "disabled" });
    await busyView.screenshot({ path: path.join(artifacts, `start-busy-catppuccin-${flavor}.png`), animations: "disabled" });
    await feedback.screenshot({ path: path.join(artifacts, `feedback-catppuccin-${flavor}.png`), animations: "disabled" });
    results.push(`Catppuccin ${flavor}: Preferences selection, official base color, class/color-scheme, multi-window storage sync, toast mode and continuous-media busy surface`);
  }
  await main.setViewportSize({ width: 390, height: 900 });
  assert(await main.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "Catppuccin palette/flavor controls fit a 390px viewport");
  await main.screenshot({ path: path.join(artifacts, "preferences-catppuccin-latte-390px.png"), animations: "disabled" });
  await main.setViewportSize({ width: 1440, height: 1000 });
  await main.reload();
  await waitCatppuccin(main, "latte");
  await nav("Preferences");
  assert.equal(await flavorSelect.textContent(), "Latte", "Flavor survives a full application refresh");
  assert.equal(await toggleOption(paletteGroup, "Catppuccin").getAttribute("aria-checked"), "true");
  const reopened = await context.newPage();
  await reopened.goto(`${base}/.integration/theme-feedback.html`);
  await waitCatppuccin(reopened, "latte");
  await reopened.getByRole("button", { name: "Show success", exact: true }).click();
  assert.equal(await toastMode(reopened), "light", "A new window starts in the persisted Latte mode");
  await reopened.close();
  await selectToggleOption(paletteGroup, "Everforest");
  for (const page of [main, start, startView, progress, feedback, busyView]) await waitTheme(page, "dark", "hard");
  assert.equal((await rootState(main)).background, "#272e33");
  assert.equal(await toggleOption(modeGroup, "Dark").getAttribute("aria-checked"), "true");
  assert.equal(await toggleOption(contrastGroup, "Hard").getAttribute("aria-checked"), "true");
  await busyView.setViewportSize({ width: 620, height: 380 });
  await assertStartSurface(busyView, { busy: true });
  await busyView.screenshot({ path: path.join(artifacts, "start-busy-everforest-620x380.png"), animations: "disabled" });
  await busyView.close();
  results.push("Catppuccin persists across refresh/new windows, Latte forces light toast mode, and switching back restores Everforest dark/hard");
  results.push("Actual StartBusyOverlay stays in the same native-sized shell with a translucent media scrim, project reading indicator and Progress, rounded clipping and visible close control; StartView disabled prop blocks project actions (native IPC/inert not exercised)");
  await selectToggleOption(modeGroup, "Dark");
  await selectToggleOption(contrastGroup, "Medium");
  for (const [compact, width, height] of [[false, 304, 94], [true, 146, 50]]) {
    if (compact) await progress.locator(".download-progress-size").click();
    await progress.setViewportSize({ width, height });
    await progress.locator(`[data-slot="card"][data-compact="${compact}"]`).waitFor();
    assert.equal(await progress.locator(".runtime-diagnostics-access").count(), 0, "Small progress windows keep diagnostics in the main app instead of overlapping window controls");
    const controls = await progress.locator(".download-progress-heading, .download-progress-size, .download-progress-dismiss").evaluateAll(elements => elements.map(element => {
      const rect = element.getBoundingClientRect();
      return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom };
    }));
    assert(controls.every(rect => rect.x >= 0 && rect.y >= 0 && rect.right <= width + 1 && rect.bottom <= height + 1), `Progress controls fit ${width}x${height}: ${JSON.stringify(controls)}`);
    if (!compact) {
      const bar = progress.getByRole("progressbar");
      assert.equal(await bar.getAttribute("aria-valuenow"), "42");
      assert.equal(await bar.getAttribute("aria-valuemax"), "100");
      assert.equal(await bar.isVisible(), true);
    }
    await progress.screenshot({ path: path.join(artifacts, `progress-window-${compact ? "compact" : "expanded"}.png`), animations: "disabled" });
  }
  results.push("official progress Card fits expanded 304x94 and compact 146x50 windows with reachable controls and numeric progress semantics");
  for (const label of ["Collect metadata","Process metadata","Download images","Nodes","Activity","Agent","About","Preferences"]) {
    await nav(label);
    const slug = label.toLowerCase().replaceAll(" ","-");
    await main.screenshot({path:path.join(artifacts, `page-${slug}.png`),animations:"disabled"});
    assert.equal(await main.locator('[aria-current="page"]').innerText(), label);
    for (const width of [900,390]) {
      await main.setViewportSize({width,height:900});
      await main.screenshot({path:path.join(artifacts, `${slug}-${width}px.png`),animations:"disabled"});
      assert(await main.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${label} at ${width}px has no root horizontal overflow`);
      if (label === "Preferences") {
        // Since 0.6.0 the active profile is the Workflow profile Select, not a Badge.
        assert.equal(await (await showWorkflowProfile()).evaluate(element => {
          const box = element.getBoundingClientRect();
          return box.width > 40 && box.left >= -1 && box.right <= innerWidth + 1 && element.textContent.trim().length > 0;
        }), true, "Active workflow profile remains readable at narrow widths");
      }
    }
    await main.setViewportSize({width:1440,height:1000});
  }
  results.push("all eight navigation views render with aria-current and fit 900px/390px viewports");
  await startView.setViewportSize({width:390,height:700});
  await startView.screenshot({path:path.join(artifacts,"start-mobile.png"),animations:"disabled"});
  assert(await startView.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "390px expanded start has no horizontal overflow");
  results.push("900px and 390px shell stays within viewport");
  await start.evaluate(() => localStorage.removeItem("panoon.theme.v2")); await waitTheme(main,"light","medium");
  await start.evaluate(() => localStorage.clear()); await waitTheme(main,"light","medium");
  await main.waitForFunction(() => document.documentElement.dataset.palette === "calcite");
  assert.equal((await rootState(main)).background.toLowerCase(), "#f7f7f7");
  results.push("cross-window remove/clear resets defaults without reviving v1");
  writeFileSync(path.join(artifacts,"browser.json"),JSON.stringify({results,errors,requestFailures,fixtureRequests,unexpectedFixtureRequests,mocks:"real HTTP UI fixture for health/version, empty distributed jobs/workers, and proxy discovery; map tile images, expanded/busy StartView props and feedback fixture. Preferences, theme provider, actual StartBusyOverlay and HTTP transport are real; Rust service, StartWindow IPC/inert and native window integration are outside this test.",screenshots:30+8+16+1+2+12+1+1+4},null,2));
  assert.deepEqual(errors, []);
  assert.deepEqual(requestFailures, [], "No failed requests in browser acceptance");
  assert.deepEqual(unexpectedFixtureRequests, [], "Only declared HTTP fixture endpoints are requested");
  console.log(JSON.stringify({contract:"everforest-ui-browser-v1",passed:results.length,results,errors}));
} catch (error) {
  const pages = await Promise.all(context.pages().map(async page => ({
    url: page.url(),
    body: await page.locator("body").innerText().catch(() => "Page unavailable"),
  })));
  writeFileSync(path.join(artifacts, "browser-failure.json"), JSON.stringify({ message: String(error), results, errors, requestFailures, pages }, null, 2));
  throw error;
} finally {
  await browser.close(); await server?.close();
  await new Promise((resolve, reject) => backend.close(error => error ? reject(error) : resolve()));
  if (previousServiceUrl === undefined) delete process.env.VITE_PANOON_SERVICE_URL;
  else process.env.VITE_PANOON_SERVICE_URL = previousServiceUrl;
}
