// Actual next-themes/React integration with unavailable or read-only storage.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const artifacts = path.resolve(".integration/everforest-ui");
mkdirSync(artifacts, { recursive: true });
writeFileSync(path.resolve(".integration/theme-storage.html"), '<!doctype html><html lang="en"><head><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/.integration/theme-storage.tsx"></script></body></html>');
writeFileSync(path.resolve(".integration/theme-storage.tsx"), `import React from 'react';
import {createRoot} from 'react-dom/client';import {useTheme} from 'next-themes';
import {AppThemeProvider,useThemeContrast,usePalettePreferences} from '../src/components/AppThemeProvider';
import {DesktopTitleBar} from '../src/views/AppChrome';
import {Button} from '../src/components/ui/button';import '../src/styles.css';
function Fixture(){const {theme,resolvedTheme,forcedTheme,setTheme}=useTheme();const {contrast,setContrast}=useThemeContrast();const {palette,setPalette,flavor,setFlavor}=usePalettePreferences();return <main style={{padding:32}}><output data-testid="mode">{theme}</output><output data-testid="resolved">{resolvedTheme}</output><output data-testid="forced">{forcedTheme??'released'}</output><output data-testid="contrast">{contrast}</output><output data-testid="palette">{palette}</output><output data-testid="flavor">{flavor}</output><Button onClick={()=>setTheme('light')}>Light</Button><Button onClick={()=>setTheme('dark')}>Dark</Button><Button onClick={()=>setTheme('system')}>System</Button><Button onClick={()=>setContrast('soft')}>Soft</Button><Button onClick={()=>setPalette('calcite')}>Calcite</Button><Button onClick={()=>setPalette('everforest')}>Everforest</Button><Button onClick={()=>setPalette('catppuccin')}>Catppuccin</Button><Button onClick={()=>setFlavor('latte')}>Latte</Button><Button onClick={()=>setFlavor('mocha')}>Mocha</Button></main>}
createRoot(document.getElementById('root')).render(<React.StrictMode><AppThemeProvider>
  {window.isTauri && <DesktopTitleBar resource={{}}/>}
  <Fixture/>
</AppThemeProvider></React.StrictMode>);`);
const server = process.env.PANOON_UI_URL ? null : await createServer({ server: { host: "127.0.0.1", port: 1425, strictPort: true, hmr: false } });
await server?.listen();
const base = process.env.PANOON_UI_URL || "http://127.0.0.1:1425";
const executablePath = process.env.PANOON_BROWSER_PATH || ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
const browser = await chromium.launch({ executablePath, headless: true });
const errors = [], results = [];
let activeScenario = "not started", activePage;

