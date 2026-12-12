// Actual WebRuntimeDialogHost, bridge and store, driven through real browser input.
// Only the authentication/validation HTTP backend and launch buttons are fixtures.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const artifacts = path.resolve(".integration/everforest-ui");
mkdirSync(artifacts, { recursive: true });
writeFileSync(path.resolve(".integration/web-runtime-dialog.html"), `<!doctype html><html lang="en"><head><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/.integration/web-runtime-dialog.tsx"></script></body></html>`);
writeFileSync(path.resolve(".integration/runtime-bootstrap.html"), `<!doctype html><html lang="zh"><head><link rel="icon" href="data:,"></head><body><div id="root"></div><script>window.__PANOON_WEB__=true</script><script type="module" src="/scripts/tests/runtime-ui/main.tsx"></script></body></html>`);
writeFileSync(path.resolve(".integration/web-runtime-dialog.tsx"), `import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {AppThemeProvider} from '../src/components/AppThemeProvider';
import {WebRuntimeDialogHost} from '../src/components/WebRuntimeDialogHost';
import {Button} from '../src/components/ui/button';
import {ensureWebRuntimeSession,installWebRuntimeBridge,webRuntimeAuthenticated} from '../src/lib/webRuntime';
import {requestWebRuntimeDialog} from '../src/lib/webRuntimeDialogStore';
import '../src/styles.css';
window.__PANOON_WEB__=true;installWebRuntimeBridge();
const invoke=(cmd,options)=>window.__TAURI_INTERNALS__.invoke(cmd,{options});
function Fixture(){const[result,setResult]=useState('idle');const[auth,setAuth]=useState(false);
const run=async(promise)=>{setResult('pending');const value=await promise;setResult(JSON.stringify(value));};
return <main className="grid gap-4 p-8"><Button onClick={async()=>{await ensureWebRuntimeSession({accessToken:'Access token',authenticate:'Authenticate',authenticationHint:'Use the server access token.'});setAuth(webRuntimeAuthenticated());}}>Start authentication</Button>
<Button onClick={()=>run(invoke('plugin:dialog|open',{title:'Open server directory',directory:true,defaultPath:'/srv/panoon/default'}))}>Open directory</Button>
<Button onClick={()=>run(invoke('plugin:dialog|save',{title:'Save project',defaultPath:'/srv/panoon/project.panoon'}))}>Save project</Button>
<Button onClick={()=>run(invoke('plugin:dialog|open',{title:'Open multiple files',multiple:true}))}>Open multiple</Button>
<Button onClick={()=>run(Promise.all([invoke('plugin:dialog|open',{title:'Queued first',defaultPath:'/first'}),invoke('plugin:dialog|save',{title:'Queued second',defaultPath:'/second'})]))}>Queue paths</Button>
<Button onClick={()=>run(requestWebRuntimeDialog({title:'Validate server path',label:'Server path',defaultValue:'/invalid',confirmLabel:'Validate',cancelLabel:'Cancel',onSubmit:async(value)=>{const response=await fetch('/api/fixture/validate-path',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({value})});const body=await response.json();return body.error??null;}}))}>Validate path</Button>
<output data-testid="auth-result">{String(auth)}</output><output data-testid="path-result">{result}</output><WebRuntimeDialogHost/></main>}
createRoot(document.getElementById('root')).render(<AppThemeProvider><Fixture/></AppThemeProvider>);`);

