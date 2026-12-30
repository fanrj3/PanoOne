// Real SessionAreaRegion, SessionCoordinateEditor, SessionMap and shadcn controls.
// Only planning IPC, map tile images and action callbacks are fixtures; no collection starts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const artifacts = path.resolve(".integration/area-refinement");
mkdirSync(artifacts, { recursive: true });
writeFileSync(".integration/area-refinement.html", `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/.integration/area-refinement.tsx"></script></body></html>`);
writeFileSync(".integration/area-refinement.tsx", String.raw`
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AppThemeProvider } from '../src/components/AppThemeProvider';
import { SessionAreaRegion } from '../src/views/SessionAreaRegion';
import { defaultConfig } from '../src/lib/appStorage';
import { readSourcePlugins } from '../src/lib/sourcePlugins';
import { parseRegionGeometry, regionBounds } from '../src/lib/regionGeometry';
import { DEFAULT_GSV_COLLECTION_SETTINGS } from '../src/models/metadataSession';
import '../src/styles.css';
import '../src/views/SessionWorkspace.css';

const params = new URLSearchParams(location.search);
const saved = params.has('saved');
const locale = params.get('locale') || 'en';
const text = (zh, en, es, ja) => ({ zh, en, es: es || en, ja: ja || en })[locale];
const initialBounds = ['116.38', '39.90', '116.40', '39.92'];
const savedGeometry = parseRegionGeometry(initialBounds.map(Number));
const savedBatch = { id: 'saved-sample', name: 'Saved sample batch', provider: 'google', status: 'interrupted', summary: { count: 7 }, source: {
  kind: 'area', regionGeometry: savedGeometry, collectionMode: 'sample', samplingIntervalMeters: 275,
  searchRadiusMeters: 137.5, radiusMultiplier: 0.5, includeHistory: false, includeAdjacent: true, outdoorOnly: false,
} };
const workspace = { manifest: { batches: saved ? [savedBatch] : [] } };
const noop = () => {};
window.__planRequests = [];
window.__actionCalls = [];
window.__catalogMode = params.get('catalog') || 'ready';
window.__sourceCatalogCalls = [];

function Fixture() {
  const [provider, setProvider] = useState('google');
  const [sourcePlugins, setSourcePlugins] = useState();
  const [catalogRevision, setCatalogRevision] = useState(0);
  window.__setCatalogMode = mode => {
    window.__catalogMode = mode;
    setCatalogRevision(current => current + 1);
  };
  useEffect(() => {
    let current = true;
    void readSourcePlugins(9876).then(
      value => { if (current) setSourcePlugins(value); },
      () => { if (current) setSourcePlugins('error'); },
    );
    return () => { current = false; };
  }, [catalogRevision]);
  const [config, setConfig] = useState(defaultConfig);
  const [batchName, setBatchName] = useState('');
  const [rangeMode, setRangeMode] = useState('map-rectangle');
  const [bounds, setBounds] = useState(saved ? initialBounds : ['', '', '', '']);
  const [regionGeometry, setRegionGeometry] = useState(saved ? savedGeometry : null);
  const [coordinateText, setCoordinateText] = useState(saved ? JSON.stringify(savedGeometry) : '');
  const [regionInputError, setRegionInputError] = useState('');
  const [distance, setDistance] = useState(463);
  const [gsvCollection, setGsvCollection] = useState(DEFAULT_GSV_COLLECTION_SETTINGS);
  const [outdoorOnly, setOutdoorOnly] = useState(true);
  const [includeHistory, setIncludeHistory] = useState(true);
  const hasRegion = Boolean(regionGeometry) && !regionInputError;
  const updateCoordinates = geometry => {
    setRegionGeometry(geometry);
    setBounds(geometry ? regionBounds(geometry).map(String) : ['', '', '', '']);
    setCoordinateText(geometry ? JSON.stringify(geometry, null, 2) : '');
  };
  window.__areaState = { provider, bounds, coordinateText, regionGeometry, regionInputError, distance, gsvCollection, hasRegion };
  return <AppThemeProvider><main data-testid="area-main" className="workspace" data-slot="workspace"><section className="session-workspace" style={{ maxWidth: 1280 }}>
    <SessionAreaRegion workspace={workspace} captureBatchId={saved ? savedBatch.id : ''} chooseCaptureBatch={noop}
      text={text} source={provider} sourcePlugins={sourcePlugins} captureBatch={saved ? savedBatch : undefined} provider={provider} setProvider={setProvider}
      onSetConfig={setConfig} config={config} batchName={batchName} setBatchName={setBatchName}
      sessionName="Browser test" setSessionName={noop} parentDir="D:/area-refinement-fixture" setParentDir={noop}
      execute={async operation => { await operation(); return true; }} chooseDirectory={async () => {}}
      busy={false} metadataPending={false} desktop={true} draftProject={!saved}
      changeRangeMode={mode => { setRangeMode(mode); setRegionInputError(''); }} rangeMode={rangeMode}
      reusableRangeBatches={[]} rangeSourceBatchId="" reuseBatchRange={noop}
      areaTitle="Coordinate bounds" areaInstruction="Confirm the selected study area."
      openRegionFile={async () => {}} saveRegionFile={async () => {}}
      bounds={bounds} setBounds={setBounds} regionGeometry={regionGeometry} setRegionGeometry={setRegionGeometry}
      regionInputError={regionInputError} setRegionInputError={setRegionInputError}
      coordinateText={coordinateText} setCoordinateText={setCoordinateText}
      livePoints={[]} progress={{}} areaMapPoints={[]}
      areaMapMode={rangeMode === 'map-rectangle' ? 'rectangle' : rangeMode === 'map-polygon' ? 'polygon' : null}
      projectLoad={null} workerLocked={false} updateMapCoordinates={updateCoordinates} hasRegion={hasRegion}
      fetchSession={async () => { window.__actionCalls.push({ action: saved ? 'resume' : 'collect', provider, gsvCollection, distance }); }}
      refetchSession={async () => { window.__actionCalls.push({ action: 'refetch' }); }}
      importFiles={async () => { window.__actionCalls.push({ action: 'import' }); }}
      onNavigate={noop} activeView="area" distance={distance} setDistance={setDistance}
      gsvCollection={gsvCollection} setGsvCollection={setGsvCollection} serviceUrl="http://127.0.0.1:9876" controllerPort={9876}
      onBeforeFetch={async () => {}} outdoorOnly={outdoorOnly} setOutdoorOnly={setOutdoorOnly}
      includeHistory={includeHistory} setIncludeHistory={setIncludeHistory} />
  </section></main></AppThemeProvider>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
`);

