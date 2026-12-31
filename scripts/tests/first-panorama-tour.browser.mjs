// First-download tour (docs/design/first-panorama-onboarding.md): UI props fixture.
// The real StartView offer, the sample-project helpers and FirstPanoramaTour over
// fake highlight targets. IPC is mocked and the project's signals are published by
// the fixture; no native window, Kernel, collection or download runs here.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createAgentFixtureServer } from './agent-browser-fixture.mjs';

const root = path.resolve('.'), output = path.join(root, '.integration/first-panorama-ui');
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, 'fixture.html'), '<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
writeFileSync(path.join(output, 'mocks.ts'), String.raw`
export const isTauri = () => true;
export const convertFileSrc = (value: string) => value;
export async function invoke(command: string, args: any) {
  const qa = (window as any).__tourQA;
  qa.invokes.push({ command, args });
  if (command === 'default_workspace_root') return 'C:\\Users\\qa\\Documents\\PanoOn';
  if (command === 'metadata_request') return { workspaceDir: args.request.parentDir + '\\' + args.request.name, revision: '' };
  if (command === 'stage_project_workspace' || command === 'show_main_window') return null;
  throw new Error('Unexpected first-panorama fixture IPC ' + command);
}
`);
writeFileSync(path.join(output, 'fixture.tsx'), String.raw`
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AppThemeProvider } from '../../src/components/AppThemeProvider';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from '../../src/components/ui/alert-dialog';
import { StartView } from '../../src/views/StartView';
import { FirstPanoramaTour } from '../../src/views/FirstPanoramaTour';
import { SessionCoordinateEditor } from '../../src/views/SessionCoordinateEditor';
import { beginFirstPanoramaTour, createTourProject, publishTourSignals, emptyTourSignals, tourBounds, useTourControl } from '../../src/lib/onboarding';
import { watchClearChrome } from '../../src/lib/windowChrome';
import { watchWorkspaceHeader } from '../../src/lib/workspaceHeader';
const q = new URLSearchParams(location.search);
const language = (q.get('language') ?? 'zh') as any;
document.documentElement.lang = language;
if (q.get('view') === 'start') document.documentElement.dataset.window = 'start';
// The desktop app's custom title bar (src/styles.css), which overlays must leave clear.
if (q.has('titleBar')) document.documentElement.dataset.windowChrome = 'custom';
const projectDir = 'C:\\Users\\qa\\Documents\\PanoOn\\纽约街区示例';
const qa: any = (window as any).__tourQA = { invokes: [], calls: [], profiles: [], projectDir };
function Start() {
  return <div className="start-window-shell bg-background"><div className="start-window-content">
    <StartView language={language} recentProjects={[]} disabled={false} firstDownloadOffer={!q.has('returning')}
      onStartFirstDownload={async () => { qa.calls.push('start'); qa.created = await createTourProject(language); beginFirstPanoramaTour(qa.created); }}
      onDismissFirstDownload={() => qa.calls.push('dismiss')}
      onNewProject={async () => {}} onOpenProject={async () => {}} onOpenProjectFile={async () => {}}
      onOpenRecentProject={async () => {}} onRemoveRecentProject={() => {}} onShowError={() => {}} onDismissError={() => {}} onRetryOpen={async () => {}} />
  </div></div>;
}
const box = (extra: any = {}) => ({ padding: 12, border: '1px solid var(--border)', borderRadius: 8, ...extra });
function Tour() {
  const [view, setView] = useState<any>(q.get('page') ?? 'area');
  const [signals, setSignals] = useState<any>({ ...emptyTourSignals, workspaceDir: q.has('otherProject') ? 'D:\\other' : projectDir });
  const [viewerOpen, setViewerOpen] = useState(false);
  const [profile, setProfile] = useState(q.get('profile') ?? 'balanced');
  const [dialog, setDialog] = useState(false);
  const control = useTourControl();
  qa.control = control;
  qa.set = (patch: any) => setSignals((current: any) => ({ ...current, ...patch }));
  qa.setView = setView; qa.setViewer = setViewerOpen; qa.setDialog = setDialog;
  useEffect(() => { publishTourSignals(signals); }, [signals]);
  useEffect(() => q.has('titleBar') ? watchClearChrome() : undefined, []);
  // With pageHeader, main is the app's scrolling workspace with its sticky page header (src/styles.css).
  const pageHeader = q.has('pageHeader');
  const headerRef = useRef<HTMLElement>(null);
  useEffect(() => pageHeader && headerRef.current ? watchWorkspaceHeader(headerRef.current) : undefined, []);
  const click = (name: string, patch?: any) => () => { qa.calls.push(name); if (patch) qa.set(patch); };
  // With titleBar, the sidebar runs over the title bar like the app's (z-index 20 over 9) and its header straddles the bar's edge.
  const chrome = q.has('titleBar');
  return <>
  {chrome && <header className="desktop-titlebar"><div className="desktop-titlebar-drag-region">PanoOne</div>
    <div className="desktop-window-controls">{['minimize', 'maximize', 'close'].map((name) => <button key={name} type="button" data-slot="button" aria-label={name} onClick={click('window-' + name)}>{name[0]}</button>)}</div>
  </header>}
  {dialog && <AlertDialog open><AlertDialogContent><AlertDialogTitle>close</AlertDialogTitle><AlertDialogDescription>qa</AlertDialogDescription></AlertDialogContent></AlertDialog>}
  <div style={{ display: 'grid', gridTemplateColumns: '200px 1fr', minHeight: '100vh' }}>
    <nav data-slot={chrome ? 'sidebar-container' : undefined} style={{ padding: 12, display: 'grid', alignContent: 'start', gap: 8, position: 'relative', zIndex: chrome ? 20 : undefined, background: 'var(--sidebar)' }}>
      {chrome && <div className="app-sidebar-header" style={{ height: 58, display: 'flex', alignItems: 'center' }}>PanoOne brand</div>}
      {['area', 'metadata', 'download'].map((name) => <button key={name} type="button" className="app-nav-item" aria-describedby={'app-nav-status-' + name} onClick={click('nav-' + name)}>{name}</button>)}
      <span id="app-nav-status-area">0</span>
    </nav>
    <main className={pageHeader ? 'workspace' : undefined} data-slot={pageHeader ? 'workspace' : undefined} style={{ padding: 24, paddingTop: chrome ? 62 : 24, display: 'grid', alignContent: 'start', gap: 16, ...(q.has('tall') ? { height: '100vh', boxSizing: 'border-box', overflowY: 'auto' } : {}) }}>
      {pageHeader && <header ref={headerRef} className="topbar" data-slot="topbar"><div className="topbar-copy"><div className="topbar-title-row"><h1>元信息采集</h1></div><p>page header</p></div></header>}
      {q.has('tall') && <div style={{ height: 300 }}>above</div>}
      {view === 'area' && <>
        <div style={box()}>{q.has('realEditor')
          ? <SessionCoordinateEditor text={zh => zh} mode="bounds" region={null} preset={tourBounds} onApply={click('apply', { regionApplied: true })} />
          : <button type="button" data-area-bounds style={{height:44}} onClick={click('apply', { regionApplied: true })}>apply</button>}
        </div>
        <section className="session-area-map-card" style={box({ height: 60 })}>map</section>
        {signals.sources === 'failed' && <div data-slot="field" style={box()}><span>source</span><p id="area-source-status">无法读取数据源插件。请检查本机服务后重试。</p></div>}
        {signals.metadataPending && <div className="session-progress" style={box()}>progress</div>}
        {signals.error && <div id="session-error-notice" style={box()}>connect ETIMEDOUT</div>}
        {!q.has('missingCollect') && <button type="button" data-area-submit disabled={q.has('collectDisabled')} onClick={click('collect')}>collect</button>}
        {signals.batches > 0 && <button type="button" data-area-process onClick={() => { qa.calls.push('process'); setView('metadata'); }}>process</button>}
      </>}
      {view === 'metadata' && <>
        <section className="metadata-processing-card" style={box({ height: 470 })}><div data-metadata-operations style={{ height: 72 }}>steps</div></section>
        <button type="button" data-metadata-submit onClick={click('submit')}>submit</button>
        <button type="button" data-metadata-download onClick={() => { qa.calls.push('open-download'); setView('download'); }}>download current</button>
      </>}
      {view === 'download' && <>
        <button type="button" data-download-submit onClick={click('download')}>start download</button>
        {signals.download && !['completed', 'failed', 'cancelled', 'completed_with_errors', 'interrupted'].includes(signals.download.state) && <section className="download-runtime" style={box()}>running</section>}
        {signals.download && ['completed', 'failed'].includes(signals.download.state) && <section className="download-result-card" style={box()}><button type="button" data-download-view onClick={() => { qa.calls.push('view'); setViewerOpen(true); }}>view</button></section>}
      </>}
      {q.has('tall') && <div style={{ height: 1600 }}>below</div>}
    </main>
    <FirstPanoramaTour language={language} projectDir={projectDir} activeView={view} onNavigate={(next) => { qa.calls.push('navigate:' + next); setView(next); }}
      viewerOpen={viewerOpen} googleProfileId={profile} restorableProfileIds={['quick-preview', 'balanced']}
      onSelectGoogleProfile={(id) => { qa.profiles.push(id); setProfile(id); }} onRetrySources={() => qa.calls.push('restart-sources')} />
  </div>
  </>;
}
if (q.get('view') === 'tour') {
  localStorage.setItem('panoon.onboarding.first-panorama.v1', 'active');
  localStorage.setItem('panoon.onboarding.first-panorama.project', projectDir);
  localStorage.setItem('panoon.onboarding.first-panorama.step', q.get('step') ?? 'intro');
  localStorage.removeItem('panoon.onboarding.first-panorama.profile');
}
createRoot(document.getElementById('root')!).render(<AppThemeProvider>{q.get('view') === 'tour' ? <Tour /> : <Start />}</AppThemeProvider>);
`);

