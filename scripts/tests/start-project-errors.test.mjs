import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = fs.readFileSync(new URL("../../src/lib/startProjectErrors.ts", import.meta.url), "utf8");
const javascript = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
}).outputText;
const { startProjectFailure, startProjectFailureCopy } = await import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`);

test("real project validation failures offer the appropriate recovery", () => {
  for (const [message, kind] of [
    ["项目文件夹不存在：D:\\研究\\区域甲", "missing"],
    ["该文件夹不是 PanoOne 项目（缺少 session.json）。请选择空文件夹。", "invalid"],
    ["项目路径不是文件夹：D:\\研究\\project.pano", "invalid"],
    ["PermissionError: [WinError 5] Access is denied", "permission"],
    ["Service unavailable: connection refused", "runtime"],
    ["Desktop operation unavailable: opening a local project", "desktop"],
  ]) {
    assert.equal(startProjectFailure(new Error(message), "open", "D:\\研究\\区域甲").kind, kind);
  }
});

test("only safe existing-project retries are offered, never automatic creation", () => {
  const missing = startProjectFailure("项目文件夹不存在", "open", "D:/moved-project");
  assert.equal(missing.path, "D:/moved-project");
  assert.equal(startProjectFailureCopy(missing, "zh").canRetry, true);
  assert.equal(startProjectFailureCopy({ ...missing, operation: "create" }, "zh").canRetry, false);
  assert.equal(startProjectFailureCopy({ ...missing, path: undefined }, "zh").canRetry, false);
  assert.equal(startProjectFailureCopy({ ...missing, kind: "invalid" }, "zh").canRetry, false);
  assert.equal(startProjectFailureCopy({ ...missing, kind: "desktop" }, "zh").canRetry, false);
});

test("all locales supply recovery copy without echoing raw failures", () => {
  for (const language of ["zh", "en", "es", "ja"]) {
    for (const kind of ["missing", "invalid", "permission", "runtime", "desktop", "unknown"]) {
      const copy = startProjectFailureCopy({ kind, operation: "open", path: "D:/project" }, language);
      assert.ok(copy.title.length > 3);
      assert.ok(copy.description.length > 10);
      assert.ok(!copy.description.includes("secret-fixture"));
    }
    const unknown = startProjectFailure("unrecognized failure secret-fixture", "create");
    assert.equal(unknown.kind, "unknown");
    assert.equal(startProjectFailureCopy(unknown, language).canRetry, false);
    assert.ok(!startProjectFailureCopy(unknown, language).description.includes("secret-fixture"));
  }
});
