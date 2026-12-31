// Real ActivityView, recent-task/runtime stores and official shadcn/Radix controls.
// Only desktop IPC and boundary callbacks are fixtures; no disk files are removed.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const artifacts = path.resolve(".integration/activity-refinement");
mkdirSync(artifacts, { recursive: true });
writeFileSync(".integration/activity-refinement.html", `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/.integration/activity-refinement.tsx"></script></body></html>`);
writeFileSync(".integration/activity-refinement.tsx", String.raw`
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AppThemeProvider } from '../src/components/AppThemeProvider';
import { ActivityView } from '../src/views/ActivityView';
import { useToastController } from '../src/controllers/toastController';
import { ToastContext } from '../src/controllers/toastContext';
import { AppToast } from '../src/components/feedback/AppToast';
import { createRecentTasksStore } from '../src/stores/recentTasksStore';
import { createDownloadRuntimeStore } from '../src/models/downloadSnapshot';
import { defaultActivityDatasetFilter } from '../src/stores/activityDataset';
import { defaultConfig } from '../src/lib/appStorage';
import { loadI18nResource, getI18nResource, syncDocumentLanguage } from '../src/i18n';
import '../src/styles.css';
const params = new URLSearchParams(location.search);
const language = params.get('locale') || 'en';
const count = Number(params.get('count') || '6');
const populated = params.has('populated');
localStorage.setItem('panoon.language.v1', JSON.stringify(language));
localStorage.setItem('panoon.palette.v1', 'calcite');
await loadI18nResource(language);
syncDocumentLanguage(language);
const labels = getI18nResource(language);
window.__activityLabels = labels;
window.__persistedTasks = [];
window.__boundaryCalls = [];
window.__ipcCalls = [];
const tasks = Array.from({ length: count }, (_, index) => ({
  schemaVersion: 2, id: 'run-' + (index + 1), kind: 'image', name: 'Research run ' + (index + 1),
  nameLocked: true, stateKey: 'completed', startedAtMillis: 1700000000000 - index * 1000,
  updatedAtMillis: 1700000010000 - index * 1000, progress: 100,
  outputPath: 'D:/Study/Research run ' + (index + 1), manifestPath: 'D:/Study/Research run ' + (index + 1) + '/manifest.json',
  statistics: { total: 20, success: 20, failed: 0, bytesWritten: 1000000 },
}));
if (params.has('partial')) {
  Object.assign(tasks[0], { name: '纽约街区 · 12 月', statistics: { total: 78, success: 74, failed: 4, bytesWritten: 56203674 } });
  Object.assign(tasks[1], { stateKey: 'running', progress: 38 });
}
const recentTasksStore = createRecentTasksStore(tasks, tasks => window.__persistedTasks.push(tasks.map(task => task.id)));
const runtimeStore = createDownloadRuntimeStore(populated ? {
  id: 'active-study', state: 'running', stage: 'downloading', stageProgress: [], total: 100, queued: 80,
  completed: 20, success: 20, exists: 0, failed: 0, noStreetview: 0, noMetadata: 0, imagesPerMinute: 12,
  bytesPerSecond: 102400, bytesWritten: 1048576, inFlightWorkers: 2, startedAtMillis: 1700000000000,
  outputDir: 'D:/Study/Current run', recentErrors: [],
} : null);
if (params.has('partial')) {
  runtimeStore.update({ ...runtimeStore.getSnapshot(), id: tasks[0].id, state: 'completed', total: 78, completed: 78, success: 74, failed: 4,
    bytesWritten: 56203674, bytesPerSecond: 0, imagesPerMinute: 0, manifestPath: tasks[0].manifestPath });
}
window.__activityRuntime = runtimeStore;
window.__activityStore = recentTasksStore;
const noop = () => {};
function Fixture() {
  const [operations, setOperations] = useState({ verificationBusy: false, verificationReport: null, diagnosticsBusy: false, diagnosticsExportPath: '' });
  const [dataset, setDataset] = useState({ manifestPath: populated && !params.has('partial') ? 'D:/Study/Dataset/manifest.json' : '', filter: defaultActivityDatasetFilter, page: 1, browser: null, busy: false, error: '' });
  const toast = useToastController({ language });
  return <AppThemeProvider><ToastContext.Provider value={toast}><main data-testid="activity-main" style={{ height: '100vh', overflow: 'auto', marginLeft: 208, padding: 24 }}>
    <ActivityView runtimeStore={runtimeStore} activeJobId={null} busy={false} runProfiles={{}} recentTasksStore={recentTasksStore}
      message="" defaultPanoramaViewerOpen={false} activityOperations={operations} onSetActivityOperations={setOperations}
      diagnosticsContext={{ serviceStatus: null, serviceError: '', serviceUrl: 'http://fixture.invalid', workerControllerUrl: '', activeView: 'activity', language, config: defaultConfig, currentViewTitle: labels.navigation.activity }}
      serviceBusy={false} serviceStateLabel={labels.common.ready} activityDataset={dataset} onSetActivityDataset={setDataset}
      runStatusLabels={labels.runStatus} areaActivityLabels={labels.areaActivity} navLabels={labels.navigation}
      panoramaViewerLabels={labels.panoramaViewer} depthPreviewLabels={labels.depthPreview} verificationLabels={labels.verification}
      diagnosticsLabels={labels.diagnostics} datasetLabels={labels.datasetBrowser} commonLabels={labels.common} preferencesLabels={labels.preferences}
      onRetryFailed={categories => window.__boundaryCalls.push(["retry", categories])} onCancelJob={noop} onOpenArea={noop} onOpenPanoramaPreview={noop} onPreloadPanoramaViewer={noop}
      onRefreshService={noop} onOpenDatasetPanorama={noop} onShowToast={(...args) => window.__boundaryCalls.push(['toast', ...args])}
      onShowError={error => window.__boundaryCalls.push(['error', String(error)])} onLocalizeError={async error => String(error)} />
  </main><AppToast toast={toast.toast} closeLabel={labels.common.close} onDismiss={toast.clearToast} onHold={toast.holdToast} /></ToastContext.Provider></AppThemeProvider>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
`);