const executablePath = process.env.PANOON_BROWSER_PATH || [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
if (!executablePath) throw new Error("No installed Chrome or Edge found; no browser download is attempted.");

const pageErrors = [], consoleErrors = [], unexpectedRequests = [], failedRequests = [], results = [], metrics = [];
const limits = [
  "Real business components and Leaflet map run in a Vite fixture, with stateful parent props; the entire SessionWorkspace, AppChrome and native Tauri window are not mounted.",
  "Planning IPC returns deterministic fixture results and map tile images are replaced. Remote planning, collection, authentication, file dialogs and native window scaling are not exercised.",
  "Viewport checks use headless Chromium at 1280×820, 900×700 and 390×844; they do not substitute for native desktop window or physical-device acceptance.",
];
const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, watch: { ignored: ["**/src-tauri/**", "**/.integration/**"] } } });
let browser, page;

async function pick(page, trigger, option) {
  await trigger.click();
  await page.getByRole("option", { name: option, exact: typeof option === "string" }).click();
}

async function assertDescription(control, expected) {
  const description = await control.evaluate(element => ({
    invalid: element.getAttribute("aria-invalid"),
    descriptions: (element.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean).map(id => {
      const target = document.getElementById(id);
      return target ? { role: target.getAttribute("role"), text: target.textContent } : null;
    }),
  }));
  assert.equal(description.invalid, "true");
  assert(description.descriptions.length > 0 && description.descriptions.every(Boolean), "Every aria-describedby target exists");
  assert(description.descriptions.some(item => item.role === "alert" && expected.test(item.text)), "The affected field describes its actionable error");
}

