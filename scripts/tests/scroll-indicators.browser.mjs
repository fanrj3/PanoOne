// Exercise the shared controller against actual PanoOne components and scroll hosts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const dir = ".integration/scroll-indicators";
mkdirSync(dir, { recursive: true });
writeFileSync(dir + "/fixture.html", '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
writeFileSync(dir + "/fixture.tsx", `
import React from "react";
import { createRoot } from "react-dom/client";
import { AppThemeProvider } from "../../src/components/AppThemeProvider";
import { AgentThread } from "../../src/components/agent/AgentThread";
import { Select, SelectTrigger, SelectContent, SelectItem, SelectValue } from "../../src/components/ui/select";
import { Table, TableBody, TableRow, TableCell } from "../../src/components/ui/table";
import "../../src/styles.css";
const messages = Array.from({ length: 48 }, (_, i) => ({
  id: String(i), role: i%2 ? "assistant" : "user", createdAt: 1,
  text: i%2 ? "This is the answer to the question. It gives detailed context for the previous question." : "Question " + (1+i/2),
}));
const kind = location.search.slice(1);
createRoot(document.getElementById("root")!).render(<AppThemeProvider>
  {kind === "chat" ? <div style={{height:560,width:760}}><AgentThread messages={messages} busy={false} language="en" material="solid" onDelete={()=>{}} onRegenerate={()=>{}} /></div>
    : kind === "table" ? <div style={{width:640,height:380,overflow:"auto",margin:48}} data-pano-scroll>
      <div style={{height:60}} /><Table style={{width:1400}}><TableBody>{messages.map(m=><TableRow key={m.id}><TableCell>{m.text}</TableCell></TableRow>)}</TableBody></Table>
    </div>
    : kind === "menu" ? <Select><SelectTrigger style={{width:210}}><SelectValue placeholder="Options"/></SelectTrigger><SelectContent>{messages.map(m=><SelectItem key={m.id} value={m.id}>Option {m.id}</SelectItem>)}</SelectContent></Select>
    : <main data-slot="workspace" className="workspace" style={{width:640,height:360}}>
      <div id="content" style={{height:380}}>Content</div>
      <button id="action" onClick={()=>document.title="clicked"}>Action</button>
    </main>}
</AppThemeProvider>);
`);
const executablePath = process.env.PANOON_BROWSER_PATH || [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
assert(executablePath);
const server = await createServer({ logLevel: "error", server: { host: "127.0.0.1", port: 0, hmr: false,
  watch: { ignored: ["**/.integration/**","**/src-tauri/**"] } } });
const errors = [];
let browser;
try {
  await server.listen();
  const url = "http://127.0.0.1:" + server.httpServer.address().port + "/" + dir + "/fixture.html?";
  for (const overlay of [false, true]) {
    const flag = overlay ? "--enable-features=" : "--disable-features=";
    browser = await chromium.launch({ executablePath, headless: true, ignoreDefaultArgs: ["--hide-scrollbars"],
      args: [flag + "OverlayScrollbar,FluentOverlayScrollbar"] });
    const page = await browser.newPage({ viewport: { width: 1000, height: 680 }, reducedMotion: "reduce", colorScheme: overlay ? "dark" : "light" });
    page.setDefaultTimeout(7500);
    page.on("pageerror", error => errors.push(error.message));
    const wait = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))));
    const goto = async kind => {
      await page.goto(url + kind, {timeout:30000});
      await page.locator(".pano-scroll-layer").waitFor({ state:"attached" });
      await wait();
    };
    await goto("page");
    const host = page.locator("main");
    const rail = page.locator(".pano-rail[data-axis=y]:visible").first();
    const thumb = rail.locator("i");
    const bounds = await host.boundingBox();
    const width = await host.evaluate(el => el.clientWidth);
    assert.equal(width, bounds.width);
    const auto = await page.locator(".pano-scroll-layer").evaluate(el => el.hasAttribute("data-auto"));
    assert.equal(auto, overlay);
    const opacity = () => rail.evaluate(el => getComputedStyle(el).opacity);
    assert.equal(await opacity(), auto ? "0" : "1");
    assert((await thumb.boundingBox()).height <= (await rail.boundingBox()).height * .4 + .1);
    await page.locator("#content").evaluate(el => el.style.height="1900px");
    await wait();
    const x = bounds.x + bounds.width - 5;
    await page.mouse.move(x, 14);
    await wait();
    assert.equal(await opacity(), "1");
    assert.equal((await thumb.boundingBox()).width, 8);
    await page.mouse.down();
    await page.mouse.move(x, 150, {steps:4});
    await page.mouse.up();
    const scroll = () => host.evaluate(el => el.scrollTop);
    assert(await scroll() > 520);
    await page.mouse.click(x, 8);
    await wait();
    assert(await scroll() < 505);
    await page.mouse.move(500, 210);
    await host.focus();
    await page.keyboard.press("End");
    await page.waitForFunction(() => document.querySelector("main").scrollTop > 1400);
    await page.locator("#action").click();
    assert.equal(await page.title(), "clicked");
    await page.mouse.move(500, 160);
    const beforeWheel = await scroll();
    await page.mouse.wheel(0,-140);
    await page.waitForFunction(before => document.querySelector("main").scrollTop < before, beforeWheel);
    await page.waitForTimeout(1060);
    assert.equal(await opacity(), auto ? "0" : "1");
    await page.emulateMedia({ forcedColors:"active" });
    await page.waitForFunction(() => !document.querySelector("[data-pano-viewport]"));
    assert.equal(await host.evaluate(el => getComputedStyle(el).scrollbarWidth), "auto");
    await page.emulateMedia({ forcedColors:"none" });
    await rail.waitFor();
    console.log("PASS", {overlay, width});
    if (!overlay) {
      await goto("table");
      const horizontal = page.locator(".pano-rail[data-axis=x][data-stuck]");
      const bar = await horizontal.boundingBox();
      assert(bar && bar.y + bar.height <= 428 && bar.y > 390);
      await page.mouse.move(bar.x + 30, bar.y + 11);
      await page.mouse.down();
      await page.mouse.move(bar.x + 300, bar.y + 11);
      await page.mouse.up();
      assert(await page.locator('[data-slot="table-container"]').evaluate(el => el.scrollLeft > 200));
      await page.mouse.move(100, 100);
      await page.screenshot({path:dir+"/table.png"});
      console.log("PASS sticky table");
      await goto("menu");
      await page.getByRole("combobox").click();
      await page.locator(".pano-rail[data-menu]:visible").first().waitFor();
      await page.getByRole("option", {name:"Option 3", exact:true}).click();
      assert.match(await page.getByRole("combobox").innerText(), /Option 3/);
      console.log("PASS menu");
      const touch = await browser.newPage({hasTouch:true});
      await touch.goto(url+"page");
      await touch.locator("main").waitFor();
      assert.equal(await touch.locator("[data-pano-viewport]").count(), 0);
      await touch.close();
      console.log("PASS touch");
    }
    await goto("chat");
    const thread=page.locator('[data-slot="scroll-area-viewport"]');
    await page.waitForFunction(()=>document.querySelectorAll(".pano-turn").length===24);
    const tick = page.locator(".pano-turn").nth(7);
    const point = await tick.boundingBox();
    const right = (await thread.boundingBox()).x + (await thread.boundingBox()).width;
    await page.mouse.move(right-13, point.y+1);
    await page.locator(".pano-scroll-preview strong").waitFor();
    await page.waitForTimeout(250);
    assert(await page.locator(".pano-scroll-preview strong").isVisible());
    assert.match(await page.locator(".pano-scroll-preview strong").innerText(), /Question 8/);
    assert.match(await page.locator(".pano-scroll-preview p").innerText(), /This is the answer/);
    await page.screenshot({path:dir+(overlay?"/chat-dark.png":"/chat.png")});
    await page.mouse.click(right-13, point.y+1);
    await wait();
    const question=page.locator('[data-agent-row="14"] article');
    assert(Math.abs((await question.boundingBox()).y - (await thread.boundingBox()).y - 24) < 3);
    console.log("PASS conversation marks");
    await browser.close();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await server.close();
}