const executablePath = process.env.PANOON_BROWSER_PATH || [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
if (!executablePath) throw new Error("No installed Chrome or Edge found.");
const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false,
  watch: { ignored: ["**/src-tauri/**", "**/.integration/**"] } } });
const pageErrors = [], consoleErrors = [], unexpectedRequests = [], results = [], metrics = [];
let browser, page, base;

async function labels() { return page.evaluate(() => window.__activityLabels); }
async function ids() { return page.evaluate(() => window.__activityStore.getRecentTasksSnapshot().map(task => task.id)); }
async function active(locator) { return locator.evaluate(element => document.activeElement === element); }
async function noDialogs() { await page.getByRole("alertdialog").waitFor({ state: "hidden" }); await page.getByRole("dialog").waitFor({ state: "hidden" }); }
async function openFixture(locale = "en", count = 6, populated = false) {
  await page.goto(`${base}?locale=${locale}&count=${count}${populated ? '&populated' : ''}`);
  await page.locator(".activity-recent-runs").waitFor();
  return labels();
}
async function settleFocus() { await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); }
async function removeFromList(name, l) {
  await page.getByRole("button", { name: `${l.runStatus.deleteRun}: ${name}`, exact: true }).click();
  return expectUndoToast(name);
}
async function expectUndoToast(name) {
  const toast = page.locator('.app-toast[data-kind="action"]');
  await toast.waitFor();
  assert.equal(await page.getByRole("alertdialog").count(), 0, "Removal asks no confirmation; it offers Undo instead");
  assert((await toast.innerText()).includes(name), "The Undo toast names the removed task");
  await settleFocus();
  return toast;
}

