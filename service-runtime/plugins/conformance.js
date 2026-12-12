// The plugin conformance kit (design §20.2).
//
// runConformance(dir, options) verifies a plugin package, runs it through the
// real plugin manager, plugin host and egress gateway, and reports these checks:
//
//   package       manifest schema, file hashes, unlisted files, resolution
//   signature     skipped until signed packages arrive with installation
//   handshake     initialize, protocol version, runtime contributions
//   methods       every method the manifest implies answers; results are valid
//                 against schemas/ppp-1.json and records against record-1.json
//   cancellation  a running call answers `cancelled` within 2 s
//   resume        after the plugin is killed mid-stream, resuming from the last
//                 cursor loses no records (duplicates are allowed, §8.4)
//   errors        HTTP error statuses map onto the failure taxonomy (§8.6)
//   plans         validate returned templates with the Rust CLI when configured
//   i18n          first-party plugins ship en, zh-CN, ja and es everywhere
//   network       no request outside permissions.network.hosts
//   secrets       no credential value in logs, errors, results or records
//   protocol      every message is valid against schemas/ppp-1.json
//
// The manifest says which methods must answer. A scenario (JSON) supplies what
// it cannot: parameters, slow calls for cancellation, fixture responses. See
// README.md in this directory.
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import Ajv2020 from "ajv/dist/2020.js";

import { EgressGateway } from "./egress-gateway.js";
import { PluginHost } from "./plugin-host.js";
import { PluginManager } from "./plugin-manager.js";
import { readPluginPackage } from "./plugin-package.js";

const SCHEMAS = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas");

export const REQUIRED_LOCALES = Object.freeze(["en", "zh-CN", "ja", "es"]);
export const CANCEL_WITHIN_MS = 2000;
const DEFAULT_REGION = { type: "Polygon", coordinates: [[[0, 0], [0.01, 0], [0.01, 0.01], [0, 0.01], [0, 0]]] };
const DEFAULT_ERROR_EXPECTATIONS = {
  401: ["auth"],
  403: ["forbidden", "auth", "expired"],
  500: ["network", "timeout"],
  503: ["network", "rate_limited", "timeout"],
  429: ["rate_limited"],
};
const RETRY_AFTER_SECONDS = 2;
const STREAMING = new Set(["source.discover", "source.import"]);
// Failures the kernel side reports for a call: the plugin did not answer.
const HOST_FAILURES = new Set([
  "plugin_crashed", "plugin_suspended", "spawn_failed", "protocol_error", "protocol_version", "connection_closed",
  "input_closed", "output_closed", "message_too_large", "records_not_stored", "unsupported_runtime",
]);
const REFUSED = new Set(["host_not_allowed", "bad_target", "secret_not_declared", "bad_inject"]);
const LOCALE = /^[a-z]{2}(-[A-Z]{2})?$/;

const CHECKS = [
  ["package", "Package: manifest, hashes and resolution"],
  ["signature", "Signature"],
  ["handshake", "Handshake and runtime contributions"],
  ["methods", "Every implied method answers with valid results"],
  ["cancellation", `Cancellation within ${CANCEL_WITHIN_MS / 1000} s`],
  ["resume", "Resume after a kill loses no records"],
  ["errors", "HTTP errors map onto the failure taxonomy"],
  ["plans", "Plan templates checked by the Rust validator"],
  ["i18n", "Every required locale (first-party)"],
  ["network", "Requests stay within the allow-list"],
  ["secrets", "No secret in logs, errors, results or records"],
  ["protocol", "Every message valid against ppp-1.json"],
];

