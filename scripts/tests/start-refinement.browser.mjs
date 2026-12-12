import { existsSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

// UI props fixture only: this does not exercise native windows, IPC, files, or backend work.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const output = join(root, '.integration/start-refinement');
const testFilter = process.env.PANOON_START_TEST_FILTER;
const reportFile = testFilter ? 'report-filtered.json' : 'report.json';
await mkdir(output, { recursive: true });
await writeFile(join(output, 'fixture.html'), '<!doctype html><html data-window="start"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
await writeFile(join(output, 'fixture.tsx'), String.raw`
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { AppThemeProvider } from '../../src/components/AppThemeProvider';
import { StartView, StartBusyOverlay } from '../../src/views/StartView';
import { startProjectBusyTransition } from '../../src/lib/startProjectTransition';
import '../../src/styles.css';
const q = new URLSearchParams(location.search);
const count = Number(q.get('count') ?? 6);
const projects = Array.from({length: count}, (_, i) => ({
  name: i === count - 1 ? '城市空间研究_超长项目名称_2026_' + '跨尺度空间分析'.repeat(12) : 'GIS project ' + (i + 1),
  path: i === count - 1 ? 'D:\\Research\\' + 'VeryLongContinuousDirectoryName'.repeat(20) + '\\project.pano' : 'D:\\Research\\GIS-project-' + (i + 1),
  openedAt: Date.now() - i * 86400000,
}));
const nativeTransition = (document as any).startViewTransition?.bind(document);
const namedElements = () => [...document.querySelectorAll('*')].map(el => ({name: getComputedStyle(el).viewTransitionName, text: el.textContent})).filter(v => ['start-project-name', 'start-project-path'].includes(v.name));
const transitionAnimations = () => document.getAnimations().filter(a => a.playState === 'running' && /view-transition|start-project/.test(((a as any).animationName ?? '') + ((a.effect as any)?.pseudoElement ?? ''))).map(a => ({name: (a as any).animationName, pseudo: (a.effect as any)?.pseudoElement}));
const fixture: any = (window as any).fixture = {ready: false, projects, transitions: [], nativeAvailable: !!nativeTransition, callbackReadyAt: 0, calls: {new: 0, open: 0, file: 0, recent: 0, remove: 0, retry: 0, dismiss: 0, errors: 0}, resolveNew: undefined};
if (q.has('unsupported')) Object.defineProperty(document, 'startViewTransition', {configurable: true, value: undefined});
else if (q.has('transition') && nativeTransition) (document as any).startViewTransition = (...args: any[]) => {
  // Observe the original API and its promises; never replace its animation or callback.
  const record: any = {startedAt: performance.now(), old: namedElements(), new: [], finishedAt: 0};
  fixture.transitions.push(record); const transition = nativeTransition(...args);
  transition.updateCallbackDone.then(() => {record.updatedAt = performance.now(); record.new = namedElements();}, (e: any) => {record.updateError = String(e);});
  transition.ready.then(() => {record.readyAt = performance.now();}, (e: any) => {record.readyError = String(e);});
  transition.finished.then(() => {record.finishedAt = performance.now();}, (e: any) => {record.finishError = String(e);});
  setTimeout(() => {record.after220 = {at: performance.now(), animations: transitionAnimations(), named: namedElements()};}, 220);
  return transition;
};
function Fixture() {
  const [recent, setRecent] = useState(projects);
  const [failure, setFailure] = useState<any>(q.has('failure') ? {kind: q.get('failure'), operation: 'open', path: projects[0]?.path ?? 'D:\\Research\\missing.pano'} : undefined);
  const [busy, setBusy] = useState(q.has('busy'));
  const [activeProject, setActiveProject] = useState<typeof projects[number] | undefined>();
  useEffect(() => {fixture.ready = true;}, []);
  return <AppThemeProvider><div className="start-window-shell bg-background"><div className="start-window-content">
    <StartView language={(q.get('language') ?? 'en') as any} recentProjects={recent} disabled={busy} failure={failure} transitionProjectPath={activeProject?.path}
      onNewProject={() => {fixture.calls.new++; return new Promise<void>(r => {fixture.resolveNew = r;});}}
      onOpenProject={async () => {fixture.calls.open++;}} onOpenProjectFile={async () => {fixture.calls.file++;}}
      onOpenRecentProject={async path => {
        fixture.calls.recent++; if (!q.has('transition')) return;
        const selected = recent.find(p => p.path === path); fixture.selected = selected;
        flushSync(() => setActiveProject(selected));
        await startProjectBusyTransition(() => setBusy(true));
        fixture.callbackReadyAt = performance.now();
        fixture.callbackDidNotWaitForFinished = fixture.transitions.every((t: any) => !t.finishedAt);
      }}
      onRemoveRecentProject={path => {fixture.calls.remove++; setRecent(v => v.filter(p => p.path !== path));}}
      onShowError={() => {fixture.calls.errors++;}}
      onDismissError={() => {fixture.calls.dismiss++; setFailure(undefined);}}
      onRetryOpen={async () => {fixture.calls.retry++; setFailure(undefined);}} />
  </div>{busy && <StartBusyOverlay label="Preparing UI fixture" detail="UI props only; no IPC" elapsedSeconds={4} progress={{completed: 3, total: 8}} project={activeProject} />}</div></AppThemeProvider>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
`);
const executablePath = [
  join(process.env.PROGRAMFILES ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
  join(process.env['PROGRAMFILES(X86)'] ?? 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
  join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Application/chrome.exe'),
  join(process.env.PROGRAMFILES ?? 'C:/Program Files', 'Microsoft/Edge/Application/msedge.exe'),
].find(existsSync);
if (!executablePath) throw new Error('No installed Chrome or Edge found; no browser download is attempted.');
// Allow the real node_modules path so fonts load when it is a junction (worktrees), as start-earth does.
const server = await createServer({ root, logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false,
  fs: { allow: [root, realpathSync(join(root, 'node_modules'))] } } });
let browser;
const results = [], pageErrors = [], requestFailures = [], failedResponses = [];
try {
  await server.listen();
  const address = server.httpServer.address();
  const base = `http://127.0.0.1:${address.port}/.integration/start-refinement/fixture.html`;
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', message => {if (message.type() === 'error') pageErrors.push('console: ' + message.text());});
  page.on('requestfailed', request => requestFailures.push({url: request.url(), error: request.failure()?.errorText}));
  page.on('response', response => {if (response.status() >= 400) failedResponses.push({url: response.url(), status: response.status()});});
  await page.addInitScript(() => {
    const q = new URLSearchParams(location.search);
    localStorage.setItem('panoon.palette.v1', q.get('palette') ?? 'everforest');
    localStorage.setItem('panoon.theme.v2', q.get('theme') ?? 'dark');
    localStorage.setItem('panoon.contrast.v1', q.get('contrast') ?? 'medium');
    localStorage.setItem('panoon.catppuccin.flavor.v1', q.get('flavor') ?? 'mocha');
  });
  const check = (value, message) => { if (!value) throw new Error(message); };
  const settleMotion = () => page.evaluate(async () => {
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    await Promise.all(document.getAnimations().filter(a => Number.isFinite(Number(a.effect?.getComputedTiming().endTime))).map(a => a.finished.catch(() => undefined)));
  });
  const expandRecent = async () => {
    const toggle = page.locator('.start-recent-toggle');
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    await page.waitForFunction(() => document.querySelector('.start-recent-toggle')?.getAttribute('aria-expanded') === 'true');
    await settleMotion();
  };
  const screenshot = async (name, file = '01.png') => {const folder = join(output, 'screenshots', name); await mkdir(folder, {recursive: true}); await page.screenshot({path: join(folder, file), fullPage: true, animations: 'allow'});};
  const run = async (name, fn) => {if (testFilter && !new RegExp(testFilter).test(name)) return; try {await fn(); results.push({name, pass: true});} catch (error) {results.push({name, pass: false, error: error.message}); await screenshot('failed-' + name.replace(/[^\w-]/g, '-')).catch(() => {});}};
  const load = async (params = {}, width = 900, zoom = 1, height = width === 390 ? 844 : width === 620 ? 380 : 600) => {
    await page.setViewportSize({width, height});
    await page.goto(base + '?' + new URLSearchParams(params), {waitUntil: 'domcontentloaded'});
    await page.waitForFunction(() => window.fixture?.ready);
    await page.evaluate(async zoom => {
      document.documentElement.style.zoom = String(zoom); await document.fonts.ready;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      // Measure settled layout rather than the existing 200ms entrance's
      // transient translateY; leave infinite spinners and later interactions live.
      await Promise.all(document.getAnimations().filter(a => Number.isFinite(Number(a.effect?.getComputedTiming().endTime))).map(a => a.finished.catch(() => undefined)));
    }, zoom);
  };
  const geometry = async () => page.evaluate(() => {
    const bad = [];
    if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 || document.body.scrollWidth > innerWidth + 1) bad.push('root horizontal overflow');
    for (const button of document.querySelectorAll('.start-entry button, .start-error-actions button')) {
      const b = button.getBoundingClientRect(), owner = button.closest('.start-entry, #start-project-error').getBoundingClientRect();
      if (b.left < owner.left - 1 || b.right > owner.right + 1 || b.width < 1) bad.push('entry or recovery button outside its container');
    }
    for (const row of document.querySelectorAll('.start-recent-item')) {
      const r = row.getBoundingClientRect(), actions = row.querySelector('[data-slot="item-actions"]');
      if (!actions) {bad.push('missing item actions'); continue;}
      const a = actions.getBoundingClientRect();
      if (a.left < r.left - 1 || a.right > r.right + 1 || a.top < r.top - 1 || a.bottom > r.bottom + 1) bad.push('item actions outside row');
      if (a.width < 1 || a.right > innerWidth + 1) bad.push('item actions outside viewport');
      const content = row.querySelector('[data-slot="item-content"]'), c = content.getBoundingClientRect();
      if (content.clientWidth < 64) bad.push('project identification column collapsed');
      if (Math.min(c.right, a.right) - Math.max(c.left, a.left) > 1 && Math.min(c.bottom, a.bottom) - Math.max(c.top, a.top) > 1) bad.push('project content overlaps actions');
    }
    return bad;
  });
  // Cold Vite transforms can exceed the normal navigation timeout on this host.
  // Prove the real fixture rendered once before starting the full matrix, so a
  // broken module graph cannot generate repeated empty-page timeouts.
  page.setDefaultNavigationTimeout(120000);
  await load({language: 'zh', count: '1', palette: 'calcite', theme: 'light'});
  await screenshot('startup-render-smoke');
  // Subsequent fixtures can introduce previously unrequested dependency chunks.
  // Keep the same host-specific loading allowance; interaction waits stay 30s.
  page.setDefaultNavigationTimeout(120000);
  for (const language of ['zh', 'en', 'es', 'ja']) for (const count of [0, 1, 6]) await run(`simplified-default-and-keyboard-history-${language}-${count}`, async () => {
    await load({language, count: String(count), palette: 'calcite', theme: 'light'});
    const toggle = page.locator('.start-recent-toggle');
    check(await toggle.getAttribute('aria-expanded') === 'false', 'recent projects did not start collapsed');
    check(await page.locator('.start-entry-description, .start-project-help').count() === 0, 'removed introductory or help copy remains');
    check(await page.locator('.start-entry h1#start-project-title').count() === 1, 'brand no longer names the entry section');
    // Since 30a9cf53 the .pano entry is the third button of the single action row.
    const entryActions = page.locator('.start-actions button');
    check(await entryActions.count() === 3, 'action row should contain New, Open and Open .pano');
    check(await page.locator('.start-entry button').count() === 3, 'entry exposes buttons outside the action row');
    check(await entryActions.first().getAttribute('data-variant') === 'default', 'New project is not the primary action');
    check((await entryActions.nth(2).innerText()).includes('.pano'), '.pano entry is not the last action');
    check(await page.getByRole('listitem').count() === 0, 'collapsed history exposes a project row to accessibility navigation');
    await toggle.focus(); await page.keyboard.press('Tab');
    check(await page.evaluate(() => !document.activeElement?.closest('.start-recent-item')), 'hidden project action remains a keyboard tab stop');
    const entryCenter = () => page.locator('.start-entry').evaluate(el => {const r = el.getBoundingClientRect(); return (r.top + r.bottom) / 2;});
    const before = await entryCenter();
    await toggle.focus(); await page.keyboard.press('Enter'); await settleMotion();
    check(await toggle.getAttribute('aria-expanded') === 'true', 'Enter did not expand recent projects');
    check(await toggle.evaluate(el => el === document.activeElement), 'expanding did not retain focus on the history trigger');
    check(await page.getByRole('listitem').count() === count, 'expanded history does not expose the expected projects');
    const expanded = await entryCenter();
    await page.keyboard.press('Space'); await settleMotion();
    check(await toggle.getAttribute('aria-expanded') === 'false', 'Space did not collapse recent projects');
    check(await toggle.evaluate(el => el === document.activeElement), 'collapsing did not retain trigger focus');
    check(Math.abs(expanded - before) <= 1 && Math.abs(await entryCenter() - before) <= 1, 'history expansion moves the centered entry');
    await page.keyboard.press('Enter'); await settleMotion();
    await page.reload(); await page.waitForFunction(() => window.fixture?.ready); await settleMotion();
    check(await toggle.getAttribute('aria-expanded') === 'false', 'reload restored history expanded instead of the collapsed default');
    if (language === 'zh') await screenshot('simplified-collapsed-' + count);
  });
  for (const language of ['zh', 'en', 'es', 'ja']) for (const count of [0, 1, 6]) for (const width of [390, 620, 900]) for (const zoom of [1, 2]) {
    await run(`layout-${language}-${count}-${width}-${zoom}`, async () => {
      await load({language, count: String(count)}, width, zoom);
      check(await page.locator('.start-recent-toggle').getAttribute('aria-expanded') === 'false', 'history is initially expanded');
      check((await geometry()).length === 0, JSON.stringify(await geometry()));
      await expandRecent();
      check(await page.locator('.start-recent-item').count() === count, 'recent item count mismatch');
      check((await geometry()).length === 0, JSON.stringify(await geometry()));
      check(await page.locator('.start-brand-version').evaluate(el => getComputedStyle(el).fontSize) === '12px', 'version must compute to 12px');
      if (count === 6 && width === 390 && zoom === 2) await screenshot(`layout-${language}-390-zoom2`);
      if (count === 6 && width === 390 && zoom === 2) {
        await page.locator('.start-recent-item').last().scrollIntoViewIfNeeded();
        await screenshot(`recent-${language}-390-zoom2`);
      }
    });
  }
  // Since 30a9cf53 the entry and history are start-aligned on one shared edge
  // (the hero is align-items: flex-start), not horizontally centered.
  for (const language of ['zh', 'en', 'es', 'ja']) await run('start-aligned-entry-and-history-' + language, async () => {
    await load({language, count: '1', palette: 'calcite', theme: 'light'});
    await expandRecent();
    const alignment = await page.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const buttons = [...document.querySelectorAll('.start-actions button')].map(button => button.getBoundingClientRect());
      return {
        entryLeft: rect('.start-entry').left, brandLeft: rect('.start-brand').left, actionsLeft: Math.min(...buttons.map(b => b.left)),
        recentLeft: rect('.start-recent').left, recentToggleLeft: rect('.start-recent-toggle').left, recentListLeft: rect('.start-recent-list').left,
        entryTextAlignment: getComputedStyle(document.querySelector('.start-entry')).textAlign,
        recentTitleAlignment: getComputedStyle(document.querySelector('.start-recent-item [data-slot="item-title"]')).textAlign,
      };
    });
    for (const key of ['brandLeft', 'actionsLeft', 'recentLeft']) check(Math.abs(alignment[key] - alignment.entryLeft) <= 2, key + ' is not on the entry start edge: ' + JSON.stringify(alignment));
    for (const key of ['recentToggleLeft', 'recentListLeft']) check(Math.abs(alignment[key] - alignment.recentLeft) <= 1, key + ' does not align to the history start edge: ' + JSON.stringify(alignment));
    check(['left', 'start'].includes(alignment.entryTextAlignment), 'entry text is no longer start-aligned');
    check(['left', 'start'].includes(alignment.recentTitleAlignment), 'history title is no longer start-aligned');
    results.push({name: 'entry-alignment-observation-' + language, alignment});
    await screenshot('start-aligned-entry-' + language);
  });
  // Since 30a9cf53 the hero is a top-anchored column: the entry starts at the
  // clamp(64px, 20vh, 144px) top inset and history follows at the 40px gap.
  const heroTopInset = height => Math.min(Math.max(64, height * 0.2), 144);
  await run('top-anchored-entry-with-history-capacity', async () => {
    const observations = [];
    for (const count of [0, 1, 6]) {
      await load({language: 'zh', count: String(count), palette: 'calcite', theme: 'light'});
      const collapsedCenter = await page.locator('.start-entry').evaluate(el => {const r = el.getBoundingClientRect(); return (r.top + r.bottom) / 2;});
      await expandRecent();
      const layout = await page.evaluate(() => {
        const entry = document.querySelector('.start-entry').getBoundingClientRect();
        const recent = document.querySelector('.start-recent').getBoundingClientRect();
        const viewport = document.querySelector('.start-recent-scroll [data-slot="scroll-area-viewport"]');
        const scroll = viewport.getBoundingClientRect();
        return {windowHeight: innerHeight, entry: {top: entry.top, bottom: entry.bottom, center: (entry.top + entry.bottom) / 2},
          recent: {top: recent.top, bottom: recent.bottom, height: recent.height},
          viewport: {top: scroll.top, bottom: scroll.bottom, height: scroll.height, client: viewport.clientHeight, content: viewport.scrollHeight},
          outerScroll: document.querySelector('.start-screen').scrollTop};
      });
      check(Math.abs(layout.entry.top - heroTopInset(layout.windowHeight)) <= 1, 'entry is not at the hero top inset: ' + JSON.stringify(layout));
      check(Math.abs(layout.entry.center - collapsedCenter) <= 1, 'expanding history moves the entry center');
      check(Math.abs(layout.recent.top - layout.entry.bottom - 40) <= 1, 'history does not follow the entry at the 40px gap: ' + JSON.stringify(layout));
      check(layout.recent.bottom <= layout.windowHeight, 'history extends past the window: ' + JSON.stringify(layout));
      const expectedViewportHeight = count >= 2 ? 216 : 108;
      check(Math.abs(layout.viewport.height - expectedViewportHeight) <= 1,
        `history viewport is not the expected ${expectedViewportHeight}px capacity: ${JSON.stringify(layout)}`);
      check(layout.outerScroll === 0, 'normal startup layout scrolls the outer page');
      observations.push({count, collapsedCenter, ...layout});
      await screenshot('top-anchored-history-' + count);
    }
    check(Math.max(...observations.map(v => v.entry.center)) - Math.min(...observations.map(v => v.entry.center)) <= 1, 'history count moves the entry center: ' + JSON.stringify(observations));
    results.push({name: 'top-anchored-history-observation', layouts: observations});
  });
  await run('two-project-history-keeps-both-rows-visible', async () => {
    await load({language: 'en', count: '2', palette: 'calcite', theme: 'light'});
    await expandRecent();
    const rows = await page.evaluate(() => {
      const viewport = document.querySelector('.start-recent-scroll [data-slot="scroll-area-viewport"]')?.getBoundingClientRect();
      return [...document.querySelectorAll('.start-recent-item')].map(row => {
        const box = row.getBoundingClientRect();
        const path = row.querySelector('.start-recent-path')?.getBoundingClientRect();
        const actions = row.querySelector('[data-slot="item-actions"]')?.getBoundingClientRect();
        return { top: box.top, bottom: box.bottom, pathBottom: path?.bottom, actionsBottom: actions?.bottom,
          viewportTop: viewport?.top, viewportBottom: viewport?.bottom };
      });
    });
    check(rows.length === 2, 'two-project fixture did not render both rows');
    check(rows.every(row => row.top >= row.viewportTop - 1 && row.bottom <= row.viewportBottom + 1
      && row.pathBottom <= row.viewportBottom + 1 && row.actionsBottom <= row.viewportBottom + 1),
      'two-project history clips a row: ' + JSON.stringify(rows));
    check(await page.locator('.start-recent-scroll [data-slot="scroll-area-viewport"]').evaluate(el => el.scrollHeight <= el.clientHeight + 1),
      'two-project history unexpectedly overflows its viewport');
    await screenshot('two-project-history-visible');
  });
  await run('three-project-history-keeps-two-row-viewport', async () => {
    await load({language: 'en', count: '3', palette: 'calcite', theme: 'light'});
    await expandRecent();
    const viewport = page.locator('.start-recent-scroll [data-slot="scroll-area-viewport"]');
    const layout = await viewport.evaluate(el => ({height: el.clientHeight, content: el.scrollHeight}));
    check(Math.abs(layout.height - 216) <= 1, 'three-project history did not keep the two-row viewport height: ' + JSON.stringify(layout));
    check(await page.locator('.start-recent-item').count() === 3, 'three-project fixture did not render all rows');
    await screenshot('three-project-history-two-row-viewport');
  });
  await run('four-project-history-keeps-two-row-viewport', async () => {
    await load({language: 'en', count: '4', palette: 'calcite', theme: 'light'});
    await expandRecent();
    const viewport = page.locator('.start-recent-scroll [data-slot="scroll-area-viewport"]');
    const layout = await viewport.evaluate(el => ({height: el.clientHeight, content: el.scrollHeight}));
    check(Math.abs(layout.height - 216) <= 1, 'four-project history did not keep the two-row viewport height: ' + JSON.stringify(layout));
    check(layout.content > layout.height, 'four-project history should scroll within the two-row viewport: ' + JSON.stringify(layout));
    check(await page.locator('.start-recent-item').count() === 4, 'four-project fixture did not render all rows');
    await screenshot('four-project-history-two-row-viewport');
  });
  await run('history-wheel-and-keyboard-scroll-preserve-entry', async () => {
    await load({language: 'en', count: '6', palette: 'calcite', theme: 'light'});
    await expandRecent();
    const viewport = page.locator('.start-recent-scroll [data-slot="scroll-area-viewport"]');
    const entryPosition = () => page.locator('.start-entry').evaluate(el => {const r = el.getBoundingClientRect(); return {top: r.top, bottom: r.bottom};});
    const before = await entryPosition();
    check(await viewport.evaluate(el => el.scrollHeight > el.clientHeight), 'six projects do not overflow the capped history viewport');
    const box = await viewport.boundingBox();
    await page.mouse.move(box.x + 20, box.y + box.height / 2);
    await page.mouse.wheel(0, 400);
    await page.waitForFunction(() => document.querySelector('.start-recent-scroll [data-slot="scroll-area-viewport"]').scrollTop > 0, null, {timeout: 5000});
    const wheel = await viewport.evaluate(el => ({top: el.scrollTop, client: el.clientHeight, content: el.scrollHeight}));
    const afterWheel = await entryPosition();
    check(Math.abs(afterWheel.top - before.top) <= 1 && Math.abs(afterWheel.bottom - before.bottom) <= 1, 'history wheel moves the entry group');
    check(await page.locator('.start-screen').evaluate(el => el.scrollTop === 0), 'history wheel scrolls the outer startup page');
    await screenshot('history-wheel-bottom');

    // Reset only the scroll setup, then use actual Tab input to reach the last
    // Open action. Native focus scrolling must expose it inside the ScrollArea.
    await viewport.evaluate(el => {el.scrollTop = 0;});
    await page.locator('.start-actions button').first().focus();
    const lastOpen = page.locator('.start-recent-item').last().getByRole('button', {name: /^Open /});
    for (let steps = 0; steps < 32 && !await lastOpen.evaluate(el => el === document.activeElement); steps++) await page.keyboard.press('Tab');
    check(await lastOpen.evaluate(el => el === document.activeElement), 'keyboard did not reach the last project Open action');
    const focusScroll = await lastOpen.evaluate(el => {
      const viewport = el.closest('[data-slot="scroll-area-viewport"]'), v = viewport.getBoundingClientRect(), b = el.getBoundingClientRect();
      return {scrollTop: viewport.scrollTop, actionTop: b.top, actionBottom: b.bottom, viewportTop: v.top, viewportBottom: v.bottom};
    });
    check(focusScroll.scrollTop > 0 && focusScroll.actionTop >= focusScroll.viewportTop - 1 && focusScroll.actionBottom <= focusScroll.viewportBottom + 1, 'keyboard focus did not reveal the last Open action: ' + JSON.stringify(focusScroll));
    const afterFocus = await entryPosition();
    check(Math.abs(afterFocus.top - before.top) <= 1 && Math.abs(afterFocus.bottom - before.bottom) <= 1, 'history keyboard focus moves the entry group');
    check(await page.locator('.start-screen').evaluate(el => el.scrollTop === 0), 'history keyboard focus scrolls the outer startup page');
    const fullPath = await page.evaluate(() => window.fixture.projects.at(-1).path);
    await page.waitForFunction(path => [...document.querySelectorAll('[role="tooltip"]')].some(element =>
      element.textContent?.includes(path) && element.checkVisibility({checkVisibilityCSS: true})
      && element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0), fullPath);
    await screenshot('history-last-open-keyboard-tooltip');
    await page.keyboard.press('Escape');
    results.push({name: 'history-scroll-observation', before, wheel, afterWheel, focusScroll, afterFocus});
  });
  for (const language of ['zh', 'en', 'es', 'ja']) for (const height of [560, 600]) await run(`minimum-desktop-layout-${language}-700-${height}`, async () => {
    await load({language, count: '6', palette: 'calcite', theme: 'light'}, 700, 1, height);
    await expandRecent();
    check((await geometry()).length === 0, JSON.stringify(await geometry()));
    const layout = await page.evaluate(() => {
      const entry = document.querySelector('.start-entry').getBoundingClientRect(), recent = document.querySelector('.start-recent').getBoundingClientRect();
      return {entryTop: entry.top, entryBottom: entry.bottom, entryCenter: (entry.top + entry.bottom) / 2,
        recentTop: recent.top, recentBottom: recent.bottom, mainDisplay: getComputedStyle(document.querySelector('.start-hero')).display};
    });
    check(layout.entryBottom <= layout.recentTop, 'entry and history overlap at the minimum desktop size: ' + JSON.stringify(layout));
    check(layout.mainDisplay === 'flex' && Math.abs(layout.entryTop - heroTopInset(height)) <= 1, 'minimum desktop lost the top-anchored column flow: ' + JSON.stringify(layout));
    const lastOpen = page.locator('.start-recent-item').last().getByRole('button', {name: /^(Open|打开|Abrir) | を開く$/});
    await lastOpen.scrollIntoViewIfNeeded();
    await lastOpen.focus();
    const visible = await lastOpen.evaluate(el => {
      const action = el.getBoundingClientRect(), viewport = el.closest('[data-slot="scroll-area-viewport"]').getBoundingClientRect();
      return action.top >= viewport.top - 1 && action.bottom <= viewport.bottom + 1 && action.top >= -1 && action.bottom <= innerHeight + 1;
    });
    check(visible, 'last project action is unreachable in the minimum desktop flow');
    results.push({name: `minimum-desktop-observation-${language}-${height}`, layout});
    await screenshot(`minimum-desktop-${language}-700-${height}`);
  });
  await run('keyboard-tooltip-and-remove-focus', async () => {
    await load({language: 'en', count: '6'}, 620);
    await expandRecent();
    const fullPath = await page.evaluate(() => window.fixture.projects.at(-1).path);
    const pathLabel = page.locator('.start-recent-item').last().getByRole('button', {name: /^Open /});
    await pathLabel.focus();
    check(await pathLabel.evaluate(el => el === document.activeElement || el.contains(document.activeElement)), 'path is not keyboard focusable');
    await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab');
    await page.getByRole('tooltip').filter({hasText: fullPath}).first().waitFor({state: 'visible'});
    await screenshot('keyboard-path-tooltip'); await page.keyboard.press('Escape');
    const nextName = await page.evaluate(() => window.fixture.projects[1].name);
    // Since 4e2b7cbf removal is an inline DeleteButton that asks for confirmation.
    await page.getByRole('button', {name: /^Remove /}).first().click();
    await page.locator('.start-recent-item').first().getByRole('button', {name: 'Remove from list', exact: true}).click();
    await page.waitForFunction(() => document.querySelectorAll('.start-recent-item').length === 5);
    check(await page.evaluate(name => document.activeElement?.closest('.start-recent-item')?.textContent.includes(name), nextName), 'remove did not focus the next item');
  });
  await run('error-focus-retry-dismiss', async () => {
    await load({language: 'en', failure: 'missing'});
    await page.waitForFunction(() => document.activeElement?.id === 'start-project-error');
    await screenshot('error-focus');
    await page.getByRole('button', {name: 'Retry opening', exact: true}).click();
    check(await page.evaluate(() => window.fixture.calls.retry === 1), 'retry callback missing');
    check(await page.locator('#start-project-error').count() === 0, 'retry did not clear fixture error');
    await load({language: 'en', failure: 'permission'});
    await page.getByRole('button', {name: 'Dismiss', exact: true}).click();
    check(await page.evaluate(() => window.fixture.calls.dismiss === 1), 'dismiss callback missing');
    check(await page.locator('#start-project-error').count() === 0, 'dismiss did not clear error');
  });
  await run('async-new-entry-lock', async () => {
    await load({language: 'en'});
    const actions = page.locator('.start-entry button');
    await actions.nth(0).click();
    for (let i = 0; i < 3; i++) check(await actions.nth(i).isDisabled(), `entry ${i} remains enabled while new is pending`);
    await actions.nth(0).evaluate(el => {el.click(); el.click();});
    check(await page.evaluate(() => window.fixture.calls.new === 1), 'new callback ran more than once');
    await page.evaluate(() => window.fixture.resolveNew());
    await page.waitForFunction(() => !document.querySelector('.start-entry button').disabled);
  });
  await run('busy-and-reduced-motion', async () => {
    await page.emulateMedia({reducedMotion: 'reduce'}); await load({language: 'en', busy: '1'});
    check(await page.getByText('Preparing UI fixture', {exact: true}).isVisible(), 'busy overlay label missing');
    for (const button of await page.locator('.start-entry button').all()) check(await button.isDisabled(), 'busy entry remains enabled');
    check(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), 'reduced-motion media missing');
    const motion = await page.evaluate(() => document.getAnimations().filter(a => a.playState === 'running' && Number(a.effect?.getTiming().duration) > 1).map(a => ({name: a.animationName, duration: a.effect?.getTiming().duration})));
    check(motion.every(a => a.duration <= 60), 'excessive reduced-motion animations: ' + JSON.stringify(motion));
    await screenshot('busy-reduced-motion'); await page.emulateMedia({reducedMotion: 'no-preference'});
  });
  await run('project-busy-transition', async () => {
    await load({language: 'en', count: '6', transition: '1'});
    await expandRecent();
    check(await page.evaluate(() => window.fixture.nativeAvailable), 'installed browser lacks View Transitions; supported path was not tested');
    await page.getByRole('button', {name: 'Open GIS project 1', exact: true}).click();
    await page.waitForFunction(() => window.fixture.callbackReadyAt > 0 && window.fixture.transitions[0]?.readyAt);
    const identity = await page.evaluate(() => {
      const f = window.fixture, t = f.transitions[0];
      return {selected: f.selected, old: t.old, current: t.new, early: f.callbackDidNotWaitForFinished,
        duration: getComputedStyle(document.documentElement, '::view-transition-group(start-project-name)').animationDuration,
        name: document.querySelector('.start-busy-project-name')?.textContent,
        path: document.querySelector('.start-busy-project-path')?.textContent};
    });
    for (const items of [identity.old, identity.current]) {
      check(items.length === 2 && new Set(items.map(i => i.name)).size === 2, 'shared name/path are not unique in both snapshots');
    }
    check(identity.name === identity.selected.name && identity.path === identity.selected.path, 'busy Card lost the selected project');
    check(identity.early, 'operation waited for the animation instead of its DOM update');
    check(identity.duration === '0.22s', 'shared-element duration is not 220ms');
    await screenshot('transition-01-arrival');
    await page.waitForTimeout(70); await screenshot('transition-02-continuity');
    await page.waitForFunction(() => window.fixture.transitions[0]?.finishedAt > 0);
    await screenshot('transition-03-settled');
    const record = await page.evaluate(() => window.fixture.transitions[0]);
    check(!record.readyError && !record.updateError && !record.finishError, JSON.stringify(record));
    check(await page.evaluate(() => !document.documentElement.hasAttribute('data-start-project-transition')), 'transition marker did not clear');
    results.push({name: 'transition-observation', record});
  });
  for (const fallback of ['reduce', 'unsupported']) await run('transition-fallback-' + fallback, async () => {
    await page.emulateMedia({reducedMotion: fallback === 'reduce' ? 'reduce' : 'no-preference'});
    await load({language: 'en', count: '6', transition: '1', ...(fallback === 'unsupported' ? {unsupported: '1'} : {})});
    await expandRecent();
    await page.getByRole('button', {name: 'Open GIS project 1', exact: true}).click();
    await page.waitForFunction(() => window.fixture.callbackReadyAt > 0);
    check(await page.evaluate(() => window.fixture.transitions.length === 0), 'fallback invoked View Transitions');
    check(await page.locator('.start-busy-project-name').innerText() === 'GIS project 1', 'fallback lost project identity');
    await page.emulateMedia({reducedMotion: 'no-preference'});
  });
  const themes = ['light', 'dark'].map(theme => ({palette: 'calcite', theme})).concat(['dark', 'light'].flatMap(theme => ['hard', 'medium', 'soft'].map(contrast => ({palette: 'everforest', theme, contrast})))).concat(['latte', 'frappe', 'macchiato', 'mocha'].map(flavor => ({palette: 'catppuccin', flavor, theme: flavor === 'latte' ? 'light' : 'dark'})));
  for (const theme of themes) await run('contrast-' + Object.values(theme).join('-'), async () => {
    await load({language: 'en', ...theme}); const ratios = {};
    const ratio = button => button.evaluate(el => {
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1; const ctx = canvas.getContext('2d', {willReadFrequently: true});
      const rgba = css => {ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data].map((v, i) => i === 3 ? v / 255 : v);};
      const over = (a, b) => a.slice(0, 3).map((v, i) => v * a[3] + b[i] * (1 - a[3])).concat(1);
      const ancestors = []; for (let n = el; n; n = n.parentElement) ancestors.unshift(n);
      let bg = [255, 255, 255, 1]; for (const n of ancestors) bg = over(rgba(getComputedStyle(n).backgroundColor), bg);
      const fg = over(rgba(getComputedStyle(el).color), bg);
      const lum = c => c.slice(0, 3).map(v => {v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;}).reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], 0);
      return (Math.max(lum(fg), lum(bg)) + .05) / (Math.min(lum(fg), lum(bg)) + .05);
    });
    for (const index of [0, 1, 2]) {
      const button = page.locator('.start-entry button').nth(index), states = {};
      await page.mouse.move(0, 0); await page.waitForTimeout(180); states.default = await ratio(button);
      await button.hover(); await page.waitForTimeout(180); states.hover = await ratio(button);
      await page.mouse.move(0, 0); await button.focus(); await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab');
      await page.waitForTimeout(180); states.focus = await ratio(button);
      for (const [state, value] of Object.entries(states)) check(value >= 4.5, `entry ${index} ${state} contrast ${value.toFixed(2)} < 4.5`);
      ratios[index] = states;
    }
    results.push({name: 'ratios-' + Object.values(theme).join('-'), ratios}); await screenshot('theme-' + Object.values(theme).join('-'));
  });
  if (pageErrors.length) results.push({name: 'browser-errors', pass: false, errors: pageErrors});
} catch (error) {
  results.push({name: 'fixture-setup-or-run', pass: false, error: error.message});
  throw error;
} finally {
  await browser?.close(); await server.close();
  await writeFile(join(output, reportFile), JSON.stringify({scope: 'UI props fixture; native IPC and backend behavior are not verified.', testFilter, results, pageErrors, requestFailures, failedResponses}, null, 2));
}
const failed = results.filter(r => r.pass === false);
console.log(JSON.stringify({passed: results.filter(r => r.pass === true).length, failed, report: join(output, reportFile)}, null, 2));
if (failed.length) process.exitCode = 1;