const fixtureRequests = [], unexpectedFixtureRequests = [];
let authenticated = false;
const server = await createServer({
  plugins: [{ name: "web-runtime-dialog-http-fixture", configureServer(vite) {
    vite.middlewares.use(async (request, response, next) => {
      const pathname = new URL(request.url, "http://fixture").pathname;
      if (!pathname.startsWith("/api/")) return next();
      const entry = { method: request.method, path: pathname };
      fixtureRequests.push(entry);
      response.setHeader("Content-Type", "application/json");
      if (pathname === "/api/diagnostics/status" && request.method === "GET") {
        entry.status = authenticated ? 200 : 401;
        response.statusCode = entry.status;
        return response.end(JSON.stringify({ authenticated }));
      }
      if (pathname === "/api/diagnostics/session" && request.method === "POST") {
        entry.accepted = request.headers.authorization === "Bearer fixture-correct-token";
        entry.status = entry.accepted ? 200 : 403;
        await new Promise(resolve => setTimeout(resolve, 450));
        authenticated = entry.accepted;
        response.statusCode = entry.status;
        return response.end(JSON.stringify({ authenticated }));
      }
      if (pathname === "/api/fixture/validate-path" && request.method === "POST") {
        let body = "";
        for await (const chunk of request) body += chunk;
        const { value } = JSON.parse(body);
        entry.accepted = value === "/valid";
        entry.status = 200;
        await new Promise(resolve => setTimeout(resolve, 450));
        return response.end(JSON.stringify({ error: entry.accepted ? null : "Server path is unavailable" }));
      }
      unexpectedFixtureRequests.push(entry); response.statusCode = 404;
      response.end(JSON.stringify({ error: "Unexpected dialog fixture endpoint" }));
    });
  } }],
  server: { host: "127.0.0.1", port: 1425, strictPort: true },
});
await server.listen();
const base = "http://127.0.0.1:1425";
const executablePath = process.env.PANOON_BROWSER_PATH || ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
const browser = await chromium.launch({ executablePath, headless: true });
const page = await browser.newPage({ viewport: { width: 1000, height: 800 }, reducedMotion: "reduce" });
const pageErrors = [], consoleErrors = [], requestFailures = [], httpErrors = [], results = [];
const bootstrapErrors = [], bootstrapConsoleErrors = [], bootstrapRequestFailures = [];
page.on("pageerror", error => pageErrors.push(error.message));
page.on("console", message => { if (message.type() === "error") consoleErrors.push({ message: message.text(), location: message.location() }); });
page.on("requestfailed", request => requestFailures.push({ url: request.url(), error: request.failure()?.errorText }));
page.on("response", response => { if (response.status() >= 400) httpErrors.push({ path: new URL(response.url()).pathname, status: response.status() }); });
const dialog = page.getByRole("dialog");
const submitCount = () => fixtureRequests.filter(request => request.path === "/api/diagnostics/session").length;
const validationCount = () => fixtureRequests.filter(request => request.path === "/api/fixture/validate-path").length;
async function replaceWithKeyboard(input, value) {
  await input.click(); await page.keyboard.press("ControlOrMeta+A"); await page.keyboard.type(value);
}
async function expectResult(value) {
  await page.getByTestId("path-result").filter({ hasText: JSON.stringify(value) }).waitFor();
  assert.equal(await page.getByTestId("path-result").innerText(), JSON.stringify(value));
}
async function clickDisabledPosition(button) {
  const box = await button.boundingBox(); assert(box);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}
