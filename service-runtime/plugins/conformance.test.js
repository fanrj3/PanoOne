// The conformance kit (design §20.2): fake-source passes it through both SDKs,
// and the nonconforming fixture fails every check it targets.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runConformance } from "./conformance.js";

const FIXTURES = join(resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."), "scripts", "fixtures", "plugins");
const PYTHON = process.env.PANOONE_TEST_PYTHON || "python";
const scenario = (name) => JSON.parse(readFileSync(join(FIXTURES, `${name}.conformance.json`), "utf8"));
const statuses = (report) => Object.fromEntries(report.checks.map((check) => [check.id, check.status]));
const details = (report, id) => report.checks.find((check) => check.id === id).details.join("\n");

const PASSING = {
  package: "pass", signature: "skip", handshake: "pass", methods: "pass", cancellation: "pass", resume: "pass",
  errors: "pass", plans: "skip", i18n: "pass", network: "pass", secrets: "pass", protocol: "pass",
};

test("fake-source passes the conformance kit as a first-party plugin", async () => {
  const report = await runConformance(join(FIXTURES, "fake-source"), { scenario: scenario("fake-source"), firstParty: true });
  assert.deepEqual(statuses(report), PASSING, JSON.stringify(report.checks, null, 2));
  assert.equal(report.passed, true);
  assert.match(details(report, "resume"), /all 2500 records/);
  assert.match(details(report, "methods"), /tool\.call:fake\.runtime: answered/);
  assert.match(details(report, "errors"), /429 → rate_limited/);
});

test("fake-source-py passes the conformance kit through the Python SDK", async () => {
  const report = await runConformance(join(FIXTURES, "fake-source-py"), { scenario: scenario("fake-source-py"), firstParty: true, runtimes: { python: PYTHON } });
  assert.deepEqual(statuses(report), PASSING, JSON.stringify(report.checks, null, 2));
});

test("the nonconforming plugin fails every check it breaks", async () => {
  const report = await runConformance(join(FIXTURES, "nonconforming"), { scenario: scenario("nonconforming"), firstParty: true });
  assert.deepEqual(statuses(report), {
    package: "pass", signature: "skip", handshake: "pass", methods: "fail", cancellation: "fail", resume: "fail",
    errors: "fail", plans: "skip", i18n: "fail", network: "fail", secrets: "fail", protocol: "fail",
  }, JSON.stringify(report.checks, null, 2));
  assert.equal(report.passed, false);
  const methods = details(report, "methods");
  assert.match(methods, /source\.parseIds:bad: declared but not implemented/);
  assert.match(methods, /source\.lookup:bad: threw an unexpected error/);
  assert.match(methods, /source\.resolve:bad: the result is not valid/);
  assert.match(methods, /source\.discover:bad: 30 of 30 records are not valid/);
  assert.match(details(report, "cancellation"), /did not stop within 2000 ms/);
  assert.match(details(report, "resume"), /10 of 50 records lost/);
  assert.match(details(report, "errors"), /401: answered plugin_error/);
  assert.match(details(report, "network"), /evil\.test refused: host_not_allowed/);
  assert.match(details(report, "secrets"), /kernel\.log bad\.token/);
  assert.match(details(report, "secrets"), /result of source\.checkCredential:token/);
  assert.match(details(report, "protocol"), /\$\/progress/);
  assert.match(details(report, "i18n"), /plugin\.json displayName: missing zh-CN, ja, es/);
});

test("a package that fails verification stops the kit, and i18n is only checked for first-party plugins", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "panoone-conformance-pkg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(FIXTURES, "nonconforming"), dir, { recursive: true });
  writeFileSync(join(dir, "main.mjs"), "// changed after hashing\n");
  const broken = await runConformance(dir);
  assert.equal(statuses(broken).package, "fail");
  assert.match(details(broken, "package"), /file_hash/);
  assert.ok(broken.checks.filter((check) => check.id !== "package").every((check) => check.status === "skip"));

  const thirdParty = await runConformance(join(FIXTURES, "fake-source"), { scenario: { calls: { "command.run:fake.crash": { skip: "exits" }, "command.run:fake.sleep": { arguments: { ms: 1 } }, "command.run:fake.kernel": { arguments: { method: "kernel.storage.path", params: { scope: "cache" } } } } } });
  assert.equal(statuses(thirdParty).i18n, "skip");
  // Without a scenario, the default discover call is too short to cancel and sends one batch.
  assert.equal(statuses(thirdParty).cancellation, "fail");
  assert.equal(statuses(thirdParty).resume, "fail");
});