try {
  await server.listen();
  base = `http://127.0.0.1:${server.httpServer.address().port}/.integration/activity-refinement.html`;
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, reducedMotion: "reduce", colorScheme: "light" });
  context.setDefaultTimeout(12000);
  context.setDefaultNavigationTimeout(120000);
  page = await context.newPage();
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  await page.route("**/*", route => {
    if (new URL(route.request().url()).hostname === "127.0.0.1") return route.continue();
    unexpectedRequests.push(route.request().url());
    return route.abort();
  });
  await page.route("**/src/lib/invoke.ts*", route => route.fulfill({ contentType: "application/javascript", body: `
    export const isTauri = () => true;
    export const convertFileSrc = path => path;
    export async function invoke(command, args) {
      window.__ipcCalls.push({ command, args });
      if (command === 'get_logging_status') return { directory: 'D:/Diagnostics', runId: 'fixture-run', processInstanceId: 'fixture-process', queuedBytes: 0, queuedEvents: 0, lastPersistedSequence: 0, failure: null, usageBytes: 1048576, pendingReports: 0 };
      if (command === 'list_diagnostics_reports') return { total: 1, reports: [{ reportId: 'fixture-report', revision: 1, generatedAt: '2026-11-06T12:00:00Z', incidentId: null, completeForRequestedScope: true, hasReport: true }] };
      if (command === 'browse_dataset_manifest') return { manifestPath: args.request.manifestPath, outputDir: 'D:/Study', totalRows: 0, filteredRows: 0, page: 1, pageSize: 50, pageCount: 1, counts: { success: 0, existing: 0, failed: 0, noMetadata: 0, noStreetview: 0, missingFiles: 0, depthSaved: 0, depthMissing: 0, depthError: 0, depthDisabled: 0 }, rows: [] };
      if (command === 'get_diagnostics_report') return { details: { reportId: 'fixture-report' }, path: 'D:/Diagnostics/fixture-report.json' };
      if (command === 'open_diagnostics_folder') return null;
      throw new Error('Unexpected Activity fixture IPC: ' + command);
    }` }));

  let l = await openFixture();
  const originalIds = await ids();
  // Activity reads saved agent sessions once on mount; only calls made by the removal itself count.
  const ipcBeforeRemoval = await page.evaluate(() => window.__ipcCalls.length);
  let toast = await removeFromList("Research run 1", l);
  assert.deepEqual(await ids(), originalIds.slice(1));
  assert.deepEqual(await page.evaluate(() => window.__persistedTasks), [originalIds.slice(1)]);
  assert(await active(page.getByRole("button", { name: `${l.runStatus.viewDetails}: Research run 2`, exact: true })));
  assert.deepEqual(await page.evaluate(start => window.__ipcCalls.slice(start), ipcBeforeRemoval), [], "Removing a record sends no file or business IPC");
  results.push("Remove drops only the requested record through the real store at once; no filesystem IPC runs and focus moves to the next record.");

  await toast.getByRole("button", { name: l.common.undo, exact: true }).click();
  await page.locator('.app-toast[data-kind="status"][data-tone="success"]').waitFor();
  assert.deepEqual(await ids(), originalIds, "Undo puts the record back in its original position");
  assert.deepEqual(await page.evaluate(() => window.__persistedTasks).then(calls => calls.at(-1)), originalIds);
  results.push("Undo restores the record in place and the toast confirms it.");

  await page.getByRole("button", { name: `${l.runStatus.viewDetails}: Research run 2`, exact: true }).click();
  await page.getByRole("dialog").waitFor();
  await page.locator(".recent-run-dialog-delete").click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  toast = await expectUndoToast("Research run 2");
  await noDialogs();
  assert.deepEqual(await ids(), originalIds.filter(id => id !== "run-2"));
  assert(await active(page.getByRole("button", { name: `${l.runStatus.viewDetails}: Research run 3`, exact: true })));
  results.push("Removing from details closes the dialog, removes only that record, offers Undo and returns focus to history.");

  l = await openFixture();
  await page.getByRole("button", { name: l.common.next, exact: true }).click();
  await page.getByRole("button", { name: `${l.runStatus.viewDetails}: Research run 6`, exact: true }).waitFor();
  await removeFromList("Research run 6", l);
  assert.deepEqual(await ids(), originalIds.slice(0, 5));
  assert(await active(page.getByRole("button", { name: `${l.runStatus.viewDetails}: Research run 5`, exact: true })));
  assert.equal(await page.locator(".recent-run").count(), 5);
  assert.equal(await page.locator(".recent-run-pagination").count(), 0, "A single page needs no pager");
  l = await openFixture("en", 1);
  await removeFromList("Research run 1", l);
  assert.deepEqual(await ids(), []);
  assert(await active(page.locator(".activity-recent-runs [tabindex='-1']")));
  await page.getByText(l.runStatus.noRecentRuns, { exact: true }).waitFor();
  results.push("Removing the only item on the last page clamps pagination and focuses the preceding record; removing the final record focuses the history heading and shows the empty state.");

  await page.goto(base + "?locale=zh&populated&partial");
  const task = page.locator('.task-card[data-kind="image"]');
  await task.waitFor();
  l = await labels();
  assert((await task.innerText()).includes(l.runStatus.completedWithFailures));
  assert.equal(await task.locator(".task-card-title").innerText(), "纽约街区 · 12 月");
  assert.equal(await task.locator(".status-rate, .progress-row, .retry-filter").count(), 0);
  assert.equal(await task.getByRole("button", { name: l.runStatus.retryFailed }).count(), 0);
  assert.equal(await task.getByRole("button", { name: l.runStatus.stop, exact: true }).count(), 0);
  assert.equal(await page.locator(".recent-run-progress").count(), 1);
  assert.equal(await page.locator(".recent-run .activity-job-state").first().innerText(), l.runStatus.completedWithFailures);
  const metricTops = await task.locator(".metric").evaluateAll(items => items.map(node => node.getBoundingClientRect().top));
  assert.equal(metricTops.length, 4);
  assert(Math.max(...metricTops) - Math.min(...metricTops) < 2, "The summary counts share one baseline at desktop width");
  await page.screenshot({ path: path.join(artifacts, "partial.png") });
  await task.getByRole("button", { name: l.runStatus.moreDetails }).click();
  await page.getByText('D:/Study/Research run 1/manifest.json', {exact:true}).waitFor();
  await page.keyboard.press("Escape");
  await page.evaluate(() => {
    const store = window.__activityRuntime;
    store.update({ ...store.getSnapshot(), failedRetryPath: 'D:/Study/retry.json' });
  });
  await task.getByRole("button", { name: l.runStatus.retryFailed }).click();
  await page.locator(".retry-filter-row button").first().click();
  await page.locator(".retry-filter").getByRole("button", {name:l.runStatus.retryFailed}).click();
  await page.locator(".retry-filter").waitFor({state:"detached"});
  assert.deepEqual(await page.evaluate(() => window.__boundaryCalls.at(-1)), ["retry", ["metadata_error"]]);
  results.push("Partial completion, details and retry filters reflect the available task files.");

  for (const locale of ["en", "zh", "ja", "es"]) {
    for (const width of [1280, 980]) {
      await page.setViewportSize({ width, height: width === 1280 ? 820 : 680 });
      l = await openFixture(locale, 6, true);
      await page.locator('.dataset-browser').waitFor();
      const tabs = page.getByRole("tablist").first().getByRole("tab");
      assert.equal(await tabs.count(), 3);
      assert.equal(await tabs.nth(0).getAttribute("aria-selected"), "true");
      assert.equal(await page.locator(".diagnostics-panel, .output-verification").count(), 0);
      assert.equal(await page.locator(".runtime-diagnostics-panel").count(), 0);
      const trigger = page.locator(".diagnostics-details-trigger");
      const order = await page.evaluate(() => {
        const before = (a, b) => {
          const left = document.querySelector(a);
          const right = document.querySelector(b);
          return !!left && !!right && !!(left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING);
        };
        return [before('.task-card', '.dataset-browser'), before('.dataset-browser', '.activity-recent-runs')];
      });
      assert(order.every(Boolean), "Tasks, dataset and local history stay in reading order");
      await tabs.nth(0).focus();
      await page.keyboard.press("ArrowRight");
      await page.locator(".output-verification").waitFor();
      assert.equal(await page.locator(".activity-main").isVisible(), false);
      assert.equal(await page.locator(".diagnostics-panel").count(), 0);
      await page.keyboard.press("ArrowRight");
      await page.locator(".runtime-diagnostics-panel").waitFor();
      assert.equal(await page.locator(".output-verification").count(), 0);
      assert.equal(await page.locator(".activity-main").isVisible(), false);
      assert((await page.locator(".diagnostics-summary").innerText()).includes(l.common.ready));
      await page.getByText("fixture-run", { exact: true }).waitFor();
      // Since 0.6.0 the report list sits behind its own "Reports" disclosure.
      await page.locator(".runtime-diagnostics-panel").getByRole("button", { name: l.runtimeDiagnostics.history, exact: true }).click();
      await page.getByText(l.runtimeDiagnostics.history + " (1)", { exact: true }).waitFor();
      assert.equal(await trigger.getAttribute("aria-expanded"), "true");
      assert.equal(await page.getByRole("button", { name: l.runtimeDiagnostics.folder, exact: true }).count(), 1);
      assert.equal(await page.getByRole("button", { name: l.diagnostics.copySummary, exact: true }).count(), 1);
      assert.equal(await page.getByRole("button", { name: l.diagnostics.exportBundle, exact: true }).count(), 1);
      const value = await page.evaluate(() => ({
        viewport: { width: innerWidth, height: innerHeight },
        rootOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        mainOverflow: document.querySelector('[data-testid="activity-main"]').scrollWidth - document.querySelector('[data-testid="activity-main"]').clientWidth,
        badgeFonts: [...document.querySelectorAll('.activity-workbench [data-slot="badge"]')].map(element => ({ text: element.textContent, fontSize: parseFloat(getComputedStyle(element).fontSize) })),
        escapedControls: [...document.querySelectorAll('.activity-workbench button')].filter(element => element.getClientRects().length).map(element => ({ text: element.textContent, left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right })).filter(bounds => bounds.left < 0 || bounds.right > innerWidth + 1),
      }));
      assert(value.badgeFonts.length > 0 && value.badgeFonts.every(badge => badge.fontSize >= 12), JSON.stringify(value.badgeFonts));
      assert(value.rootOverflow <= 1 && value.mainOverflow <= 1, JSON.stringify(value));
      assert.deepEqual(value.escapedControls, []);
      metrics.push({ locale, ...value });
      await page.screenshot({ path: path.join(artifacts, `${locale}-${width}-expanded.png`), fullPage: true });
      await trigger.focus();
      await page.keyboard.press("Space");
      await page.locator(".runtime-diagnostics-panel").waitFor({ state: "detached" });
      assert(await active(trigger));
      await tabs.nth(0).click();
      await page.locator(".dataset-browser").waitFor();
      assert.equal(await page.locator(".diagnostics-panel, .runtime-diagnostics-panel").count(), 0);
      assert.equal(await tabs.nth(0).getAttribute("aria-selected"), "true");
      assert.equal(await page.locator(".activity-download-errors:empty").isVisible(), false);
      await settleFocus();
      await page.locator('[data-testid="activity-main"]').evaluate(element => { element.scrollTop = 0; });
      await page.screenshot({ path: path.join(artifacts, `${locale}-${width}-tasks.png`), fullPage: true });
      const undoToast = await removeFromList("Research run 1", l);
      assert(!/undefined|null/.test(await undoToast.innerText()), "The Undo toast is fully localized");
      await page.screenshot({ path: path.join(artifacts, `${locale}-${width}-undo-toast.png`) });
      await undoToast.getByRole("button", { name: l.common.undo, exact: true }).click();
      await page.locator('.app-toast[data-kind="status"]').waitFor();
      await noDialogs();
    }
  }
  results.push("All four locales at both widths isolate tasks, verification, and diagnostics. Keyboard tab switching preserves the task panel, and only opening diagnostics mounts logs and reports.");
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(unexpectedRequests, []);
} catch (error) {
  if (page) await page.screenshot({ path: path.join(artifacts, "failure.png"), fullPage: true }).catch(() => {});
  throw error;
} finally {
  writeFileSync(path.join(artifacts, "report.json"), JSON.stringify({ results, metrics, pageErrors, consoleErrors, unexpectedRequests,
    limits: ["Headless Chromium mounts the real ActivityView and stores in a stateful fixture; AppChrome and the native Tauri window are not mounted.", "IPC status/report/dataset responses are fixtures. Native log collection, disk file preservation and actual diagnostics exports need desktop acceptance.", "The fixture reserves 208px for the sidebar and checks 1280×820 and 980×680; OS scaling and screen-reader output are not exercised."] }, null, 2));
  await browser?.close();
  await server.close();
}
console.log(JSON.stringify({ results, metrics: metrics.length, pageErrors, consoleErrors, artifacts }));
