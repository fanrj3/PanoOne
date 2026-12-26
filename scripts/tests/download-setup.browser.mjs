// Run after npm run build. Use the real setup and source components, with no file or token writes.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createAgentFixtureServer } from "./agent-browser-fixture.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const output = path.join(root, ".integration/download-setup");
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, "fixture.html"), `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head>
<body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>`);
writeFileSync(path.join(output, "fixture.tsx"), `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { DownloadView } from "../../src/views/DownloadView";
import { defaultConfig } from "../../src/lib/appStorage";
import { loadI18nResource } from "../../src/i18n";
import { AppThemeProvider } from "../../src/components/AppThemeProvider";
const language = new URLSearchParams(location.search).get("lang") || "zh";
document.documentElement.lang = language;
window.isTauri = true;
window.__TAURI_INTERNALS__ = {
  invoke: async command => {
    if (command === "get_mapillary_credential_status") return "absent";
    throw new Error("Unexpected native call: " + command);
  },
};
const noop = () => {};
const runtimeStore = {subscribe: () => noop, getStateSnapshot: () => "idle"};
function Form({ resource }) {
  const [config, set] = useState({...defaultConfig, provider: "mapillary", workspaceRoot: "", outputDir: "D:/Projects/City/images"});
  const [taskName,setTaskName] = useState("");
  const controller = {runtimeStore, taskName, setTaskName, hasSources: Boolean(config.inlinePanoids),
    hasOutput: Boolean(config.outputDir), unknownTemplateTokens: [], workerPromptOpen:false, workMode:"local", canStart:false};
  return <AppThemeProvider><div className="session-workspace" data-view="download">
    <DownloadView config={config} sourcePlugins={null} onSetConfig={set} busy={false} language={language}
      resource={resource} controller={controller} showFeedback={false} onNavigate={noop} onPreloadPreferences={noop}/>
  </div></AppThemeProvider>;
}
loadI18nResource(language).then(resource => createRoot(document.getElementById("root")).render(<Form resource={resource}/>));
`);
const server = await createAgentFixtureServer({root, server: {host:"127.0.0.1",port:0},
  optimizeDeps: {entries:[".integration/download-setup/fixture.html"]},
  stylesheets: ["App","SessionWorkspace","MapillaryCredentialField","DownloadView"]});
let browser;
try {
  await server.listen();
  const executablePath = process.env.PANOON_BROWSER_PATH || [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
  assert(executablePath, "Set PANOON_BROWSER_PATH to an installed Chromium browser");
  browser = await chromium.launch({executablePath, headless:true});
  const page = await browser.newPage({reducedMotion:"reduce"});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(4500);
  for (const lang of ["zh","en","es","ja"]) {
    await page.goto("http://127.0.0.1:" + server.address().port + "/.integration/download-setup/fixture.html?lang=" + lang);
    await page.locator("#mapillary-input-mode").waitFor();
    await page.locator('[data-mapillary-credential="empty"] input').waitFor();
    for (const width of [922,729,520,320]) {
      await page.setViewportSize({width,height:820});
      const result = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        return {
          overflow:document.documentElement.scrollWidth - innerWidth,
          headers:["#imagery-provider","#mapillary-size","#mapillary-input-mode"].map(s=>rect(s).top),
          bottom:Math.round(rect(".launch-primary").bottom),
          clipped:[...document.querySelectorAll("button,input,textarea")].filter(el => {
            const r=el.getBoundingClientRect();
            return r.width && (r.right>innerWidth+1 || r.left < -1);
          }).map(el=>el.id || el.innerText)
        };
      });
      assert(result.overflow<=1, JSON.stringify({lang,width,result}));
      assert.deepEqual(result.clipped,[]);
      if (width>=640) assert.equal(new Set(result.headers).size,1);
      if (width===320) assert(result.headers[0]<result.headers[1] && result.headers[1]<result.headers[2]);
      if (lang==="zh" && width===729) assert(result.bottom<750, JSON.stringify(result));
      if (lang==="zh" || lang==="es") await page.screenshot({path:path.join(output,lang+"-"+width+".png"),fullPage:true});
      console.log(lang,width,result.bottom);
    }
    await page.locator("#mapillary-input-mode").click();
    await page.getByRole("option").last().click();
    await page.locator("#mapillary-bound-3").waitFor();
    assert.equal(await page.locator("#inline-panoids").count(),0);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser?.close();
  await server.close();
}