async function assertLayout(page, name, desktop) {
  const value = await page.evaluate(() => {
    const main = document.querySelector('[data-testid="area-main"]');
    const workspace = document.querySelector(".session-workspace");
    const map = document.querySelector(".session-map").getBoundingClientRect();
    const top = main.getBoundingClientRect();
    const controls = [...document.querySelectorAll('.session-area-workbench [data-slot="button"], .session-area-workbench [data-slot="input"], .session-area-workbench [data-slot="select-trigger"]')]
      .filter(element => element.getClientRects().length).map(element => ({ text: element.textContent || element.getAttribute("aria-label"), left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right }));
    return {
      viewport: { width: innerWidth, height: innerHeight }, root: { scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth },
      main: { scroll: main.scrollWidth, client: main.clientWidth }, workspace: { scroll: workspace.scrollWidth, client: workspace.clientWidth },
      map: { top: map.top, bottom: map.bottom, width: map.width, height: map.height, visibleHeight: Math.max(0, Math.min(map.bottom, top.bottom) - Math.max(map.top, top.top)) },
      escapedControls: controls.filter(control => control.left < -1 || control.right > innerWidth + 1),
    };
  });
  assert(value.root.scroll <= value.root.client + 1, `${name}: no root horizontal overflow`);
  assert(value.main.scroll <= value.main.client + 1, `${name}: no main horizontal overflow`);
  assert(value.workspace.scroll <= value.workspace.client + 1, `${name}: no workspace horizontal overflow`);
  assert.deepEqual(value.escapedControls, [], `${name}: controls remain inside viewport`);
  assert(value.map.width > 200 && value.map.height >= 250, `${name}: real map has usable dimensions`);
  if (desktop) assert(value.map.visibleHeight >= 100, `${name}: the initial viewport shows at least 100px of map`);
  metrics.push({ name, ...value });
  await page.screenshot({ path: path.join(artifacts, `${name}.png`), fullPage: true });
}

