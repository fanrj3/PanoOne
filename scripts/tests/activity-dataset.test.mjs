import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const repoRoot = process.cwd();
const modulePath = path.join(repoRoot, "src", "stores", "activityDataset.ts");
const moduleSource = fs.readFileSync(modulePath, "utf8");
const moduleJavaScript = ts.transpileModule(moduleSource, {
  compilerOptions: {
    module: ts.ModuleKind.ES2022,
    target: ts.ScriptTarget.ES2020,
  },
  fileName: modulePath,
}).outputText;
const moduleUrl = `data:text/javascript;base64,${Buffer.from(moduleJavaScript).toString("base64")}`;
const {
  ACTIVITY_DATASET_PAGE_SIZE,
  ACTIVITY_DATASET_QUERY_DEBOUNCE_MS,
  activityDatasetBrowseContext,
  activityDatasetBrowseDelay,
  defaultActivityDatasetFilter,
  openActivityDataset,
  setActivityDatasetPage,
  updateActivityDatasetFilter,
} = await import(moduleUrl);

function state(overrides = {}) {
  return {
    manifestPath: "C:/runs/first/manifest.csv",
    filter: {
      query: "older query",
      status: "failed",
      depthMapStatus: "saved",
      missingOnly: true,
    },
    page: 4,
    browser: { marker: "retained result" },
    busy: true,
    error: "retained error",
    ...overrides,
  };
}

test("publishes the reviewed paging and query-coalescing constants", () => {
  assert.equal(ACTIVITY_DATASET_PAGE_SIZE, 50);
  assert.equal(ACTIVITY_DATASET_QUERY_DEBOUNCE_MS, 250);
  assert.deepEqual(defaultActivityDatasetFilter, {
    query: "",
    status: "all",
    depthMapStatus: "all",
    missingOnly: false,
  });
});

test("opening a manifest resets browse controls while retaining the last result and busy state", () => {
  const current = state();
  const next = openActivityDataset(current, "C:/runs/second/manifest.csv");

  assert.notEqual(next, current);
  assert.equal(next.manifestPath, "C:/runs/second/manifest.csv");
  assert.deepEqual(next.filter, defaultActivityDatasetFilter);
  assert.notEqual(next.filter, defaultActivityDatasetFilter);
  assert.equal(next.page, 1);
  assert.equal(next.error, "");
  assert.equal(next.browser, current.browser);
  assert.equal(next.busy, current.busy);
  assert.equal(current.manifestPath, "C:/runs/first/manifest.csv");
});

test("filter updates are immutable and return pagination to the first page", () => {
  const current = state();
  const next = updateActivityDatasetFilter(current, { query: "latest", missingOnly: false });

  assert.notEqual(next, current);
  assert.notEqual(next.filter, current.filter);
  assert.equal(next.filter.query, "latest");
  assert.equal(next.filter.status, "failed");
  assert.equal(next.filter.missingOnly, false);
  assert.equal(next.page, 1);
  assert.equal(current.filter.query, "older query");
  assert.equal(current.page, 4);
});

test("page changes preserve the rest of the retained state", () => {
  const current = state();
  const next = setActivityDatasetPage(current, 2);

  assert.deepEqual(next, { ...current, page: 2 });
  assert.notEqual(next, current);
});

test("only a query-only change on the same manifest is delayed", () => {
  const current = state();
  const previous = activityDatasetBrowseContext(current);

  assert.equal(activityDatasetBrowseDelay(previous, current), 0);
  assert.equal(
    activityDatasetBrowseDelay(previous, updateActivityDatasetFilter(current, { query: "latest" })),
    ACTIVITY_DATASET_QUERY_DEBOUNCE_MS,
  );
  assert.equal(
    activityDatasetBrowseDelay(previous, updateActivityDatasetFilter(current, { status: "success" })),
    0,
  );
  assert.equal(
    activityDatasetBrowseDelay(previous, { ...current, manifestPath: "C:/runs/second/manifest.csv", filter: { ...current.filter, query: "latest" } }),
    0,
  );
  assert.equal(activityDatasetBrowseDelay(previous, setActivityDatasetPage(current, 3)), 0);
});
