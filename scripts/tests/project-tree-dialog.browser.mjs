// Actual React/Radix UI with directory/read/write IPC mocked at the module edge.
// Starts a scoped local Vite server unless PANOON_UI_URL points at an existing one.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const root = process.cwd();
const artifacts = path.join(root, ".integration", "everforest-ui");
const verifyOnly = process.argv.includes("--verify-only");
if (!verifyOnly) {
mkdirSync(artifacts, { recursive: true });
writeFileSync(path.join(root, ".integration", "project-tree-dialog-fixture.html"), `<!doctype html><html lang="en" data-theme="dark" data-contrast="medium" class="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><title>Project file dialog QA</title></head><body><div id="root"></div><script type="module" src="/.integration/project-tree-dialog-fixture.tsx"></script></body></html>`);
writeFileSync(path.join(root, ".integration", "project-tree-dialog-fixture.tsx"), `import React, {useState} from "react";
import {createRoot} from "react-dom/client";
import {ProjectTreePanel} from "../src/views/ProjectTreePanel";
import {ScrollIndicators} from "../src/components/scroll/ScrollIndicators";
import {TooltipProvider} from "../src/components/ui/tooltip";
import "../src/styles.css";
function Fixture(){const [root,setRoot]=useState("/fixture"); const [revision,setRevision]=useState("revision-1"); (window as any).__setTreeRoot=setRoot; (window as any).__refreshProjectTree=()=>setRevision(value=>value === "revision-1" ? "revision-2" : "revision-1"); return <div style={{padding:24}}><div className="session-shell" style={{display:"flex",gap:16,minWidth:0}}><main data-fixture-workspace style={{flex:"1 1 0",minWidth:0}}><button data-fixture-before>Before tree</button></main><ProjectTreePanel rootDir={root} refreshKey={revision} hidden={false} text={(_zh,en)=>en}/></div><button data-fixture-after>After tree</button></div>}
createRoot(document.getElementById("root")!).render(<TooltipProvider delayDuration={250}><ScrollIndicators/><Fixture/></TooltipProvider>);`);
}