const mockFile = path.join(output, 'mocks.ts'), invokeFile = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
// The shared esbuild fixture has no PNG loader: serve the built start mark by its hashed name.
const startMark = readdirSync(path.join(root, 'dist/assets')).find((name) => /^panoone-start-mark-.*\.png$/.test(name));
assert(startMark, 'Build the frontend before running the first-panorama browser check');
const startMarkFile = path.join(output, 'start-mark.ts');
writeFileSync(startMarkFile, `export default './${startMark}';\n`);
const server = await createAgentFixtureServer({ root, stylesheets: ['FirstPanoramaTour', 'StartWindow', 'App', 'SessionWorkspace'],
  optimizeDeps: { entries: ['.integration/first-panorama-ui/fixture.html'] },
  plugins: [{ resolveId(source, importer) {
    if (source.endsWith('/panoone-start-mark.png')) return startMarkFile;
    if (source === '@/lib/invoke' || source.replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
    if (importer && source.startsWith('.') && path.resolve(path.dirname(importer), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
  } }],
  server: { host: '127.0.0.1', port: 0 } });
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'No installed Chrome or Edge found; no browser download is attempted.');
const checks = [], errors = [];
const record = (message) => { checks.push(message); console.log('PASS ' + message); };
let browser, page, url;

async function load(params, { width = 1100, height = 760 } = {}) {
  await page.setViewportSize({ width, height });
  await page.goto(url + '?' + new URLSearchParams(params));
}
const popover = () => page.locator('[data-tour-popover]');
const frame = () => popover().getAttribute('data-tour-frame');
const tourButton = (name) => popover().getByRole('button', { name, exact: true });
const focused = () => page.evaluate(() => {
  const element = document.activeElement;
  return element?.getAttribute('data-tour-focus') || element?.textContent?.trim() || element?.tagName;
});
/** Focus moves on the next animation frame after a step changes. */
async function expectFocus(name) {
  await page.waitForFunction((name) => {
    const element = document.activeElement;
    return (element?.getAttribute('data-tour-focus') || element?.textContent?.trim() || element?.tagName) === name;
  }, name, { timeout: 3000 }).catch(() => undefined);
  assert.equal(await focused(), name);
}
/** Each frame opens a new popover: wait until it is placed (Radix keeps it off screen until then) and has finished opening. */
async function waitFrame(key) {
  await page.waitForFunction((key) => {
    const popover = document.querySelector('[data-tour-popover]');
    return popover?.getAttribute('data-tour-frame') === key && !popover.parentElement.style.transform.includes('-200%')
      && popover.getAnimations().every((animation) => animation.playState === 'finished');
  }, key);
}
/** The overlay leaves a hole around the target and blocks everything else. */
async function spotlightOn(selector) {
  const geometry = await page.evaluate((selector) => {
    const target = document.querySelector(selector).getBoundingClientRect();
    const ring = document.querySelector('[data-tour-spotlight]')?.getBoundingClientRect();
    const overlays = [...document.querySelectorAll('[data-tour-overlay]')].map((element) => element.getAttribute('data-tour-hole'));
    const center = document.elementFromPoint(target.left + target.width / 2, target.top + target.height / 2);
    const outside = document.elementFromPoint(target.left + target.width / 2, Math.min(innerHeight - 2, target.bottom + 40));
    const pop = document.querySelector('[data-slot="popover-content"]').getBoundingClientRect();
    return { viewport: [innerWidth, innerHeight], target: [target.left, target.top, target.right, target.bottom], ring: ring && [ring.left, ring.top, ring.right, ring.bottom], overlays,
      hitsTarget: document.querySelector(selector).contains(center), outsideBlocked: outside?.hasAttribute('data-tour-overlay') || !!outside?.closest('[data-slot="popover-content"]'),
      popoverInside: pop.left >= 0 && pop.right <= innerWidth && pop.top >= 0 && pop.bottom <= innerHeight };
  }, selector);
  assert.deepEqual(geometry.overlays, ['true'], 'one overlay with a hole: ' + JSON.stringify(geometry));
  assert(geometry.ring, 'spotlight ring');
  // The ring sits 6 px outside the target, clamped to the viewport.
  geometry.target.forEach((value, index) => {
    const expected = Math.min(index % 2 ? geometry.viewport[1] : geometry.viewport[0], Math.max(0, value + (index < 2 ? -6 : 6)));
    assert(Math.abs(geometry.ring[index] - expected) <= 1, JSON.stringify(geometry));
  });
  assert(geometry.hitsTarget, 'the highlighted control takes clicks: ' + JSON.stringify(geometry));
  assert(geometry.outsideBlocked, 'the rest of the page is covered: ' + JSON.stringify(geometry));
  assert(geometry.popoverInside, 'popover stays in the viewport: ' + JSON.stringify(geometry));
}
const qa = (expression) => page.evaluate(expression);
const shot = async (name) => { await page.waitForTimeout(250); await page.screenshot({ path: path.join(output, name + '.png') }); };

try {
  await server.listen();
  url = 'http://127.0.0.1:' + server.address().port + '/.integration/first-panorama-ui/fixture.html';
  browser = await chromium.launch({ executablePath, headless: true });
  page = await browser.newPage({ reducedMotion: 'reduce' });
  page.setDefaultTimeout(12000);
  page.on('pageerror', (error) => errors.push(error.message));
  // Failed requests are checked by URL below; the shared fixture server does not serve the start window's decorative earth media.
  page.on('console', (message) => { if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) errors.push(message.text()); });
  page.on('response', (response) => { if (response.status() >= 400 && !new URL(response.url()).pathname.startsWith('/startup/')) errors.push('HTTP ' + response.status() + ' ' + response.url()); });

  // Start window: the offer creates the sample project without a folder picker.
  await load({ view: 'start' }, { width: 900, height: 760 });
  await page.getByText('下载第一批街景').waitFor();
  assert.match(await page.locator('.start-first-download').innerText(), /纽约一个街区[\s\S]*文档.*PanoOn/);
  await page.locator('.start-first-download').getByRole('button', { name: /开始/ }).click();
  await page.waitForFunction(() => window.__tourQA.created);
  const started = await qa(() => ({ invokes: window.__tourQA.invokes.map((item) => item.command), request: window.__tourQA.invokes[1].args, created: window.__tourQA.created,
    state: localStorage.getItem('panoon.onboarding.first-panorama.v1'), project: localStorage.getItem('panoon.onboarding.first-panorama.project'), step: localStorage.getItem('panoon.onboarding.first-panorama.step') }));
  assert.deepEqual(started.invokes, ['default_workspace_root', 'metadata_request']);
  assert.equal(started.request.stageForLaunch, true);
  assert.deepEqual(started.request.request, { action: 'session_create', parentDir: 'C:\\Users\\qa\\Documents\\PanoOn', name: '纽约街区示例', kind: 'project' });
  assert.equal(started.request.waitForIdle, true);
  assert.deepEqual([started.state, started.project, started.step], ['active', started.created, 'intro']);
  await shot('start-offer');
  record('start offer creates the sample project under Documents\\PanoOn and starts the tour at step 1');

  // A returning user: no card, and a quieter entry starts the guide again.
  await qa(() => localStorage.setItem('panoon.onboarding.first-panorama.v1', 'done'));
  await load({ view: 'start', returning: '1' }, { width: 900, height: 760 });
  const guideEntry = page.locator('.start-guide-entry');
  await guideEntry.waitFor();
  assert.equal(await page.locator('.start-first-download').count(), 0);
  assert.equal((await guideEntry.innerText()).trim(), '新手引导');
  await shot('start-returning');
  await guideEntry.click();
  await page.waitForFunction(() => window.__tourQA.created);
  assert.equal(await qa(() => localStorage.getItem('panoon.onboarding.first-panorama.v1')), 'active');
  record('a returning user gets no card but a Guided tour entry that starts the guide again');

  // Step 1: the sidebar entry, explained with Next.
  await load({ view: 'tour' });
  await waitFrame('intro');
  await spotlightOn('[aria-describedby="app-nav-status-area"]');
  assert.match(await popover().innerText(), /第 1 步，共 9 步[\s\S]*三步拿到街景/);
  await expectFocus('next');
  assert.equal(await popover().getAttribute('role'), 'dialog');
  await page.keyboard.press('Escape');
  await page.mouse.click(700, 700);
  await waitFrame('intro');
  assert.equal((await qa(() => window.__tourQA.calls)).length, 0, 'clicks outside the hole reach nothing');
  await shot('step-1-intro');
  record('step 1 highlights the sidebar, keeps focus on Next, ignores Escape and outside clicks');

  // Step 2: Next activates the highlighted coordinate control.
  await tourButton('下一步').click();
  await waitFrame('area');
  await spotlightOn('[data-area-bounds]');
  await expectFocus('next');
  assert.equal(await qa(() => window.__tourQA.control.step), 'area');
  assert.match(await popover().innerText(), /点“输入经纬度”或“下一步”/);
  // Back sits beside Skip on the left; Next keeps the right-hand place it had in step 1.
  const layout = await popover().evaluate((element) => {
    const box = (name) => [...element.querySelectorAll('button')].find((button) => button.textContent.trim() === name).getBoundingClientRect();
    const [skip, back, next] = [box('跳过引导'), box('上一步'), box('下一步')];
    return { backBesideSkip: back.left >= skip.right && back.left - skip.right < 24, nextRightmost: next.left > back.right && next.right >= back.right };
  });
  assert.deepEqual(layout, { backBesideSkip: true, nextRightmost: true });
  await shot('step-2-area');
  await tourButton('上一步').click();
  await waitFrame('intro');
  await tourButton('下一步').click();
  await waitFrame('area');
  await tourButton('下一步').click();
  await waitFrame('collect');
  assert.deepEqual(await qa(() => window.__tourQA.calls), ['apply']);
  record('step 2 has Back beside Skip and Next on the right, goes back to step 1, and activates the coordinate control');

  // Step 3 has Back too. A finished step it returns to waits for Next, and Next there presses nothing.
  await spotlightOn('[data-area-submit]');
  await tourButton('上一步').click();
  await waitFrame('area');
  await page.waitForTimeout(300);
  assert.equal(await frame(), 'area', 'the applied area step stays until Next');
  await tourButton('下一步').click();
  await waitFrame('collect');
  assert.deepEqual(await qa(() => window.__tourQA.calls), ['apply']);
  record('step 3 has Back; a finished step it returns to waits for Next, which does not press its button again');

  // Collecting needs the local service's sources: a wait while they load, and a retry when they fail.
  await qa(() => window.__tourQA.set({ sources: 'loading' }));
  await waitFrame('starting');
  assert.match(await popover().innerText(), /正在启动后台服务/);
  await qa(() => window.__tourQA.set({ sources: 'failed' }));
  await waitFrame('blocked');
  await spotlightOn('[data-slot="field"]:has(> #area-source-status)');
  assert.match(await popover().innerText(), /后台服务没有启动[\s\S]*“节点”页/);
  await expectFocus('restart');
  await shot('step-3-blocked');
  await tourButton('重试').click();
  assert.equal((await qa(() => window.__tourQA.calls)).at(-1), 'restart-sources');
  await qa(() => window.__tourQA.set({ sources: 'ready' }));
  await waitFrame('collect');
  record('step 3 waits while the service starts, and explains a failed service with a Retry that starts it again');

  // Step 3: collection, its failure and a retry.
  await spotlightOn('[data-area-submit]');
  await expectFocus('next');
  await page.locator('[data-area-submit]').click();
  await qa(() => window.__tourQA.set({ metadataPending: true }));
  await waitFrame('collecting');
  await spotlightOn('.session-progress');
  assert.equal(await popover().locator('[data-slot="spinner"], .animate-spin').count() > 0, true);
  await qa(() => window.__tourQA.set({ metadataPending: false, error: true }));
  await waitFrame('collect-failed');
  await spotlightOn('#session-error-notice');
  await expectFocus('retry');
  await shot('step-3-failed');
  await tourButton('重试').click();
  await waitFrame('collect');
  await spotlightOn('[data-area-submit]');
  await qa(() => window.__tourQA.set({ metadataPending: true, error: false }));
  await waitFrame('collecting');
  await qa(() => window.__tourQA.set({ metadataPending: false, batches: 1, records: 128 }));
  await waitFrame('process');
  assert.match(await popover().innerText(), /采到 128 条记录/);
  record('step 3 follows collection to the progress card, shows a failure with retry, and advances when a batch exists');

  // Walking back over collected steps says what was done; Next walks forward one step at a time.
  const callsBeforeReview = (await qa(() => window.__tourQA.calls)).length;
  await tourButton('上一步').click();
  await waitFrame('collect-done');
  assert.match(await popover().innerText(), /已经采到 128 条记录/);
  await tourButton('上一步').click();
  await waitFrame('area-done');
  await spotlightOn('.session-area-map-card');
  await tourButton('下一步').click();
  await waitFrame('collect-done');
  await tourButton('下一步').click();
  await waitFrame('process');
  assert.equal((await qa(() => window.__tourQA.calls)).length, callsBeforeReview, 'reviewing presses nothing');
  record('Back over collected steps explains what was done, and Next walks forward one step at a time');

  // Steps 4–7: processing with the sampling preset.
  await spotlightOn('[data-area-process]');
  await page.locator('[data-area-process]').click();
  await waitFrame('sample');
  // Back to a step on another page opens that page.
  await tourButton('上一步').click();
  await waitFrame('process');
  assert.equal((await qa(() => window.__tourQA.calls)).at(-1), 'navigate:area');
  await page.locator('[data-area-process]').click();
  await waitFrame('sample');
  assert.equal(await qa(() => window.__tourQA.control.step), 'sample');
  assert.match(await popover().innerText(), /核心操作插件没有启用/);
  await qa(() => window.__tourQA.set({ sampleAvailable: true }));
  await page.waitForFunction(() => /随机抽样，按数量 5/.test(document.querySelector('[data-slot="popover-content"]').textContent));
  await spotlightOn('[data-metadata-operations]');
  assert(await popover().evaluate(node => {
    const action = node.querySelector('[data-tour-focus="next"]').getBoundingClientRect();
    const body = node.querySelector('.first-panorama-tour-body');
    return action.bottom <= node.getBoundingClientRect().bottom && body.scrollHeight <= body.clientHeight + 1;
  }), "Step five must show the full explanation and Next even with a long processing form");
  await tourButton('下一步').click();
  await waitFrame('run');
  assert.equal(await tourButton('上一步').count(), 1);
  // Leaving the page pauses the step with a way back.
  await qa(() => window.__tourQA.setView('download'));
  await waitFrame('elsewhere-metadata');
  assert.equal(await page.locator('[data-tour-overlay][data-tour-hole="false"]').count(), 1, 'no target: one overlay without a hole');
  await tourButton('回到这一步').click();
  await waitFrame('run');
  await page.locator('[data-metadata-submit]').click();
  await qa(() => window.__tourQA.set({ metadataPending: true }));
  await waitFrame('running');
  await qa(() => window.__tourQA.set({ metadataPending: false, processed: 5 }));
  await waitFrame('open-download');
  assert.match(await popover().innerText(), /已保存 5 条记录/);
  await tourButton('下一步').click();
  await waitFrame('download');
  assert.equal((await qa(() => window.__tourQA.calls)).at(-1), 'open-download');
  record('steps 4–7 move through processing with the real buttons or Next, the sampling text follows the plugin, and leaving the page offers a way back');

  // Step 8: Quick Preview for the download, a failure, a retry and success.
  assert.deepEqual(await qa(() => window.__tourQA.profiles), ['quick-preview']);
  assert.equal(await qa(() => localStorage.getItem('panoon.onboarding.first-panorama.profile')), 'balanced');
  assert.match(await popover().innerText(), /快速预览/);
  await spotlightOn('[data-download-submit]');
  await page.locator('[data-download-submit]').click();
  await qa(() => window.__tourQA.set({ download: { state: 'running', success: 0, exists: 0, failed: 0 } }));
  await waitFrame('downloading');
  await spotlightOn('.download-runtime');
  await qa(() => {
    const panel = document.querySelector('.download-runtime');
    panel.style.cssText += ';margin-left:auto;width:44%;height:680px;margin-top:58px';
    const main = document.querySelector('main');
    main.style.overflowY = 'auto';
    main.style.height = '100vh';
    main.style.paddingBottom = '260px';
  });
  await page.waitForFunction(() => document.querySelector('[data-tour-popover]')?.dataset.side === 'left');
  for (const offset of [0, 240]) {
    await page.locator("main").evaluate((node, top) => { node.scrollTop = top; }, offset);
    await page.waitForTimeout(140);
    assert(await popover().evaluate(p => p.scrollHeight <= p.clientHeight + 1 && p.getBoundingClientRect().right < document.querySelector('.download-runtime').getBoundingClientRect().left));
    await shot('downloading-' + offset);
  }
  await qa(() => {
    document.querySelector('.download-runtime').removeAttribute('style');
    const main = document.querySelector('main');
    main.style.removeProperty('height');
    main.style.removeProperty('overflow-y');
    main.style.paddingBottom = '24px';
  });
  record("A tall download preview leaves the guide and Skip action fully visible while scrolling");
  await qa(() => window.__tourQA.set({ download: { state: 'failed', success: 0, exists: 0, failed: 5 } }));
  await waitFrame('download-failed');
  await spotlightOn('.download-result-card');
  await tourButton('重试').click();
  await waitFrame('download');
  await qa(() => window.__tourQA.set({ download: { state: 'running', success: 0, exists: 0, failed: 0 } }));
  await waitFrame('downloading');
  await qa(() => window.__tourQA.set({ download: { state: 'completed', success: 5, exists: 0, failed: 0 }, downloadDir: 'C:\\Users\\qa\\Documents\\PanoOn\\纽约街区示例\\downloads\\影像下载 001\\images' }));
  await waitFrame('view');
  record('step 8 switches to Quick Preview and saves the previous profile, shows a failed run with retry, and advances on success');

  // Back from step 9 shows the finished download without starting another.
  const callsBeforeDownloadReview = (await qa(() => window.__tourQA.calls)).length;
  await tourButton('上一步').click();
  await waitFrame('download');
  await page.waitForTimeout(300);
  assert.equal(await frame(), 'download', 'the finished download step stays until Next');
  await tourButton('下一步').click();
  await waitFrame('view');
  assert.equal((await qa(() => window.__tourQA.calls)).length, callsBeforeDownloadReview);

  // Step 9: the viewer, then the finish with the folder; Back from there returns to View panorama.
  await spotlightOn('[data-download-view]');
  await page.locator('[data-download-view]').click();
  await page.waitForFunction(() => !document.querySelector('[data-slot="popover-content"]') && !document.querySelector('[data-tour-overlay]'));
  await qa(() => window.__tourQA.setViewer(false));
  await waitFrame('finished');
  assert.match(await popover().innerText(), /影像下载 001\\images/);
  await expectFocus('finish');
  await shot('step-9-finished');
  await tourButton('上一步').click();
  await waitFrame('view');
  await page.locator('[data-download-view]').click();
  await page.waitForFunction(() => !document.querySelector('[data-slot="popover-content"]'));
  await qa(() => window.__tourQA.setViewer(false));
  await waitFrame('finished');
  await tourButton('完成').click();
  assert.equal(await qa(() => localStorage.getItem('panoon.onboarding.first-panorama.v1')), 'done');
  record('step 9 steps aside for the viewer, then shows where the files are and records Done');

  // Skip, a custom profile, signals from another project, a missing target, other languages and widths.
  await load({ view: 'tour', step: 'download', page: 'download', profile: 'custom' });
  await waitFrame('download');
  await page.waitForFunction(() => /当前的下载参数/.test(document.querySelector('[data-slot="popover-content"]').textContent));
  assert.deepEqual(await qa(() => window.__tourQA.profiles), []);
  await tourButton('跳过引导').click();
  assert.equal(await qa(() => localStorage.getItem('panoon.onboarding.first-panorama.v1')), 'dismissed');
  record('a custom download setup is kept, and Skip records dismissed');

  await load({ view: 'tour', step: 'collect', otherProject: '1' });
  await waitFrame('collect');
  await qa(() => window.__tourQA.set({ batches: 3 }));
  await page.waitForTimeout(300);
  assert.equal(await frame(), 'collect', 'another project\'s batches do not finish the step');
  record('signals from another project are ignored');

  await load({ view: 'tour', step: 'collect', missingCollect: '1' });
  await waitFrame('collect-preparing');
  assert.equal(await page.locator('[data-tour-overlay][data-tour-hole="false"]').count(), 1);
  assert.match(await popover().innerText(), /正在准备/);
  record('a target that is not on the page yet shows a full overlay and Getting ready');

  await load({ view: 'tour', step: 'collect', collectDisabled: '1' });
  await waitFrame('collect');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-slot="popover-content"] button')].find((button) => button.dataset.tourFocus === 'next')?.disabled === true);
  record("Next is disabled while the step's own button cannot be used");

  // Only the window controls stay clear of the tour overlay and of dialog overlays; the title bar
  // beside them and the sidebar, its header included, are covered up to the window's top edge.
  await load({ view: 'tour', titleBar: '1' });
  await waitFrame('intro');
  await spotlightOn('[aria-describedby="app-nav-status-area"]');
  const chromeLayout = () => {
    const bar = document.querySelector('.desktop-titlebar').getBoundingClientRect();
    const controls = document.querySelector('.desktop-window-controls').getBoundingClientRect();
    const header = document.querySelector('.app-sidebar-header').getBoundingClientRect();
    const hit = (x, y) => document.elementFromPoint(x, y);
    const covered = (x, y) => !!hit(x, y)?.matches('[data-tour-overlay], [data-slot="alert-dialog-overlay"]');
    return { bar: [bar.top, bar.height], controls: [Math.round(innerWidth - controls.left), controls.height], header: [Math.round(header.top), Math.round(header.bottom)],
      // A modal dialog makes the page inert (Radix sets pointer-events: none on body), so hit tests then pass through to html.
      controlsClear: [0, 1, 2].every((at) => !covered(controls.left + 23 + at * 46, 19)),
      barCovered: covered(controls.left - 6, 19) && covered(innerWidth / 2, 19), barEdgeCovered: covered(controls.right - 23, 41),
      sidebarTopCovered: covered(100, 6), headerCovered: covered(100, header.bottom - 8), pageCovered: covered(600, header.bottom - 8),
      vars: ['width', 'height'].map((side) => getComputedStyle(document.documentElement).getPropertyValue('--clear-chrome-controls-' + side).trim()) };
  };
  const expectedChrome = { bar: [0, 38], controls: [138, 38], header: [12, 70], controlsClear: true, barCovered: true, barEdgeCovered: true,
    sidebarTopCovered: true, headerCovered: true, pageCovered: true, vars: ['138px', '38px'] };
  assert.deepEqual(await qa(chromeLayout), expectedChrome);
  // The window controls still work through the tour overlay.
  for (const name of ['minimize', 'maximize', 'close']) {
    const at = await page.evaluate((label) => { const box = document.querySelector('[aria-label="' + label + '"]').getBoundingClientRect(); return [box.left + box.width / 2, box.top + box.height / 2]; }, name);
    await page.mouse.click(at[0], at[1]);
  }
  assert.deepEqual((await qa(() => window.__tourQA.calls)).filter((call) => call.startsWith('window-')), ['window-minimize', 'window-maximize', 'window-close']);
  await qa(() => window.__tourQA.setDialog(true));
  const dialogOverlay = page.locator('[data-slot="alert-dialog-overlay"]');
  await dialogOverlay.waitFor();
  const dialogClip = await dialogOverlay.evaluate((element) => ({ top: element.getBoundingClientRect().top, clip: getComputedStyle(element).clipPath }));
  assert.equal(dialogClip.top, 0);
  assert.match(dialogClip.clip, /^polygon\(0px 0px, calc\(100% - 138px\) 0px, calc\(100% - 138px\) 38px, 100% 38px, 100% 100%, 0px 100%\)$/, dialogClip.clip);
  // An app dialog such as the close confirmation hides the tour until it closes; its overlay leaves the same corner clear.
  await page.waitForFunction(() => !document.querySelector('[data-slot="popover-content"]') && !document.querySelector('[data-tour-overlay]'));
  assert.deepEqual(await qa(chromeLayout), expectedChrome);
  await shot('window-controls-clear');
  await qa(() => window.__tourQA.setDialog(false));
  await waitFrame('intro');
  record('the tour overlay and dialog overlays cover the title bar and the whole sidebar, leave only the window controls clear and usable, and the tour steps aside for app dialogs');

  // The overlay dims the rest of the window without blurring it, and the page beneath still scrolls
  // with the wheel; the hole and ring follow their control while nothing under the overlay is clicked.
  await load({ view: 'tour', step: 'area', tall: '1' });
  await waitFrame('area');
  await spotlightOn('[data-area-bounds]');
  const look = await qa(() => ({ blur: getComputedStyle(document.querySelector('[data-tour-layer]')).backdropFilter, fill: getComputedStyle(document.querySelector('[data-tour-overlay]')).fill }));
  assert.equal(look.blur, 'none');
  assert.match(look.fill, /^(rgba\(0, 0, 0, 0\.5\)|oklab\(0 0 0 \/ 0\.5\)|color\(srgb 0 0 0 \/ 0\.5\))$/, look.fill);
  const scrollState = () => qa(() => ({ scroll: document.querySelector('main').scrollTop,
    target: document.querySelector('[data-area-bounds]').getBoundingClientRect().top,
    ring: document.querySelector('[data-tour-spotlight]').getBoundingClientRect().top }));
  const probe = await qa(() => { const x = innerWidth - 60, y = innerHeight - 60; return { x, y, overlay: !!document.elementFromPoint(x, y)?.hasAttribute('data-tour-overlay') }; });
  assert.ok(probe.overlay, 'the probe point is on the overlay');
  const beforeScroll = await scrollState();
  await page.mouse.move(probe.x, probe.y);
  await page.mouse.wheel(0, 120);
  await page.waitForFunction((start) => document.querySelector('main').scrollTop >= start + 119, beforeScroll.scroll);
  await qa(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const afterScroll = await scrollState();
  assert.equal(Math.round(afterScroll.scroll - beforeScroll.scroll), 120);
  assert.equal(Math.round(beforeScroll.target - afterScroll.target), 120);
  assert.ok(Math.abs((afterScroll.target - afterScroll.ring) - (beforeScroll.target - beforeScroll.ring)) < 1, JSON.stringify({ beforeScroll, afterScroll }));
  // Over the hole the tour scrolls the page too, instead of the browser, so the ring moves in the same frame as its control.
  await qa(() => window.addEventListener('wheel', (event) => { window.__tourWheelTaken = event.defaultPrevented; }, { passive: true }));
  const hole = await qa(() => { const box = document.querySelector('[data-area-bounds]').getBoundingClientRect(); return { x: box.left + 8, y: box.top + 8 }; });
  await page.mouse.move(hole.x, hole.y);
  await page.mouse.wheel(0, -120);
  await page.waitForFunction((start) => document.querySelector('main').scrollTop <= start - 119, afterScroll.scroll);
  await qa(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))));
  const backScroll = await scrollState();
  assert.equal(await qa(() => window.__tourWheelTaken), true, 'the tour handles the wheel over the hole');
  assert.equal(Math.round(afterScroll.scroll - backScroll.scroll), 120);
  assert.ok(Math.abs((backScroll.target - backScroll.ring) - (beforeScroll.target - beforeScroll.ring)) < 1, JSON.stringify({ beforeScroll, backScroll }));
  await page.mouse.click(probe.x, probe.y);
  assert.ok(!(await qa(() => window.__tourQA.calls)).includes('apply'));
  await shot('dim-overlay');
  record('the overlay dims without blur, and the wheel scrolls the page beneath, over the overlay and over the hole, while the ring stays on its control and nothing under the overlay is clicked');

  // The page header stays over the page while it scrolls (src/styles.css), so the hole stops at its lower edge:
  // a control scrolled beneath the header stays covered with it, a step whose control is beneath the header
  // scrolls the control out, and the collection progress sticks below the header instead of under it.
  await load({ view: 'tour', step: 'area', tall: '1', pageHeader: '1' });
  await waitFrame('area');
  await spotlightOn('[data-area-bounds]');
  const headerBottom = await qa(() => document.querySelector('[data-slot="topbar"]').getBoundingClientRect().bottom);
  await page.evaluate((bottom) => { document.querySelector('main').scrollTop += document.querySelector('[data-area-bounds]').getBoundingClientRect().top - (bottom - 20); }, headerBottom);
  await page.waitForFunction((bottom) => Math.abs(document.querySelector('[data-tour-spotlight]').getBoundingClientRect().top - bottom) <= 1, headerBottom, { timeout: 3000 }).catch(() => undefined);
  const beneath = await page.evaluate((bottom) => {
    const editor = document.querySelector('[data-area-bounds]'), box = editor.getBoundingClientRect(), x = box.left + box.width / 2;
    return { editor: box.top, header: document.querySelector('[data-slot="topbar"]').getBoundingClientRect().bottom, ring: document.querySelector('[data-tour-spotlight]').getBoundingClientRect().top,
      headerCovered: !!document.elementFromPoint(x, bottom - 5)?.hasAttribute('data-tour-overlay'), controlOpen: editor.contains(document.elementFromPoint(x, bottom + 5)) };
  }, headerBottom);
  assert(Math.abs(beneath.header - headerBottom) <= 0.5 && Math.abs(beneath.header - beneath.editor - 20) <= 1, 'the control runs 20 px beneath the header: ' + JSON.stringify(beneath));
  assert(Math.abs(beneath.ring - headerBottom) <= 1, 'the ring stops at the header: ' + JSON.stringify(beneath));
  assert(beneath.headerCovered && beneath.controlOpen, 'the header is covered and the control below it takes clicks: ' + JSON.stringify(beneath));
  await shot('page-header-beneath');
  // Back and Next again: the step's control starts beneath the header, so the page scrolls it out.
  await tourButton('上一步').click();
  await waitFrame('intro');
  await tourButton('下一步').click();
  await waitFrame('area');
  const revealed = await qa(() => ({ editor: document.querySelector('[data-area-bounds]').getBoundingClientRect().top, header: document.querySelector('[data-slot="topbar"]').getBoundingClientRect().bottom }));
  assert(revealed.editor >= revealed.header, 'the control is scrolled out from beneath the header: ' + JSON.stringify(revealed));
  await spotlightOn('[data-area-bounds]');
  // Collecting with the page scrolled down: the progress sticks 8 px below the header, inside the hole.
  await tourButton('下一步').click();
  await waitFrame('collect');
  await qa(() => { const main = document.querySelector('main'); main.scrollTop = main.scrollHeight; });
  await qa(() => window.__tourQA.set({ metadataPending: true }));
  await waitFrame('collecting');
  const sticking = await qa(() => {
    const main = document.querySelector('main'), header = document.querySelector('[data-slot="topbar"]').getBoundingClientRect();
    return { scroll: main.scrollTop, offset: Number.parseFloat(main.style.getPropertyValue('--workspace-header-offset')), header: [header.height, header.bottom],
      progress: document.querySelector('.session-progress').getBoundingClientRect().top, ring: document.querySelector('[data-tour-spotlight]').getBoundingClientRect().top };
  });
  assert(Math.abs(sticking.offset - (sticking.header[0] - 24)) <= 0.5, 'the offset is the header height plus its top: ' + JSON.stringify(sticking));
  assert(sticking.scroll > 1000 && Math.abs(sticking.progress - sticking.header[1] - 8) <= 1, 'the progress sticks 8 px below the header: ' + JSON.stringify(sticking));
  assert(sticking.ring >= sticking.header[1] - 0.5, 'the ring stays below the header: ' + JSON.stringify(sticking));
  await spotlightOn('.session-progress');
  await shot('step-3-collecting-header');
  record('under the page header, the hole stops at its lower edge, a control beneath it is scrolled out, and the collection progress sticks 8 px below it');

  // Samples 40 rendered frames after an action: the ring, the page's scroll, and the popover's frame and left edge.
  // `button` presses a popover button; `click` clicks a page control in the hole.
  const sampleMotion = (on, action) => on.evaluate(async (action) => {
    const numbers = (text) => (text.match(/-?\d+(?:\.\d+)?(?:e-?\d+)?/g) ?? []).map(Number);
    const read = (selector) => {
      const ringBox = document.querySelector('[data-tour-spotlight]')?.getBoundingClientRect();
      const popover = document.querySelector('[data-slot="popover-content"]');
      // The dim path is the covered window followed by the hole; the ring's path is the hole.
      const hole = numbers(document.querySelector('[data-tour-overlay]').getAttribute('d').split('Z').slice(1).join('Z'));
      const outline = numbers(document.querySelector('[data-tour-spotlight]')?.getAttribute('d') ?? '');
      const target = selector && document.querySelector(selector)?.getBoundingClientRect();
      return { ring: ringBox ? [ringBox.left, ringBox.top, ringBox.width, ringBox.height].map(Math.round) : null,
        scroll: Math.round(document.querySelector('main').scrollTop),
        // The wrapper carries the popover's position; the content scales while it opens.
        popover: popover ? Math.round(popover.parentElement.getBoundingClientRect().left) : null, frame: popover?.getAttribute('data-tour-frame') ?? null,
        together: hole.length > 0 && hole.length === outline.length && hole.every((value, at) => Math.abs(value - outline[at]) < 0.01),
        target: target ? [target.left - 6, target.top - 6, target.width + 12, target.height + 12].map(Math.round) : null,
        inView: target ? target.top >= 0 && target.bottom <= innerHeight : null };
    };
    // Read each frame after it has rendered, whichever frame callbacks ran in it.
    const frame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    const start = read();
    if (action.button) [...document.querySelectorAll('[data-slot="popover-content"] button')].find((button) => button.textContent.trim() === action.button).click();
    else document.querySelector(action.click).click();
    const samples = [];
    for (let index = 0; index < 40; index += 1) { await frame(); samples.push(read()); }
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { start, samples, end: read(action.target) };
  }, action);
  const same = (a, b) => a.every((value, index) => Math.abs(value - b[index]) <= 1);
  const between = (run) => run.samples.filter((sample) => !same(sample.ring, run.start.ring) && !same(sample.ring, run.end.ring));
  /** The spotlight travels: the popover closes at once, the ring passes in-between boxes, and the popover opens at the new control when it has arrived. */
  function travels(run, label) {
    const detail = label + ': ' + JSON.stringify(run);
    assert(run.samples.every((sample) => sample.together), 'the hole and the ring share one outline in every frame, ' + detail);
    assert(between(run).length >= 3, 'the ring passes in-between boxes, ' + detail);
    // It travels straight to the new control and never shrinks against a window edge on the way.
    const smallest = [2, 3].map((index) => Math.min(run.start.ring[index], run.end.ring[index]) - 1);
    assert(run.samples.every((sample) => sample.ring[2] >= smallest[0] && sample.ring[3] >= smallest[1]), 'the ring stays whole, ' + detail);
    assert.equal(run.samples[0].popover, null, 'the popover closes as the spotlight leaves, ' + detail);
    const opened = run.samples.findIndex((sample) => sample.popover !== null);
    assert(opened > 0 && run.samples.slice(opened).every((sample) => sample.popover !== null), 'the popover opens once and stays, ' + detail);
    const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    assert(distance(run.samples[opened].ring, run.end.ring) <= Math.max(2, 0.12 * distance(run.start.ring, run.end.ring)), 'the popover opens as the ring arrives, ' + detail);
    assert(Math.abs(run.samples[opened].popover - run.end.popover) <= 1, 'the popover opens in its final place, ' + detail);
    assert(same(run.end.ring, run.end.target), 'the ring settles on the new control, ' + detail);
    assert(Math.abs(run.end.popover - Math.max(16, run.end.ring[0] + 6)) <= 1, 'the popover is aligned to the new control, ' + detail);
    return between(run).length;
  }
  /** The spotlight moves at once: no in-between boxes, and a popover is shown in every frame. */
  function jumps(run, label) {
    const detail = label + ': ' + JSON.stringify(run);
    assert(!same(run.start.ring, run.end.ring), 'the spotlight moved, ' + detail);
    assert.equal(between(run).length, 0, 'no in-between boxes, ' + detail);
    assert(run.samples.every((sample) => sample.together && sample.popover !== null), 'the popover stays shown, ' + detail);
    assert(same(run.end.ring, run.end.target), 'the ring is on the new control, ' + detail);
  }

  // With motion allowed, Next and Back make the spotlight travel: the popover closes, the hole and ring glide to
  // the new control while the page scrolls it into view on the same curve, and the popover opens there with its
  // own enter animation. A click on the page control moves the spotlight at once.
  const motion = await browser.newPage({ reducedMotion: 'no-preference' });
  try {
    motion.on('pageerror', (error) => errors.push(error.message));
    await motion.setViewportSize({ width: 1100, height: 760 });
    await motion.goto(url + '?' + new URLSearchParams({ view: 'tour', tall: '1' }));
    await motion.waitForFunction(() => document.querySelector('[data-slot="popover-content"]')?.getAttribute('data-tour-frame') === 'intro' && document.querySelector('[data-tour-spotlight]'));
    // The next step's control is scrolled out of view above.
    await motion.evaluate(() => { const main = document.querySelector('main'); main.scrollTop = main.scrollHeight; });
    await motion.waitForTimeout(500);
    const next = await sampleMotion(motion, { button: '下一步', target: '[data-area-bounds]' });
    const nextFrames = travels(next, 'Next');
    const scrolls = new Set(next.samples.map((sample) => sample.scroll).filter((scroll) => scroll !== next.start.scroll && scroll !== next.end.scroll));
    assert(next.end.inView && scrolls.size >= 3, 'the page scrolls the control into view along the glide: ' + JSON.stringify(next));
    assert.equal(next.end.frame, 'area');
    assert.equal(await motion.evaluate(() => document.querySelector('[data-slot="popover-content"]').getAttribute('data-state')), 'open');
    const click = await sampleMotion(motion, { click: '[data-area-bounds]', target: '[data-area-submit]' });
    jumps(click, 'click');
    assert.equal(click.end.frame, 'collect');
    const back = await sampleMotion(motion, { button: '上一步', target: '[data-area-bounds]' });
    const backFrames = travels(back, 'Back');
    assert.equal(back.end.frame, 'area');
    console.log(`  glide: ${nextFrames} in-between frames on Next (with ${scrolls.size} scroll steps), ${backFrames} on Back, none on a click`);
  } finally {
    await motion.close();
  }
  // With reduced motion, Next moves the spotlight and the page at once.
  await load({ view: 'tour', tall: '1' });
  await waitFrame('intro');
  await qa(() => { const main = document.querySelector('main'); main.scrollTop = main.scrollHeight; });
  const reduced = await sampleMotion(page, { button: '下一步', target: '[data-area-bounds]' });
  jumps(reduced, 'reduced motion');
  assert(reduced.end.inView && reduced.samples.every((sample) => sample.scroll === reduced.end.scroll), 'the page scrolls at once: ' + JSON.stringify(reduced));
  record('Next and Back glide the spotlight with the page scroll while the popover reopens at the new control; clicks and reduced motion move it at once');

  await load({ view: 'tour', step: 'area', realEditor: '1' });
  await waitFrame('area');
  await tourButton('下一步').click();
  const editor = page.locator('.session-coordinate-popover');
  await editor.waitFor();
  await popover().waitFor({ state: 'detached' });
  assert.equal(await page.locator('[data-tour-layer]').count(), 0);
  assert.deepEqual(await editor.locator('input').evaluateAll(inputs => inputs.map(input => input.value)), ['-73.9905', '40.7405', '-73.989', '40.7417']);
  await editor.getByRole('button', { name: '取消', exact: true }).click();
  await waitFrame('area');
  assert.deepEqual(await qa(() => window.__tourQA.calls), []);
  await page.locator('[data-area-bounds]').click();
  await editor.getByRole('button', { name: '应用矩形范围', exact: true }).click();
  await waitFrame('collect');
  assert.deepEqual(await qa(() => window.__tourQA.calls), ['apply']);
  record('the guide steps aside for the coordinate popover, resumes on Cancel and advances exactly once on Apply');

  for (const [language, width, height] of [['en', 390, 760], ['ja', 620, 700], ['es', 1100, 760]]) {
    await load({ view: 'tour', language }, { width, height });
    await waitFrame('intro');
    await spotlightOn('[aria-describedby="app-nav-status-area"]');
    await tourButton({ en: 'Next', ja: '次へ', es: 'Siguiente' }[language]).click();
    await waitFrame('area');
    await spotlightOn('[data-area-bounds]');
    if (language === 'en') await shot('step-2-en-390');
  }
  record('English at 390 px, Japanese at 620 px and Spanish keep the spotlight and popover in view');

  assert.deepEqual(errors, []);
  console.log(`first-panorama tour browser check passed (${checks.length} checks); screenshots in ${path.relative(root, output)}`);
} finally {
  await browser?.close();
  await server.close();
}
