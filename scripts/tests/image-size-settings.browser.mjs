import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const artifacts = path.resolve(".integration/image-size-settings");
mkdirSync(artifacts, { recursive: true });
writeFileSync(path.join(artifacts, "index.html"), '<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/.integration/image-size-settings/fixture.tsx"></script></body></html>');
writeFileSync(path.join(artifacts, "fixture.tsx"), `
import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ImageSizeSettings} from '../../src/views/ImageSizeSettings';
import {Button} from '../../src/components/ui/button';
import {defaultConfig} from '../../src/lib/appStorage';
import zh from '../../src/i18n/locales/zh.json';
import '../../src/styles.css';
import '../../src/views/PreferencesView.css';
function Fixture(){
 const[config,setConfig]=useState({...defaultConfig,provider:'google',resizeWidth:null,resizeHeight:null,lockAspectRatio:true});
 const[revision,setRevision]=useState(0);
 window.__imageSizeState=config;
 window.__imageSizeWrites??=[];
 const update=patch=>{window.__imageSizeWrites.push(patch);setConfig(current=>({...current,...patch}));};
 return <main style={{padding:24,maxWidth:700}}><ImageSizeSettings config={config} labels={zh.preferences} resetKey={revision} onChange={update} onMapillarySizeChange={()=>{}}/>
 <Button onClick={()=>{setConfig(current=>({...current,resizeWidth:null,resizeHeight:null}));setRevision(value=>value+1);}}>Reset native</Button>
 <Button onClick={()=>{setConfig(current=>({...current,resizeWidth:1024,resizeHeight:512}));setRevision(value=>value+1);}}>Apply profile</Button>
 </main>;
}
createRoot(document.getElementById('root')).render(<Fixture/>);
`);

const server = await createServer({ server: { host: "127.0.0.1", port: 0, watch: { ignored: ["**/src-tauri/**", "**/.integration/**"] } } });
await server.listen();
const address = server.httpServer.address();
const executablePath = process.env.PANOON_BROWSER_PATH || [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
let browser;
const results = [];
try {
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 900, height: 850 }, reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${address.port}/.integration/image-size-settings/index.html`);
  const width = page.getByRole("spinbutton", { name: "输出宽度", exact: true });
  const height = page.getByRole("spinbutton", { name: "输出高度", exact: true });
  const custom = page.getByRole("radio", { name: "指定输出宽高", exact: true });
  const apply = page.getByRole("button", { name: "应用输出尺寸", exact: true });
  await custom.click();
  assert.equal(await width.inputValue(), "");
  assert.equal(await height.inputValue(), "");
  assert.equal(await page.evaluate(() => window.__imageSizeWrites.length), 0);
  assert.equal(await page.locator('[id$="-output-label"]').isVisible(), true);
  await apply.click();
  assert.equal(await page.getByRole("alert").isVisible(), true);
  assert.equal(await page.evaluate(() => window.__imageSizeState.resizeWidth), null);
  assert.equal(await page.evaluate(() => window.__imageSizeWrites.length), 0);
  results.push("native mode enters an empty, editable custom draft and invalid application stays visible without persistence");

  await page.getByRole("button", { name: "Reset native", exact: true }).click();
  assert.equal(await width.count(), 0);
  await custom.click();
  assert.equal(await width.inputValue(), "");
  assert.equal(await page.getByRole("alert").count(), 0);
  await width.fill("2048");
  assert.equal(await height.inputValue(), "1024");
  await apply.click();
  assert.equal(await page.evaluate(() => window.__imageSizeState.resizeWidth), 2048);
  assert.equal(await page.evaluate(() => window.__imageSizeState.resizeHeight), 1024);
  assert.match(await page.getByRole("status").innerText(), /2048 × 1024/);
  results.push("reset from an invalid native draft clears it; a valid ratio-linked pair applies and announces success");

  await width.fill("");
  await apply.click();
  assert.equal(await page.getByRole("alert").isVisible(), true);
  assert.equal(await page.evaluate(() => window.__imageSizeState.resizeWidth), 2048);
  await page.getByRole("button", { name: "Reset native", exact: true }).click();
  await custom.click();
  assert.equal(await width.inputValue(), "");
  assert.equal(await page.getByRole("alert").count(), 0);
  assert.equal(await page.getByRole("status").innerText(), "");
  await page.getByRole("button", { name: "Apply profile", exact: true }).click();
  assert.equal(await width.inputValue(), "1024");
  assert.equal(await height.inputValue(), "512");
  assert.equal(await page.getByRole("alert").count(), 0);
  assert.equal(await page.getByRole("status").innerText(), "");
  results.push("invalid custom drafts do not overwrite stored dimensions and reset/profile changes restore their own state");
  assert.deepEqual(errors, []);
  await page.screenshot({ path: path.join(artifacts, "recovered.png"), fullPage: true });
  writeFileSync(path.join(artifacts, "report.json"), JSON.stringify({ results, errors }, null, 2));
  console.log(JSON.stringify({ results, errors }));
} finally {
  await browser?.close();
  await server.close();
}
