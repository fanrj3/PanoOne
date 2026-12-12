import test from "node:test";
import assert from "node:assert/strict";

process.env.PANOON_DIAGNOSTICS_DIR = `${process.env.TEMP || "."}/panoon-mcp-security-${process.pid}`;
process.env.PANOON_CONTROLLER_ALLOWLIST = "";

const { assertControllerUrl, assertAreaServiceUrl, normalizeBase } = await import("../src/config.mjs");
const { validateUserPath } = await import("../src/util.mjs");

test("area service must be loopback", () => {
  assert.throws(() => assertAreaServiceUrl("http://10.0.0.1:8787"), /回环/);
  assert.equal(assertAreaServiceUrl("http://127.0.0.1:9999"), "http://127.0.0.1:9999");
});

test("controller allowlist defaults to loopback only", () => {
  assert.equal(assertControllerUrl("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  assert.throws(() => assertControllerUrl("http://10.0.0.2:8787"), /ALLOWLIST/);
});

test("rejects userinfo and non-http schemes", () => {
  assert.throws(() => normalizeBase("file:///tmp/x"), /http/);
  assert.throws(() => normalizeBase("http://user:pass@127.0.0.1:8787"), /用户信息/);
});

test("user path keeps baseline relative paths when no roots are configured", () => {
  const resolved = validateUserPath("./out", { roots: [] });
  assert.ok(resolved.endsWith("out"));
});

test("user path rejects device paths", () => {
  assert.throws(() => validateUserPath("\\\\?\\C:\\secret", { roots: [] }), /设备路径|UNC/);
});