try {
  for (const scenario of [
    { name: "macOS light app on a dark system", mac: true, seed: "light", system: "dark", expected: "light" },
    { name: "fresh system light", expected: "light", system: "light", fresh: true },
    { name: "fresh system dark", expected: "dark", system: "dark", fresh: true },
    { name: "explicit Everforest selection", palette: "everforest", seed: "dark", expected: "dark" },
    { name: "invalid spaced v2 with read-only storage", seed: "invalid theme", readonly: true, expected: "light" },
    { name: "invalid plain v2 with read-only storage", seed: "neon", readonly: true, expected: "light" },
    { name: "legacy light with read-only storage", legacy: "light", readonly: true, expected: "light" },
    { name: "system light with read-only storage", seed: "system", readonly: true, expected: "light", system: "light" },
    { name: "system dark with read-only storage", seed: "system", readonly: true, expected: "dark", system: "dark" },
    { name: "blocked storage reads and writes", seed: "invalid theme", blocked: true, expected: "light" },
  ]) {
    const context = await browser.newContext({
      colorScheme: scenario.system || "light",
      userAgent: scenario.mac ? "Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/605.1.15" : undefined,
    });
    if (scenario.mac) {
      await context.addInitScript(() => {
        window.isTauri = true;
        window.nativeThemes = [];
        window.__TAURI_INTERNALS__ = {
          async invoke(command, args) {
            if (command === "plugin:app|set_app_theme") window.nativeThemes.push(args.theme);
          },
        };
      });
    }
    activeScenario = scenario.name;
    context.setDefaultNavigationTimeout(120000);
    const page = await context.newPage();
    activePage = page;
    page.on("pageerror", (error) => errors.push({ scenario: scenario.name, message: error.message }));
    page.on("console", (message) => { if (message.type() === "error") errors.push({ scenario: scenario.name, message: message.text() }); });
    await context.addInitScript(({ seed, legacy, readonly, blocked, fresh, palette }) => {
      if (seed) localStorage.setItem("panoon.theme.v2", seed);
      if (legacy) localStorage.setItem("panoon.theme.v1", legacy);
      if (palette) localStorage.setItem("panoon.palette.v1", palette);
      if (!fresh) localStorage.setItem("panoon.contrast.v1", "hard");
      if (readonly || blocked) Storage.prototype.setItem = function () { throw new DOMException("Storage is read-only", "SecurityError"); };
      if (blocked) Storage.prototype.getItem = function () { throw new DOMException("Storage is unavailable", "SecurityError"); };
    }, scenario);
    await page.goto(`${base}/.integration/theme-storage.html`);
    await page.getByTestId("forced").getByText("released", { exact: true }).waitFor();
    const initial = await page.evaluate(() => ({ theme: document.documentElement.dataset.theme, palette: document.documentElement.dataset.palette, background: getComputedStyle(document.documentElement).getPropertyValue("--background").trim().toLowerCase(), contrast: document.documentElement.dataset.contrast, dark: document.documentElement.classList.contains("dark"), classes: [...document.documentElement.classList] }));
    assert.equal(initial.theme, scenario.expected, scenario.name);
    if (scenario.mac) assert.equal(await page.evaluate(() => window.nativeThemes[0]), "light");
    assert.equal(initial.dark, scenario.expected === "dark", scenario.name);
    assert.equal(initial.palette, scenario.palette || "calcite", scenario.name);
    if (initial.palette === "calcite") assert.equal(initial.background, scenario.expected === "dark" ? "#212121" : "#f7f7f7", scenario.name);
    assert.equal(initial.contrast, scenario.blocked || scenario.fresh ? "medium" : "hard", scenario.name);
    assert(initial.classes.every((name) => ["dark", "light"].includes(name)), `Unexpected class ${initial.classes.join(" ")}`);

    await page.getByRole("button", { name: "Light", exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light" && !document.documentElement.classList.contains("dark"));
    await page.getByRole("button", { name: "Dark", exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark" && document.documentElement.classList.contains("dark"));
    if (scenario.mac) assert.equal(await page.evaluate(() => window.nativeThemes.at(-1)), "dark");
    await page.getByRole("button", { name: "Soft", exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.contrast === "soft");
    await page.getByRole("button", { name: "System", exact: true }).click();
    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    if (scenario.mac) assert.equal(await page.evaluate(() => window.nativeThemes.at(-1)), null, "System must release the native override");
    assert.equal(await page.getByTestId("contrast").textContent(), "soft");
    for (const palette of ["everforest", "calcite"]) {
      await page.getByRole("button", { name: palette === "calcite" ? "Calcite" : "Everforest", exact: true }).click();
      await page.waitForFunction(expected => document.documentElement.dataset.palette === expected, palette);
      assert.equal(await page.getByTestId("mode").textContent(), "system");
      assert.equal(await page.getByTestId("contrast").textContent(), "soft");
    }
    await page.getByRole("button", { name: "Catppuccin", exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.palette === "catppuccin" && document.documentElement.dataset.theme === "dark");
    await page.getByRole("button", { name: "Latte", exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.flavor === "latte" && document.documentElement.dataset.theme === "light");
    if (scenario.mac) assert.equal(await page.evaluate(() => window.nativeThemes.at(-1)), "light");
    await page.getByRole("button", { name: "Calcite", exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.palette === "calcite" && document.documentElement.dataset.theme === "dark");
    if (scenario.mac) assert.equal(await page.evaluate(() => window.nativeThemes.at(-1)), null);
    assert.equal(await page.getByTestId("mode").textContent(), "system");
    assert.equal(await page.getByTestId("contrast").textContent(), "soft");
    assert.equal(await page.getByTestId("flavor").textContent(), "latte");
    await page.getByRole("button", { name: "Catppuccin", exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    await page.getByRole("button", { name: "Mocha", exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.flavor === "mocha" && document.documentElement.dataset.theme === "dark");
    if (scenario.mac) assert.equal(await page.evaluate(() => window.nativeThemes.at(-1)), "dark");
    results.push(`${scenario.name}: safe startup; default or explicit palette retained; in-memory mode/contrast/system and Calcite/Everforest/Catppuccin round trips preserve settings`);
    await context.close();
  }
  assert.deepEqual(errors, [], "Storage fallback must not emit page or console errors");
  writeFileSync(path.join(artifacts, "theme-storage-report.json"), JSON.stringify({ results, errors }, null, 2));
  console.log(JSON.stringify({ results, errors }, null, 2));
} catch (error) {
  const state = await activePage?.evaluate(() => ({ dataset: { ...document.documentElement.dataset }, body: document.body.innerText })).catch(() => null);
  writeFileSync(path.join(artifacts, "theme-storage-failure.json"), JSON.stringify({ scenario: activeScenario, error: String(error), state, results, errors }, null, 2));
  throw error;
} finally {
  await browser.close();
  await server?.close();
}
