// M0 contract schemas (docs/architecture/all-in-plugin.md §21.2): the drafts in
// schemas/ compile, accept the design's examples and real 0.6.6 records, and
// reject the listed invalid cases for the stated reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMAS = join(ROOT, "schemas");
const EXAMPLES = join(SCHEMAS, "examples");
const DESIGN = join(ROOT, "docs", "architecture", "all-in-plugin.md");

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const clone = (value) => structuredClone(value);

const FILES = {
  record: "record-1.json",
  manifest: "plugin-manifest-1.json",
  plan: "fetch-plan-1.json",
  flow: "flow-3.json",
  workflow: "workflow-1.json",
  ppp: "ppp-1.json",
  nodeP4: "node-p4-1.json",
};
const schemas = Object.fromEntries(Object.entries(FILES).map(([name, file]) => [name, readJson(join(SCHEMAS, file))]));

const ajv = new Ajv2020({ strict: true, strictTypes: false, strictRequired: false, allErrors: true, allowUnionTypes: true });
for (const schema of Object.values(schemas)) ajv.addSchema(schema);

function validator(name, fragment = "") {
  const validate = ajv.getSchema(schemas[name].$id + fragment);
  assert.ok(validate, `schema ${name}${fragment} not found`);
  return validate;
}

function assertValid(validate, value, label) {
  const ok = validate(value);
  assert.ok(ok, `${label}: ${JSON.stringify(validate.errors?.slice(0, 5), null, 1)}`);
}

// JSON blocks from the design document, so the schemas and the design stay in step.
const designText = readFileSync(DESIGN, "utf8").replace(/\r\n/g, "\n");
function designJson(heading, transform = (text) => text) {
  const start = designText.indexOf(`\n${heading}\n`);
  assert.ok(start >= 0, `heading not found in the design: ${heading}`);
  const block = designText.slice(start).match(/```json\n([\s\S]*?)\n```/);
  assert.ok(block, `no JSON block after ${heading}`);
  return JSON.parse(transform(block[1]));
}
const ZERO_HASH = "0".repeat(64);
const design = {
  manifest: designJson("### 7.1 Package format and manifest", (text) => text.replaceAll('"<sha256>"', `"${ZERO_HASH}"`)),
  mapillaryRecord: designJson("## Appendix C. Record examples"),
  gsvPlan: designJson("### GSV template"),
  mapillaryPlan: designJson("### Mapillary template"),
};

function validExamples(prefix) {
  return readdirSync(join(EXAMPLES, "valid"))
    .filter((file) => file.startsWith(`${prefix}.`))
    .map((file) => ({ file, value: readJson(join(EXAMPLES, "valid", file)) }));
}

// Invalid cases are {case, path, value} or {case, path, base?, patch}: a patch
// replaces top-level keys of the base and null removes one.
function invalidCases(name, base) {
  return readJson(join(EXAMPLES, "invalid", `${name}.json`)).map((item) => {
    if ("value" in item) return item;
    const value = clone(item.base ? readJson(join(EXAMPLES, "valid", item.base)) : base);
    for (const [key, patch] of Object.entries(item.patch)) {
      if (patch === null) delete value[key];
      else value[key] = patch;
    }
    return { ...item, value };
  });
}

function assertRejected(validate, cases) {
  assert.ok(cases.length > 0);
  for (const item of cases) {
    const ok = validate(item.value);
    assert.equal(ok, false, `accepted an invalid value: ${item.case}`);
    const paths = validate.errors.map((error) => error.instancePath);
    assert.ok(paths.includes(item.path), `${item.case}: no error at "${item.path}"; errors at ${JSON.stringify([...new Set(paths)])}`);
  }
}

test("every schema compiles in strict mode", () => {
  for (const name of Object.keys(FILES)) assert.equal(typeof validator(name), "function");
  for (const fragment of ["#/$defs/stored", "#/$defs/apiView"]) validator("record", fragment);
});

