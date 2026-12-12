import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { before } from "node:test";
import { createFrontendBundleReport, writeFrontendBundleReport } from "../checks/frontend-bundle-report.mjs";

let directory;
let report;

before(async () => {
  const output = resolve(".integration/frontend-bundle");
  await mkdir(output, { recursive: true });
  directory = await mkdtemp(join(output, "verification-"));
  await cp(resolve("dist"), join(directory, "dist"), { recursive: true });
  report = createFrontendBundleReport(join(directory, "dist"));
}, { timeout: 180000 });

test("实际 Vite 产物满足模块边界检查", () => {
  assert.equal(report.passed, true);
  assert.equal(report.entry.key, "index.html");
  assert.deepEqual(Object.keys(report.windowStartup).sort(), ["main", "progress", "start"]);
  assert.equal(report.boundaries.aboutDynamic, true);
  assert.equal(report.boundaries.viewerDynamic, true);
  assert.equal(report.boundaries.optionalLocalesDynamic, true);
});

test("实际窗口启动依赖满足体积限制", () => {
  for (const startup of Object.values(report.windowStartup)) {
    assert.ok(startup.rawBytes > 0 && startup.rawBytes <= startup.maxRawBytes);
    assert.ok(startup.gzipBytes > 0 && startup.gzipBytes <= startup.maxGzipBytes);
    assert.ok(startup.cssGzipBytes <= startup.maxCssGzipBytes);
  }
});

test("入口大小、SHA256 和字体记录与实际文件一致", async () => {
  const bytes = await readFile(join(directory, "dist", report.entry.file));
  assert.equal(report.entry.rawBytes, bytes.length);
  assert.equal(report.entry.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(report.entryFonts.assets.length, 2);
  for (const asset of report.entryFonts.assets) {
    assert.equal(asset.rawBytes, (await stat(join(directory, "dist", asset.file))).size);
  }
});

test("实际报告保存后能够完整读取", async () => {
  const path = writeFrontendBundleReport(report, directory);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), report);
});

test("缺少实际 manifest 文件时立即报告错误", async () => {
  const path = join(directory, "dist/.vite/manifest.json");
  await rename(path, `${path}.retained`);
  try { assert.throws(() => createFrontendBundleReport(join(directory, "dist")), /manifest|ENOENT/); }
  finally { await rename(`${path}.retained`, path); }
});

test("实际 manifest 缺少 App 动态入口时立即报告错误", async () => {
  const path = join(directory, "dist/.vite/manifest.json");
  const bytes = await readFile(path);
  const manifest = JSON.parse(bytes);
  const appKey = Object.keys(manifest).find(key => manifest[key].name === "App" && manifest[key].isDynamicEntry);
  assert.ok(appKey);
  delete manifest[appKey];
  await writeFile(path, JSON.stringify(manifest));
  try { assert.throws(() => createFrontendBundleReport(join(directory, "dist")), /App 动态入口/); }
  finally { await writeFile(path, bytes); }
});
