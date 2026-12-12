// Real AboutView and official shadcn components; only platform/action boundaries are mocked.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";
const root = process.cwd();
const appVersion = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const out = path.resolve(".integration/preferences-about-refinement");
mkdirSync(out, { recursive: true });
const labels = JSON.parse(readFileSync(path.join(root, "src/i18n/locales/en.json"), "utf8")).about;
const fixture = String.raw `
import React, { useEffect, useState } from "react"; import { createRoot } from "react-dom/client"; import { AboutView } from "/src/views/AboutView.tsx";
const labels = ${JSON.stringify(labels)};
function App(){ const [,refresh]=useState(0); const f=globalThis.__f; useEffect(()=>{f.ready=true;f.setVersionMode=m=>{f.versionMode=m;refresh(x=>x+1)};f.setUpdate=s=>{globalThis.__s.publish(s)};f.toast=(tone,title,description)=>{f.toasts.push({tone,title,description});refresh(x=>x+1)};f.openDiagnostics=()=>{f.diags++;refresh(x=>x+1)}},[]); return <main style={{padding:24}}><AboutView aboutLabels={labels} commonLabels={{appName:"PanoOne"}} language="en" onShowToast={f.toast} onPreloadActivity={()=>{}} onOpenDiagnostics={f.openDiagnostics} onPreloadAIIntegration={()=>{}} onOpenAIIntegration={()=>{}}/><div data-testid="diags">{f.diags}</div></main> } createRoot(document.getElementById("root")).render(<App/>);
`;
const invoke = `const invoke=async c=>{if(c!=="get_app_version")throw Error("unexpected");if(globalThis.__f.versionMode==="error")throw Error("version service unavailable");return {name:"PanoOne",version:${JSON.stringify(appVersion)},buildId:"qa-build"}}; const isTauri=()=>true; export {invoke,isTauri};`;
const clipboard = `const writeClipboardText=async value=>{globalThis.__f.clipboard=value;if(globalThis.__f.clipboardMode==="error")throw Error("clipboard denied")};export {writeClipboardText};`;
const updates = `let s={state:"idle",version:"",error:"",errorStage:"",checkedAtMillis:0,noticeDismissed:false,phase:"",percent:0,downloadedBytes:0,totalBytes:0,revision:0};const ls=new Set();const updateRuntimeStore={getSnapshot:()=>s,subscribe:l=>(ls.add(l),()=>ls.delete(l)),publish:n=>(s={...s,...n,revision:s.revision+1},ls.forEach(l=>l()),s)};globalThis.__s=updateRuntimeStore;const checkForUpdates=async()=>{};const installAvailableUpdate=async()=>false;export{checkForUpdates,installAvailableUpdate,updateRuntimeStore};`;
writeFileSync(path.join(out, "fixture.tsx"), fixture);
const plugin = { name: "about-qa", enforce: "pre", resolveId(source, importer) { const i = String(importer || "").replaceAll("\\\\", "/"); if (source.endsWith("../lib/invoke") && i.includes("/src/views/"))
        return "\0invoke"; if (source.endsWith("../lib/clipboard") && i.includes("/src/views/"))
        return "\0clipboard"; if (source.endsWith("../controllers/updateController") && i.includes("/src/views/"))
        return "\0updates"; }, load(id) { return { "\0invoke": invoke, "\0clipboard": clipboard, "\0updates": updates, "\0fixture": fixture }[id]; }, configureServer(server) { server.middlewares.use((req, res, next) => { if (req.url === "/__fixture.html") {
        res.setHeader("content-type", "text/html");
        res.end('<div id="root"></div><script type="module" src="/.integration/preferences-about-refinement/fixture.tsx"></script>');
        return;
    } next(); }); } };
const executablePath = process.env.PANOON_BROWSER_PATH || ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
if (!executablePath)
    throw Error("No installed Chrome or Edge found");
const server = await createServer({ configFile: false, root, plugins: [plugin], resolve: { alias: { "@": path.join(root, "src") } }, esbuild: { jsx: "automatic" }, logLevel: "error", server: { host: "127.0.0.1", port: 0, hmr: false, watch: { ignored: ["**/src-tauri/**", "**/.integration/**"] } } });
let browser;
const tests = [];
const errors = [];
try {
    await server.listen();
    const { port } = server.httpServer.address();
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 960, height: 720 } });
    page.on("pageerror", e => errors.push(e.message));
    await page.addInitScript(() => { globalThis.__f = { ready: false, versionMode: "error", clipboardMode: "ok", toasts: [], diags: 0 }; });
    await page.goto(`http://127.0.0.1:${port}/__fixture.html`, { waitUntil: "domcontentloaded", timeout: 120000 });
    await page.waitForFunction(() => globalThis.__f?.ready);
    const run = async (name, fn) => { try {
        await fn();
        tests.push({ name, pass: true });
    }
    catch (e) {
        tests.push({ name, pass: false, error: String(e) });
    } };
    await run("version error and retry", async () => { await page.getByRole("alert").getByText(labels.versionReadFailed).waitFor(); await page.evaluate(() => globalThis.__f.setVersionMode("ok")); await page.getByRole("button", { name: labels.retryVersion }).click(); await page.getByText(appVersion, { exact: true }).waitFor(); });
    await run("copy success and failure", async () => { await page.getByRole("button", { name: labels.copyVersionInfo }).click(); await page.getByText(labels.versionCopied, { exact: true }).waitFor(); assert((await page.evaluate(() => globalThis.__f.clipboard)).includes(appVersion)); await page.evaluate(() => globalThis.__f.clipboardMode = "error"); await page.getByRole("button", { name: labels.copyVersionInfo }).click(); await page.getByText(labels.copyVersionFailedHint, { exact: true }).waitFor(); });
    for (const [stage, title, action] of [["checking", labels.updateFailed, labels.retryCheck], ["downloading", labels.downloadFailed, labels.retryDownload], ["installing", labels.installFailed, labels.retryInstall]])
        await run(`update ${stage} recovery`, async () => { await page.evaluate(s => globalThis.__f.setUpdate({ state: "error", version: s === "checking" ? "" : "9.9.9", error: s + " detail", errorStage: s, phase: "" }), stage); await page.getByText(title, { exact: true }).waitFor(); await page.getByRole("button", { name: action }).waitFor(); const trigger = page.getByRole("button", { name: labels.updateDetails }); if (await trigger.getAttribute("aria-expanded") === "false")
            await trigger.click(); assert.equal(await page.getByRole("textbox", { name: labels.updateDetails }).inputValue(), `${stage} detail`); await page.getByRole("dialog", { name: labels.updateDetails }).getByRole("button", { name: labels.openDiagnostics }).click(); await page.keyboard.press("Escape"); });
    const report = { tests, errors, limitations: ["Real AboutView and shadcn components run in Vite; invoke, clipboard and update controller boundaries are mocked.", "Global application styles are omitted in this behavior-only harness; native screenshots provide visual evidence. No Tauri window, network, updater download or installation is exercised."] };
    writeFileSync(path.join(out, "browser-report.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    if (errors.length || tests.some(t => !t.pass))
        process.exitCode = 1;
}
catch (error) {
    writeFileSync(path.join(out, "browser-report.json"), JSON.stringify({ tests, errors, fatal: String(error) }, null, 2));
    console.error(error);
    process.exitCode = 1;
}
finally {
    await browser?.close().catch(() => { });
    await server.close().catch(() => { });
}
