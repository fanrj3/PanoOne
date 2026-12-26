// Real AboutView and official shadcn components; only platform/action boundaries are mocked.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import tailwindcss from "@tailwindcss/vite";
const root = process.cwd();
const appVersion = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const out = path.resolve(".integration/preferences-about-refinement");
mkdirSync(out, { recursive: true });
const labels = JSON.parse(readFileSync(path.join(root, "src/i18n/locales/en.json"), "utf8")).about;
const zh = JSON.parse(readFileSync(path.join(root, "src/i18n/locales/zh.json"), "utf8")).about;
const fixture = String.raw `
import React, { useEffect, useState } from "react"; import { createRoot } from "react-dom/client"; import { AboutView } from "/src/views/AboutView.tsx";
import "/src/styles.css";
const language = new URLSearchParams(location.search).get("language") === "zh" ? "zh" : "en";
const labels = language === "zh" ? ${JSON.stringify(zh)} : ${JSON.stringify(labels)};
function App() {
  const [,refresh] = useState(0);
  const f = globalThis.__f;
  useEffect(() => {
    f.ready = true;
    f.setVersionMode = m => { f.versionMode = m; refresh(x => x + 1); };
    f.setUpdate = s => globalThis.__s.publish(s);
  }, []);
  return <main style={{padding:24, height:"100vh", overflow:"auto"}}>
    <AboutView aboutLabels={labels} commonLabels={{appName:"PanoOne"}} language={language}
      onShowToast={(tone,title,description)=>f.toasts.push({tone,title,description})}
      onPreloadActivity={()=>{}} onOpenDiagnostics={()=>f.diags++} onPreloadAIIntegration={()=>{}} onOpenAIIntegration={()=>{}}/>
  </main>;
}
createRoot(document.getElementById("root")).render(<App/>);
`;
const invoke = `
export const isTauri = () => true;
export async function invoke(command, args) {
  const f = globalThis.__f;
  if (command === "open_external_url") {
    if (f.linkError) throw Error("browser unavailable");
    f.links.push(args.url);
    return;
  }
  if (command !== "get_app_version") throw Error("unexpected command: " + command);
  if (f.versionMode === "error") throw Error("version service unavailable");
  return {name:"PanoOne",version:${JSON.stringify(appVersion)},buildId:"qa-build"};
}`;
const clipboard = `const writeClipboardText=async value=>{globalThis.__f.clipboard=value;if(globalThis.__f.clipboardMode==="error")throw Error("clipboard denied")};export {writeClipboardText};`;
const updates = `let s={state:"idle",version:"",error:"",errorStage:"",checkedAtMillis:0,noticeDismissed:false,phase:"",percent:0,downloadedBytes:0,totalBytes:0,revision:0};const ls=new Set();const updateRuntimeStore={getSnapshot:()=>s,subscribe:l=>(ls.add(l),()=>ls.delete(l)),publish:n=>(s={...s,...n,revision:s.revision+1},ls.forEach(l=>l()),s)};globalThis.__s=updateRuntimeStore;const checkForUpdates=async()=>{};const installAvailableUpdate=async()=>false;export{checkForUpdates,installAvailableUpdate,updateRuntimeStore};`;
writeFileSync(path.join(out, "fixture.tsx"), fixture);
const plugin = { name: "about-qa", enforce: "pre", resolveId(source, importer) { const i = String(importer || "").replaceAll("\\", "/"); if (source.endsWith("/invoke") && (i.includes("/src/views/") || i.endsWith("/src/lib/projectLinks.ts")))
        return "\0invoke"; if (source.endsWith("../lib/clipboard") && i.includes("/src/views/"))
        return "\0clipboard"; if (source.endsWith("../controllers/updateController") && i.includes("/src/views/"))
        return "\0updates"; }, load(id) { return { "\0invoke": invoke, "\0clipboard": clipboard, "\0updates": updates, "\0fixture": fixture }[id]; }, configureServer(server) { server.middlewares.use((req, res, next) => { if (req.url?.split("?")[0] === "/__fixture.html") {
        res.setHeader("content-type", "text/html");
        res.end('<!doctype html><html data-theme="light" data-palette="calcite"><body><div id="root"></div><script type="module" src="/.integration/preferences-about-refinement/fixture.tsx"></script></body></html>');
        return;
    } next(); }); } };
const executablePath = process.env.PANOON_BROWSER_PATH || ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
if (!executablePath)
    throw Error("No installed Chrome or Edge found");