try {
  await server.listen();
  const address = server.httpServer.address();
  const base = `http://127.0.0.1:${address.port}/.integration/area-refinement.html`;
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, reducedMotion: "reduce", colorScheme: "light" });
  context.setDefaultTimeout(15000);
  context.setDefaultNavigationTimeout(120000);
  page = await context.newPage();
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("requestfailed", request => failedRequests.push({ url: request.url(), error: request.failure()?.errorText }));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.hostname === "127.0.0.1") return route.continue();
    if (url.hostname === "tile.openstreetmap.org") return route.fulfill({ contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1EAAAAASUVORK5CYII=", "base64") });
    unexpectedRequests.push(route.request().url());
    return route.abort();
  });
  await page.route("**/src/lib/invoke.ts*", route => route.fulfill({ contentType: "application/javascript", body: `
    export const isTauri = () => true;
    export async function invoke(command, args) {
      if (command === 'kernel_request' && args.path === '/v2/postprocessors') {
        return { status: 200, body: { postprocessors: [] } };
      }
      if (command === 'kernel_request' && args.path === '/v2/sources') {
        window.__sourceCatalogCalls.push(args.controllerPort);
        if (window.__catalogMode === 'error') return { status: 503, body: {} };
        const discover = { discover: { region: ['Polygon', 'MultiPolygon'] } };
        const sources = [
          { namespace: 'gsv', displayName: { en: 'Catalog Street View', 'zh-CN': '目录街景' }, capabilities: { ...discover, estimate: true } },
          { namespace: 'mapillary', displayName: 'Mapillary', capabilities: window.__catalogMode === 'no-discovery' ? {} : discover },
          { namespace: 'unhandled', displayName: 'Unhandled source', capabilities: { ids: { lookup: true } } },
        ];
        return { status: 200, body: { sources: window.__catalogMode === 'empty' ? [] : sources } };
      }
      if (command === 'kernel_request' && ['/v2/sources/gsv', '/v2/sources/mapillary'].includes(args.path)) {
        return { status: 200, body: { namespace: args.path.split('/').pop(), settingsSchema: null } };
      }
      if (command === 'get_mapillary_credential_status') return 'absent';
      const kernel = command === 'kernel_request' && args.path === '/v2/sources/gsv/estimate';
      if (!kernel && command !== 'plan_gsv_collection') throw new Error('Unexpected fixture IPC ' + command);
      if (kernel && args.body.settings.collectionMode === 'sample') return { status: 501, body: { error: { code: 'estimate_unsupported' } } };
      const request = kernel ? { ...args.body.settings, regionGeometry: args.body.region } : args.request;
      window.__planRequests.push({ ...request, kernel });
      const tile = request.collectionMode === 'tile';
      const preview = { collectionMode: request.collectionMode, totalUnits: tile ? 5 : 7, collectionPlanFingerprint: 'fixture-' + window.__planRequests.length,
        summary: { candidateTiles: tile ? 12 : null, allTilesSelected: tile ? false : null, searchRadiusMeters: request.searchRadiusMeters, components: [{ effectiveSpacingMeters: request.samplingIntervalMeters }] },
        previewUnits: [{ unitId: 'fixture-unit', lng: 116.39, lat: 39.91 }] };
      return kernel ? { status: 200, body: { estimate: { requests: preview.totalUnits, preview } } } : preview;
    }` }));

  await page.goto(base);
  await page.locator(".session-map.leaflet-container").waitFor();
  await assertLayout(page, "initial-1280", true);
  const mapHandle = await page.locator(".session-map").elementHandle();
  const start = page.getByRole("button", { name: "Collect new batch", exact: true });
  const plan = page.getByRole("button", { name: "Preview collection plan", exact: true });
  assert(await start.isDisabled());
  assert(await plan.isDisabled());
  assert.equal(await page.getByRole("alert").count(), 0);
  assert.equal(await page.getByText("Reuse batch area", { exact: true }).count(), 0);
  await page.locator("#area-source").getByText("Catalog Street View", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__sourceCatalogCalls), [9876]);
  results.push("An empty draft has no danger alert; start and planning are disabled and no unusable batch reuse entry appears.");

  await page.locator(".session-range-toggle").getByText("Coordinates", { exact: true }).click();
  const fields = ["West longitude", "South latitude", "East longitude", "North latitude"].map(label => page.getByLabel(label, { exact: true }));
  const apply = page.getByRole("button", { name: "Apply rectangle", exact: true });
  await apply.click();
  assert(await fields[0].evaluate(element => document.activeElement === element));
  for (const field of fields) { assert.equal(await field.inputValue(), ""); await assertDescription(field, /Enter this coordinate/); }
  assert.equal(await page.getByRole("alert").count(), 4);
  assert(await start.isDisabled());
  await assertLayout(page, "errors-1280", false);
  results.push("Applying missing bounds retains all four values, associates each error and focuses the first invalid coordinate.");

  const invalidValues = ["not-a-number", "91", "200", "39.92"];
  for (const [index, value] of invalidValues.entries()) await fields[index].fill(value);
  await apply.click();
  assert(await fields[0].evaluate(element => document.activeElement === element));
  assert.deepEqual(await Promise.all(fields.map(field => field.inputValue())), invalidValues);
  await assertDescription(fields[0], /finite number/);
  await assertDescription(fields[1], /-90 and 90/);
  await assertDescription(fields[2], /-180 and 180/);
  for (const [index, value] of ["116.40", "39.90", "116.38", "39.92"].entries()) await fields[index].fill(value);
  await apply.click();
  await assertDescription(fields[0], /West longitude must be less than east/);
  await assertDescription(fields[2], /West longitude must be less than east/);
  assert.equal(await fields[1].getAttribute("aria-invalid"), "false");
  results.push("Non-numeric, out-of-range and reversed bounds identify the affected fields and preserve entered text.");

  const validValues = ["116.38", "39.90", "116.40", "39.92"];
  for (const [index, value] of validValues.entries()) await fields[index].fill(value);
  await apply.click();
  await page.waitForFunction(() => window.__areaState.hasRegion);
  assert(await start.isEnabled());
  assert(await plan.isEnabled());
  assert.equal(await page.getByRole("alert").count(), 0);
  assert.deepEqual(await Promise.all(fields.map(field => field.inputValue())), validValues);
  const applied = await page.evaluate(() => JSON.stringify(window.__areaState.regionGeometry));
  await plan.click();
  await page.getByText(/Candidate tiles: 12/).waitFor();
  await fields[0].fill("116.379");
  assert(await start.isDisabled());
  assert(await plan.isDisabled());
  assert.equal(await page.getByRole("alert").count(), 0);
  assert(await page.locator(".session-coordinate-editor").getByRole("status").filter({ hasText: "Not applied yet" }).isVisible());
  assert.equal(await page.getByText(/Candidate tiles: 12/).count(), 0);
  assert.equal(await page.evaluate(() => JSON.stringify(window.__areaState.regionGeometry)), applied);
  assert.equal(await page.evaluate(() => window.__planRequests.length), 1);
  await apply.click();
  assert(await start.isEnabled());
  results.push("Valid bounds enable collection and planning. A later edit is neutral, retains the applied map geometry and disables both actions while clearing the stale plan.");

  const summary = page.locator(".session-collection-summary");
  const summaryValue = label => summary.locator("div").filter({ has: page.locator("dt").filter({ hasText: new RegExp(`^${label}$`) }) }).locator("dd");
  assert.equal(await summaryValue("Collection mode").textContent(), "Tile collection");
  assert.equal(await summaryValue("Target spacing").textContent(), "463 m");
  assert.equal(await summaryValue("Search radius").count(), 0);
  assert.equal(await summaryValue("Batch").textContent(), "Automatic (source + batch number)");
  const batchNameInput = page.getByLabel("Batch name", { exact: true });
  await batchNameInput.fill("GSV metadata 002");
  await page.setViewportSize({ width: 960, height: 820 });
  const tileSummaryPositions = await summary.locator(":scope > div").evaluateAll(items =>
    items.map(item => {
      const { top, width } = item.getBoundingClientRect();
      return { top, width, text: item.textContent };
    }));
  assert.equal(new Set(tileSummaryPositions.map(item => item.top)).size, 1, JSON.stringify(tileSummaryPositions));
  await page.setViewportSize({ width: 1280, height: 820 });
  await batchNameInput.clear();
  const firstRequest = await page.evaluate(() => window.__planRequests[0]);
  assert.equal(firstRequest.kernel, true);
  assert.equal(firstRequest.collectionMode, "tile");
  assert.equal(firstRequest.samplingIntervalMeters, 463);
  assert.equal(firstRequest.includeHistory, false);
  await pick(page, page.getByRole("combobox", { name: "Collection mode", exact: true }), "Sample point collection");
  await page.getByLabel("Sample spacing (meters)", { exact: true }).fill("120");
  await pick(page, page.getByRole("combobox", { name: "Search radius", exact: true }), /^0\.5 ×/);
  await page.getByRole("checkbox", { name: "Include historical images", exact: true }).click();
  await page.getByRole("checkbox", { name: "Outdoor images only", exact: true }).click();
  assert.equal(await summaryValue("Collection mode").textContent(), "Sample point collection");
  assert.equal(await summaryValue("Target spacing").textContent(), "120 m");
  assert.equal(await summaryValue("Search radius").textContent(), "60 m");
  assert.equal(await summaryValue("Historical / adjacent").textContent(), "Excluded / Included");
  assert.equal(await summaryValue("Outdoor only").textContent(), "No");
  await plan.click();
  await page.getByText(/Sample points: 7 · Search radius: 60 m/).waitFor();
  const sampleRequest = await page.evaluate(() => window.__planRequests.at(-1));
  assert.equal(sampleRequest.kernel, false);
  assert.deepEqual({ mode: sampleRequest.collectionMode, spacing: sampleRequest.samplingIntervalMeters, radius: sampleRequest.searchRadiusMeters, history: sampleRequest.includeHistory, adjacent: sampleRequest.includeAdjacent }, { mode: "sample", spacing: 120, radius: 60, history: false, adjacent: true });
  await start.click();
  assert.equal(await page.evaluate(() => window.__actionCalls.length), 1);
  results.push("Tile and sample launch reviews agree with the actual planning request, including units, spacing, radius and history/adjacent options; the start callback is reachable.");

  await page.locator(".session-range-toggle").getByText("Area JSON", { exact: true }).click();
  const json = page.getByLabel("Area JSON", { exact: true });
  const applyJson = page.getByRole("button", { name: "Apply area JSON", exact: true });
  const malformed = "[[116.38,39.90],]";
  await json.fill(malformed);
  await applyJson.click();
  assert(await json.evaluate(element => document.activeElement === element));
  assert.equal(await json.inputValue(), malformed);
  await assertDescription(json, /JSON syntax is invalid/);
  assert(await start.isDisabled());
  await json.fill("[[0,0],[1,1],[2,2]]");
  await applyJson.click();
  await assertDescription(json, /area geometry is invalid/);
  assert(!/region\.rings|Unexpected token|SyntaxError/.test(await page.getByRole("alert").textContent()));
  const validJson = "[[116.38,39.90],[116.40,39.90],[116.40,39.92],[116.38,39.92]]";
  await json.fill(validJson);
  assert.equal(await page.getByRole("alert").count(), 0);
  await applyJson.click();
  assert.equal(await json.inputValue(), validJson);
  assert(await start.isEnabled());
  assert(await plan.isEnabled());
  assert.equal(await page.getByRole("alert").count(), 0);
  assert(await mapHandle.evaluate(element => element.isConnected), "Switching coordinate modes preserves the same map DOM instance");
  results.push("JSON syntax and geometry failures have separate recovery copy, preserve text and focus the textarea; correction enables actions without remounting the map.");

  await pick(page, page.getByRole("combobox", { name: "Source", exact: true }), "Mapillary");
  await page.getByLabel("Mapillary access token", { exact: true }).fill("fixture-token-not-a-real-credential");
  assert.equal(await summaryValue("Source").textContent(), "Mapillary");
  assert.equal(await summaryValue("Collection mode").count(), 0);
  assert.equal(await summaryValue("Target spacing").count(), 0);
  assert.equal(await summaryValue("Search radius").count(), 0);
  assert(!String(await summary.textContent()).includes("fixture-token-not-a-real-credential"));
  assert.equal(await page.getByRole("button", { name: "Preview collection plan", exact: true }).count(), 0);
  assert(await start.isEnabled());
  results.push("Mapillary review contains its provider and area, with no Google settings or token contents.");

  await page.evaluate(() => window.__setCatalogMode("no-discovery"));
  const sourcePicker = page.getByRole("combobox", { name: "Source", exact: true });
  await page.getByText("This source is unavailable.", { exact: false }).waitFor();
  assert.equal(await page.getByLabel("Mapillary access token", { exact: true }).count(), 0);
  await sourcePicker.click();
  assert.equal(await page.getByRole("option", { name: "Mapillary", exact: true }).count(), 0);
  assert.equal(await page.getByRole("option", { name: "Unhandled source", exact: true }).count(), 0);
  await page.keyboard.press("Escape");
  assert(await start.isDisabled());
  await page.evaluate(() => window.__setCatalogMode("error"));
  await page.getByText("Could not read source plugins.", { exact: false }).waitFor();
  assert(await sourcePicker.isDisabled());
  assert(await start.isDisabled());
  await page.evaluate(() => window.__setCatalogMode("ready"));
  await page.getByLabel("Mapillary access token", { exact: true }).waitFor();
  assert(await start.isEnabled());
  results.push("The picker uses localized catalog names, removes unavailable sources and their settings, and restores the selected source when it becomes available.");

  for (const [width, height] of [[900, 700], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.goto(base);
    await page.locator(".session-map.leaflet-container").waitFor();
    await assertLayout(page, `initial-${width}`, width >= 900);
    if (width === 390) {
      const narrowSummaryRows = await summary.locator(":scope > div").evaluateAll(items =>
        new Set(items.map(item => item.getBoundingClientRect().top)).size);
      assert.ok(narrowSummaryRows > 1, "Collection review wraps as needed on narrow screens");
    }
    await page.locator(".session-range-toggle").getByText("Coordinates", { exact: true }).click();
    await page.getByRole("button", { name: "Apply rectangle", exact: true }).click();
    await page.getByTestId("area-main").evaluate(element => { element.scrollTop = 0; });
    await assertLayout(page, `errors-${width}`, false);
  }
  results.push("Initial and error states fit 1280, 900 and 390px viewports without horizontal overflow; the initial map is visible on both desktop sizes.");

  // Scroll the review text behind the sticky controls, then expose it fully at the end.
  for (const [width, height] of [[1280, 820], [900, 700], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.goto(base + "?locale=zh");
    await page.locator("#area-source").getByText("目录街景", { exact: true }).waitFor();
    const check = await page.getByTestId("area-main").evaluate(main => {
      const footer = main.querySelector(".session-area-launch");
      const review = main.querySelector(".session-collection-summary");
      const item = review.querySelector("dd");
      // Allow for the space occupied by the app header and project information.
      main.style.paddingTop = "260px";
      const bottom = main.getBoundingClientRect().bottom;
      main.scrollTop += item.getBoundingClientRect().top - bottom + 12;
      const rect = item.getBoundingClientRect();
      const edge = document.elementFromPoint(rect.left + 4, bottom - 6);
      const covered = rect.top < bottom - 6 && rect.bottom > bottom - 6 && footer.contains(edge);
      main.scrollTop = main.scrollHeight;
      return { covered, visible: review.getBoundingClientRect().bottom <= footer.getBoundingClientRect().top };
    });
    assert.deepEqual(check, { covered: true, visible: true }, "Sticky footer covers the lower edge at " + width);
  }
  results.push("The review does not peek below the collection actions and remains reachable by scrolling.");

  await page.setViewportSize({ width: 900, height: 700 });
  await page.goto(base + "?saved=1&catalog=empty");
  await page.getByRole("button", { name: "Resume selected batch", exact: true }).waitFor();
  await page.getByText("This source is unavailable.", { exact: false }).waitFor();
  assert.equal(await summaryValue("Batch").textContent(), "Saved sample batch");
  assert.equal(await summaryValue("Collection mode").textContent(), "Sample point collection");
  assert.equal(await summaryValue("Target spacing").textContent(), "275 m");
  assert.equal(await summaryValue("Search radius").textContent(), "137.5 m");
  assert.equal(await summaryValue("Historical / adjacent").textContent(), "Excluded / Included");
  assert.equal(await summaryValue("Outdoor only").textContent(), "No");
  assert(await page.getByRole("button", { name: "Resume selected batch", exact: true }).isDisabled());
  assert.equal(await summaryValue("Source").textContent(), "Google Street View");
  assert.equal(await page.getByRole("combobox", { name: "Source", exact: true }).count(), 0);
  results.push("Resume review reads saved batch settings even when draft mode and spacing differ.");

  await page.goto(base + "?locale=zh");
  await page.locator("#area-source").getByText("目录街景", { exact: true }).waitFor();
  await page.locator(".session-range-toggle").getByText("输入经纬度", { exact: true }).click();
  await page.getByRole("button", { name: "应用矩形范围", exact: true }).click();
  const westZh = page.getByLabel("西侧经度", { exact: true });
  assert(await westZh.evaluate(element => document.activeElement === element));
  await assertDescription(westZh, /请填写此坐标/);
  await westZh.fill("116.38");
  assert.equal(await page.getByRole("alert").count(), 0);
  assert(await page.locator(".session-coordinate-editor").getByRole("status").filter({ hasText: "尚未应用" }).isVisible());
  results.push("Chinese validation and neutral pending copy use the same accessible recovery behavior.");

  assert.deepEqual(pageErrors, [], "No browser page errors");
  assert.deepEqual(consoleErrors, [], "No browser console errors");
  assert.deepEqual(unexpectedRequests, [], "No unexpected external requests");
  assert.deepEqual(failedRequests, [], "No failed browser requests");
  console.log(JSON.stringify({ contract: "area-refinement-browser-v1", passed: results.length, results, metrics, limits }, null, 2));
} catch (error) {
  if (page) await page.screenshot({ path: path.join(artifacts, "failure.png"), fullPage: true }).catch(() => {});
  writeFileSync(path.join(artifacts, "failure.json"), JSON.stringify({ error: String(error), results, metrics, pageErrors, consoleErrors, unexpectedRequests, failedRequests, limits }, null, 2));
  throw error;
} finally {
  writeFileSync(path.join(artifacts, "report.json"), JSON.stringify({ results, metrics, pageErrors, consoleErrors, unexpectedRequests, failedRequests, limits }, null, 2));
  await browser?.close();
  await server.close();
}
