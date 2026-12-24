import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { build } from "esbuild";

const bundle = await build({ entryPoints: [resolve("src/lib/sessionDownloadPresentation.ts")], bundle: true, format: "esm", platform: "node", write: false });
const { validateDownloadFields, downloadStateLabel, downloadSpecification, isDownloadDiskFullError } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
const zh = (zh) => zh;
const en = (_, en) => en;
const input = { mode: "local", nodeCount: 2, workerConcurrency: 16, controllerUrl: "http://192.168.1.8:8787", pairingCode: "PANOON-okay", controllerPairingCode: "PANOON-local" };
const config = { provider: "google", sourceSizeMode: "manual", zoom: 3, resizeWidth: null, resizeHeight: null,
  jpegQuality: 80, workers: 16, autoWorkers: false, metadataRetries: 6, tileRetries: 4,
  mapillary: { imageSize: "2048" } };

test("download disk full feedback recognizes the controller code through desktop IPC", () => {
  const payload = { error: "output_disk_full", message: "下载目标磁盘空间不足。" };
  const ipc = new Error("Service returned 507 Insufficient Storage: " + JSON.stringify(payload));
  for (const reason of [payload, Object.assign(new Error(payload.message), { code: payload.error }), ipc, ipc.message, "output_disk_full"]) assert.equal(isDownloadDiskFullError(reason), true);
  for (const reason of [
    new Error('Service returned 507 Insufficient Storage: {"error":"staging_disk_full"}'),
    new Error('{"error":"unknown","message":"output_disk_full"}'),
    new Error('{"error":"output_disk_full_previous"}'),
  ]) assert.equal(isDownloadDiskFullError(reason), false);
});

test("launch computer count follows the runner for every work mode", () => {
  for (const mode of ["local", "controller", "worker"]) {
    for (const nodeCount of [NaN, Infinity, -1, 0, 1.5, 129]) {
      assert.ok(validateDownloadFields({ ...input, mode, nodeCount }, zh).nodeCount, `${mode}: ${nodeCount}`);
    }
    for (const nodeCount of [1, 128]) assert.deepEqual(validateDownloadFields({ ...input, mode, nodeCount }, zh), {});
  }
});

test("worker concurrency is checked only for the action that uses it", () => {
  for (const workerConcurrency of [NaN, Infinity, 0, 1.5, 129]) {
    const value = { ...input, mode: "worker", workerConcurrency };
    assert.deepEqual(validateDownloadFields(value, zh, "launch"), {});
    assert.deepEqual(validateDownloadFields(value, zh, "saveController"), {});
    assert.ok(validateDownloadFields(value, zh, "startWorker").workerConcurrency);
  }
  for (const workerConcurrency of [1, 128]) assert.deepEqual(validateDownloadFields({ ...input, workerConcurrency }, zh, "startWorker"), {});
});

test("save and start Worker do not invent a computer count requirement", () => {
  assert.deepEqual(validateDownloadFields({ ...input, nodeCount: NaN }, zh, "saveController"), {});
  assert.deepEqual(validateDownloadFields({ ...input, nodeCount: NaN }, zh, "startWorker"), {});
});

test("worker launch without a controller URL requires a pairing code for discovery", () => {
  for (const mode of ["local", "controller"]) {
    assert.deepEqual(validateDownloadFields({ ...input, mode, controllerUrl: "", pairingCode: "" }, zh), {});
  }
  assert.deepEqual(Object.keys(validateDownloadFields({ ...input, mode: "worker", controllerUrl: "", pairingCode: "" }, zh)), ["pairingCode"]);
  assert.deepEqual(validateDownloadFields({ ...input, mode: "worker", controllerUrl: "  " }, zh), {});
});

test("URL validation reuses the runner normalization and protocol acceptance", () => {
  for (const controllerUrl of ["  https://example.org/  ", "http://localhost:8787", "http://[::1]:8787/"]) {
    assert.equal(validateDownloadFields({ ...input, mode: "worker", controllerUrl }, zh).controllerUrl, undefined);
  }
  for (const controllerUrl of ["example.org", "ftp://example.org", "http://bad host"]) {
    assert.ok(validateDownloadFields({ ...input, mode: "worker", controllerUrl }, zh).controllerUrl);
  }
});

test("pairing codes accept trimmed ASCII boundaries and reject unsupported characters", () => {
  for (const pairingCode of ["  a-_1  ", "a".repeat(64)]) assert.equal(validateDownloadFields({ ...input, mode: "worker", pairingCode }, zh).pairingCode, undefined);
  for (const pairingCode of ["", "abc", "a".repeat(65), "配对码1234", "abcd!", "ab cd"]) {
    assert.ok(validateDownloadFields({ ...input, mode: "worker", pairingCode }, zh).pairingCode);
  }
});

test("local controller pairing code matches backend startup constraint when supplied", () => {
  assert.ok(validateDownloadFields({ ...input, mode: "controller", controllerPairingCode: "bad" }, zh).controllerPairingCode);
  assert.deepEqual(validateDownloadFields({ ...input, mode: "controller", controllerPairingCode: undefined }, zh), {});
  assert.deepEqual(validateDownloadFields({ ...input, controllerPairingCode: "bad" }, zh), {});
});

