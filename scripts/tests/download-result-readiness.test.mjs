import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";

const outputPath = path.resolve(".integration/download-result-readiness/renderer.mjs");
await build({
  entryPoints: [path.resolve("src/views/DownloadResultCard.tsx")],
  bundle: true, outfile: outputPath, platform: "node", format: "esm",
  packages: "external", loader: { ".css": "empty" },
});
const { DownloadResultCard } = await import(pathToFileURL(outputPath).href);
const snapshot = {
  id: "session-run", state: "completed", stage: "done",
  stageProgress: [{ key: "tiles", label: "Tiles", total: 3, completed: 2, failed: 1, state: "completed" }],
  total: 3, completed: 3, success: 1, exists: 0, failed: 1, noMetadata: 1, noStreetview: 0,
  outputDir: "project/downloads/run", manifestPath: "project/downloads/run/manifest.csv",
};
const noop = () => {};
function controls(retryDisabled) {
  const html = renderToStaticMarkup(createElement(DownloadResultCard, {
    snapshot, language: "en", retryDisabled, onRetryFailed: noop,
    onOpenDataset: noop, onCopyFailed: noop,
  }));
  return [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map(([, attrs, body]) => ({
    attrs, text: body.replace(/<[^>]+>/g, "").trim(), disabled: /\bdisabled(?:=|\s|$)/.test(attrs),
  }));
}

test("pending terminal persistence disables retry-all and every retry category without hiding results", () => {
  const buttons = controls(true);
  const retry = buttons.filter(button => /retry this category"/.test(button.attrs) || button.text.includes("Retry all failed items"));
  assert.equal(retry.length, 4);
  assert(retry.every(button => button.disabled));
  assert.equal(buttons.length, 6);
});

test("readiness locks leave dataset and failed-ID copy actions available", () => {
  const buttons = controls(true);
  for (const label of ["Open dataset", "Copy failed PanoIDs"]) {
    const button = buttons.find(button => button.text.includes(label));
    assert(button, `${label} must stay mounted`);
    assert.equal(button.disabled, false, `${label} must not inherit retry readiness`);
  }
});

test("clearing readiness enables the same retry controls for their first activation", () => {
  const buttons = controls(false);
  assert.equal(buttons.length, 6);
  assert(buttons.every(button => !button.disabled));
});