const server = await createServer({ configFile: false, root, plugins: [plugin, tailwindcss()], resolve: { alias: { "@": path.join(root, "src") } }, esbuild: { jsx: "automatic" }, logLevel: "error", server: { host: "127.0.0.1", port: 0, hmr: false, watch: { ignored: ["**/src-tauri/**", "**/.integration/**"] } } });
let browser;
const tests = [];
const errors = [];
try {
    // Vite treats port 0 as its default (5173), which can be reserved on Windows.
    await new Promise((resolve, reject) => {
        server.httpServer.once("error", reject);
        server.httpServer.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.httpServer.address();
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 960, height: 720 } });
    page.setDefaultTimeout(8000);
    page.on("pageerror", e => errors.push(e.message));
    await page.addInitScript(() => {
        globalThis.__f = { ready: false, versionMode: location.search ? "ok" : "error", clipboardMode: "ok", toasts: [], diags: 0, links: [] };
    });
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
    const docs = "https://fanrj3.github.io/PanoOne-docs/";
    await run("English documentation uses the published English site", async () => {
        await page.getByRole("button", { name: labels.documentation, exact: true }).click();
        assert.deepEqual(await page.evaluate(() => globalThis.__f.links), [docs + "en/"]);
    });
    await page.goto(`http://127.0.0.1:${port}/__fixture.html?language=zh`);
    await page.waitForFunction(() => globalThis.__f?.ready);
    await run("an unpublished channel shows neither an error nor a false up-to-date claim", async () => {
        await page.evaluate(() => globalThis.__f.setUpdate({ state: "unpublished", checkedAtMillis: Date.now() }));
        await page.getByText(zh.noStableRelease, { exact: true }).waitFor();
        assert.equal(await page.getByText(zh.upToDate, { exact: true }).count(), 0);
        assert.equal(await page.locator(".about-update [role=alert]").count(), 0);
        assert.equal(await page.getByRole("button", { name: zh.checkForUpdates }).isEnabled(), true);
    });
    await page.getByText(appVersion, { exact: true }).waitFor();
    const button = name => page.getByRole("button", { name, exact: true });
    const repo = "https://github.com/fanrj3/PanoOne";
    await run("project links fit desktop and narrow screens", async () => {
        for (const width of [1068, 375, 320]) {
            await page.setViewportSize({ width, height: 820 });
            await page.evaluate(() => document.fonts.ready);
            await page.screenshot({ path: path.join(out, `about-${width}.png`), animations: "disabled" });
            const overflow = await page.locator(".about-project-links, .about-star, .about-project-links button, .about-star button")
                .evaluateAll(elements => elements.filter(el => {
                    const bounds = el.getBoundingClientRect();
                    return bounds.left < 0 || bounds.right > innerWidth || el.scrollWidth > el.clientWidth + 1;
                }).map(el => el.outerHTML.slice(0, 120)));
            assert.deepEqual(overflow, [], `overflow at ${width}px: ${overflow.join(", ")}`);
        }
    });
    await run("repository, release history, Chinese documentation and Star open the correct targets", async () => {
        for (const label of ["fanrj3/PanoOne", zh.releases, zh.documentation, zh.starAction]) await button(label).click();
        assert.deepEqual(await page.evaluate(() => globalThis.__f.links), [repo, repo + "/releases", docs, repo]);
        await page.evaluate(() => { globalThis.__f.linkError = true; });
        await button(zh.documentation).click();
        await page.waitForFunction(title => globalThis.__f.toasts.some(t => t.tone === "error" && t.title === title), zh.documentationFailed);
        await button(zh.releases).click();
        await page.waitForFunction(title => globalThis.__f.toasts.some(t => t.tone === "error" && t.title === title), zh.githubLinkFailed);
    });
    await run("dismissing Star survives reload without hiding project links", async () => {
        await button(zh.dismissStar).click();
        await page.locator(".about-star").waitFor({ state: "hidden" });
        await page.reload();
        await button("fanrj3/PanoOne").waitFor();
        await button(zh.releases).waitFor();
        await button(zh.documentation).waitFor();
        assert.equal(await button(zh.starAction).count(), 0);
        assert.equal(await page.locator(".about-star").count(), 0);
    });
    await run("web runtime opens documentation in a browser tab without native IPC", async () => {
        await page.evaluate(() => {
            globalThis.__PANOON_WEB__ = true;
            window.open = (...args) => { globalThis.__f.opened = args; return null; };
        });
        await button(zh.documentation).click();
        assert.deepEqual(await page.evaluate(() => globalThis.__f.opened), [docs, "_blank", "noopener,noreferrer"]);
        assert.deepEqual(await page.evaluate(() => globalThis.__f.links), []);
    });
    const report = { tests, errors, limitations: ["Real AboutView and application styles run in Vite; invoke, clipboard and update controller boundaries are mocked. No native window or remote downloads are exercised."] };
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
