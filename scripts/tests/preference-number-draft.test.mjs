import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: [path.resolve("src/lib/preferenceNumberDraft.ts")],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const { parsePreferenceNumberDraft: parse } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("an empty draft never becomes the valid zero retry preference", () => {
  for (const draft of ["", " ", "\t"]) {
    assert.deepEqual(parse(draft, 0, 12), { ok: false, issue: "required" });
  }
  assert.deepEqual(parse("0", 0, 12), { ok: true, value: 0 });
});

test("non-numeric and non-finite drafts cannot reach preference storage", () => {
  for (const draft of ["NaN", "Infinity", "-Infinity", "1e309", "0x10", "20 seconds", "1e", "."]) {
    assert.deepEqual(parse(draft, 1, 128), { ok: false, issue: "number" });
  }
});

test("the existing JPEG, concurrency and retry limits are enforced without clamping", () => {
  for (const [min, max] of [[50, 100], [1, 128], [0, 12]]) {
    assert.deepEqual(parse(String(min - 1), min, max), { ok: false, issue: "range" });
    assert.deepEqual(parse(String(max + 1), min, max), { ok: false, issue: "range" });
    assert.deepEqual(parse(String(min), min, max), { ok: true, value: min });
    assert.deepEqual(parse(String(max), min, max), { ok: true, value: max });
    assert.deepEqual(parse(String(min + 0.5), min, max), { ok: false, issue: "step" });
  }
});

test("timeout values respect the five-second native step and can recover after an invalid draft", () => {
  assert.deepEqual(parse("21", 5, 120, 5), { ok: false, issue: "step" });
  assert.deepEqual(parse("", 5, 120, 5), { ok: false, issue: "required" });
  assert.deepEqual(parse(" 25 ", 5, 120, 5), { ok: true, value: 25 });
  assert.deepEqual(parse("120", 5, 120, 5), { ok: true, value: 120 });
});

test("valid decimal steps tolerate floating point representation without admitting half steps", () => {
  assert.deepEqual(parse("0.3", 0.1, 1, 0.1), { ok: true, value: 0.3 });
  assert.deepEqual(parse("0.35", 0.1, 1, 0.1), { ok: false, issue: "step" });
});