test("p4 validates capabilities and templates and rejects legacy pairing fields", () => {
  const message = (name) => validator("nodeP4", `#/$defs/${name}`);
  const request = {
    nodeId: "node-1", nodeName: "fixture worker", protocolVersion: "p4.0", kernelVersion: "0.7.0",
    strategies: ["single", "tiles"], postprocessors: ["resize", "encode"], encoders: ["jpeg"],
    network: { mode: "direct" }, concurrency: 2,
  };
  assertValid(message("registerRequest"), request, "register");
  assert.equal(message("registerRequest")({ ...request, protocolVersion: "p3.2" }), false);
  assert.equal(message("registerRequest")({ ...request, pairingCode: "000000" }), false);
  assertValid(message("discoveryRequest"), { version: 4, nonce: "fixture" }, "discovery");
  assert.equal(message("discoveryRequest")({ version: 4, nonce: "fixture", codeHash: ZERO_HASH }), false);
  assertValid(message("pairingStart"), { nodeId: "node-1", spake2Message: "fixture" }, "pairing");
  assert.equal(message("pairingStart")({ nodeId: "node-1", pairingCode: "000000" }), false);
  const lease = {
    jobId: "job-1", groupId: "group-1", leaseId: "lease-1", settings: {},
    inputUrl: "/v2/nodes/executors/node-1/groups/group-1/input",
    templates: { image: design.mapillaryPlan },
  };
  assertValid(message("leaseResult"), lease, "lease with plan");
  assert.equal(message("leaseResult")({ ...lease, templates: { image: { planVersion: 2 } } }), false);
  const result = { leaseId: "lease-1", outcome: "success", vars: {}, manifestRow: {},
    artifacts: [{ name: "image.jpg", sha256: ZERO_HASH, size: 1024 }] };
  assertValid(message("taskResult"), result, "successful task result");
  assert.equal(message("taskResult")({ ...result, outcome: "expired" }), false);
  assertValid(message("taskResult"), { ...result, outcome: "expired", artifacts: [],
    failure: { code: "failed", category: "expired" } }, "expired task result");
});

test("records: the design's example, a new source, and the invalid cases", () => {
  const validate = validator("record");
  assertValid(validator("record", "#/$defs/stored"), design.mapillaryRecord, "Appendix C record");
  for (const { file, value } of validExamples("record")) assertValid(validate, value, file);
  const [newSource] = validExamples("record").map((example) => example.value);
  assertValid(validator("record", "#/$defs/apiView"), { ...newSource, key: `${newSource.source}:${newSource.id}` }, "new-source API view");
  assertRejected(validate, invalidCases("record"));
});

function python() {
  if (process.env.PYTHON) return process.env.PYTHON;
  return process.platform === "win32" ? "python" : "python3";
}

