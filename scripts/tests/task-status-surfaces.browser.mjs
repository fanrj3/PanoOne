// Real progress surfaces, stores, theme provider, Card and Collapsible components.
// Only the data snapshots and the scrolling content behind the surfaces are fixtures.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const artifacts = path.resolve(".integration/task-status-surfaces");
mkdirSync(artifacts, { recursive: true });
const fixtureHtml = path.resolve(".integration/task-status-surfaces.html");
writeFileSync(fixtureHtml, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/.integration/task-status-surfaces.tsx"></script></body></html>`);
writeFileSync(".integration/task-status-surfaces.tsx", String.raw`
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AppThemeProvider } from '../src/components/AppThemeProvider';
import { SidebarProvider, SidebarInset } from '../src/components/ui/sidebar';
import { AppTopbar } from '../src/views/AppChrome';
import { SessionStatusRegion } from '../src/views/SessionStatusRegion';
import { DownloadProgressOverlay } from '../src/views/DownloadProgressOverlay';
import { createDownloadRuntimeStore } from '../src/models/downloadSnapshot';
import { getI18nResource } from '../src/i18n';
import '../src/styles.css';
import '../src/views/SessionWorkspace.css';
const params = new URLSearchParams(location.search);
localStorage.setItem('panoon.palette.v1', params.get('palette') || 'calcite');
localStorage.setItem('panoon.theme.v2', params.get('theme') || 'light');
localStorage.setItem('panoon.contrast.v1', 'medium');
localStorage.setItem('panoon.catppuccin.flavor.v1', params.get('flavor') || 'mocha');
localStorage.setItem('panoon.progressOverlay.compact.v1', 'false');
localStorage.setItem('panoon.language.v1', JSON.stringify('en'));
const resource = getI18nResource('en');
window.__surfaceStateLabels = resource.runStatus.states;
const openedAt = Date.now();
const snapshot = {
  id: 'surface-fixture', state: 'queued', stage: 'downloading', stageProgress: [], total: 100, queued: 75,
  completed: 25, success: 25, exists: 0, failed: 0, noStreetview: 0, noMetadata: 0,
  imagesPerMinute: 12, bytesPerSecond: 102400, bytesWritten: 1048576, inFlightWorkers: 2,
  startedAtMillis: 1700000000000, outputDir: 'D:/Fixture/Progress', recentErrors: [],
};
const runtimeStore = createDownloadRuntimeStore(snapshot);
const noop = () => {};
const text = (_zh, en) => en;
function Fixture() {
  const [mode, setMode] = useState('queued');
  const [renameValue, setRenameValue] = useState('');
  const [error, setError] = useState('');
  window.__setSurfaceMode = (next) => {
    setMode(next);
    runtimeStore.update({ ...snapshot, state: next === 'queued' ? 'queued' : 'running' });
  };
  const loading = mode === 'loading';
  const progress = { state: mode === 'queued' ? 'queued' : 'running', stage: 'planning', total: 100,
    completed: 25, images: 25, queue: { position: 2 } };
  return <SidebarProvider defaultOpen={false}><SidebarInset className="workspace" data-slot="workspace">
    <AppTopbar activeView="download" resource={resource} viewCopy={{ title: 'Progress surface regression', description: 'Real task status components above scrolling workspace content.' }}
      runtimeStore={runtimeStore} progressOverlayEnabled={false} preloads={{}} onNavigate={noop} />
    <section className="session-workspace" aria-label="Task status fixture">
      <SessionStatusRegion text={text} projectLoad={loading ? { name: 'Research project', path: 'D:/Fixture/Research project', startedAt: openedAt } : null}
        activeView="area" workerLocked={false} workspace={null} renameValue={renameValue} setRenameValue={setRenameValue}
        busy={false} downloadRunning={false} desktop={false} onNavigate={noop} chooseDirectory={async () => {}}
        run={async () => true} error={error} setError={setError} progress={progress}
        progressLabel={stage => stage === 'queued' ? 'Queued' : 'Planning metadata'} progressStepLabel={step => step || ''}
        progressStartedAt={0} metadataPending={!loading} downloadNotice="" etaSeconds={null} />
      <div className="fixture-scroll-copy" style={{ minHeight: 2000, color: '#000', background: '#ff00ff' }}>
        {Array.from({ length: 55 }, (_, index) => <p key={index} style={{ margin: 0, padding: '8px 20px', fontWeight: 700, fontSize: 18 }}>Underlying scrolling text {index + 1} — this content must never show through the task card.</p>)}
      </div>
    </section>
  </SidebarInset></SidebarProvider>;
}
createRoot(document.getElementById('root')).render(<AppThemeProvider>{params.has('overlay') ? <DownloadProgressOverlay /> : <Fixture />}</AppThemeProvider>);
`);

const executablePath = process.env.PANOON_BROWSER_PATH || [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
if (!executablePath) throw new Error("No installed Chrome or Edge found.");
const server = await createServer({
  cacheDir: path.join(artifacts, "vite-cache"),
  optimizeDeps: { entries: [fixtureHtml], include: ["react", "react-dom/client", "react/jsx-runtime"] },
  server: { host: "127.0.0.1", port: 1439, strictPort: false, hmr: false, preTransformRequests: false,
    watch: { ignored: ["**/.integration/**", "**/target/**", "**/build/**", "**/src-tauri/**", "**/.git/**"] } },
});
const errors = [], results = [], measurements = [];
const themes = [
  { name: "calcite-light", palette: "calcite", theme: "light" },
  { name: "calcite-dark", palette: "calcite", theme: "dark" },
  { name: "everforest-light", palette: "everforest", theme: "light" },
  { name: "everforest-dark", palette: "everforest", theme: "dark" },
  { name: "catppuccin-latte", palette: "catppuccin", theme: "light", flavor: "latte" },
  { name: "catppuccin-mocha", palette: "catppuccin", theme: "dark", flavor: "mocha" },
];
let browser, page, base;
async function settle() { await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); }
async function openFixture(theme, overlay = false) {
  const params = new URLSearchParams({ ...theme, ...(overlay ? { overlay: "true" } : {}) });
  await page.goto(`${base}?${params}`, { waitUntil: "domcontentloaded" });
  await page.locator(overlay ? '.download-progress-overlay' : '.session-progress').waitFor();
  await page.waitForFunction(({ palette, theme }) => document.documentElement.dataset.palette === palette && document.documentElement.dataset.theme === theme, theme);
  await settle();
}
async function assertOpaqueCard(selector, name) {
  const style = await page.locator(selector).evaluate(element => {
    const computed = getComputedStyle(element);
    const token = document.createElement('span');
    token.style.backgroundColor = 'var(--card)';
    element.appendChild(token);
    const cardBackground = getComputedStyle(token).backgroundColor;
    token.remove();
    const context = document.createElement('canvas').getContext('2d');
    context.fillStyle = computed.backgroundColor;
    context.fillRect(0, 0, 1, 1);
    return { slot: element.dataset.slot, officialCardClass: element.classList.contains('bg-card'), background: computed.backgroundColor, cardBackground,
      alpha: context.getImageData(0, 0, 1, 1).data[3], opacity: computed.opacity,
      position: computed.position, top: computed.top, zIndex: computed.zIndex };
  });
  assert.equal(style.officialCardClass, true, `${name} uses the official Card background class`);
  assert(["card", "collapsible"].includes(style.slot), `${name} preserves the official Card or composed Collapsible root slot`);
  assert.equal(style.background, style.cardBackground, `${name} uses the semantic card background`);
  assert.equal(style.alpha, 255, `${name} background is fully opaque`);
  assert.equal(style.opacity, "1", `${name} has no surface opacity`);
  measurements.push({ name, ...style });
  return style;
}
async function changeUnderlay(selector, color) {
  await page.locator(selector).evaluate((element, next) => { element.style.backgroundColor = next; element.style.color = next === '#ff00ff' ? '#000' : '#fff'; }, color);
  await settle();
}
async function assertOcclusion(selector, underlay, name) {
  const rect = await page.locator(selector).boundingBox();
  assert(rect && rect.width > 20 && rect.height > 20);
  const clip = { x: Math.floor(rect.x + 6), y: Math.floor(rect.y + rect.height / 2 - 4), width: 6, height: 8 };
  const control = { x: Math.floor(rect.x + 6), y: Math.floor(rect.y + rect.height + 8), width: 6, height: 8 };
  await page.mouse.move(10, page.viewportSize().height - 10);
  await changeUnderlay(underlay, '#ff00ff');
  const before = await page.screenshot({ clip, animations: "disabled" });
  const controlBefore = await page.screenshot({ clip: control, animations: "disabled" });
  await changeUnderlay(underlay, '#00ff00');
  const after = await page.screenshot({ clip, animations: "disabled" });
  const controlAfter = await page.screenshot({ clip: control, animations: "disabled" });
  assert(before.equals(after), `${name} obscures changing content underneath`);
  assert(!controlBefore.equals(controlAfter), `${name} control pixels prove the underlying content changed`);
  measurements.push({ name, opaquePixelProbe: clip, coveredPixelsUnchanged: true, underlyingPixelsChanged: true });
}
async function stickyStatus(mode, theme) {
  await page.evaluate(next => window.__setSurfaceMode(next), mode);
  const selector = mode === 'loading' ? '.session-project-loading' : '.session-progress';
  await page.locator(selector).waitFor();
  const motion = { loading: 'reviewing', running: 'sorting', queued: 'queued' }[mode];
  const icon = page.locator(`${selector} [data-task-motion="${motion}"]`);
  await icon.waitFor({ state: 'visible' });
  assert.equal(await icon.getAttribute('aria-hidden'), 'true');
  assert.equal(await icon.evaluate(svg => svg.getAnimations({ subtree: true }).length), 0, 'Reduced motion keeps task icons still');
  await page.locator('[data-slot="workspace"]').evaluate(element => { element.scrollTop = 260; });
  await settle();
  const style = await assertOpaqueCard(selector, `${theme.name}/${mode}`);
  assert.equal(style.position, "sticky");
  const geometry = await page.locator(selector).evaluate(element => {
    const card = element.getBoundingClientRect();
    const scrollElement = element.closest('[data-slot="workspace"]');
    const scroller = scrollElement.getBoundingClientRect();
    const copy = document.querySelector('.fixture-scroll-copy').getBoundingClientRect();
    return { cardTop: card.top, cardBottom: card.bottom, scrollerTop: scroller.top, scrollerPadding: parseFloat(getComputedStyle(scrollElement).paddingTop), copyTop: copy.top, copyBottom: copy.bottom };
  });
  assert(Math.abs(geometry.cardTop - geometry.scrollerTop - geometry.scrollerPadding - parseFloat(style.top)) < 2, `${mode} pins to its existing sticky offset`);
  assert(geometry.copyTop < geometry.cardBottom && geometry.copyBottom > geometry.cardTop, "Scrolling content passes geometrically beneath the card");
  await assertOcclusion(selector, '.fixture-scroll-copy', `${theme.name}/${mode}`);
  await page.screenshot({ path: path.join(artifacts, `${theme.name}-${mode}.png`), animations: "disabled" });
}
async function topbarStatus(theme) {
  const card = page.locator('.topbar-progress');
  const trigger = page.locator('.topbar-progress-trigger');
  const stateLabels = await page.evaluate(() => window.__surfaceStateLabels);
  await page.evaluate(() => window.__setSurfaceMode('queued'));
  await settle();
  assert.equal(await trigger.getAttribute('aria-label'), `${stateLabels.queued}, 25%`);
  assert.equal(await card.getAttribute('data-state'), 'closed');
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  await assertOpaqueCard('.topbar-progress', `${theme.name}/topbar-closed`);
  const addUnderlay = async () => {
    const rect = await card.boundingBox();
    await page.evaluate(rect => {
      let element = document.querySelector('.fixture-topbar-underlay');
      if (!element) {
        element = document.createElement('div');
        element.className = 'fixture-topbar-underlay';
        element.textContent = 'Scrolling text behind the task progress surface';
        document.querySelector('.topbar-actions').prepend(element);
      }
      Object.assign(element.style, { position: 'absolute', left: rect.x + 'px', top: rect.y + 'px', width: rect.width + 'px', height: (rect.height + 28) + 'px', zIndex: '-1', pointerEvents: 'none', fontSize: '20px', lineHeight: '20px' });
    }, rect);
  };
  await addUnderlay();
  await assertOcclusion('.topbar-progress', '.fixture-topbar-underlay', `${theme.name}/topbar-closed`);
  await trigger.click();
  await page.waitForFunction(() => document.querySelector('.topbar-progress').dataset.state === 'open');
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  await page.locator('.topbar-progress-content').waitFor({ state: 'visible' });
  assert.match(await page.locator('.topbar-progress-copy').innerText(), /25 \/ 100/);
  await assertOpaqueCard('.topbar-progress', `${theme.name}/topbar-open`);
  await addUnderlay();
  await assertOcclusion('.topbar-progress', '.fixture-topbar-underlay', `${theme.name}/topbar-open`);
  await page.screenshot({ path: path.join(artifacts, `${theme.name}-topbar-queued.png`), animations: "disabled" });
  await page.evaluate(() => window.__setSurfaceMode('running'));
  await settle();
  assert.equal(await trigger.getAttribute('aria-label'), `${stateLabels.running}, 25%`, "Real store changes update the task state without remounting");
  await assertOpaqueCard('.topbar-progress', `${theme.name}/topbar-running`);
  await assertOcclusion('.topbar-progress', '.fixture-topbar-underlay', `${theme.name}/topbar-running`);
  const before = await card.boundingBox();
  const handle = await trigger.boundingBox();
  await page.mouse.move(handle.x + 30, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x - 110, handle.y + handle.height / 2 + 110, { steps: 6 });
  assert.equal(await card.getAttribute('data-dragging'), 'true');
  await page.mouse.up();
  const after = await card.boundingBox();
  assert(Math.abs(after.x - before.x + 140) < 2 && Math.abs(after.y - before.y - 110) < 2, "Dragging preserves the expected pointer delta");
  assert.equal(await card.getAttribute('data-dragging'), 'false');
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true', "Dragging does not collapse the task card");
  await addUnderlay();
  await assertOpaqueCard('.topbar-progress', `${theme.name}/topbar-dragged`);
  await assertOcclusion('.topbar-progress', '.fixture-topbar-underlay', `${theme.name}/topbar-dragged`);
  await page.screenshot({ path: path.join(artifacts, `${theme.name}-topbar-dragged.png`), animations: "disabled" });
  await page.locator('.topbar-progress-reset').click();
  const reset = await card.boundingBox();
  assert(Math.abs(reset.x - before.x) < 2 && Math.abs(reset.y - before.y) < 2, "Reset restores the original position");
  await trigger.focus();
  await page.keyboard.press('Enter');
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false', "Keyboard activation collapses the Card");
  await page.keyboard.press('Space');
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true', "Keyboard activation reopens the Card");
  await page.locator('.fixture-topbar-underlay').evaluate(element => element.remove());
  results.push(`${theme.name}: queued/running/loading sticky surfaces obscure scrolling text; topbar closed/open/dragged surfaces remain opaque; pointer, keyboard, drag and reset work.`);
}
try {
  await server.listen();
  base = `http://127.0.0.1:${server.httpServer.address().port}/.integration/task-status-surfaces.html`;
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, reducedMotion: "reduce", colorScheme: "light" });
  context.setDefaultTimeout(30000);
  context.setDefaultNavigationTimeout(120000);
  page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  for (const theme of themes) {
    await openFixture(theme);
    for (const mode of ['queued', 'running', 'loading']) await stickyStatus(mode, theme);
    await topbarStatus(theme);
    await openFixture(theme, true);
    await assertOpaqueCard('.download-progress-overlay', `${theme.name}/overlay-expanded`);
    await page.locator('.download-progress-size').click();
    assert.equal(await page.locator('.download-progress-overlay').getAttribute('data-compact'), 'true');
    await assertOpaqueCard('.download-progress-overlay', `${theme.name}/overlay-compact`);
    await page.locator('.download-progress-size').click();
    assert.equal(await page.locator('.download-progress-overlay').getAttribute('data-compact'), 'false');
    results.push(`${theme.name}: detached official Card overlay is opaque in expanded and compact modes; size toggle works.`);
  }
  assert.deepEqual(errors, [], "No browser runtime or console errors");
  if (existsSync(path.join(artifacts, 'failure.png'))) unlinkSync(path.join(artifacts, 'failure.png'));
  writeFileSync(path.join(artifacts, 'report.json'), JSON.stringify({ passed: true, results, measurements, errors }, null, 2));
  console.log(JSON.stringify({ passed: true, results, artifacts }, null, 2));
} catch (error) {
  if (page) await page.screenshot({ path: path.join(artifacts, 'failure.png'), animations: 'disabled' }).catch(() => {});
  writeFileSync(path.join(artifacts, 'report.json'), JSON.stringify({ passed: false, error: String(error), results, measurements, errors }, null, 2));
  throw error;
} finally {
  if (browser) await browser.close();
  await server.close();
}
