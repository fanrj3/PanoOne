import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import test from "node:test";
import { CURRENT_BASELINE_OUTPUT_DIR, validateRecordedAreaBaselineSuite } from "../benchmarks/record-area-strategy-baselines.mjs";

const options = { requireCanonical: true, requireCurrentSource: false };
function copyArchive() {
  const parent = resolve(".integration/area-baseline-archive");
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, "verification-"));
  cpSync(CURRENT_BASELINE_OUTPUT_DIR, directory, { recursive: true });
  return directory;
}

test("历史基准报告、来源记录和统计内容保持完整", () => {
  const { manifest, reports } = validateRecordedAreaBaselineSuite(CURRENT_BASELINE_OUTPUT_DIR, options);
  assert.equal(reports.length, manifest.selection.areaIds.length * manifest.selection.strategyIds.length);
  console.log(JSON.stringify({ sourceCommit: manifest.sourceCommit, generatedAtMillis: manifest.generatedAtMillis,
    reportCount: reports.length, sourcePolicy: "archive", passed: true }));
});

test("历史报告文件内容被修改时立即拒绝", () => {
  const directory = copyArchive();
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  appendFileSync(join(directory, manifest.reports[0].file), " ");
  assert.throws(() => validateRecordedAreaBaselineSuite(directory, options), /content hash/);
});

test("历史来源记录校验值被修改时立即拒绝", () => {
  const directory = copyArchive();
  const path = join(directory, "manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.behaviorFingerprint.combinedSha256 = "0".repeat(64);
  writeFileSync(path, JSON.stringify(manifest));
  assert.throws(() => validateRecordedAreaBaselineSuite(directory, options), /fingerprint content/);
});