test("validation preserves entered values and supplies localized recovery messages", () => {
  const frozen = Object.freeze({ ...input, mode: "worker", controllerUrl: "https://example.org/ ", pairingCode: "  a-_1 " });
  assert.deepEqual(validateDownloadFields(frozen, zh), {});
  assert.equal(frozen.controllerUrl, "https://example.org/ ");
  assert.equal(frozen.pairingCode, "  a-_1 ");
  const errors = validateDownloadFields({ ...input, mode: "worker", nodeCount: 0, controllerUrl: "example.org", pairingCode: "" }, en);
  assert.match(errors.nodeCount, /integer from 1 to 128/);
  assert.match(errors.controllerUrl, /http:\/\/ or https:\/\//);
  assert.match(errors.pairingCode, /ASCII/);
});

test("download state labels cover runtime and persisted states without hiding unknown values", () => {
  const states = ["prepared", "queued", "running", "cancelling", "cancelled", "completed", "completed_with_errors", "failed", "interrupted"];
  for (const state of states) assert.notEqual(downloadStateLabel(state, zh), state);
  assert.equal(downloadStateLabel("custom-state", zh), "custom-state");
  assert.equal(downloadStateLabel(undefined, zh), "状态未知");
  assert.equal(downloadStateLabel("completed_with_errors", en), "Completed with errors");
});

test("Google manual spec reports configured zoom without inventing fixed source dimensions", () => {
  const result = downloadSpecification(config, zh);
  assert.match(result.source, /zoom 3/);
  assert.match(result.source, /逐图元信息/);
  assert.doesNotMatch(result.source, /3328|1664/);
  assert.match(result.output, /保留取得规格的尺寸/);
});

test("Google auto derives sizes from image metadata and ignores the inactive manual zoom", () => {
  const settings = { ...config, sourceSizeMode: "auto", resizeWidth: 2048, resizeHeight: 1024 };
  const first = downloadSpecification({ ...settings, zoom: 1 }, zh);
  const second = downloadSpecification({ ...settings, zoom: 5 }, zh);
  assert.deepEqual(first, second);
  assert.match(first.source, /逐图元信息.*最小可用规格.*不足时使用最大规格/);
  assert.match(first.output, /2048 × 1024/);
  const native = downloadSpecification({ ...config, sourceSizeMode: "auto" }, zh);
  assert.match(native.source, /最大可用规格/);
});

test("核对下载配置时显示当前数据源的嵌套参数", () => {
  const source = "localphotos";
  const options = { quality: "original", years: [2019, 2023], filters: { dates: { from: "2019-01" } } };
  const settings = { ...config, provider: source, pluginAcquireSettings: { [source]: options } };
  assert.equal(downloadSpecification(settings, zh).source,
    'localphotos · quality = original · years = [2019,2023] · filters = {"dates":{"from":"2019-01"}}');
});

test("Mapillary manual source size and output resizing remain distinct", () => {
  const settings = { ...config, provider: "mapillary" };
  const native = downloadSpecification(settings, zh);
  assert.match(native.source, /已保存的 2048 规格链接/);
  assert.match(native.source, /实际像素/);
  assert.match(native.output, /保留取得规格的尺寸/);
  const resized = downloadSpecification({ ...settings, resizeWidth: 1024, resizeHeight: 512 }, zh);
  assert.match(resized.output, /等比例缩小至 1024 × 512.*不放大/);
  assert.match(downloadSpecification({ ...settings, mapillary: { imageSize: "original" } }, zh).source, /原图/);
});

test("Mapillary automatic selection describes saved available URLs rather than a configured manual size", () => {
  const settings = { ...config, provider: "mapillary", sourceSizeMode: "auto" };
  assert.match(downloadSpecification(settings, zh).source, /已保存链接中的最大可用规格/);
  const sized = downloadSpecification({ ...settings, resizeWidth: 1024, resizeHeight: 512 }, zh);
  assert.match(sized.source, /逐图自动选择满足输出的规格/);
  assert.doesNotMatch(sized.source, /2048/);
});

test("execution summary distinguishes automatic concurrency and request attempts, including zero retry setting", () => {
  const manual = downloadSpecification(config, zh).execution;
  assert.match(manual, /并发 16.*JPEG 80%.*元信息请求最多 6 次.*瓦片请求最多 4 次/);
  const automatic = downloadSpecification({ ...config, autoWorkers: true, metadataRetries: 0, tileRetries: 0 }, zh).execution;
  assert.match(automatic, /并发自动.*按输入数量/);
  assert.match(automatic, /元信息请求最多 1 次.*瓦片请求最多 1 次/);
  const mapillary = downloadSpecification({ ...config, provider: "mapillary" }, zh).execution;
  assert.match(mapillary, /影像请求最多 4 次/);
  assert.doesNotMatch(mapillary, /元信息|瓦片/);
});

test("specification does not mutate config and provides all four languages", () => {
  const settings = Object.freeze({ ...config, mapillary: Object.freeze({ imageSize: "2048" }) });
  for (let index = 0; index < 4; index++) {
    const text = (...values) => values[index] ?? values[1];
    const spec = downloadSpecification(settings, text);
    for (const value of Object.values(spec)) assert.ok(typeof value === "string" && value.length > 5);
  }
  assert.equal(settings.zoom, 3);
});

test("distributed concurrency is owned by Worker settings, not the local preset", () => {
  for (const mode of ["controller", "worker"]) {
    const result = downloadSpecification({ ...config, workers: 127, autoWorkers: false }, zh, mode);
    assert.match(result.execution, /并发由各工作节点的设置决定/);
    assert.doesNotMatch(result.execution, /并发 127/);
    assert.match(result.execution, /JPEG 80%/);
  }
});