try {
  const bootstrap = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  bootstrap.on("pageerror", error => bootstrapErrors.push(error.message));
  bootstrap.on("console", message => { if (message.type() === "error") bootstrapConsoleErrors.push({ message: message.text(), location: message.location() }); });
  bootstrap.on("requestfailed", request => bootstrapRequestFailures.push({ url: request.url(), error: request.failure()?.errorText }));
  await bootstrap.goto(`${base}/.integration/runtime-bootstrap.html`);
  await bootstrap.getByRole("dialog").getByLabel("访问 Token", { exact: true }).waitFor();
  assert.equal(await bootstrap.getByRole("button", { name: "建立连接", exact: true }).isDisabled(), true);
  await bootstrap.screenshot({ path: path.join(artifacts, "runtime-bootstrap-auth.png") });
  await bootstrap.close();
  results.push("actual runtime-ui bootstrap mounts the dialog host before awaiting authentication");
  await page.goto(`${base}/.integration/web-runtime-dialog.html`);
  await page.getByRole("button", { name: "Start authentication", exact: true }).click();
  await dialog.waitFor();
  const token = dialog.getByLabel("Access token", { exact: true });
  const authenticate = dialog.getByRole("button", { name: "Authenticate", exact: true });
  assert.equal(await token.getAttribute("type"), "password");
  assert.equal(await authenticate.isDisabled(), true);
  assert.equal(await dialog.getByRole("button").count(), 1, "Mandatory authentication has no cancel/close button");
  await page.keyboard.press("Escape"); assert.equal(await dialog.isVisible(), true);
  await page.keyboard.type("   "); assert.equal(await authenticate.isDisabled(), true);
  await replaceWithKeyboard(token, "fixture-wrong-token");
  await authenticate.click();
  assert.equal(await token.isDisabled(), true); assert.equal(await authenticate.isDisabled(), true);
  await clickDisabledPosition(authenticate); await page.keyboard.press("Enter"); await page.keyboard.press("Escape");
  assert.equal(await dialog.isVisible(), true);
  await dialog.getByRole("alert").filter({ hasText: "HTTP 403" }).waitFor();
  assert.equal(submitCount(), 1, "Busy authentication rejects repeated mouse/keyboard submission");
  assert.equal(await token.inputValue(), "fixture-wrong-token", "Failed authentication preserves token for editing");
  await page.screenshot({ path: path.join(artifacts, "web-runtime-auth-retry.png") });
  await replaceWithKeyboard(token, "fixture-correct-token");
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "hidden" });
  await page.getByTestId("auth-result").filter({ hasText: "true" }).waitFor();
  assert.equal(submitCount(), 2);
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/diagnostics/status" && response.status() === 200),
    page.getByRole("button", { name: "Start authentication", exact: true }).click(),
  ]);
  assert.equal(await dialog.count(), 0); assert.equal(submitCount(), 2);
  results.push("authentication: password, mandatory/blank guard, Escape guard, busy duplicate guard, failed-token retention, successful keyboard retry and existing session");

  await page.getByRole("button", { name: "Open directory", exact: true }).click();
  let pathInput = dialog.getByRole("textbox");
  assert.equal(await pathInput.inputValue(), "/srv/panoon/default");
  await dialog.getByRole("button", { name: "取消", exact: true }).click(); await expectResult(null);
  await page.getByRole("button", { name: "Open directory", exact: true }).click();
  await page.keyboard.press("Escape"); await expectResult(null);
  await page.getByRole("button", { name: "Open directory", exact: true }).click();
  await replaceWithKeyboard(dialog.getByRole("textbox"), "  /srv/panoon/images  ");
  await page.keyboard.press("Enter"); await expectResult("/srv/panoon/images");
  await page.getByRole("button", { name: "Save project", exact: true }).click();
  assert.equal(await dialog.getByRole("textbox").inputValue(), "/srv/panoon/project.panoon");
  await replaceWithKeyboard(dialog.getByRole("textbox"), " /srv/panoon/export.panoon ");
  await dialog.getByRole("button", { name: "确定", exact: true }).click(); await expectResult("/srv/panoon/export.panoon");
  await page.getByRole("button", { name: "Open multiple", exact: true }).click();
  await dialog.getByRole("button", { name: "取消", exact: true }).click(); await expectResult([]);
  await page.getByRole("button", { name: "Open multiple", exact: true }).click();
  await replaceWithKeyboard(dialog.getByRole("textbox"), " /srv/panoon/frame.jpg ");
  await page.keyboard.press("Enter"); await expectResult(["/srv/panoon/frame.jpg"]);
  results.push("actual web bridge open/save: defaults, button/Escape cancellation, trimmed values and multiple array result");

  await page.getByRole("button", { name: "Queue paths", exact: true }).click();
  await dialog.getByRole("heading", { name: "Queued first", exact: true }).waitFor();
  assert.equal(await dialog.getByRole("textbox").inputValue(), "/first");
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await dialog.getByRole("heading", { name: "Queued second", exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('[role="dialog"] input')?.value === "/second");
  assert.equal(await dialog.getByRole("textbox").evaluate(element => element === document.activeElement), true, "Queued requests focus their own input");
  await page.keyboard.press("Enter"); await expectResult([null, "/second"]);
  results.push("queued path requests keep order, reset default value and settle cancellation/success separately");

  await page.getByRole("button", { name: "Validate path", exact: true }).click();
  pathInput = dialog.getByRole("textbox");
  const validate = dialog.getByRole("button", { name: "Validate", exact: true });
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  await validate.click();
  assert.equal(await pathInput.isDisabled(), true); assert.equal(await validate.isDisabled(), true); assert.equal(await cancel.isDisabled(), true);
  await clickDisabledPosition(validate); await page.keyboard.press("Enter"); await page.keyboard.press("Escape");
  assert.equal(await dialog.isVisible(), true);
  await dialog.getByRole("alert").filter({ hasText: "Server path is unavailable" }).waitFor();
  assert.equal(validationCount(), 1); assert.equal(await pathInput.inputValue(), "/invalid");
  await page.screenshot({ path: path.join(artifacts, "web-runtime-path-retry.png") });
  await replaceWithKeyboard(pathInput, "/valid"); await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "hidden" }); await expectResult("/valid"); assert.equal(validationCount(), 2);
  await page.getByRole("button", { name: "Validate path", exact: true }).click();
  await dialog.getByRole("button", { name: "Validate", exact: true }).click();
  await dialog.getByRole("alert").filter({ hasText: "Server path is unavailable" }).waitFor();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click(); await expectResult(null);
  results.push("asynchronous dialog: disabled busy input/buttons, duplicate/Escape guard, validation error retains value, retry succeeds and failed request remains cancellable");

  assert.deepEqual(pageErrors, []); assert.deepEqual(requestFailures, []); assert.deepEqual(unexpectedFixtureRequests, []);
  assert.deepEqual(bootstrapErrors, []); assert.deepEqual(bootstrapRequestFailures, []);
  assert.equal(bootstrapConsoleErrors.length, 1);
  assert.equal(new URL(bootstrapConsoleErrors[0].location.url).pathname, "/api/diagnostics/status");
  assert.match(bootstrapConsoleErrors[0].message, /Failed to load resource:.*401/);
  assert.deepEqual(httpErrors, [{ path: "/api/diagnostics/status", status: 401 }, { path: "/api/diagnostics/session", status: 403 }]);
  assert.equal(consoleErrors.length, 2, "Only the two deliberately rejected HTTP responses produce resource console errors");
  for (const [index, expected] of httpErrors.entries()) {
    assert.equal(new URL(consoleErrors[index].location.url).pathname, expected.path);
    assert.match(consoleErrors[index].message, new RegExp(`Failed to load resource:.*${expected.status}`));
  }
  console.log(JSON.stringify({ contract: "web-runtime-dialog-browser-v1", passed: results.length, results, expectedHttpErrors: httpErrors }));
} finally {
  writeFileSync(path.join(artifacts, "web-runtime-dialog.json"), JSON.stringify({ results, pageErrors, consoleErrors, requestFailures, httpErrors, bootstrapErrors, bootstrapConsoleErrors, bootstrapRequestFailures, fixtureRequests, unexpectedFixtureRequests, finalBrowserState: await page.evaluate(() => ({ url: location.href, result: document.querySelector('[data-testid="path-result"]')?.textContent, dialog: document.querySelector('[role="dialog"]')?.textContent })), mocks: "authentication/status and async path validation HTTP responses plus launch controls; actual WebRuntimeDialogHost, shadcn Dialog/Input/Button, dialog store, ensureWebRuntimeSession, installed web bridge and runtime-ui bootstrap are exercised using real mouse and keyboard input. Deliberate 401/403 resource console errors are matched exactly; other errors fail." }, null, 2));
  await browser.close(); await server.close();
}