function schemaValidator() {
  const ajv = new Ajv2020({ strict: true, strictTypes: false, strictRequired: false, allErrors: true, allowUnionTypes: true });
  for (const file of ["ppp-1.json", "record-1.json", "fetch-plan-1.json"]) ajv.addSchema(JSON.parse(readFileSync(join(SCHEMAS, file), "utf8")));
  const catalog = JSON.parse(readFileSync(join(SCHEMAS, "ppp-1.catalog.json"), "utf8"));
  const results = new Map(catalog.methods.filter((method) => method.result).map((method) => [method.name, method.result]));
  const message = ajv.getSchema("urn:panoone:schema:ppp-1");
  const record = ajv.getSchema("urn:panoone:schema:record-1");
  const resultFor = (method) => {
    const name = results.get(method);
    return name && name !== "any" ? ajv.getSchema(`urn:panoone:schema:ppp-1#/$defs/results/${name}`) : null;
  };
  // The first few errors: with oneOf and allErrors, the rest repeat them.
  const errorsOf = (validate) => {
    const errors = validate.errors ?? [];
    return ajv.errorsText(errors.slice(0, 3), { separator: "; " }) + (errors.length > 3 ? ` (and ${errors.length - 3} more)` : "");
  };
  return { message, record, resultFor, errorsOf };
}

/** The kit's fixture server, behind the gateway's `fixtureOrigin`: `/<host>/<path>` is the original target. */
async function startFixtures(fixtures = []) {
  const state = { requests: 0, override: null };
  const server = createServer((req, res) => {
    state.requests += 1;
    if (state.override) {
      res.writeHead(state.override.status, { "content-type": "application/json", ...state.override.headers });
      res.end(JSON.stringify({ error: "conformance", status: state.override.status }));
      return;
    }
    const target = `https:/${req.url}`;
    const fixture = fixtures.find((entry) => target === entry.url || (entry.prefix && target.startsWith(entry.url)));
    if (!fixture) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no conformance fixture for this URL" }));
      return;
    }
    const body = typeof fixture.body === "string" ? fixture.body : JSON.stringify(fixture.body ?? {});
    res.writeHead(fixture.status ?? 200, { "content-type": typeof fixture.body === "string" ? "text/plain" : "application/json", ...fixture.headers });
    res.end(body);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    state,
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise((done) => server.close(done));
    },
  };
}

function firstAssetKind(assets) {
  const first = Array.isArray(assets) ? assets[0] : null;
  return (typeof first === "string" ? first : first?.kind) ?? "image";
}

/** The calls the manifest implies, with default parameters, keyed `method:name`. */
function impliedCalls(manifest, registry) {
  const calls = new Map();
  const add = (method, name, params, reason) => {
    const key = `${method}:${name}`;
    if (!calls.has(key)) calls.set(key, { key, method, name, params, reason });
  };
  const sources = manifest.contributes?.sources ?? [];
  for (const source of sources) {
    const ns = source.namespace;
    const caps = source.capabilities ?? {};
    if (caps.discover) add("source.discover", ns, { namespace: ns, region: DEFAULT_REGION, settings: {}, taskId: "conformance" }, "capabilities.discover");
    if (caps.estimate) add("source.estimate", ns, { namespace: ns, region: DEFAULT_REGION, settings: {} }, "capabilities.estimate");
    if (caps.import) add("source.import", ns, null, "capabilities.import");
    if (caps.ids) add("source.parseIds", ns, { namespace: ns, text: "" }, "capabilities.ids");
    if (caps.ids?.lookup) add("source.lookup", ns, { namespace: ns, ids: [] }, "capabilities.ids.lookup");
    if (caps.acquire) add("source.resolve", ns, { namespace: ns, assets: [{ kind: firstAssetKind(caps.assets) }], acquireSettings: {} }, "capabilities.acquire");
    if (caps.acquire?.expiringUrls) add("source.refresh", ns, { namespace: ns, keys: [`${ns}:conformance`] }, "capabilities.acquire.expiringUrls");
  }
  if (sources.length) {
    for (const credential of manifest.credentials ?? []) add("source.checkCredential", credential.id, { credentialId: credential.id }, "credentials");
  }
  const pluginId = manifest.id;
  for (const { name, pluginId: owner } of registry.list("tools")) {
    if (owner === pluginId) add("tool.call", name, { name, arguments: {} }, "contributes.tools");
  }
  for (const { name, pluginId: owner } of registry.list("commands")) {
    if (owner === pluginId) add("command.run", name, { id: name, arguments: {} }, "contributes.commands");
  }
  for (const { name, pluginId: owner } of registry.list("postprocessors")) {
    if (owner === pluginId) add("postprocess.run", name, { postprocessor: name, files: [], params: {} }, "contributes.postprocessors");
  }
  return calls;
}