const executablePath = process.env.PANOON_BROWSER_PATH || [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
const server = process.env.PANOON_UI_URL ? null : await createServer({
  cacheDir: path.join(artifacts, "project-tree-vite-cache"),
  optimizeDeps: { entries: [".integration/project-tree-dialog-fixture.html"] },
  server: {
    host: "127.0.0.1",
    port: 1423,
    strictPort: true,
    watch: { ignored: ["**/.integration/**", "**/src-tauri/target/**", "**/build/**"] },
  },
});
await server?.listen();
const origin = process.env.PANOON_UI_URL || "http://127.0.0.1:1423";
const browser = await chromium.launch({ executablePath, headless: true });
const page = await browser.newPage({ viewport: { width: 1080, height: 800 } });
const longFileName = `${"研究区域_".repeat(16)}全景元信息_筛选结果_2026-11-06.csv`;
const errors = [];
const failedRequests = [];
const pendingRequests = new Set();
page.on("pageerror", (error) => errors.push(error.message));
page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
page.on("request", request => pendingRequests.add(request.url()));
page.on("requestfinished", request => pendingRequests.delete(request.url()));
page.on("requestfailed", request => {
  pendingRequests.delete(request.url());
  failedRequests.push({ url: request.url(), failure: request.failure()?.errorText });
});
await page.route("**/favicon.ico", route => route.fulfill({ status: 204, body: "" }));
await page.route("**/src/lib/invoke.ts*", async (route) => {
  await route.fulfill({ contentType: "application/javascript", body: `
    export const isTauri = () => true;
    const longFileName = ${JSON.stringify(longFileName)};
    globalThis.__treeFixture = { saves: [], reads: [], lists: [], reveals: [], textByPath: {}, readMode: "success", readErrorMessage: "Fixture read failed", readCompletions: 0, holdRead: false, finishRead: null, revealMode: "success", holdReveal: false, finishReveal: null, revealCompletions: 0, saveMode: "success", saveErrorMessage: "Fixture save failed", finishSave: null, holdChildList: false, finishChildList: null, childCount: 1 };
    export async function invoke(command, args) {
      if (command === "list_project_directory_page") {
        const fixture = globalThis.__treeFixture;
        fixture.lists.push(args.path);
        let entries;
        if (args.path.endsWith("/child")) {
          if (fixture.holdChildList) await new Promise(resolve => { fixture.finishChildList = resolve; });
          entries = Array.from({length:fixture.childCount}, (_, index) => {
            const name = index === 0 ? "nested.txt" : "nested-" + (index + 1) + ".txt";
            return {name,path:args.path+"/"+name,kind:"file",size:32,modifiedMs:null};
          });
        } else entries = [{name:"child",path:args.path+"/child",kind:"directory",size:0,modifiedMs:null},{name:"notes.txt",path:args.path+"/notes.txt",kind:"file",size:32,modifiedMs:null},{name:"region.geojson",path:args.path+"/region.geojson",kind:"file",size:821000,modifiedMs:null},{name:longFileName,path:args.path+"/"+longFileName,kind:"file",size:32,modifiedMs:null}];
        const start = args.page * args.pageSize;
        return { entries: entries.slice(start, start + args.pageSize), total: entries.length, page: args.page, pageSize: args.pageSize };
      }
      if (command === "read_text_file") {
        const fixture = globalThis.__treeFixture;
        fixture.reads.push(args.path);
        const contents = fixture.textByPath[args.path] ?? "original text";
        const readError = fixture.readMode === "error" ? fixture.readErrorMessage : null;
        if (fixture.holdRead) await new Promise(resolve => { fixture.finishRead = resolve; });
        fixture.readCompletions += 1;
        if (readError) throw new Error(readError);
        return contents;
      }
      if (command === "write_text_file") {
        const fixture = globalThis.__treeFixture;
        fixture.saves.push({path:args.path,contents:args.contents});
        if (fixture.saveMode === "error") throw new Error(fixture.saveErrorMessage);
        if (fixture.saveMode === "pending") await new Promise(resolve => { fixture.finishSave = resolve; });
        return;
      }
      if (command === "open_path") {
        const fixture = globalThis.__treeFixture;
        fixture.reveals.push(args.path);
        const revealError = fixture.revealMode === "error";
        if (fixture.holdReveal) await new Promise(resolve => { fixture.finishReveal = resolve; });
        fixture.revealCompletions += 1;
        if (revealError) throw new Error("Fixture reveal failed");
        return;
      }
      throw new Error("Unexpected fixture action " + command);
    }` });
});

const results = [];
const motionEvidence = [];
const panelEvidence = [];
const previewEvidence = [];
try {
  await page.goto(`${origin}/.integration/project-tree-dialog-fixture.html`, { waitUntil: "domcontentloaded" });
  const editor = page.locator(".project-tree-preview-text");
  const preview = page.locator(".project-tree-preview");
  const alert = page.getByRole("alertdialog");
  const folder = page.getByRole("button", { name: "child", exact: true });
  async function beginEditing() {
    await editor.waitFor();
    if (await editor.evaluate(element => element.readOnly)) {
      await preview.getByRole("button", { name: "Edit file", exact: true }).click();
    }
    assert.equal(await editor.evaluate(element => element.readOnly), false, "Only explicit Edit file enters editable mode");
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await folder.waitFor();
  async function verifyPathTooltip(trigger, expectedPath) {
    const tooltip = page.getByRole("tooltip", { name: expectedPath, exact: true });
    await trigger.hover();
    await tooltip.waitFor();
    assert.equal(await tooltip.textContent(), expectedPath, "Hover exposes the complete path");
    await tooltip.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.keyboard.press("Escape");
    await tooltip.waitFor({ state: "hidden" });
    await page.mouse.move(0, 0);
    let reachedByTab = false;
    for (let index = 0; index < 12; index++) {
      await page.keyboard.press("Tab");
      if (await trigger.evaluate(el => el === document.activeElement)) {
        reachedByTab = true;
        break;
      }
    }
    assert.equal(reachedByTab, true, "The path trigger is reachable through the normal Tab order");
    await tooltip.waitFor();
    assert.equal(await tooltip.textContent(), expectedPath, "Keyboard focus exposes the complete path");
    await tooltip.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.keyboard.press("Escape");
    await tooltip.waitFor({ state: "hidden" });
  }
  await verifyPathTooltip(page.locator(".project-tree-title"), "/fixture");
  await verifyPathTooltip(folder, "/fixture/child");
  const longFile = page.getByRole("button", { name: longFileName, exact: true });
  assert.equal(await longFile.locator(".project-tree-name").evaluate(el => {
    const style = getComputedStyle(el);
    return el.scrollWidth > el.clientWidth && style.textOverflow === "ellipsis" && style.whiteSpace === "nowrap";
  }), true, "A long CJK file name truncates within the tree instead of widening its row");
  await verifyPathTooltip(longFile, `/fixture/${longFileName}`);
  await longFile.hover();
  const longTooltip = page.locator('[data-slot="tooltip-content"]').filter({ hasText: `/fixture/${longFileName}` });
  await longTooltip.waitFor();
  const tooltipBounds = await longTooltip.boundingBox();
  assert(tooltipBounds && tooltipBounds.width <= 321 && tooltipBounds.x >= 0 && tooltipBounds.x + tooltipBounds.width <= 1281, `The complete long path wraps inside the viewport: ${JSON.stringify(tooltipBounds)}`);
  if (!verifyOnly) await page.screenshot({ path: path.join(artifacts, "project-tree-long-path-tooltip.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await longTooltip.waitFor({ state: "hidden" });
  assert.equal(await preview.isVisible(), false, "Reading path tooltips never opens a file preview");
  assert.equal(await folder.getAttribute("aria-expanded"), "false", "Reading a folder path does not expand it");
  assert.deepEqual(await page.evaluate(() => window.__treeFixture.reads), [], "Hover and keyboard focus never read file contents");
  results.push("title, folder and file paths are available on hover and normal keyboard focus; long names truncate and full paths wrap without opening files");
  await page.setViewportSize({ width: 1080, height: 800 });

  // Pause each real CSS animation at a relative midpoint. This checks the rendered
  // interpolation without depending on how many frames a busy CI worker delivers.
  async function observeBranchToggle(trigger) {
    const evidence = await trigger.evaluate(button => new Promise((resolve, reject) => {
      const node = button.closest(".project-tree-node");
      const branch = node.querySelector(":scope > .project-tree-branch");
      const chevron = button.querySelector(".project-tree-chevron");
      const timeout = setTimeout(() => {
        branch.removeEventListener("animationstart", started);
        reject(new Error("The branch state change did not start a CSS animation"));
      }, 4000);
      async function started(event) {
        if (event.target !== branch) return;
        branch.removeEventListener("animationstart", started);
        try {
          const animation = branch.getAnimations().find(candidate => candidate.animationName === event.animationName);
          if (!animation) throw new Error("The branch animation could not be sampled");
          const duration = Number(animation.effect.getComputedTiming().duration);
          animation.pause();
          animation.currentTime = duration / 2;
          const style = getComputedStyle(branch);
          const sample = {
            state: branch.dataset.state,
            duration,
            height: branch.getBoundingClientRect().height,
            contentHeight: branch.scrollHeight,
            opacity: Number(style.opacity),
            childCount: branch.childElementCount,
            fileCount: branch.querySelectorAll('[data-kind="file"]').length,
            loadingLabel: branch.querySelector('.project-tree-skeleton[role="status"]')?.getAttribute("aria-label"),
            inert: branch.inert,
            ariaHidden: branch.getAttribute("aria-hidden"),
            animationProperties: [...new Set(animation.effect.getKeyframes().flatMap(frame => Object.keys(frame)))],
            chevronCount: button.querySelectorAll(".project-tree-chevron").length,
            chevronProperties: chevron.getAnimations().flatMap(candidate => candidate.effect.getKeyframes().flatMap(frame => Object.keys(frame))),
          };
          animation.play();
          await animation.finished;
          clearTimeout(timeout);
          resolve(sample);
        } catch (error) {
          clearTimeout(timeout);
          reject(error);
        }
      }
      branch.addEventListener("animationstart", started);
      button.click();
    }));
    motionEvidence.push(evidence);
    return evidence;
  }
  async function waitForClosedBranch() {
    await page.waitForFunction(() => {
      const branch = document.querySelector(".project-tree-branch");
      return branch?.hidden && branch.childElementCount === 0;
    });
  }
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.evaluate(() => {
    window.__treeFixture.holdChildList = true;
    window.__treeFixture.childCount = 8;
  });
  const opening = await observeBranchToggle(folder);
  assert(opening.height > 0 && opening.height < opening.contentHeight,
    `Opening has a real height between closed and expanded bounds: ${JSON.stringify(opening)}`);
  assert(opening.opacity > 0 && opening.opacity < 1, "Opening also has a visible fade midpoint");
  assert.equal(opening.chevronCount, 1, "A single chevron survives the state change");
  assert(opening.chevronProperties.includes("transform"), "The same chevron rotates during normal disclosure");
  const loadingHeight = await folder.evaluate(button => button.closest(".project-tree-node").querySelector(":scope > .project-tree-branch").getBoundingClientRect().height);
  const closing = await observeBranchToggle(folder);
  assert(closing.height > 0 && closing.height < closing.contentHeight, "Closing has a real intermediate height");
  assert(closing.childCount > 0 && closing.loadingLabel === "Loading…", "Closing retains its visible loading content until the exit finishes");
  assert.equal(closing.inert, true, "Departing content cannot receive pointer or keyboard interaction");
  assert.equal(closing.ariaHidden, "true", "Departing content is hidden from the accessibility tree immediately");
  await waitForClosedBranch();
  results.push("normal tree disclosure interpolates real height and opacity; exit preserves inert, aria-hidden content until its children unmount");

  const rapid = await folder.evaluate(async button => {
    const branch = button.closest(".project-tree-node").querySelector(":scope > .project-tree-branch");
    const chevron = button.querySelector(".project-tree-chevron");
    const before = window.__treeFixture.lists.filter(value => value === "/fixture/child").length;
    const frame = () => new Promise(requestAnimationFrame);
    const partial = async () => {
      await frame();
      for (const animation of branch.getAnimations()) {
        animation.pause();
        animation.currentTime = Number(animation.effect.getComputedTiming().duration) / 3;
      }
      branch.getBoundingClientRect();
    };
    button.click();
    await partial();
    button.click();
    await partial();
    button.click();
    await frame();
    await Promise.all(branch.getAnimations().map(animation => animation.finished.catch(() => {})));
    await frame();
    return {
      expanded: button.getAttribute("aria-expanded"),
      hidden: branch.hidden,
      inert: branch.inert,
      ariaHidden: branch.getAttribute("aria-hidden"),
      sameChevron: chevron === button.querySelector(".project-tree-chevron"),
      before,
      after: window.__treeFixture.lists.filter(value => value === "/fixture/child").length,
    };
  });
  motionEvidence.push({ rapid });
  assert.equal(rapid.expanded, "true", "Rapid open-close-open ends in the requested open state");
  assert.equal(rapid.hidden, false);
  assert.equal(rapid.inert, false);
  assert.equal(rapid.ariaHidden, "false");
  assert.equal(rapid.sameChevron, true, "Interruption preserves the chevron element");
  assert.equal(rapid.before, 1);
  assert.equal(rapid.after, 1, "Repeated disclosure while a directory request is pending does not issue duplicate IPC");
  results.push("rapid interrupted open-close-open preserves the final state and a single lazy directory request");

  await page.evaluate(() => {
    window.__treeFixture.holdChildList = false;
    window.__treeFixture.finishChildList();
  });
  await page.waitForFunction(() => {
    const branch = document.querySelector(".project-tree-branch");
    return branch?.querySelectorAll('[data-kind="file"]').length === 8 && branch.getAnimations({ subtree: true }).every(animation => animation.playState === "finished");
  });
  const loaded = await folder.evaluate(button => {
    const branch = button.closest(".project-tree-node").querySelector(":scope > .project-tree-branch");
    const rect = branch.getBoundingClientRect();
    const last = branch.lastElementChild.getBoundingClientRect();
    return { height: rect.height, contentHeight: branch.scrollHeight, lastBottom: last.bottom, bottom: rect.bottom, inlineHeight: branch.style.height };
  });
  motionEvidence.push({ loadingHeight, loaded });
  assert(loaded.height > loadingHeight, "Late directory data can grow beyond the original loading-message height");
  assert(Math.abs(loaded.height - loaded.contentHeight) <= 1, "The expanded branch fits all asynchronously loaded children");
  assert(loaded.lastBottom <= loaded.bottom + 1, "The last loaded row is not clipped by the former animation height");
  assert.equal(loaded.inlineHeight, "", "The animation leaves no fixed inline height behind");
  results.push("late directory content grows to its natural height after disclosure without clipping the last row");

  const loadedClosing = await observeBranchToggle(folder);
  assert.equal(loadedClosing.fileCount, 8, "All cached rows remain mounted during the close animation");
  assert.equal(loadedClosing.inert, true);
  await waitForClosedBranch();
  const cachedOpening = await observeBranchToggle(folder);
  assert(cachedOpening.height > 0 && cachedOpening.height < cachedOpening.contentHeight, "Cached content also interpolates from the closed height");
  assert.equal(cachedOpening.fileCount, 8);
  assert.equal(await page.evaluate(() => window.__treeFixture.lists.filter(value => value === "/fixture/child").length), 1,
    "Reopening a loaded directory does not fetch its contents again");
  await observeBranchToggle(folder);
  await waitForClosedBranch();
  results.push("cached subtree exit retains every row and subsequent animated reopening does not repeat directory IPC");

  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const state of ["open", "closed"]) {
    const reduced = await observeBranchToggle(folder);
    assert.equal(reduced.state, state);
    assert(!reduced.animationProperties.some(property => ["height", "width", "transform", "translate", "rotate", "scale"].includes(property)),
      `Reduced motion removes spatial animation: ${JSON.stringify(reduced.animationProperties)}`);
    assert(!reduced.chevronProperties.includes("transform"), "Reduced motion sets the chevron orientation without a rotation transition");
    assert(reduced.duration > 0 && reduced.duration <= 120, "Reduced motion keeps only short feedback, within the immediate-feedback budget");
    assert(reduced.opacity > 0 && reduced.opacity < 1, "Reduced motion preserves an opacity feedback midpoint");
    assert(Math.abs(reduced.height - reduced.contentHeight) <= 1, "Reduced motion leaves branch height at its full natural size during feedback");
    if (state === "closed") {
      assert.equal(reduced.inert, true);
      assert.equal(reduced.ariaHidden, "true");
      await waitForClosedBranch();
    }
  }
  await page.emulateMedia({ reducedMotion: "no-preference" });
  results.push("reduced motion replaces branch height and chevron movement with short opacity feedback and preserves immediate close semantics");

  await folder.click();
  await page.getByRole("button", { name: "nested.txt", exact: true }).waitFor();
  assert.equal(await folder.getAttribute("aria-expanded"), "true");
  await folder.focus();
  await page.keyboard.press("Enter");
  assert.equal(await folder.getAttribute("aria-expanded"), "false");
  await page.getByRole("button", { name: "nested.txt", exact: true }).waitFor({ state: "hidden" });
  results.push("official Collapsible loads folders lazily and supports mouse and keyboard disclosure");
  const notesFile = page.getByRole("button", { name: "notes.txt", exact: true });
  await page.evaluate(() => { window.__treeFixture.holdRead = true; });
  await notesFile.click();
  await page.waitForFunction(() => typeof window.__treeFixture.finishRead === "function");
  await page.evaluate(() => {
    window.__treeFixture.holdRead = false;
    window.__treeFixture.finishRead();
  });
  await editor.waitFor();
  await page.waitForFunction(() => document.activeElement === document.querySelector(".project-tree-preview-text"));
  assert.equal(await editor.evaluate(element => element.readOnly), true, "A completed asynchronous read opens in read-only mode");
  await editor.press("End");
  await editor.press("x");
  assert.equal(await editor.inputValue(), "original text", "Typing in preview cannot silently edit a project file");
  assert.equal(await preview.getByRole("checkbox", { name: "Wrap lines", exact: true }).getAttribute("aria-checked"), "true");
  const initialGeometry = await editor.evaluate(element => {
    const rect = element.getBoundingClientRect();
    return {height:rect.height,fontSize:getComputedStyle(element).fontSize,readOnly:element.readOnly};
  });
  assert(initialGeometry.height >= 300, `Even a short file receives a stable reading surface: ${JSON.stringify(initialGeometry)}`);
  assert(parseFloat(initialGeometry.fontSize) >= 14, "File contents use readable desktop text rather than a tiny code caption");
  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.textContent === "notes.txt");
  assert.equal(await notesFile.evaluate(element => element === document.activeElement), true, "Clean close returns focus to its file row");
  previewEvidence.push({readOnlyOpen:initialGeometry,cleanCloseFocus:"notes.txt"});
  results.push("asynchronous read opens a stable read-only preview with wrap enabled and content focus; clean close restores the opening row");

  const rawGeoJson = JSON.stringify({
    type:"FeatureCollection",
    features:Array.from({length:1200}, (_, index) => ({
      type:"Feature",
      properties:{id:index,label:index === 333 || index === 777 ? "Field target" : `Station ${index}`},
      geometry:{type:"Point",coordinates:[116.3 + index / 100000,39.9 + index / 100000]},
    })),
  }).replace('"id":0,', '"id":9223372036854775807,"signedZero":-0,"scientific":1e+21,');
  await page.evaluate(raw => { window.__treeFixture.textByPath["/fixture/region.geojson"] = raw; }, rawGeoJson);
  await page.getByRole("button", { name: "region.geojson", exact: true }).click();
  await editor.waitFor();
  const formatJson = preview.getByRole("checkbox", { name: "Format JSON", exact: true });
  const wrapLines = preview.getByRole("checkbox", { name: "Wrap lines", exact: true });
  assert.equal(await formatJson.getAttribute("aria-checked"), "true", "Valid GeoJSON is formatted for reading by default");
  assert.equal(await wrapLines.getAttribute("aria-checked"), "true");
  const formatted = await editor.inputValue();
  assert(formatted.split("\n").length > 1200, "Single-line GeoJSON becomes a navigable multiline view");
  assert.deepEqual(JSON.parse(formatted), JSON.parse(rawGeoJson), "Read formatting preserves every GeoJSON value");
  for (const token of ["9223372036854775807", "-0", "1e+21"]) {
    assert(formatted.includes(token), `Formatting preserves the raw numeric lexeme ${token}`);
  }
  if (!verifyOnly) await page.screenshot({path:path.join(artifacts,"project-tree-preview-geojson.png"),animations:"disabled"});
  const search = preview.getByRole("textbox", { name: "Find in file", exact: true });
  await search.fill("Field target");
  const nextMatch = preview.getByRole("button", { name: "Next match", exact: true });
  const previousMatch = preview.getByRole("button", { name: "Previous match", exact: true });
  await nextMatch.click();
  const firstMatch = await editor.evaluate(element => ({start:element.selectionStart,end:element.selectionEnd,text:element.value.slice(element.selectionStart,element.selectionEnd),scrollTop:element.scrollTop}));
  await nextMatch.click();
  const secondMatch = await editor.evaluate(element => ({start:element.selectionStart,end:element.selectionEnd,text:element.value.slice(element.selectionStart,element.selectionEnd),scrollTop:element.scrollTop}));
  await previousMatch.click();
  const previousPosition = await editor.evaluate(element => element.selectionStart);
  assert.equal(firstMatch.text, "Field target");
  assert.equal(secondMatch.text, "Field target");
  assert.notEqual(firstMatch.start, secondMatch.start, "Next moves to a different occurrence in the file");
  assert.equal(previousPosition, firstMatch.start, "Previous returns to the preceding occurrence");
  assert(secondMatch.scrollTop > 0, "Search brings a match deep in the file into the reading surface");
  await page.waitForFunction(() => document.querySelectorAll(".pano-match").length === 2);
  const trackResult = page.locator(".pano-match").last();
  const tick = await trackResult.boundingBox();
  await page.mouse.move(tick.x + 6, tick.y + 2);
  await page.waitForTimeout(200);
  await page.locator(".pano-scroll-preview mark").waitFor({ timeout: 5000 });
  assert.equal(await page.locator(".pano-scroll-preview mark").textContent(), "Field target");
  if (!verifyOnly) await page.screenshot({path:path.join(artifacts,"project-tree-preview-search.png"),animations:"disabled"});
  await page.mouse.click(tick.x + 6, tick.y + 2);
  await page.waitForFunction(() => document.querySelector(".project-tree-find-count")?.textContent === "2 / 2");
  assert.equal(await editor.evaluate(el => el.selectionStart), secondMatch.start);
  await page.waitForFunction(() => document.querySelector(".project-tree-preview-text").scrollTop > 0);
  await page.mouse.move(140, 140);
  await search.fill("");
  await formatJson.uncheck();
  assert.equal(await editor.inputValue(), rawGeoJson, "Turning formatting off exposes the exact unmodified source");
  assert.equal(await preview.locator(".project-tree-editor-gutter").isVisible(), false, "Soft-wrapped source does not show misleading logical line numbers");
  const wrapped = await editor.evaluate(element => ({width:element.clientWidth,scrollWidth:element.scrollWidth,height:element.clientHeight}));
  assert(wrapped.scrollWidth <= wrapped.width + 2, `A single long raw JSON line wraps within the content viewport: ${JSON.stringify(wrapped)}`);
  await beginEditing();
  assert.equal(await editor.inputValue(), rawGeoJson, "Entering edit mode uses the exact raw source, never the formatted view");
  assert.equal(await formatJson.count(), 0, "Read formatting is absent from editing mode");
  await preview.getByRole("button", { name:"Back to preview",exact:true }).click();
  assert.equal(await editor.evaluate(element => element.readOnly), true);
  await page.keyboard.press("Escape");
  await preview.waitFor({state:"hidden"});
  assert.equal(await alert.isVisible(), false, "Reading controls and mode changes do not create a dirty draft");
  assert.equal(await page.evaluate(() => window.__treeFixture.saves.length), 0, "Search, wrap and formatting never write the source file");
  previewEvidence.push({singleLineGeoJson:{rawBytes:Buffer.byteLength(rawGeoJson),formattedLines:formatted.split("\n").length,firstMatch,secondMatch,previousPosition,wrapped}});
  results.push("large single-line GeoJSON supports safe display formatting, soft wrap and bidirectional search while editing retains the exact raw source without writes");

  const rawMultiline = Array.from({length:240}, (_, index) => `Line ${index + 1}: ${"regional observation ".repeat(10)}`).join("\n");
  await page.evaluate(raw => { window.__treeFixture.textByPath["/fixture/notes.txt"] = raw; }, rawMultiline);
  await notesFile.click();
  await editor.waitFor();
  await preview.getByRole("checkbox", { name:"Wrap lines",exact:true }).uncheck();
  const gutter = preview.locator(".project-tree-editor-gutter");
  await gutter.waitFor();
  assert.equal(await gutter.locator("span").count(), 240);
  const gutterBefore = await gutter.evaluate(element => ({firstTop:element.querySelector("span").getBoundingClientRect().top,lineHeight:element.querySelector("span").getBoundingClientRect().height}));
  const textLineHeight = await editor.evaluate(element => parseFloat(getComputedStyle(element).lineHeight));
  assert(Math.abs(gutterBefore.lineHeight - textLineHeight) <= 1, "Gutter labels and source text share the same line rhythm");
  await editor.evaluate(element => { element.scrollTop = 420; element.dispatchEvent(new Event("scroll", {bubbles:true})); });
  await page.waitForFunction(before => {
    const text = document.querySelector(".project-tree-preview-text");
    const first = document.querySelector(".project-tree-editor-gutter span");
    return text && first && Math.abs(before - first.getBoundingClientRect().top - text.scrollTop) <= 1;
  }, gutterBefore.firstTop);
  const gutterAfter = await gutter.evaluate(element => ({firstTop:element.querySelector("span").getBoundingClientRect().top,scrollTop:element.scrollTop}));
  const contentScroll = await editor.evaluate(element => element.scrollTop);
  assert(contentScroll > 0, "The case exercises real multiline scrolling");
  if (!verifyOnly) await page.screenshot({path:path.join(artifacts,"project-tree-preview-gutter-scrolled.png"),animations:"disabled"});
  await preview.getByRole("checkbox", { name:"Wrap lines",exact:true }).check();
  assert.equal(await gutter.isVisible(), false, "Enabling wrap removes a gutter that cannot represent visual rows reliably");
  assert.equal(await editor.inputValue(), rawMultiline);
  await page.keyboard.press("Escape");
  await preview.waitFor({state:"hidden"});
  assert.equal(await page.evaluate(() => window.__treeFixture.saves.length), 0);
  await page.evaluate(() => { delete window.__treeFixture.textByPath["/fixture/notes.txt"]; });
  previewEvidence.push({multilineGutter:{lines:240,textLineHeight,gutterBefore,gutterAfter,contentScroll}});
  results.push("unwrapped raw multiline text has matching line geometry and a synchronized scrolling gutter; enabling wrap hides it without changing or saving contents");

  await notesFile.click();
  await beginEditing();
  await editor.fill("draft survives a failed folder reveal");
  const callsBeforeReveal = await page.evaluate(() => ({reads:window.__treeFixture.reads.length,saves:window.__treeFixture.saves.length,reveals:window.__treeFixture.reveals.length}));
  await page.evaluate(() => { window.__treeFixture.revealMode = "error"; });
  await preview.getByRole("button", {name:"Show in folder",exact:true}).click();
  const revealError = preview.getByRole("alert").filter({hasText:"Fixture reveal failed"});
  await revealError.waitFor();
  assert.equal(await editor.inputValue(), "draft survives a failed folder reveal");
  assert.equal(await editor.evaluate(element => element.readOnly), false, "Reveal errors leave the current editor mode intact");
  if (!verifyOnly) await page.screenshot({path:path.join(artifacts,"project-tree-preview-reveal-recovery.png"),animations:"disabled"});
  await page.evaluate(() => { window.__treeFixture.revealMode = "success"; });
  await revealError.getByRole("button", {name:"Retry",exact:true}).click();
  await revealError.waitFor({state:"hidden"});
  const callsAfterReveal = await page.evaluate(() => ({reads:window.__treeFixture.reads.length,saves:window.__treeFixture.saves.length,reveals:window.__treeFixture.reveals.length}));
  assert.equal(callsAfterReveal.reads,callsBeforeReveal.reads);
  assert.equal(callsAfterReveal.saves,callsBeforeReveal.saves);
  assert.equal(callsAfterReveal.reveals,callsBeforeReveal.reveals + 2);
  assert.equal(await editor.inputValue(), "draft survives a failed folder reveal", "Successful retry preserves the exact unsaved draft");
  previewEvidence.push({revealRecovery:{callsBeforeReveal,callsAfterReveal}});
  results.push("folder reveal failures remain local and retryable while preserving the editor, exact draft and read/write call counts");

  const backToPreview = preview.getByRole("button", {name:"Back to preview",exact:true});
  await backToPreview.click();
  await alert.waitFor();
  assert.equal(await page.getByRole("button", {name:"Keep editing",exact:true}).evaluate(element => element === document.activeElement), true);
  await page.getByRole("button", {name:"Keep editing",exact:true}).click();
  await alert.waitFor({state:"hidden"});
  assert.equal(await editor.inputValue(), "draft survives a failed folder reveal");
  assert.equal(await editor.evaluate(element => element.readOnly), false);
  assert.equal(await backToPreview.evaluate(element => element === document.activeElement), true, "Cancel returns focus to its mode-change trigger");
  await backToPreview.click();
  await alert.waitFor();
  await page.getByRole("button", {name:"Discard changes",exact:true}).click();
  await alert.waitFor({state:"hidden"});
  assert.equal(await preview.isVisible(), true, "Discard during a mode change keeps the file preview open");
  assert.equal(await editor.evaluate(element => element.readOnly), true);
  assert.equal(await editor.inputValue(), "original text", "Discard returns to the original source in read-only mode");
  assert.equal(await page.evaluate(() => window.__treeFixture.saves.length), 0);
  await page.keyboard.press("Escape");
  await preview.waitFor({state:"hidden"});
  results.push("dirty Back to preview uses safe cancel focus and retains the draft; discard returns to read-only original content without closing or writing");

  await page.getByRole("button", { name: "notes.txt", exact: true }).click();
  await beginEditing();
  await editor.fill("draft to preserve");
  await page.keyboard.press("Escape");
  await alert.waitFor();
  assert.equal(await page.getByRole("button", { name: "Keep editing", exact: true }).evaluate(el => el === document.activeElement), true, "Cancel receives safe default focus");
  await page.keyboard.press("Escape");
  await alert.waitFor({ state: "hidden" });
  assert.equal(await editor.inputValue(), "draft to preserve");
  assert.equal(await editor.evaluate(el => el === document.activeElement), true, "Escape returns focus to the editor");
  results.push("dirty Escape preserves edit and focus");

  await preview.locator('[data-slot="dialog-close"]').click();
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  await alert.waitFor({ state: "hidden" });
  assert.equal(await editor.inputValue(), "draft to preserve");
  assert.equal(await preview.locator('[data-slot="dialog-close"]').evaluate(el => el === document.activeElement), true, "Cancel returns focus to close trigger");
  results.push("dirty cancel preserves edit and trigger focus");

  await preview.locator('[data-slot="dialog-close"]').click();
  await alert.waitFor();
  if (!verifyOnly) await page.screenshot({ path: path.join(artifacts, "project-tree-discard-dark-medium.png"), animations: "disabled" });
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await preview.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.__treeFixture.saves.length), 0);
  results.push("discard closes without writing");

  await page.getByRole("button", { name: "notes.txt", exact: true }).click();
  await beginEditing();
  await editor.fill("draft survives list refresh");
  await page.keyboard.press("Escape");
  await alert.waitFor();
  const listCountBeforeRefresh = await page.evaluate(() => window.__treeFixture.lists.length);
  await page.evaluate(() => window.__refreshProjectTree());
  await page.waitForFunction((count) => window.__treeFixture.lists.length > count, listCountBeforeRefresh);
  assert.equal(await preview.isVisible(), true, "Same-project directory refresh retains the open editor");
  assert.equal(await alert.isVisible(), true, "Same-project directory refresh retains the pending confirmation");
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await preview.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.__treeFixture.saves.length), 0, "Discard after a directory refresh never writes to disk");
  results.push("directory refresh preserves pending discard and confirmation closes without writing");

  await page.getByRole("button", { name: "notes.txt", exact: true }).click();
  await beginEditing();
  await editor.fill("pending save");
  await page.evaluate(() => { window.__treeFixture.saveMode = "pending"; });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: "Saving…", exact: true }).waitFor();
  await preview.locator('[data-task-motion="saving"]').waitFor();
  await preview.locator('[data-slot="dialog-close"]').click();
  assert.equal(await preview.isVisible(), true);
  assert.equal(await alert.isVisible(), false);
  await page.evaluate(() => window.__treeFixture.finishSave());
  await page.getByRole("button", { name: "Save", exact: true }).waitFor();
  const savedStatus = preview.getByRole("status").filter({hasText:"Saved"});
  await savedStatus.waitFor();
  assert.equal(await preview.locator('[data-task-motion="saving"]').count(), 0);
  await editor.fill("later unsaved edit");
  await savedStatus.waitFor({state:"hidden"});
  assert(!/saved/i.test((await preview.getByRole("status").allTextContents()).join(" ")), "A later edit clears the previous save acknowledgement");
  await editor.fill("pending save");
  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });
  results.push("saving blocks close; successful save reports Saved, later editing clears it, and restoring saved contents becomes clean");

  const longSaveError = `Cannot write D:/Research/${"研究区域_街景元数据_".repeat(38)}region.geojson: the destination is temporarily unavailable.\nThe complete error remains available here. End-of-error recovery marker.`;
  const recoveryDraft = '研究区域 / exact retry draft\n{"id":9223372036854775807,"value":-0,"scale":1e+21}\nKeep these unsaved observations.';
  await notesFile.click();
  await beginEditing();
  await editor.fill(recoveryDraft);
  const saveAttemptsBeforeRetry = await page.evaluate(() => window.__treeFixture.saves.length);
  await page.evaluate(message => {
    window.__treeFixture.saveMode = "error";
    window.__treeFixture.saveErrorMessage = message;
  }, longSaveError);
  await preview.getByRole("button", {name:"Save",exact:true}).click();
  const longErrorAlert = preview.getByRole("alert").filter({hasText:"Save failed; changes are kept"});
  await longErrorAlert.waitFor();
  await longErrorAlert.locator("summary").click();
  const errorDescription = longErrorAlert.locator(".project-tree-save-details");
  assert.equal(await errorDescription.textContent(), longSaveError, "The local save alert exposes the complete unshortened error including its final marker");
  const errorLayout = await errorDescription.evaluate(element => {
    const style = getComputedStyle(element);
    const range = document.createRange();
    range.selectNodeContents(element);
    const rects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
    return {
      whiteSpace:style.whiteSpace,textOverflow:style.textOverflow,lineClamp:style.webkitLineClamp,
      clientWidth:element.clientWidth,scrollWidth:element.scrollWidth,height:element.getBoundingClientRect().height,
      lineHeight:parseFloat(style.lineHeight),lineRects:rects.length,
      clippingAncestors:[element,...function*(){for(let node=element.parentElement;node && !node.classList.contains("project-tree-preview-body");node=node.parentElement)yield node;}()].map(node => ({textOverflow:getComputedStyle(node).textOverflow,lineClamp:getComputedStyle(node).webkitLineClamp,whiteSpace:getComputedStyle(node).whiteSpace})),
    };
  });
  assert.notEqual(errorLayout.whiteSpace,"nowrap", "Error descriptions permit normal wrapping");
  assert(errorLayout.lineRects > 2 && errorLayout.height > errorLayout.lineHeight * 2, `A long path wraps into real visible lines: ${JSON.stringify(errorLayout)}`);
  assert(errorLayout.scrollWidth <= errorLayout.clientWidth + 1, "The error wraps inside the alert instead of overflowing its client area");
  for (const ancestor of errorLayout.clippingAncestors) {
    assert.notEqual(ancestor.textOverflow,"ellipsis", "Neither the error nor its alert ancestors truncate the message with ellipsis");
    assert(["none","0",""].includes(ancestor.lineClamp), "The complete message is not hidden behind a line clamp");
  }
  assert.equal(await editor.inputValue(), recoveryDraft, "A save failure preserves every draft character");
  if (!verifyOnly) await page.screenshot({path:path.join(artifacts,"project-tree-preview-long-save-error.png"),animations:"disabled"});
  await page.evaluate(() => { window.__treeFixture.saveMode = "success"; });
  await longErrorAlert.getByRole("button", {name:"Retry",exact:true}).click();
  await longErrorAlert.waitFor({state:"hidden"});
  await preview.getByRole("status").filter({hasText:/^Saved$/}).waitFor();
  const saveAttemptsAfterRetry = await page.evaluate(() => window.__treeFixture.saves.slice(-2));
  assert.equal(await page.evaluate(() => window.__treeFixture.saves.length),saveAttemptsBeforeRetry + 2);
  assert.deepEqual(saveAttemptsAfterRetry,[{path:"/fixture/notes.txt",contents:recoveryDraft},{path:"/fixture/notes.txt",contents:recoveryDraft}], "Both the failed attempt and explicit retry receive the exact original draft");
  assert.equal(await editor.inputValue(), recoveryDraft);
  await page.keyboard.press("Escape");
  await preview.waitFor({state:"hidden"});
  await page.evaluate(() => { window.__treeFixture.saveErrorMessage = "Fixture save failed"; });
  previewEvidence.push({longSaveRecovery:{errorCharacters:longSaveError.length,errorLayout,saveAttempts:saveAttemptsAfterRetry.length,draftCharacters:recoveryDraft.length}});
  results.push("long-path save errors remain complete and wrap without ellipsis or overflow; explicit retry saves the exact retained draft and reports Saved");

  await page.evaluate(() => {
    window.__treeFixture.readMode = "error";
    window.__treeFixture.readErrorMessage = "Cannot read /fixture/notes.txt: fixture volume unavailable; retry after reconnecting.";
  });
  const readsBeforeRetry = await page.evaluate(() => window.__treeFixture.reads.length);
  const savesBeforeReadRecovery = await page.evaluate(() => window.__treeFixture.saves.length);
  await notesFile.click();
  const readErrorAlert = preview.getByRole("alert").filter({hasText:"The file could not be read"});
  await readErrorAlert.waitFor();
  assert.equal(await readErrorAlert.locator('[data-slot="alert-description"]').textContent(),"Cannot read /fixture/notes.txt: fixture volume unavailable; retry after reconnecting.");
  assert.equal(await editor.count(),0, "A read failure displays recovery without inventing an editable empty file");
  await page.evaluate(() => { window.__treeFixture.readMode = "success"; });
  await readErrorAlert.getByRole("button", {name:"Retry",exact:true}).click();
  await editor.waitFor();
  await readErrorAlert.waitFor({state:"hidden"});
  assert.equal(await editor.inputValue(),"original text");
  assert.equal(await editor.evaluate(element => element.readOnly),true);
  await page.waitForFunction(() => document.activeElement === document.querySelector(".project-tree-preview-text"));
  assert.equal(await page.evaluate(() => window.__treeFixture.reads.length),readsBeforeRetry + 2, "Explicit retry performs one fresh read after the failed attempt");
  assert.equal(await page.evaluate(() => window.__treeFixture.saves.length),savesBeforeReadRecovery, "Read recovery never writes a project file");
  await page.keyboard.press("Escape");
  await preview.waitFor({state:"hidden"});
  results.push("read failures expose a local Retry action; recovery performs one new read and restores focused read-only contents without writes");

  const staleReadEvidence = [];
  for (const oldMode of ["success","error"]) {
    await page.evaluate(mode => {
      window.__treeFixture.readMode = mode;
      window.__treeFixture.holdRead = true;
      window.__treeFixture.finishRead = null;
      window.__treeFixture.textByPath["/fixture/notes.txt"] = "obsolete response from the closed preview";
    },oldMode);
    await notesFile.click();
    await page.waitForFunction(() => typeof window.__treeFixture.finishRead === "function");
    await page.evaluate(() => { window.__staleReadCompletion = window.__treeFixture.finishRead; });
    await preview.locator('[data-task-motion="reviewing"]').waitFor();
    await page.waitForFunction(() => document.activeElement === document.querySelector(".project-tree-preview-body"));
    await page.keyboard.press("Escape");
    await preview.waitFor({state:"hidden"});
    await page.evaluate(() => {
      window.__treeFixture.readMode = "success";
      window.__treeFixture.holdRead = false;
      window.__treeFixture.textByPath["/fixture/notes.txt"] = "fresh response from the reopened preview";
    });
    await notesFile.click();
    await editor.waitFor();
    assert.equal(await editor.inputValue(),"fresh response from the reopened preview");
    await beginEditing();
    const currentDraft = `current reopened draft after old ${oldMode}`;
    await editor.fill(currentDraft);
    const completionsBeforeOldRead = await page.evaluate(() => window.__treeFixture.readCompletions);
    await page.evaluate(() => window.__staleReadCompletion());
    await page.waitForFunction(count => window.__treeFixture.readCompletions === count + 1,completionsBeforeOldRead);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await editor.inputValue(),currentDraft, "A late read from an older preview cannot replace the new same-path draft");
    assert.equal(await editor.evaluate(element => element.readOnly),false, "The reopened editing mode survives the previous read's completion");
    assert.equal(await preview.getByRole("alert").count(),0, "A late failed read cannot attach its error to a reopened same-path preview");
    staleReadEvidence.push({oldMode,currentDraft,lateCompletionObserved:true});
    await page.keyboard.press("Escape");
    await alert.waitFor();
    await page.getByRole("button", {name:"Discard changes",exact:true}).click();
    await preview.waitFor({state:"hidden"});
  }
  await page.evaluate(() => { delete window.__treeFixture.textByPath["/fixture/notes.txt"]; });
  previewEvidence.push({staleReadIsolation:staleReadEvidence});
  results.push("late successful or failed reads from a closed preview cannot replace contents, editing mode or errors in a new preview at the same path");

  const staleRevealEvidence = [];
  for (const oldMode of ["success","error"]) {
    await page.evaluate(mode => {
      window.__treeFixture.revealMode = mode;
      window.__treeFixture.holdReveal = true;
      window.__treeFixture.finishReveal = null;
    },oldMode);
    await notesFile.click();
    await editor.waitFor();
    const showInFolder = preview.getByRole("button", {name:"Show in folder",exact:true});
    await showInFolder.click();
    await page.waitForFunction(() => typeof window.__treeFixture.finishReveal === "function");
    await page.evaluate(() => { window.__staleRevealCompletion = window.__treeFixture.finishReveal; });
    assert.equal(await showInFolder.isDisabled(),true);
    await page.keyboard.press("Escape");
    await preview.waitFor({state:"hidden"});
    await page.evaluate(() => {
      window.__treeFixture.revealMode = "success";
      window.__treeFixture.finishReveal = null;
    });
    await notesFile.click();
    await beginEditing();
    const currentDraft = `reopened draft while old reveal ${oldMode} arrives`;
    await editor.fill(currentDraft);
    await showInFolder.click();
    await page.waitForFunction(() => typeof window.__treeFixture.finishReveal === "function");
    await page.evaluate(() => { window.__currentRevealCompletion = window.__treeFixture.finishReveal; });
    const completionsBeforeOldReveal = await page.evaluate(() => window.__treeFixture.revealCompletions);
    await page.evaluate(() => window.__staleRevealCompletion());
    await page.waitForFunction(count => window.__treeFixture.revealCompletions === count + 1,completionsBeforeOldReveal);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await showInFolder.isDisabled(),true, "Completing an old reveal cannot clear a new preview's pending reveal");
    assert.equal(await preview.getByRole("alert").count(),0, "A late old reveal error cannot contaminate the reopened preview");
    assert.equal(await editor.inputValue(),currentDraft);
    assert.equal(await editor.evaluate(element => element.readOnly),false);
    await page.evaluate(() => window.__currentRevealCompletion());
    await page.waitForFunction(() => ![...document.querySelectorAll(".project-tree-preview button")].find(button => button.textContent === "Show in folder")?.disabled);
    assert.equal(await showInFolder.isDisabled(),false, "Only the current reveal completion releases its pending action");
    staleRevealEvidence.push({oldMode,currentDraft,currentPendingPreserved:true});
    await page.keyboard.press("Escape");
    await alert.waitFor();
    await page.getByRole("button", {name:"Discard changes",exact:true}).click();
    await preview.waitFor({state:"hidden"});
  }
  await page.evaluate(() => { window.__treeFixture.holdReveal = false; window.__treeFixture.revealMode = "success"; });
  previewEvidence.push({staleRevealIsolation:staleRevealEvidence});
  results.push("late reveal success or failure from a closed same-path preview preserves the new draft and error state, and cannot release its newer pending reveal");

  await page.getByRole("button", { name: "notes.txt", exact: true }).click();
  await beginEditing();
  await editor.fill("save failure retains draft");
  await page.evaluate(() => { window.__treeFixture.saveMode = "error"; });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Fixture save failed" }).waitFor();
  await page.keyboard.press("Escape");
  await alert.waitFor();
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  await alert.waitFor({ state: "hidden" });
  assert.equal(await editor.inputValue(), "save failure retains draft");
  results.push("save failure retains dirty draft");

  await page.keyboard.press("Escape");
  await alert.waitFor();
  await page.evaluate(() => window.__setTreeRoot("/other-project"));
  await alert.waitFor({ state: "hidden" });
  await preview.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "notes.txt", exact: true }).click();
  assert.equal(await editor.inputValue(), "original text");
  assert.equal(await alert.isVisible(), false, "An earlier project's discard cannot follow a new preview");
  results.push("project switch clears stale pending discard");

  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });
  const listCountBeforeReopen = await page.evaluate(() => window.__treeFixture.lists.length);
  await page.evaluate(() => window.__setTreeRoot("/fixture"));
  await page.waitForFunction((count) => window.__treeFixture.lists.length > count && window.__treeFixture.lists.at(-1) === "/fixture", listCountBeforeReopen);
  await page.getByRole("button", { name: "notes.txt", exact: true }).click();
  await beginEditing();
  await editor.fill("new preview at the original path");
  assert.equal(await alert.isVisible(), false, "Reopening the original file does not revive its earlier discard request");
  assert.equal(await editor.inputValue(), "new preview at the original path");
  await page.keyboard.press("Escape");
  await alert.waitFor();
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  await alert.waitFor({ state: "hidden" });
  assert.equal(await editor.inputValue(), "new preview at the original path", "The reopened file has its own confirmation identity");
  results.push("new preview at the same path cannot reuse an earlier discard request");

  await page.setViewportSize({ width: 390, height: 700 });
  await page.waitForFunction(() => {
    const rect = document.querySelector(".project-tree-preview")?.getBoundingClientRect();
    return rect && rect.width <= window.innerWidth && rect.x >= 0;
  });
  if (!verifyOnly) await page.screenshot({ path: path.join(artifacts, "project-tree-editor-mobile.png"), animations: "disabled" });
  const bounds = await preview.boundingBox();
  assert(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 391 && bounds.y + bounds.height <= 701, `Preview fits mobile viewport: ${JSON.stringify(bounds)}`);
  results.push("mobile editor remains inside viewport");

  // Panel tests run after the existing editor regressions so a failed disclosure
  // cannot hide an unrelated editor failure. forceMount deliberately retains DOM.
  await preview.locator('[data-slot="dialog-close"]').click();
  await alert.waitFor();
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await preview.waitFor({ state: "hidden" });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 1280, height: 800 });
  const panel = page.locator(".project-tree-panel");
  const panelToggle = page.locator(".project-tree-panel-toggle");

  async function waitForPanelState(state) {
    await page.waitForFunction(expected => {
      const panel = document.querySelector(".project-tree-panel");
      const reveal = panel?.querySelector(".project-tree-panel-reveal");
      if (!panel || !reveal || panel.dataset.state !== expected) return false;
      const ownAnimations = [panel, ...panel.querySelectorAll(".project-tree-panel-reveal,.project-tree-heading-viewport")]
        .flatMap(node => node.getAnimations());
      if (ownAnimations.some(animation => ["running", "paused", "pending"].includes(animation.playState))) return false;
      return expected === "open" ? Number(getComputedStyle(reveal).opacity) === 1
        : Number(getComputedStyle(reveal).opacity) === 0 && getComputedStyle(reveal).visibility === "hidden";
    }, state);
  }
  async function samplePanelToggle(input = "mouse") {
    if (input !== "mouse") await panelToggle.focus();
    await page.evaluate(() => {
      const panel = document.querySelector(".project-tree-panel");
      const reveal = panel.querySelector(".project-tree-panel-reveal");
      const content = panel.querySelector(".project-tree-panel-content");
      const toggle = panel.querySelector(".project-tree-panel-toggle");
      const heading = panel.querySelector(".project-tree-heading-viewport");
      window.__panelMotionProbe = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => { cleanup(); reject(new Error("No panel transition started")); }, 4000);
        const cleanup = () => {
          clearTimeout(timeout);
          panel.removeEventListener("transitionrun", started);
          panel.removeEventListener("animationstart", started);
        };
        async function started(event) {
          if (event.target !== panel && event.target !== reveal) return;
          cleanup();
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const targets = [panel, reveal, ...(heading ? [heading] : [])];
          const animations = targets.flatMap(node => node.getAnimations()).filter(animation => animation.playState === "running");
          const properties = animations.map(animation => ({
            target: animation.effect.target.className,
            property: animation.transitionProperty ?? animation.animationName,
            duration: Number(animation.effect.getComputedTiming().duration),
            keyframes: [...new Set(animation.effect.getKeyframes().flatMap(frame => Object.keys(frame)))],
          }));
          for (const animation of animations) {
            const timing = animation.effect.getComputedTiming();
            if (Number(timing.duration) <= 0) continue;
            animation.pause();
            animation.currentTime = Number(timing.delay) + Number(timing.duration) / 2;
          }
          const rect = element => { const r = element.getBoundingClientRect(); return { x:r.x,y:r.y,width:r.width,height:r.height,bottom:r.bottom,right:r.right }; };
          const evidence = {
            state: panel.dataset.state,
            panel: rect(panel),
            reveal: rect(reveal),
            revealOpacity: Number(getComputedStyle(reveal).opacity),
            revealVisibility: getComputedStyle(reveal).visibility,
            contentInert: content.inert,
            contentAriaHidden: content.getAttribute("aria-hidden"),
            headingInert: heading?.inert,
            headingAriaHidden: heading?.getAttribute("aria-hidden"),
            contentChildren: content.childElementCount,
            bodyConnected: !!content.querySelector(".project-tree-body")?.isConnected,
            toggleConnected: toggle.isConnected,
            expanded: toggle.getAttribute("aria-expanded"),
            properties,
          };
          for (const animation of animations) if (animation.playState === "paused") animation.play();
          await Promise.all(animations.map(animation => animation.finished.catch(() => {})));
          resolve(evidence);
        }
        panel.addEventListener("transitionrun", started);
        panel.addEventListener("animationstart", started);
      });
    });
    if (input === "mouse") await panelToggle.click();
    else await page.keyboard.press(input);
    const evidence = await page.evaluate(() => window.__panelMotionProbe);
    panelEvidence.push({ input, ...evidence });
    await waitForPanelState(evidence.state);
    return evidence;
  }

  await waitForPanelState("open");
  assert.equal(await panelToggle.count(), 1, "The whole panel has one permanent disclosure trigger");
  await panelToggle.evaluate(button => { window.__originalPanelToggle = button; });
  const desktopOpen = await panel.boundingBox();
  const closedPanel = await samplePanelToggle("mouse");
  const desktopClosed = await panel.boundingBox();
  assert(closedPanel.panel.width > desktopClosed.width && closedPanel.panel.width < desktopOpen.width,
    `Desktop collapse interpolates between its measured endpoint widths: ${JSON.stringify({desktopOpen,closedPanel,desktopClosed})}`);
  assert(closedPanel.revealOpacity > 0 && closedPanel.revealOpacity < 1, "Panel collapse has a visible opacity midpoint");
  assert.equal(closedPanel.contentInert, true);
  assert.equal(closedPanel.contentAriaHidden, "true");
  assert.equal(closedPanel.headingInert, true);
  assert.equal(closedPanel.headingAriaHidden, "true");
  assert(closedPanel.contentChildren > 0 && closedPanel.bodyConnected, "forceMount preserves content through panel collapse");
  await panelToggle.focus();
  await page.keyboard.press("Tab");
  assert.equal(await page.locator("[data-fixture-after]").evaluate(element => document.activeElement === element), true,
    "Tab skips every inert tree heading and file while collapsed");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await panelToggle.evaluate(button => document.activeElement === button), true, "The closed trigger remains keyboard reachable");
  const enterOpened = await samplePanelToggle("Enter");
  assert.equal(enterOpened.state, "open");
  assert.equal(enterOpened.contentInert, false);
  assert.equal(enterOpened.contentAriaHidden, "false");
  assert.equal(await panelToggle.evaluate(button => button === window.__originalPanelToggle && document.activeElement === button), true,
    "Opening preserves the trigger element and its focus");
  await page.keyboard.press("Tab");
  assert.equal(await folder.evaluate(button => document.activeElement === button), true, "Reopened tree contents rejoin normal keyboard navigation");
  assert.equal((await samplePanelToggle("Space")).state, "closed");
  assert.equal((await samplePanelToggle("Space")).state, "open");
  results.push("whole-panel mouse, Enter and Space disclosure animates width without replacing its trigger; closed force-mounted content is inert and skipped by Tab");

  const panelRapid = await panelToggle.evaluate(async button => {
    const panel = button.closest(".project-tree-panel");
    const reveal = panel.querySelector(".project-tree-panel-reveal");
    const before = window.__treeFixture.lists.length;
    const frame = () => new Promise(requestAnimationFrame);
    const partial = async () => {
      await frame();
      for (const animation of [panel, reveal].flatMap(node => node.getAnimations())) {
        const duration = Number(animation.effect.getComputedTiming().duration);
        if (duration <= 0) continue;
        animation.pause();
        animation.currentTime = duration / 3;
      }
      panel.getBoundingClientRect();
    };
    button.click(); await partial();
    button.click(); await partial();
    button.click(); await partial();
    button.click(); await frame();
    await Promise.all([panel, reveal].flatMap(node => node.getAnimations()).map(animation => animation.finished.catch(() => {})));
    return { state:panel.dataset.state,expanded:button.getAttribute("aria-expanded"),sameTrigger:button===window.__originalPanelToggle,before,after:window.__treeFixture.lists.length };
  });
  await waitForPanelState("open");
  assert.equal(panelRapid.state, "open");
  assert.equal(panelRapid.expanded, "true");
  assert.equal(panelRapid.sameTrigger, true);
  assert.equal(panelRapid.before, panelRapid.after, "Rapid whole-panel reversal does not request the directory again");
  panelEvidence.push({ rapid:panelRapid });
  results.push("rapid whole-panel close-open reversal follows the final state without duplicate directory reads or trigger replacement");

  // Load enough real fixture rows to overflow the desktop tree's scroll surface.
  await page.evaluate(() => { window.__treeFixture.childCount = 48; });
  const refreshedCount = await page.evaluate(() => window.__treeFixture.lists.length);
  await page.evaluate(() => window.__refreshProjectTree());
  await page.waitForFunction(count => window.__treeFixture.lists.length > count, refreshedCount);
  if (await folder.getAttribute("aria-expanded") !== "true") await folder.click();
  await page.waitForFunction(() => {
    const branch = document.querySelector(".project-tree-branch");
    return branch?.querySelectorAll('[data-kind="file"]').length === 48 && branch.getAnimations().every(animation => animation.playState === "finished");
  });
  const retained = await page.evaluate(() => {
    const body = document.querySelector(".project-tree-body");
    const branch = document.querySelector(".project-tree-branch");
    body.scrollTop = 130;
    window.__retainedPanelBody = body;
    window.__retainedPanelBranch = branch;
    return {scrollTop:body.scrollTop,lists:window.__treeFixture.lists.length,files:branch.querySelectorAll('[data-kind="file"]').length};
  });
  assert(retained.scrollTop > 0, "The fixture exercises a genuine scrollable tree body");
  await samplePanelToggle();
  await samplePanelToggle();
  const restoredPanel = await page.evaluate(() => {
    const body = document.querySelector(".project-tree-body");
    const branch = document.querySelector(".project-tree-branch");
    return {sameBody:body===window.__retainedPanelBody,sameBranch:branch===window.__retainedPanelBranch,scrollTop:body.scrollTop,lists:window.__treeFixture.lists.length,expanded:document.querySelector('.project-tree-row[data-kind="directory"]').getAttribute("aria-expanded"),files:branch.querySelectorAll('[data-kind="file"]').length};
  });
  assert.equal(restoredPanel.sameBody, true);
  assert.equal(restoredPanel.sameBranch, true);
  assert.equal(restoredPanel.expanded, "true");
  assert.equal(restoredPanel.files, retained.files);
  assert.equal(restoredPanel.lists, retained.lists, "Whole-panel disclosure reuses the cached directory data");
  assert.equal(restoredPanel.scrollTop, retained.scrollTop, "Reopening restores the actual scroll position");
  panelEvidence.push({ retained,restoredPanel });
  results.push("whole-panel disclosure preserves subtree DOM, directory expansion, cached rows and the real tree scroll position");

  for (const width of [1100,980]) {
    await page.setViewportSize({width,height:800});
    await waitForPanelState("open");
    const stacked = await page.evaluate(() => {
      const panel = document.querySelector(".project-tree-panel").getBoundingClientRect();
      const main = document.querySelector("[data-fixture-workspace]").getBoundingClientRect();
      const shell = document.querySelector(".session-shell").getBoundingClientRect();
      return {panel:{width:panel.width,y:panel.y,height:panel.height},main:{bottom:main.bottom},shell:{width:shell.width}};
    });
    assert(stacked.panel.y >= stacked.main.bottom, "At narrow widths the tree follows the work area vertically");
    assert(Math.abs(stacked.panel.width - stacked.shell.width) <= 1, "Stacked tree spans its available container width");
    const narrowClose = await samplePanelToggle();
    const narrowClosed = await panel.boundingBox();
    assert(narrowClose.panel.height > narrowClosed.height && narrowClose.panel.height < stacked.panel.height,
      `Stacked collapse has a real intermediate height: ${JSON.stringify({stacked,narrowClose,narrowClosed})}`);
    assert(Math.abs(narrowClose.panel.width - stacked.panel.width) <= 1, "Stacked collapse does not squeeze the work area's width");
    await samplePanelToggle("Enter");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "Stacked disclosure introduces no document horizontal overflow");
    panelEvidence.push({width,stacked,narrowClosed});
  }
  results.push("whole-panel collapse changes vertical space at 1100px and 980px while preserving full width and document bounds");

  await page.emulateMedia({reducedMotion:"reduce"});
  for (const width of [1280,980]) {
    await page.setViewportSize({width,height:800});
    await waitForPanelState("open");
    for (const expected of ["closed","open"]) {
      const reducedPanel = await samplePanelToggle();
      assert.equal(reducedPanel.state, expected);
      const moving = reducedPanel.properties.filter(animation => animation.duration > 0);
      assert(moving.length > 0, "Reduced motion still offers short state feedback");
      for (const animation of moving) {
        assert(!["width","height","flex-basis","padding-left","grid-template-rows","transform","translate","rotate","scale"].includes(animation.property),
          `Reduced panel feedback omits geometric interpolation: ${JSON.stringify(animation)}`);
        assert(!animation.keyframes.some(property => ["height","width","transform","gridTemplateRows","flexBasis","paddingLeft"].includes(property)),
          "Reduced panel keyframes do not contain spatial interpolation");
        assert(animation.duration <= 120, "Reduced panel feedback fits the immediate-feedback budget");
      }
      assert(reducedPanel.revealOpacity > 0 && reducedPanel.revealOpacity < 1, "Reduced panel disclosure preserves a fade midpoint");
    }
  }
  await page.emulateMedia({reducedMotion:"no-preference"});
  results.push("reduced-motion whole-panel disclosure uses short opacity feedback without width, height, grid or transform interpolation at desktop and stacked widths");

  assert.deepEqual(errors, [], "No browser console or page errors");
  if (!verifyOnly) writeFileSync(path.join(artifacts, "project-tree-dialog.json"), JSON.stringify({ results, motionEvidence, panelEvidence, previewEvidence, errors, mocked: "directory/read/write/reveal IPC only; actual React/Radix component" }, null, 2));
  console.log(JSON.stringify({ contract: "project-tree-dialog-browser-v5", passed: results.length, results, motionEvidence, panelEvidence, previewEvidence, errors }));
} catch (error) {
  const diagnostics = {
    error: String(error),
    url: page.url(),
    readyState: await page.evaluate(() => document.readyState).catch(() => "unavailable"),
    focusAndLayers: await page.evaluate(() => ({
      active: document.activeElement?.outerHTML,
      tooltips: [...document.querySelectorAll('[data-slot="tooltip-content"]')].map(el => ({ state: el.getAttribute("data-state"), text: el.textContent })),
      dialogs: [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].map(el => ({ state: el.getAttribute("data-state"), role: el.getAttribute("role") })),
    })).catch(() => "unavailable"),
    errors,
    failedRequests,
    pendingRequests: [...pendingRequests],
    completed: results,
    motionEvidence,
    panelEvidence,
    previewEvidence,
  };
  if (!verifyOnly) {
    writeFileSync(path.join(artifacts, "project-tree-dialog-failure.json"), JSON.stringify(diagnostics, null, 2));
    await page.screenshot({ path: path.join(artifacts, "project-tree-dialog-failure.png"), timeout: 5000 }).catch(() => {});
  }
  console.error(JSON.stringify(diagnostics, null, 2));
  throw error;
} finally {
  await browser.close();
  await server?.close();
}