test("records: 0.6.6 normalize_record output matches the stored and API shapes", (t) => {
  const script = [
    "import json, sys",
    "sys.path.insert(0, sys.argv[1])",
    "from session_sources import normalize_record",
    "rows = []",
    "for provider, path in (('google', sys.argv[2]), ('mapillary', sys.argv[3])):",
    "    with open(path, encoding='utf-8') as handle:",
    "        rows += [normalize_record(item, provider) for item in json.load(handle)]",
    "print(json.dumps(rows))",
  ].join("\n");
  const fixtures = join(ROOT, "scripts", "checks", "fixtures");
  const result = spawnSync(python(), ["-c", script, join(ROOT, "mapillary-runtime"),
    join(fixtures, "google-input.json"), join(fixtures, "mapillary-input.json")], { encoding: "utf8", cwd: ROOT });
  if (result.error?.code === "ENOENT") {
    t.skip("Python is not available");
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  const rows = JSON.parse(result.stdout);
  assert.ok(rows.some((row) => row.provider === "google") && rows.some((row) => row.provider === "mapillary"));
  const stored = validator("record", "#/$defs/stored");
  const apiView = validator("record", "#/$defs/apiView");
  const legacyNamespace = { google: "gsv", mapillary: "mapillary" };
  for (const row of rows) {
    assertValid(stored, row, `0.6.6 ${row.provider} record ${row.id}`);
    const source = legacyNamespace[row.provider];
    const kind = row.image_type === "panorama" || row.image_type === "perspective" ? row.image_type : "other";
    assertValid(apiView, { ...row, source, key: `${source}:${row.id}`, kind }, `API view of ${row.id}`);
  }
});

test("plugin manifests: the design's Mapillary manifest and the invalid cases", () => {
  const validate = validator("manifest");
  assertValid(validate, design.manifest, "§7.1 manifest");
  assertRejected(validate, invalidCases("manifest", design.manifest));
});

test("fetch plans: the design's GSV and Mapillary templates, the depth plan, and the invalid cases", () => {
  const validate = validator("plan");
  assertValid(validate, design.gsvPlan, "Appendix G GSV template");
  assertValid(validate, design.mapillaryPlan, "Appendix G Mapillary template");
  for (const { file, value } of validExamples("plan")) assertValid(validate, value, file);
  const cases = invalidCases("plan", design.gsvPlan).map((item) => ({
    ...item,
    value: { ...item.value, stages: item.value.stages.map((stage) => (stage === "@meta" ? clone(design.gsvPlan.stages[0]) : stage)) },
  }));
  assertRejected(validate, cases);
});

test("flows and workflow templates", () => {
  for (const name of ["flow", "workflow"]) {
    const validate = validator(name);
    const examples = validExamples(name);
    assert.ok(examples.length > 0);
    for (const { file, value } of examples) assertValid(validate, value, file);
    assertRejected(validate, invalidCases(name));
  }
});

test("PPP: a recorded session validates message by message, and the invalid cases fail", () => {
  const validate = validator("ppp");
  for (const { file, value } of validExamples("ppp")) {
    value.forEach((message, index) => assertValid(validate, message, `${file}[${index}]`));
  }
  assertRejected(validate, invalidCases("ppp"));
});

test("PPP: results validate against their method's result schema", () => {
  const result = (name) => validator("ppp", `#/$defs/results/${name}`);
  assertValid(result("source.resolve"), { templates: [design.gsvPlan, design.mapillaryPlan] }, "resolve result");
  assertValid(result("source.lookup"), { records: [design.mapillaryRecord], missing: [{ id: "1", reason: "not_found" }] }, "lookup result");
  assert.equal(result("source.resolve")({ templates: [{ planVersion: 1 }] }), false);
  assert.equal(result("source.checkCredential")({ status: "expired" }), false);
});

test("PPP: the catalog, the schema and Appendix B list the same methods", () => {
  const catalog = readJson(join(SCHEMAS, "ppp-1.catalog.json"));
  const defs = schemas.ppp.$defs;
  const names = catalog.methods.map((method) => method.name);
  assert.equal(new Set(names).size, names.length, "duplicate catalog entries");
  for (const method of catalog.methods) {
    assert.ok(defs.params[method.params], `${method.name}: params ${method.params} missing`);
    if (method.kind === "request") assert.ok(defs.results[method.result], `${method.name}: result ${method.result} missing`);
    else assert.equal(method.result, undefined, `${method.name}: a notification has no result`);
  }
  const byKind = (kind) => names.filter((name, index) => catalog.methods[index].kind === kind).sort();
  assert.deepEqual([...defs.requestMethod.enum].sort(), byKind("request"));
  assert.deepEqual([...defs.notificationMethod.enum].sort(), byKind("notification"));

  const appendix = designText.slice(designText.indexOf("\n## Appendix B."), designText.indexOf("\n## Appendix C."));
  const documented = [...appendix.matchAll(/^\| ([^|]+) \|/gm)]
    .flatMap((row) => [...row[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]))
    .flatMap((name) => {
      if (name === "operation.*") return ["operation.catalog", "operation.validate", "operation.preview", "operation.execute"];
      const split = name.match(/^(.*\.)([a-z]+(?:\/[a-z]+)+)$/);
      return split ? split[2].split("/").map((part) => split[1] + part) : [name];
    });
  assert.ok(documented.length >= 20, `parsed only ${documented.length} methods from Appendix B`);
  for (const name of documented) assert.ok(names.includes(name), `Appendix B method ${name} missing from the catalog`);
});