/** A call's parameters: defaults, then the scenario's `calls` entry, then `extra` (`params` and `arguments`). */
function paramsFor(call, scenario, extra = {}) {
  const entry = scenario.calls?.[call.key] ?? scenario.calls?.[call.method] ?? {};
  if (entry.skip) return { skip: entry.skip };
  let params = call.params ? { ...call.params, ...entry.params, ...extra.params } : entry.params ?? extra.params ?? null;
  if (!params) return { skip: `${call.method} needs parameters from the scenario (calls["${call.key}"].params)` };
  const args = entry.arguments ?? extra.arguments ? { ...entry.arguments, ...extra.arguments } : null;
  if (args && (call.method === "tool.call" || call.method === "command.run")) params = { ...params, arguments: { ...params.arguments, ...args } };
  return { params };
}

function recordKey(record, namespace) {
  return `${record?.source ?? namespace}:${record?.id}`;
}

function describeError(error) {
  const code = error?.data?.code ? ` (${error.data.code})` : "";
  return `${error?.category ?? error?.data?.category ?? "error"}${code}: ${error?.message ?? error}`;
}

/** Errors a plugin must not answer with for a method its manifest implies. */
function badAnswer(error) {
  if (!error) return null;
  const code = error.data?.code;
  if (HOST_FAILURES.has(code)) return `the plugin failed: ${describeError(error)}`;
  if (error.category === "unsupported") return `declared but not implemented: ${describeError(error)}`;
  if (error.code === -32603) return `threw an unexpected error: ${error.message}`;
  if (error.category === "plugin_error" && !code) return `failed without a category: ${error.message}`;
  return null;
}

/**
 * Runs the conformance kit on the plugin package in `dir`.
 *
 * @param options.scenario Parsed scenario (see README.md).
 * @param options.firstParty Applies the first-party checks (i18n) and accepts bundled-only fields.
 * @param options.runtimes `{ node, python }` executables for the plugin host.
 * @param options.kernelVersion Checked against `engines.panoone` (default `0.7.0`).
 * @param options.callTimeoutMs Per call (default 30 s).
 * @returns `{ plugin, firstParty, passed, checks: [{ id, title, status, details }], calls }`; status is pass, fail or skip.
 */
export async function runConformance(dir, { scenario = {}, firstParty = false, runtimes, kernelVersion = "0.7.0", callTimeoutMs = 30_000, planValidator } = {}) {
  // Details repeat (one refused host per call, one leak per log line): each is kept once, with a count.
  const checks = new Map(CHECKS.map(([id, title]) => [id, { id, title, status: "pass", details: new Map() }]));
  const check = (id) => checks.get(id);
  const note = (id, detail) => {
    if (detail) check(id).details.set(detail, (check(id).details.get(detail) ?? 0) + 1);
  };
  const fail = (id, detail) => {
    check(id).status = "fail";
    note(id, detail);
  };
  const skip = (id, detail) => {
    if (check(id).status === "pass") check(id).status = "skip";
    note(id, detail);
  };
  const report = (pluginInfo, calls = []) => {
    const list = [...checks.values()].map(({ details, ...entry }) => ({
      ...entry,
      details: [...details].map(([text, count]) => (count > 1 ? `${text} (${count} times)` : text)),
    }));
    return { plugin: pluginInfo, firstParty, passed: list.every((entry) => entry.status !== "fail"), checks: list, calls };
  };

  // package ------------------------------------------------------------------
  let pkg;
  try {
    pkg = await readPluginPackage(resolve(dir), { bundled: firstParty });
  } catch (error) {
    fail("package", error.message);
    for (const problem of error.problems ?? []) note("package", [`${problem.code}${problem.path ? ` ${problem.path}` : ""}`, problem.detail].filter(Boolean).join(": "));
    for (const [id] of CHECKS) if (id !== "package") skip(id, "the package did not load");
    return report({ dir: resolve(dir) });
  }
  const { manifest } = pkg;
  const pluginId = manifest.id;
  const pluginInfo = { id: pluginId, version: manifest.version, runtime: manifest.runtime?.type ?? null, dir: resolve(dir) };
  for (const warning of pkg.warnings ?? []) note("package", `warning ${warning.code}: ${warning.detail ?? ""}`.trim());
  skip("signature", pkg.signed ? "signed; signatures are verified once installation arrives (M1 step 7)" : "not signed; signatures arrive with installation (M1 step 7)");
  if (!planValidator) skip("plans", "set the validator executable to check template syntax with the Rust engine");
  checkI18n(pkg, firstParty, { fail, skip, note });

  // The plugin, run through the manager, host and gateway ------------------------
  const schemas = schemaValidator();
  const events = [];
  const violations = [];
  const canaries = Object.fromEntries((manifest.credentials ?? []).map((credential) => [credential.id, `pnk${credential.id.replace(/\W/g, "")}${randomBytes(12).toString("hex")}`]));
  const fixtures = await startFixtures(scenario.http);
  const gateway = new EgressGateway({ fixtureOrigin: fixtures.origin, log: (level, event, fields) => events.push({ level, event, ...fields }) });
  await gateway.start();
  const stateDir = mkdtempSync(join(tmpdir(), "panoone-conformance-"));
  let manager;
  const host = new PluginHost({
    stateDir,
    kernelVersion,
    runtimes,
    timing: { idleMs: 0, backoffBaseMs: 50, cancelWithinMs: CANCEL_WITHIN_MS, initializeTimeoutMs: 15_000 },
    extraEnv: (descriptor) => manager.environment(descriptor),
    validateMessages: (direction, message) => {
      if (!schemas.message(message)) {
        const text = `${direction} ${JSON.stringify(message).slice(0, 200)}: ${schemas.errorsOf(schemas.message)}`;
        violations.push(text);
        throw new Error(text);
      }
    },
    kernelMethods: {
      "kernel.secrets.read": ({ id }, { pluginId: caller }) => {
        if (caller !== pluginId || !(id in canaries)) return { value: null };
        return { value: canaries[id] };
      },
    },
    log: (level, event, fields) => events.push({ level, event, ...fields }),
  });
  manager = new PluginManager({
    host,
    gateway,
    kernelVersion,
    // The kit stands in for installation, which records the verified hash.
    pinnedHashes: new Map([[`${pluginId}@${manifest.version}`, pkg.packageHash]]),
    secrets: (id, ids) => (id === pluginId ? Object.fromEntries(ids.filter((name) => name in canaries).map((name) => [name, canaries[name]])) : {}),
    log: (level, event, fields) => events.push({ level, event, ...fields }),
  });
  const outcomes = [];

  try {
    await manager.addPackage(pkg);
    await manager.setProfile([{ id: "conformance", plugin: pluginId, version: manifest.version, config: scenario.config ?? {}, disabled: false }]);
    const status = manager.status(pluginId);
    if (status?.state !== "resolved" && status?.state !== "stopped") {
      fail("package", `the plugin does not resolve (${status?.state}): ${(status?.problems ?? []).map((problem) => `${problem.code} ${problem.detail ?? ""}`.trim()).join("; ")}`);
      for (const [id] of CHECKS) if (!["package", "signature", "plans", "i18n"].includes(id)) skip(id, "the plugin did not resolve");
      return report(pluginInfo);
    }

    // handshake --------------------------------------------------------------
    const started = performance.now();
    let activated = false;
    for (const event of manifest.activation ?? []) {
      if ((await manager.activate(event.replace(/\*/g, "conformance"))).includes(pluginId)) {
        activated = true;
        break;
      }
    }
    if (!activated) {
      note("handshake", "no activation event started the plugin; started it directly");
      await host.start(pluginId);
    }
    const initialize = host.supervisor(pluginId).initializeResult;
    note("handshake", `initialize answered in ${Math.round(performance.now() - started)} ms`);
    if (initialize?.protocolVersion !== "1.0") fail("handshake", `protocolVersion is ${initialize?.protocolVersion}, expected 1.0`);
    const runtime = manager.registry.byPlugin(pluginId).filter((entry) => entry.origin === "runtime");
    if (runtime.length) note("handshake", `runtime contributions: ${runtime.map((entry) => `${entry.point} ${entry.name}`).join(", ")}`);
    for (const event of events.filter((entry) => entry.event === "plugin.contribution_rejected")) fail("handshake", `runtime contribution rejected: ${event.message ?? event.reason ?? JSON.stringify(event)}`);

    // methods ----------------------------------------------------------------
    const calls = impliedCalls(manifest, manager.registry);
    let taskSerial = 0;
    const invoke = async (call, params, { onRecords, signal, timeoutMs = callTimeoutMs } = {}) => {
      const sent = STREAMING.has(call.method) ? { ...params, taskId: `${params.taskId ?? "conformance"}-${(taskSerial += 1)}` } : params;
      const outcome = { key: call.key, method: call.method, records: [], batches: 0, progress: [] };
      const controller = new AbortController();
      const timer = setTimeout(() => {
        outcome.timedOut = true;
        controller.abort();
      }, timeoutMs);
      signal?.addEventListener("abort", () => controller.abort(), { once: true });
      const begin = performance.now();
      try {
        outcome.result = await manager.call(pluginId, call.method, sent, {
          signal: controller.signal,
          onProgress: (value) => outcome.progress.push(value),
          onRecords: async (batch) => {
            outcome.batches += 1;
            outcome.records.push(...batch.records);
            await onRecords?.(batch);
          },
        });
        outcome.ok = true;
      } catch (error) {
        outcome.ok = false;
        outcome.error = { message: error.message, code: error.code, category: error.category ?? error.data?.category, data: error.data ?? {} };
      } finally {
        clearTimeout(timer);
        outcome.ms = Math.round(performance.now() - begin);
      }
      outcomes.push(outcome);
      return outcome;
    };

    let checkedPlans = 0;
    for (const call of calls.values()) {
      const { params, skip: reason } = paramsFor(call, scenario);
      if (reason) {
        note("methods", `${call.key}: skipped, ${reason}`);
        continue;
      }
      const outcome = await invoke(call, params);
      if (outcome.timedOut) {
        fail("methods", `${call.key}: no answer within ${callTimeoutMs / 1000} s`);
        continue;
      }
      const problem = badAnswer(outcome.ok ? null : outcome.error);
      if (problem) {
        fail("methods", `${call.key}: ${problem}`);
        continue;
      }
      if (!outcome.ok) {
        note("methods", `${call.key}: answered ${describeError(outcome.error)}`);
        continue;
      }
      const problems = [];
      const validate = schemas.resultFor(call.method);
      if (validate && !validate(outcome.result)) problems.push(`the result is not valid: ${schemas.errorsOf(validate)}`);
      if (planValidator && !problems.length && call.method === "source.resolve") {
        for (const template of outcome.result.templates) {
          checkedPlans += 1;
          const result = spawnSync(planValidator, ["validate-transfer-plan", "-"], {
            input: JSON.stringify(template), encoding: "utf8", windowsHide: true,
            timeout: Math.min(callTimeoutMs, 10_000), maxBuffer: 128 * 1024,
          });
          const name = template.asset.kind;
          if (result.status === 0) note("plans", `${name}: accepted by the Rust plan validator`);
          else fail("plans", `${name}: validator failed (${result.error?.message ?? result.stderr?.trim() ?? result.status})`);
        }
      }
      const records = [...outcome.records, ...(call.method === "source.lookup" ? outcome.result?.records ?? [] : [])];
      const invalid = records.filter((record) => !schemas.record(record));
      if (invalid.length) {
        schemas.record(invalid[0]);
        problems.push(`${invalid.length} of ${records.length} records are not valid against record-1.json, for example ${invalid[0]?.id}: ${schemas.errorsOf(schemas.record)}`);
      }
      for (const problem of problems) fail("methods", `${call.key}: ${problem}`);
      if (!problems.length) note("methods", `${call.key}: answered in ${outcome.ms} ms${records.length ? `, ${records.length} records` : ""}`);
    }
    if (!calls.size) note("methods", "the manifest implies no callable methods");
    if (planValidator && !checkedPlans) skip("plans", "the plugin returned no templates");

    // cancellation ---------------------------------------------------------------
    // The call a scenario names (`method:name` or `method`), or the first implied call of a method.
    const pick = (spec, fallbackMethod) => {
      const key = spec?.call ?? [...calls.keys()].find((entry) => entry.startsWith(`${fallbackMethod}:`));
      if (!key) return null;
      const known = calls.get(key) ?? calls.get([...calls.keys()].find((entry) => entry.startsWith(`${key}:`)));
      if (known) return known;
      const [method, ...name] = key.split(":");
      return { key, method, name: name.join(":") || method, params: null, reason: "scenario" };
    };
    const cancelSpec = scenario.cancellation;
    const cancelCall = pick(cancelSpec, "source.discover");
    if (!cancelCall) {
      skip("cancellation", "no long-running call: give scenario.cancellation");
    } else {
      const { params, skip: reason } = paramsFor(cancelCall, scenario, cancelSpec ?? {});
      if (reason) skip("cancellation", reason);
      else {
        // A cancel that arrives while the process starts is answered by the kernel, not the plugin.
        await host.start(pluginId).catch(() => {});
        const controller = new AbortController();
        const before = events.length;
        let cancelledAt = 0;
        const timer = setTimeout(() => {
          cancelledAt = performance.now();
          controller.abort();
        }, cancelSpec?.afterMs ?? 300);
        const outcome = await invoke(cancelCall, params, { signal: controller.signal });
        clearTimeout(timer);
        const took = cancelledAt ? Math.round(performance.now() - cancelledAt) : null;
        const cutOff = events.slice(before).some((event) => event.event === "plugin.cancel_timeout" && event.pluginId === pluginId);
        if (!cancelledAt) fail("cancellation", `${cancelCall.key} finished in ${outcome.ms} ms, before it could be cancelled; give a longer call in scenario.cancellation`);
        else if (outcome.ok) fail("cancellation", `${cancelCall.key} finished after the cancellation instead of answering cancelled`);
        else if (cutOff || took > CANCEL_WITHIN_MS) fail("cancellation", `${cancelCall.key} did not stop within ${CANCEL_WITHIN_MS} ms; the kernel cut it off`);
        else if (outcome.error.category !== "cancelled") fail("cancellation", `${cancelCall.key} answered ${describeError(outcome.error)} instead of cancelled`);
        else note("cancellation", `${cancelCall.key} answered cancelled ${took} ms after $/cancelRequest`);
      }
    }

    // resume -----------------------------------------------------------------------
    const resumeSpec = scenario.resume;
    const resumeCall = pick(resumeSpec, "source.discover");
    const source = manifest.contributes?.sources?.find((entry) => entry.namespace === resumeCall?.name);
    if (!resumeCall || resumeCall.method !== "source.discover") skip("resume", "no source.discover");
    else if (source?.capabilities?.discover?.resume !== "cursor") skip("resume", `${resumeCall.key} does not declare resume: "cursor"`);
    else {
      const { params, skip: reason } = paramsFor(resumeCall, scenario, resumeSpec ?? {});
      if (reason) skip("resume", reason);
      else await checkResume({ invoke, host, pluginId, call: resumeCall, params, killAfter: resumeSpec?.killAfterBatches ?? 1, fail, note });
    }

    // errors -------------------------------------------------------------------------
    const network = manifest.permissions?.network;
    const errorSpec = scenario.errors;
    const errorCall = errorSpec?.call ? pick(errorSpec, null) : pick(null, "source.discover");
    if (network?.mode !== "gateway") skip("errors", "the plugin has no gateway network access");
    else if (!errorCall) skip("errors", "no call that makes requests: give scenario.errors.call");
    else {
      const { params, skip: reason } = paramsFor(errorCall, scenario, errorSpec ?? {});
      if (reason) skip("errors", reason);
      else {
        const expectations = { ...DEFAULT_ERROR_EXPECTATIONS, ...errorSpec?.expect };
        for (const [status, categories] of Object.entries(expectations)) {
          fixtures.state.override = { status: Number(status), headers: Number(status) === 429 ? { "retry-after": String(RETRY_AFTER_SECONDS) } : {} };
          const requestsBefore = fixtures.state.requests;
          const outcome = await invoke(errorCall, params);
          fixtures.state.override = null;
          const made = fixtures.state.requests - requestsBefore;
          if (!made) fail("errors", `${errorCall.key} made no request, so ${status} could not be tested; give scenario.errors.call`);
          else if (outcome.ok) fail("errors", `${status}: ${errorCall.key} succeeded although every request answered ${status}`);
          else if (!categories.includes(outcome.error.category)) fail("errors", `${status}: answered ${describeError(outcome.error)}, expected ${categories.join(" or ")}`);
          else if (Number(status) === 429 && !(outcome.error.data.retryAfterMs >= (RETRY_AFTER_SECONDS * 1000) / 2)) {
            fail("errors", `429: rate_limited without retryAfterMs from Retry-After: ${RETRY_AFTER_SECONDS} (got ${outcome.error.data.retryAfterMs})`);
          } else note("errors", `${status} → ${outcome.error.category}${outcome.error.data.code ? ` (${outcome.error.data.code})` : ""}`);
        }
      }
    }

    // network ------------------------------------------------------------------------------
    await gateway.flushLog();
    if (network?.mode !== "gateway") skip("network", network?.mode === "direct" ? "direct-mode plugins are not observed" : "no network permission");
    else {
      const lines = events.filter((event) => event.event === "egress.request" && event.pluginId === pluginId);
      const refused = lines.filter((line) => REFUSED.has(line.error));
      for (const line of refused) fail("network", `${line.method} ${line.host ?? "(no host)"} refused: ${line.error}`);
      if (!refused.length) note("network", `${lines.length} requests through the gateway, none refused`);
    }

    // secrets --------------------------------------------------------------------------------
    if (!Object.keys(canaries).length) skip("secrets", "no credentials declared");
    else {
      const places = [
        ...events.map((event) => [event.event === "plugin.log" ? `kernel.log ${event.pluginEvent}` : event.event, event]),
        ...outcomes.flatMap((outcome) => [
          [`result of ${outcome.key}`, outcome.result],
          [`error from ${outcome.key}`, outcome.error],
          [`records from ${outcome.key}`, outcome.records],
          [`progress of ${outcome.key}`, outcome.progress],
        ]),
      ];
      for (const [where, value] of places) {
        if (value === undefined) continue;
        const text = JSON.stringify(value);
        for (const [id, canary] of Object.entries(canaries)) if (text.includes(canary)) fail("secrets", `the value of ${id} appears in ${where}`);
      }
      if (check("secrets").status === "pass") note("secrets", `checked ${places.length} places for ${Object.keys(canaries).length} credential values`);
    }

    // protocol ----------------------------------------------------------------------------------
    // A schema violation also ends the connection as a protocol error; report it once.
    for (const violation of violations.slice(0, 10)) fail("protocol", violation);
    for (const event of events.filter((entry) => entry.event === "plugin.protocol_error" && entry.pluginId === pluginId && entry.reason !== "schema").slice(0, 10)) {
      fail("protocol", `protocol error: ${event.reason}${event.detail ? `: ${event.detail}` : ""}`);
    }
  } finally {
    await manager.shutdown().catch(() => {});
    await gateway.stop().catch(() => {});
    await fixtures.close();
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  return report(pluginInfo, outcomes.map(({ key, ok, ms, batches, error }) => ({ key, ok, ms, batches, error: error ? describeError(error) : undefined })));
}

async function checkResume({ invoke, host, pluginId, call, params, killAfter, fail, note }) {
  const reference = await invoke(call, params);
  if (!reference.ok) return fail("resume", `the reference run failed: ${describeError(reference.error)}`);
  if (reference.batches < 2) return fail("resume", `${call.key} sent ${reference.batches} batch(es); the check needs at least 2 (give scenario.resume.params)`);
  const expected = new Set(reference.records.map((record) => recordKey(record, call.name)));
  const after = Math.max(1, Math.min(killAfter, reference.batches - 1));
  const kept = [];
  let cursor = params.resume?.cursor ?? null;
  let seen = 0;
  let killed = false;
  const interrupted = await invoke(call, params, {
    onRecords: async (batch) => {
      if (killed) return;
      kept.push(...batch.records);
      if ("cursor" in batch) cursor = batch.cursor;
      seen += 1;
      if (seen === after) {
        killed = true;
        process.kill(host.supervisor(pluginId).pid, "SIGKILL");
      }
    },
  });
  if (interrupted.ok) return fail("resume", `${call.key} finished before it could be killed`);
  const resumed = await invoke(call, { ...params, resume: { cursor } });
  if (!resumed.ok) return fail("resume", `resuming from cursor ${JSON.stringify(cursor)} failed: ${describeError(resumed.error)}`);
  const got = new Set([...kept, ...resumed.records].map((record) => recordKey(record, call.name)));
  const missing = [...expected].filter((key) => !got.has(key));
  const duplicates = kept.length + resumed.records.length - got.size;
  if (missing.length) fail("resume", `${missing.length} of ${expected.size} records lost after resuming from cursor ${JSON.stringify(cursor)}, for example ${missing.slice(0, 3).join(", ")}`);
  else note("resume", `killed after batch ${after} of ${reference.batches}, resumed from cursor ${JSON.stringify(cursor)}: all ${expected.size} records, ${duplicates} duplicates`);
}

/** Every `localized` object (`{ en: "...", ... }`) in a JSON value, with its path. */
function localizedObjects(value, path, found = []) {
  if (Array.isArray(value)) value.forEach((item, index) => localizedObjects(item, `${path}[${index}]`, found));
  else if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length && "en" in value && keys.every((key) => LOCALE.test(key) && typeof value[key] === "string")) found.push([path, value]);
    else for (const [key, item] of Object.entries(value)) localizedObjects(item, path ? `${path}.${key}` : key, found);
  }
  return found;
}

function checkI18n(pkg, firstParty, { fail, skip, note }) {
  if (!firstParty) return skip("i18n", "only first-party plugins must ship every locale");
  const { manifest, dir } = pkg;
  const bundle = manifest.contributes?.i18n;
  // The manifest and every JSON file it lists (contributions, field catalogs, settings), except the string bundle.
  const documents = [["plugin.json", manifest]];
  for (const path of Object.keys(manifest.files ?? {})) {
    if (!path.endsWith(".json") || (bundle && path.startsWith(bundle))) continue;
    documents.push([path, JSON.parse(readFileSync(join(dir, path), "utf8"))]);
  }
  let count = 0;
  for (const [file, document] of documents) {
    for (const [path, localized] of localizedObjects(document, "")) {
      count += 1;
      const missing = REQUIRED_LOCALES.filter((locale) => !localized[locale]);
      if (missing.length) fail("i18n", `${file} ${path}: missing ${missing.join(", ")}`);
    }
  }
  if (bundle) {
    const folder = join(dir, bundle);
    const files = statSync(folder).isDirectory() ? readdirSync(folder).filter((name) => name.endsWith(".json")) : [];
    const read = (locale) => (files.includes(`${locale}.json`) ? JSON.parse(readFileSync(join(folder, `${locale}.json`), "utf8")) : null);
    const english = read("en") ?? {};
    for (const locale of REQUIRED_LOCALES) {
      const strings = read(locale);
      if (!strings) {
        fail("i18n", `${bundle}${locale}.json is missing`);
        continue;
      }
      const absent = Object.keys(english).filter((key) => typeof strings[key] !== "string" || !strings[key]);
      const extra = Object.keys(strings).filter((key) => !(key in english));
      if (absent.length) fail("i18n", `${bundle}${locale}.json lacks ${absent.slice(0, 5).join(", ")}${absent.length > 5 ? ` and ${absent.length - 5} more` : ""}`);
      if (extra.length) fail("i18n", `${bundle}${locale}.json has keys en.json lacks: ${extra.slice(0, 5).join(", ")}`);
    }
  }
  note("i18n", `${count} localized strings${bundle ? ` and the ${bundle} bundle` : ""} checked for ${REQUIRED_LOCALES.join(", ")}`);
}

/** The report as text, one line per check. */
export function formatReport(result) {
  const mark = { pass: "✔", fail: "✖", skip: "-" };
  const lines = [`${result.plugin.id ?? result.plugin.dir} ${result.plugin.version ?? ""} (${result.plugin.runtime ?? "?"}${result.firstParty ? ", first-party" : ""})`.trim()];
  for (const entry of result.checks) {
    lines.push(`${mark[entry.status]} ${entry.id.padEnd(12)} ${entry.title}`);
    for (const detail of entry.details) lines.push(`    ${detail}`);
  }
  lines.push(result.passed ? "conformance: passed" : "conformance: FAILED");
  return lines.join("\n");
}
