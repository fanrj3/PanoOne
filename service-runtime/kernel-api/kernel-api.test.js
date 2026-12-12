// Kernel API v2 principals, scopes and the approval broker (design §5.5, §15.4).
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { listenOnFetchablePort } from "../listen-support.mjs";
import { createMetadataManager } from "../metadata/manager.js";
import { createServer } from "../server.js";
import { ApprovalBroker } from "./approval-broker.js";
import { createKernelApi, createKernelService, defaultKernelDir, tokenFilePaths } from "./kernel-api.js";
import { PrincipalRegistry, writeTokenFile } from "./principals.js";
import { createRelayServer } from "../../discovery-relay/src/server.mjs";

const SHA = createHash("sha256").update("module").digest("hex");
const temp = (t, prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("principals: tokens authenticate to their kind's scopes; MCP tokens cannot approve", () => {
  const secrets = [];
  const registry = new PrincipalRegistry({ registerSecret: (value) => secrets.push(value) });
  const cli = registry.issue("cli");
  const mcp = registry.issue("mcp");
  assert.equal(registry.authenticate(cli.token).kind, "cli");
  assert.ok(registry.authenticate(cli.token).scopes.has("approve"));
  assert.ok(!registry.authenticate(mcp.token).scopes.has("approve"));
  assert.ok(!registry.authenticate(mcp.token).scopes.has("policy.reload"));
  assert.ok(!registry.authenticate(mcp.token).scopes.has("credentials.write"));
  assert.ok(registry.authenticate(mcp.token).scopes.has("approvals.request"));
  assert.equal(registry.authenticate(`${cli.token}x`), null);
  assert.equal(registry.authenticate(""), null);
  assert.deepEqual(secrets, [cli.token, mcp.token]);
  registry.revoke(cli.principal.id);
  assert.equal(registry.authenticate(cli.token), null);
  assert.throws(() => registry.issue("plugin"), /unknown principal kind/);
  assert.throws(() => registry.issue("desktop", { token: "short" }), /32 characters/);
});

test("principals: a browser code is exchanged once, within a minute", () => {
  let now = 0;
  const registry = new PrincipalRegistry({ now: () => now });
  const code = registry.issueBrowserCode();
  const session = registry.exchangeBrowserCode(code);
  assert.equal(session.principal.kind, "browser");
  assert.equal(registry.exchangeBrowserCode(code), null);
  const late = registry.issueBrowserCode();
  now = 61_000;
  assert.equal(registry.exchangeBrowserCode(late), null);
});

test("token files are readable by the current user only", (t) => {
  const dir = temp(t, "panoone-token-");
  if (process.platform === "win32") {
    // As on GitHub's runners: a parent with no inheritable entries, so new
    // files get the process's default access list (SYSTEM, Administrators).
    execFileSync("icacls", [dir, "/inheritance:r", "/grant:r", `${userInfo().username}:F`], { stdio: "ignore" });
  }
  const path = join(dir, "kernel", "cli.token");
  writeTokenFile(path, "pko_cli_first");
  writeTokenFile(path, "pko_cli_rotated");
  assert.equal(readFileSync(path, "utf8").trim(), "pko_cli_rotated");
  if (process.platform === "win32") {
    const acl = execFileSync("icacls", [path], { encoding: "utf8" });
    const entries = acl.split(/\r?\n/).map((line) => line.replace(path, "").trim()).filter((line) => line.includes(":("));
    assert.equal(entries.length, 1, acl);
    assert.match(entries[0], new RegExp(`\\\\?${userInfo().username}:\\(F\\)`, "i"));
  } else {
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
});

test("broker: an approval is resolved by another approving principal, never by its requester", async () => {
  const registry = new PrincipalRegistry();
  const cli = registry.issue("cli").principal;
  const desktop = registry.issue("desktop").principal;
  const mcp = registry.issue("mcp").principal;
  const broker = new ApprovalBroker();
  const events = [];
  broker.on("approval", (event) => events.push(event.type));
  const asked = broker.request({ action: "credential.share", summary: "Share the Mapillary token with worker-1", subject: { namespace: "mapillary", credentialId: "accessToken" } }, mcp);
  assert.equal(asked.state, "pending");
  assert.equal(asked.origin.kind, "mcp");
  assert.equal(asked.requestedBy, undefined);
  const waiting = broker.wait(asked.id);
  assert.throws(() => broker.approve(asked.id, mcp), (error) => error.code === "forbidden");
  const own = broker.request({ action: "credential.share", subject: { namespace: "mapillary", credentialId: "accessToken" } }, cli);
  assert.throws(() => broker.approve(own.id, cli), (error) => error.code === "self_approval");
  assert.equal(broker.approve(asked.id, desktop).state, "approved");
  assert.equal((await waiting).state, "approved");
  assert.throws(() => broker.deny(asked.id, desktop), (error) => error.code === "not_pending");
  assert.deepEqual(broker.list({ state: "pending" }).map((approval) => approval.id), [own.id]);
  assert.deepEqual(events, ["approval.requested", "approval.requested", "approval.resolved"]);
  assert.throws(() => broker.request({ action: "plugin.install", subject: {} }, cli), (error) => error.code === "unknown_action");
  assert.throws(() => broker.request({ action: "module.load", subject: { sha256: "x", path: "/m.py" } }, cli), (error) => error.code === "invalid_subject");
});

test("broker: module approvals are remembered by SHA-256, denials and credential shares are not, and pending requests expire", (t) => {
  const dir = temp(t, "panoone-broker-");
  const stateFile = join(dir, "approvals-state.json");
  let now = Date.parse("2026-11-19T00:00:00Z");
  const registry = new PrincipalRegistry();
  const cli = registry.issue("cli").principal;
  const desktop = registry.issue("desktop").principal;
  const first = new ApprovalBroker({ stateFile, now: () => now });
  const load = first.request({ action: "module.load", summary: "Load capture-year.py", subject: { sha256: SHA, path: join(dir, "capture-year.py") } }, cli);
  first.approve(load.id, desktop);
  const share = first.request({ action: "credential.share", subject: { namespace: "m", credentialId: "t" } }, cli);
  first.approve(share.id, desktop);
  const OTHER = "b".repeat(64);
  first.deny(first.request({ action: "module.load", subject: { sha256: OTHER, path: join(dir, "other.py") } }, cli).id, desktop);

  const second = new ApprovalBroker({ stateFile, now: () => now });
  const again = second.request({ action: "module.load", subject: { sha256: SHA, path: join(dir, "elsewhere.py") } }, cli);
  assert.deepEqual([again.state, again.decidedBy], ["approved", "recorded"]);
  assert.equal(second.request({ action: "credential.share", subject: { namespace: "m", credentialId: "t" } }, cli).state, "pending");
  assert.equal(second.request({ action: "module.load", subject: { sha256: OTHER, path: join(dir, "other.py") } }, cli).state, "pending");
  const changed = second.request({ action: "module.load", subject: { sha256: "a".repeat(64), path: join(dir, "capture-year.py") } }, cli);
  assert.equal(changed.state, "pending");
  now += 16 * 60_000;
  assert.equal(second.get(changed.id).state, "expired");
});

test("broker: a person lists and withdraws recorded approvals; the next request asks again (F-034)", (t) => {
  const dir = temp(t, "panoone-broker-withdraw-");
  const stateFile = join(dir, "approvals-state.json");
  let now = Date.parse("2026-11-19T00:00:00Z");
  const registry = new PrincipalRegistry();
  const cli = registry.issue("cli").principal;
  const desktop = registry.issue("desktop").principal;
  const mcp = registry.issue("mcp").principal;
  const broker = new ApprovalBroker({ stateFile, now: () => now });
  const events = [];
  broker.on("approval", (event) => events.push(event.type));
  broker.approve(broker.request({ action: "module.load", summary: "Load capture-year.py", subject: { sha256: SHA, path: join(dir, "capture-year.py") } }, cli).id, desktop);
  now += 60_000;
  const OTHER = "c".repeat(64);
  broker.approve(broker.request({ action: "module.load", subject: { sha256: OTHER, path: join(dir, "other.py") } }, desktop).id, cli);
  assert.deepEqual(broker.recorded(), [
    { action: "module.load", sha256: OTHER, path: join(dir, "other.py"), summary: "module.load", decidedBy: "cli", decidedAt: "2026-11-19T00:01:00.000Z" },
    { action: "module.load", sha256: SHA, path: join(dir, "capture-year.py"), summary: "Load capture-year.py", decidedBy: "desktop", decidedAt: "2026-11-19T00:00:00.000Z" },
  ]);

  assert.throws(() => broker.withdraw({ action: "module.load", sha256: SHA }, mcp), (error) => error.code === "forbidden");
  assert.throws(() => broker.withdraw({ action: "credential.share", sha256: SHA }, cli), (error) => error.code === "unknown_action");
  assert.throws(() => broker.withdraw({ action: "module.load", sha256: "d".repeat(64) }, cli), (error) => error.status === 404);
  const withdrawn = broker.withdraw({ action: "module.load", sha256: SHA }, cli);
  assert.deepEqual(withdrawn, { action: "module.load", sha256: SHA, path: join(dir, "capture-year.py"), withdrawnBy: "cli", withdrawnAt: "2026-11-19T00:01:00.000Z" });
  assert.equal(events.at(-1), "approval.withdrawn");

  // Kept across restarts; the withdrawn file is asked about again, the other is not.
  const restarted = new ApprovalBroker({ stateFile, now: () => now });
  assert.deepEqual(restarted.recorded().map((record) => record.sha256), [OTHER]);
  assert.equal(restarted.request({ action: "module.load", subject: { sha256: SHA, path: join(dir, "capture-year.py") } }, mcp).state, "pending");
  assert.equal(restarted.request({ action: "module.load", subject: { sha256: OTHER, path: join(dir, "other.py") } }, mcp).state, "approved");
});

test("broker: an edited policy file takes effect only after its diff is confirmed", (t) => {
  const dir = temp(t, "panoone-policy-");
  const policyFile = join(dir, "approvals.yml");
  const modules = join(dir, "modules");
  const registry = new PrincipalRegistry();
  const cli = registry.issue("cli").principal;
  const mcp = registry.issue("mcp").principal;
  const broker = new ApprovalBroker({ stateFile: join(dir, "state.json"), policyFile });
  const inside = { action: "module.load", subject: { sha256: SHA, path: join(modules, "year.py") } };

  writeFileSync(policyFile, `# PanoOne approvals policy\ntrustedModuleDirs:\n  - ${JSON.stringify(modules)}\n`);
  const status = broker.policyStatus();
  assert.deepEqual(status.diff.trustedModuleDirs.added, [modules]);
  assert.match(status.diff.warnings[0], /will load without approval/);
  assert.equal(broker.request(inside, cli).state, "pending");

  assert.throws(() => broker.reloadPolicy(mcp, { digest: status.digest }), (error) => error.code === "forbidden");
  assert.throws(() => broker.reloadPolicy(cli, { digest: "stale" }), (error) => error.code === "policy_changed");
  assert.deepEqual(broker.reloadPolicy(cli, { digest: status.digest }).policy.trustedModuleDirs, [modules]);
  const trusted = broker.request(inside, cli);
  assert.deepEqual([trusted.state, trusted.decidedBy], ["approved", "policy"]);
  assert.equal(broker.request({ action: "module.load", subject: { sha256: SHA, path: join(modules, "..", "outside.py") } }, cli).state, "pending");
  assert.equal(broker.request({ action: "module.load", subject: { sha256: SHA, path: `${modules}-evil/year.py` } }, cli).state, "pending");

  // The confirmed policy survives a restart; a later, unconfirmed edit does not apply.
  writeFileSync(policyFile, "trustedModuleDirs: []\n");
  const restarted = new ApprovalBroker({ stateFile: join(dir, "state.json"), policyFile });
  assert.deepEqual(restarted.policy.trustedModuleDirs, [modules]);
  assert.deepEqual(restarted.policyStatus().diff.trustedModuleDirs.removed, [modules]);

  writeFileSync(policyFile, "trustedModuleDirs: relative/path\n");
  assert.match(restarted.policyStatus().error, /absolute paths/);
  writeFileSync(policyFile, "unknownKey: 1\n");
  assert.match(restarted.policyStatus().error, /unknown key/);
});

async function service(t, options = {}) {
  const root = temp(t, "panoone-v2-");
  const desktopToken = `desktop-token-${"x".repeat(32)}`;
  const kernel = createKernelService({ kernelDir: join(root, "kernel"), configDir: join(root, "config"), desktopToken });
  const server = createServer({ areaJobStateFile: join(root, "area.json"), distributedStateFile: join(root, "jobs.json"), kernel, ...options });
  const port = await listenOnFetchablePort(server);
  t.after(async () => {
    await server.shutdownAreaJobs();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const call = async (path, { token, method = "GET", body, headers = {} } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, headers: response.headers, body: response.headers.get("content-type")?.includes("json") ? await response.json() : await response.text() };
  };
  return { root, port, kernel, desktopToken, call };
}

test("/v2/sources: disconnecting during source import cancels the pending project job", { timeout: 15_000 }, async (t) => {
  const root = temp(t, "panoone-source-import-cancel-");
  const kernel = createKernelService({ configDir: join(root, "config") });
  const plugins = new EventEmitter();
  plugins.discover = async (_namespace, _params, { onSource, onRecords }) => {
    onSource({ provider: "mapillary", identity: { namespace: "mapillary" } });
    onRecords({ records: [{ id: "123" }] });
    return { summary: { records: 1 } };
  };
  const importing = Promise.withResolvers();
  const outcome = Promise.withResolvers();
  let cancelledJobId;
  let recordsFile;
  const metadata = {
    submit(action, { inputPaths, pluginRecords }) {
      assert.equal(action, "session_import");
      assert.equal(pluginRecords, true);
      [recordsFile] = inputPaths;
      assert.deepEqual(JSON.parse(readFileSync(recordsFile, "utf8")), { id: "123" });
      importing.resolve();
      return { jobId: "pending-import" };
    },
    result() { return outcome.promise; },
    async cancel(id) {
      cancelledJobId = id;
      outcome.reject(new Error("import was cancelled"));
    },
  };
  const api = createKernelApi({ kernel, plugins, metadata });
  const handled = Promise.withResolvers();
  const server = createHttpServer((request, response) => {
    api.handle(request, response, new URL(request.url, "http://127.0.0.1")).then(handled.resolve, handled.reject);
  });
  const port = await listenOnFetchablePort(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    api.close();
  });
  const controller = new AbortController();
  const response = fetch(`http://127.0.0.1:${port}/v2/sources/mapillary/discover`, {
    method: "POST", signal: controller.signal,
    headers: { authorization: `Bearer ${kernel.tokens.cli}`, "content-type": "application/json" },
    body: JSON.stringify({ project: { workspaceDir: root }, region: { type: "Polygon", coordinates: [] } }),
  });
  const cancelled = assert.rejects(response, { name: "AbortError" });
  await importing.promise;
  controller.abort();
  await cancelled;
  await handled.promise;
  assert.equal(cancelledJobId, "pending-import");
  assert.equal(existsSync(recordsFile), false);
});

test("/v2/discovery: a background project collection can be followed and cancelled", async (t) => {
  const pluginService = Object.assign(new EventEmitter(), {
    start() {},
    async shutdown() {},
    async discover(_namespace, _params, { signal, onProgress }) {
      signal.throwIfAborted();
      onProgress({ stage: "discovery", done: 1, total: 2 });
      await new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  const { root, call, kernel } = await service(t, { pluginService });
  const caller = { token: kernel.tokens.mcp };
  const submitted = await call("/v2/sources/mapillary/discover", {
    ...caller, method: "POST", body: { project: { workspaceDir: root }, background: true },
  });
  assert.equal(submitted.status, 202);
  const jobId = submitted.body.jobId;
  const jobPath = `/v2/discovery/jobs/${jobId}`;
  const listed = await call("/v2/discovery/jobs", caller);
  assert.deepEqual(listed.body.jobs.map((job) => job.jobId), [jobId]);
  let running;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    running = await call(jobPath, caller);
    if (running.body.progress) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(running.status, 200);
  assert.equal(running.body.state, "running");
  assert.deepEqual(running.body.progress, { stage: "discovery", done: 1, total: 2 });
  const cancelled = await call(`${jobPath}/cancel`, { ...caller, method: "POST" });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.state, "cancelled");
  assert.equal((await call(jobPath, caller)).body.state, "cancelled");
});

test("background discovery jobs keep their IDs and results after controller restart", async (t) => {
  const root = temp(t, "panoone-discovery-state-");
  const taskStateDir = join(root, "jobs");
  const manager = createMetadataManager({ taskStateDir });
  t.after(() => manager.shutdown());
  const complete = manager.submitTask("source_discover", async () => ({ records: 2, workspace: { revision: "raw" } }), { persistent: true });
  assert.equal((await manager.result(complete.jobId)).records, 2);
  const waitForAbort = ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const active = manager.submitTask("source_discover", waitForAbort, { persistent: true });
  const cancelling = manager.submitTask("source_discover", waitForAbort, { persistent: true });
  assert.equal((await manager.cancel(cancelling.jobId)).state, "cancelled");

  const crashStateDir = join(root, "crash-state");
  cpSync(taskStateDir, crashStateDir, { recursive: true });
  const afterCrash = createMetadataManager({ taskStateDir: crashStateDir });
  assert.equal(afterCrash.inspect(active.jobId).state, "interrupted");
  assert.equal(afterCrash.inspect(cancelling.jobId).state, "cancelled");
  assert.deepEqual(await afterCrash.result(complete.jobId), { records: 2, workspace: { revision: "raw" } });

  await manager.shutdown();
  const restarted = createMetadataManager({ taskStateDir });
  assert.equal(restarted.inspect(active.jobId).error.code, "controller_stopped");
  assert.equal(restarted.inspect(active.jobId).state, "interrupted");
  assert.equal(restarted.inspect(cancelling.jobId).state, "cancelled");
  assert.equal(restarted.inspect(complete.jobId).state, "completed");
});

test("/v2/credentials: the desktop broker stores the token while Kernel replies expose only status", async (t) => {
  const path = "/v2/credentials/mapillary/accessToken";
  const brokerPath = "/mapillary/accessToken";
  const brokerToken = `pko_credential_${"s".repeat(43)}`;
  const first = "mapillary-desktop-fixture";
  const second = "mapillary-cli-fixture";
  let stored = null;
  let fail = false;
  const broker = createHttpServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${brokerToken}`) {
      response.writeHead(401).end();
    } else if (fail) {
      response.writeHead(503).end(second);
    } else if (request.method === "GET" && request.url === `${brokerPath}/status`) {
      response.writeHead(200).end(stored === null ? "absent" : "present");
    } else if (request.method === "PUT" && request.url === brokerPath) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      if (request.headers["content-length"] !== String(body.length)) {
        response.writeHead(400).end();
        return;
      }
      stored = body.toString("utf8") || null;
      response.writeHead(204).end();
    } else {
      response.writeHead(404).end();
    }
  });
  const port = await listenOnFetchablePort(broker);
  t.after(() => new Promise((resolve) => {
    broker.close(resolve);
    broker.closeAllConnections();
  }));
  const previousEnv = process.env.MAPILLARY_ACCESS_TOKEN;
  const previousBroker = process.env.PANOONE_DESKTOP_CREDENTIAL_BROKER;
  delete process.env.MAPILLARY_ACCESS_TOKEN;
  process.env.PANOONE_DESKTOP_CREDENTIAL_BROKER = JSON.stringify({ port, token: brokerToken });
  let serviceReady;
  try {
    serviceReady = service(t);
  } finally {
    if (previousEnv === undefined) delete process.env.MAPILLARY_ACCESS_TOKEN;
    else process.env.MAPILLARY_ACCESS_TOKEN = previousEnv;
    if (previousBroker === undefined) delete process.env.PANOONE_DESKTOP_CREDENTIAL_BROKER;
    else process.env.PANOONE_DESKTOP_CREDENTIAL_BROKER = previousBroker;
  }
  const { kernel, desktopToken, call } = await serviceReady;
  const put = (token, value) => call(path, { token, method: "PUT", body: { value } });
  assert.equal((await call(path)).status, 401);
  assert.equal((await put(undefined, first)).status, 401);
  assert.equal((await put(kernel.tokens.mcp, first)).status, 403);
  assert.equal((await call(path, { token: desktopToken, headers: { origin: "http://untrusted.invalid" } })).status, 403);
  assert.deepEqual((await call(path, { token: kernel.tokens.cli })).body, { status: "absent" });
  assert.equal((await call(path + "-unknown", { token: kernel.tokens.cli })).status, 404);
  assert.equal((await call(path, { token: kernel.tokens.cli, method: "POST" })).status, 405);
  const check = { method: "POST", token: kernel.tokens.mcp };
  assert.equal((await call(path + "/check", { method: "POST" })).status, 401);
  assert.equal((await call(path + "/check", { token: kernel.tokens.cli })).status, 405);
  assert.deepEqual((await call(path + "/check", check)).body, { status: "absent" });
  for (const value of [undefined, "", " \t ", "broken\nvalue", 123, "a".repeat(4097)]) {
    const invalid = await put(kernel.tokens.cli, value);
    assert.deepEqual([invalid.status, invalid.body.error.code], [400, "invalid_credential_value"]);
    assert.equal(stored, null);
  }

  const written = await put(desktopToken, ` ${first} `);
  assert.deepEqual([written.status, written.body], [200, { written: true }]);
  assert.equal(written.headers.get("cache-control"), "no-store");
  assert.ok(stored === first);
  const status = await call(path, { token: kernel.tokens.mcp });
  assert.deepEqual([status.status, status.body], [200, { status: "present" }]);
  const unavailable = await call(path + "/check", check);
  assert.deepEqual([unavailable.status, unavailable.body.error.code], [501, "credential_check_unavailable"]);
  assert.equal(status.headers.get("cache-control"), "no-store");
  assert.deepEqual((await put(kernel.tokens.cli, second)).body, { written: true });
  assert.ok(stored === second);
  fail = true;
  for (const reply of [await put(kernel.tokens.cli, first), await call(path, { token: kernel.tokens.cli })]) {
    assert.deepEqual([reply.status, reply.body.error.code], [503, "credential_unavailable"]);
    assert.ok(!JSON.stringify(reply.body).includes(second));
  }
  fail = false;
  assert.deepEqual((await put(kernel.tokens.cli, null)).body, { written: true });
  assert.equal(stored, null);
  assert.deepEqual((await call(path, { token: kernel.tokens.cli })).body, { status: "absent" });
});

test("/v2/credentials: an independent controller exposes environment credential presence and is read-only", async (t) => {
  const path = "/v2/credentials/mapillary/accessToken";
  const previous = process.env.MAPILLARY_ACCESS_TOKEN;
  process.env.MAPILLARY_ACCESS_TOKEN = "mapillary-env-fixture";
  let serviceReady;
  try {
    serviceReady = service(t);
  } finally {
    if (previous === undefined) delete process.env.MAPILLARY_ACCESS_TOKEN;
    else process.env.MAPILLARY_ACCESS_TOKEN = previous;
  }
  const { kernel, call } = await serviceReady;
  assert.deepEqual((await call(path, { token: kernel.tokens.cli })).body, { status: "present" });
  const reply = await call(path, { token: kernel.tokens.cli, method: "PUT", body: { value: null } });
  assert.deepEqual([reply.status, reply.body.error.code], [501, "credential_store_read_only"]);
});

test("/v2: tokenless callers reach only status; scopes decide the rest; /v1 is unchanged", async (t) => {
  const { kernel, desktopToken, call } = await service(t);
  assert.equal((await call("/v2/status")).body.apiVersion, 2);
  assert.equal((await call("/v2/approvals")).status, 401);
  assert.equal((await call("/v2/approvals", { token: "pko_cli_wrong-token-of-enough-length-000" })).status, 401);
  assert.equal((await call("/health")).status, 200);

  const asked = await call("/v2/approvals", { token: kernel.tokens.mcp, method: "POST", body: { action: "credential.share", summary: "Share", subject: { namespace: "m", credentialId: "t" } } });
  assert.equal(asked.status, 201);
  assert.equal((await call(`/v2/approvals/${asked.body.id}/approve`, { token: kernel.tokens.mcp, method: "POST" })).status, 403);
  const approved = await call(`/v2/approvals/${asked.body.id}/approve`, { token: kernel.tokens.cli, method: "POST" });
  assert.deepEqual([approved.status, approved.body.state, approved.body.decidedBy], [200, "approved", "cli"]);
  assert.equal((await call(`/v2/approvals/${asked.body.id}`, { token: desktopToken })).body.state, "approved");

  const issued = await call("/v2/tokens", { token: kernel.tokens.cli, method: "POST", body: { kind: "mcp" } });
  assert.equal((await call("/v2/status", { token: issued.body.token })).body.principal.kind, "mcp");
  assert.equal((await call("/v2/tokens", { token: issued.body.token, method: "POST", body: { kind: "mcp" } })).status, 403);
  assert.equal((await call("/v2/nope", { token: kernel.tokens.cli })).status, 404);
  assert.equal((await call("/v2/nodes/pairing/open", { method: "POST" })).status, 401);
  assert.equal((await call("/v2/nodes/pairing/open", { method: "POST", token: kernel.tokens.mcp })).status, 403);
  assert.equal((await call("/v2/nodes/pairing")).status, 401);
  assert.equal((await call("/v2/nodes/pairing", { token: kernel.tokens.mcp })).status, 403);
  assert.deepEqual((await call("/v2/nodes/pairing", { token: desktopToken })).body, { open: false });
  assert.equal((await call("/v2/nodes/executors", { token: kernel.tokens.mcp })).status, 403);
  assert.deepEqual((await call("/v2/nodes/executors", { token: kernel.tokens.cli })).body, { executors: [] });
  assert.equal((await call("/v2/nodes/executors/missing/pause", { token: kernel.tokens.cli, method: "POST" })).status, 404);
});

test("/v2: the controller opens and closes the p4 pairing listener", {
  skip: !process.env.PANOONE_P4_WORKER,
}, async (t) => {
  const relay = await createRelayServer();
  const relayPort = await listenOnFetchablePort(relay);
  t.after(() => new Promise((resolve) => relay.close(resolve)));
  const relayBase = `http://127.0.0.1:${relayPort}`;
  const lookup = async (rendezvousId) => {
    const reply = await fetch(`${relayBase}/v2/controllers/lookup`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rendezvousId }),
    });
    return (await reply.json()).controllers;
  };
  const { kernel, desktopToken, call, root, port } = await service(t, {
    workerBinaryPath: process.env.PANOONE_P4_WORKER,
    nodeP4PairingCode: "654321",
    nodeP4RelayBase: relayBase,
  });
  const options = { method: "POST", token: kernel.tokens.cli };
  const opened = await call("/v2/nodes/pairing/open", options);
  assert.equal(opened.status, 200);
  assert.equal(opened.body.code, "654321");
  assert.equal(opened.body.address, "127.0.0.1");
  assert.match(opened.body.fingerprint, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(opened.body.port > 0);
  assert.equal(opened.body.relayRegistered, true);
  const joinUrl = new URL(opened.body.joinUrl);
  assert.equal(joinUrl.protocol, "panoone:");
  assert.equal(joinUrl.hostname, "join");
  assert.equal(joinUrl.searchParams.get("fp"), opened.body.fingerprint);
  assert.equal(joinUrl.searchParams.get("rendezvousId"), opened.body.rendezvousId);
  assert.equal(joinUrl.searchParams.has("code"), false);
  const status = await call("/v2/nodes/pairing", { token: desktopToken });
  assert.equal(status.status, 200);
  const { remainingMs, ...recovered } = status.body;
  assert.ok(remainingMs > 0 && remainingMs <= 600_000);
  assert.deepEqual(recovered, opened.body);
  assert.deepEqual(await lookup(opened.body.rendezvousId), [{
    controllerId: opened.body.controllerId, name: "PanoOne Controller",
    addresses: [`https://127.0.0.1:${opened.body.port}`],
  }]);
  const worker = async (command, target, input) => {
    const executor = spawn(process.env.PANOONE_P4_WORKER, [command, target, "link-node"], { windowsHide: true });
    const exited = once(executor, "close");
    let stdout = "";
    let stderr = "";
    executor.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    executor.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    executor.stdin.end(JSON.stringify(input));
    assert.equal((await exited)[0], 0, stderr);
    return JSON.parse(stdout);
  };
  const paired = await worker("pair-p4", opened.body.joinUrl, { code: opened.body.code });
  assert.equal(paired.fingerprint, opened.body.fingerprint);
  assert.deepEqual((await call("/v2/nodes/pairing/close", options)).body, { open: false });
  assert.deepEqual((await call("/v2/nodes/pairing", { token: desktopToken })).body, { open: false });
  assert.deepEqual(await lookup(opened.body.rendezvousId), []);
  const origin = `https://127.0.0.1:${opened.body.port}`;
  await worker("register-p4", origin, { ...paired, nodeName: "Link Worker", concurrency: 2, network: { mode: "direct" } });
  const list = async () => (await call("/v2/nodes/executors", { token: desktopToken })).body.executors;
  assert.deepEqual((await list()).map(({ nodeId, nodeName, concurrency }) => [nodeId, nodeName, concurrency]), [
    ["link-node", "Link Worker", 2],
  ]);
  for (const directive of ["pause", "resume", "drain", "stop"]) {
    const changed = await call(`/v2/nodes/executors/link-node/${directive}`, { method: "POST", token: desktopToken });
    assert.deepEqual([changed.status, changed.body], [200, { nodeId: "link-node", directive }]);
    assert.equal((await list())[0].directive, directive);
    const heartbeat = await worker("heartbeat-p4", origin, { ...paired, activeLeases: [], stats: {} });
    assert.deepEqual(heartbeat.directives, [directive]);
  }
  const reopened = await call("/v2/nodes/pairing/open", options);
  assert.equal(reopened.body.port, opened.body.port);
  assert.equal(reopened.body.fingerprint, opened.body.fingerprint);
  assert.notEqual(reopened.body.rendezvousId, opened.body.rendezvousId);
  if (process.env.PANOONE_P4_TUI) {
    const tui = async (action) => {
      const { stdout } = await promisify(execFile)(process.env.PANOONE_P4_TUI,
        ["--server", `http://127.0.0.1:${port}`, "workers", "pairing", action], {
          windowsHide: true, env: { ...process.env, PANOONE_KERNEL_DIR: join(root, "kernel") },
        });
      return JSON.parse(stdout);
    };
    const openedFromCli = await tui("open");
    assert.equal(openedFromCli.fingerprint, opened.body.fingerprint);
    assert.equal(openedFromCli.code, "654321");
    assert.deepEqual(await tui("close"), { open: false });
  }
});

test("/v2: the controller refuses to reuse the legacy code for p4", async (t) => {
  const { kernel, call } = await service(t, { distributedPairingCode: "246810", nodeP4PairingCode: "246810" });
  const reply = await call("/v2/nodes/pairing/open", { method: "POST", token: kernel.tokens.cli });
  assert.equal(reply.status, 400);
  assert.equal(reply.body.error.code, "pairing_code_reused");
});

test("/v2: the service takes the desktop token from its environment and keeps token files per port while it listens", async (t) => {
  const root = temp(t, "panoone-v2-env-");
  const kernelDir = join(root, "kernel");
  const desktopToken = `desktop-env-token-${"y".repeat(32)}`;
  process.env.PANOONE_KERNEL_TOKEN = desktopToken;
  process.env.PANOONE_DESKTOP_CREDENTIAL_BROKER = JSON.stringify({ port: 8765, token: `pko_credential_${"c".repeat(43)}` });
  t.after(() => {
    delete process.env.PANOONE_KERNEL_TOKEN;
    delete process.env.PANOONE_DESKTOP_CREDENTIAL_BROKER;
  });
  const server = createServer({ areaJobStateFile: join(root, "state", "area.json"), distributedStateFile: join(root, "state", "jobs.json"), configDir: join(root, "config"), kernelDir });
  const port = await listenOnFetchablePort(server);
  assert.equal(process.env.PANOONE_KERNEL_TOKEN, undefined);
  assert.equal(process.env.PANOONE_DESKTOP_CREDENTIAL_BROKER, undefined);
  const status = async (token) => (await (await fetch(`http://127.0.0.1:${port}/v2/status`, { headers: { authorization: `Bearer ${token}` } })).json()).principal?.kind;
  const files = tokenFilePaths(kernelDir, port);
  assert.equal(await status(desktopToken), "desktop");
  assert.equal(await status(readFileSync(files.cli, "utf8").trim()), "cli");
  assert.equal(await status(readFileSync(files.mcp, "utf8").trim()), "mcp");
  await server.shutdownAreaJobs();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  assert.ok(!existsSync(files.cli) && !existsSync(files.mcp));
});

test("kernel: token files are removed at close only while they are still this run's", (t) => {
  const kernelDir = temp(t, "panoone-kernel-dir-");
  const first = createKernelService({ kernelDir, configDir: kernelDir });
  const second = createKernelService({ kernelDir, configDir: kernelDir });
  const files = first.writeTokenFiles(8787);
  second.writeTokenFiles(8787);
  first.removeTokenFiles();
  assert.equal(readFileSync(files.cli, "utf8").trim(), second.tokens.cli);
  second.removeTokenFiles();
  assert.ok(!existsSync(files.cli));
  assert.equal(createKernelService({ configDir: kernelDir }).writeTokenFiles(8787), null);
  assert.equal(defaultKernelDir({ LOCALAPPDATA: "/local" }, "win32"), join("/local", "PanoOne", "kernel"));
  assert.equal(defaultKernelDir({ XDG_STATE_HOME: "/state" }, "linux"), join("/state", "panoone", "kernel"));
  assert.equal(defaultKernelDir({ PANOONE_KERNEL_DIR: "/k" }, "linux"), "/k");
});

test("/v2: the Host and Origin checks refuse DNS rebinding and other sites", async (t) => {
  const { port, kernel, call } = await service(t);
  const raw = (headers) => new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/v2/status", headers }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(await raw({ host: "evil.example:80" }), 403);
  assert.equal(await raw({ host: `localhost:${port}` }), 200);
  assert.equal(await raw({ host: `127.0.0.1:${port + 1}` }), 403);
  assert.equal((await call("/v2/status", { headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await call("/v2/approvals", { token: kernel.tokens.cli, headers: { origin: "http://127.0.0.1:1420" } })).status, 200);
});

test("/v2: a browser code becomes an HttpOnly session cookie that works only from the UI's origin", async (t) => {
  const { kernel, call } = await service(t);
  const { code } = (await call("/v2/tokens", { token: kernel.tokens.cli, method: "POST", body: { kind: "browser-code" } })).body;
  const session = await call("/v2/session", { method: "POST", body: { code } });
  const cookie = session.headers.get("set-cookie");
  assert.match(cookie, /^panoone_session=[^;]+; HttpOnly; SameSite=Strict; Path=\/v2$/);
  assert.equal((await call("/v2/session", { method: "POST", body: { code } })).status, 401);
  const value = cookie.split(";")[0];
  const fromUi = await call("/v2/status", { headers: { cookie: value, origin: "http://127.0.0.1:1420" } });
  assert.equal(fromUi.body.principal.kind, "browser");
  assert.equal(fromUi.headers.get("access-control-allow-credentials"), "true");
  assert.equal((await call("/v2/status", { headers: { cookie: value } })).body.principal, null);
});

test("/v2: policy reload confirms a diff, and events stream approval changes", async (t) => {
  const { root, kernel, call, port } = await service(t);
  const events = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await fetch(`http://127.0.0.1:${port}/v2/events`, { headers: { authorization: `Bearer ${kernel.tokens.cli}` }, signal: controller.signal });
  assert.equal(stream.headers.get("content-type"), "text/event-stream; charset=utf-8");
  const reading = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of stream.body) {
      for (const line of decoder.decode(chunk).split("\n")) if (line.startsWith("event: ")) events.push(line.slice(7));
      if (events.includes("policy.changed")) return;
    }
  })().catch(() => {});

  mkdirSync(join(root, "config"), { recursive: true });
  writeFileSync(join(root, "config", "approvals.yml"), `trustedModuleDirs:\n  - ${JSON.stringify(join(root, "modules"))}\n`);
  const policy = await call("/v2/policy", { token: kernel.tokens.mcp });
  assert.deepEqual(policy.body.file.diff.trustedModuleDirs.added, [join(root, "modules")]);
  assert.equal((await call("/v2/policy/reload", { token: kernel.tokens.mcp, method: "POST", body: { digest: policy.body.file.digest } })).status, 403);
  assert.equal((await call("/v2/policy/reload", { token: kernel.tokens.cli, method: "POST", body: { digest: "stale" } })).status, 409);
  await call("/v2/approvals", { token: kernel.tokens.mcp, method: "POST", body: { action: "module.load", subject: { sha256: SHA, path: join(root, "m.py") } } });
  const reloaded = await call("/v2/policy/reload", { token: kernel.tokens.cli, method: "POST", body: { digest: policy.body.file.digest } });
  assert.deepEqual(reloaded.body.policy.trustedModuleDirs, [join(root, "modules")]);
  await Promise.race([reading, new Promise((resolve) => setTimeout(resolve, 2000))]);
  assert.deepEqual(events, ["approval.requested", "policy.changed"]);
});

test("/v2: recorded approvals are listed to readers and withdrawn by people only", async (t) => {
  const { root, kernel, desktopToken, call } = await service(t);
  const asked = await call("/v2/approvals", { token: kernel.tokens.mcp, method: "POST", body: { action: "module.load", summary: "Load m.py", subject: { sha256: SHA, path: join(root, "m.py") } } });
  assert.equal((await call(`/v2/approvals/${asked.body.id}/approve`, { token: desktopToken, method: "POST" })).status, 200);
  const listed = await call("/v2/approvals/recorded", { token: kernel.tokens.mcp });
  assert.deepEqual(listed.body.recorded.map((record) => [record.action, record.sha256, record.path, record.summary, record.decidedBy]), [["module.load", SHA, join(root, "m.py"), "Load m.py", "desktop"]]);

  const route = `/v2/approvals/recorded/module.load/${SHA}`;
  assert.equal((await call(route, { token: kernel.tokens.mcp, method: "DELETE" })).status, 403);
  assert.equal((await call(`/v2/approvals/recorded/module.load/${"e".repeat(64)}`, { token: kernel.tokens.cli, method: "DELETE" })).status, 404);
  assert.equal((await call(`/v2/approvals/recorded/credential.share/${SHA}`, { token: kernel.tokens.cli, method: "DELETE" })).status, 400);
  const withdrawn = await call(route, { token: kernel.tokens.cli, method: "DELETE" });
  assert.deepEqual([withdrawn.status, withdrawn.body.withdrawnBy], [200, "cli"]);
  assert.deepEqual((await call("/v2/approvals/recorded", { token: kernel.tokens.cli })).body.recorded, []);
  const again = await call("/v2/approvals", { token: kernel.tokens.mcp, method: "POST", body: { action: "module.load", subject: { sha256: SHA, path: join(root, "m.py") } } });
  assert.equal(again.body.state, "pending");
});

test("/v2/acquisitions: a standalone body may list 20,000 IDs while other bodies keep 64 KiB", async (t) => {
  const root = temp(t, "panoone-standalone-body-");
  const kernel = createKernelService({ configDir: join(root, "config") });
  const received = [];
  const acquisitions = {
    findIds(body) { received.push(body.ids.length); return null; },
    submit() { throw new Error("a project acquisition body over 64 KiB must be refused first"); },
  };
  const api = createKernelApi({ kernel, acquisitions });
  const server = createHttpServer((request, response) => {
    api.handle(request, response, new URL(request.url, "http://127.0.0.1"));
  });
  const port = await listenOnFetchablePort(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    api.close();
  });
  const ids = Array.from({ length: 20000 }, (_, index) => `pano${String(index).padStart(18, "0")}`);
  const post = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST", body: JSON.stringify(body),
    headers: { authorization: `Bearer ${kernel.tokens.mcp}`, "content-type": "application/json" },
  });
  const found = await post("/v2/acquisitions/find", { namespace: "gsv", ids });
  assert.equal(found.status, 200);
  assert.deepEqual(await found.json(), { task: null });
  assert.deepEqual(received, [20000]);
  const project = await post("/v2/projects/project-1/acquisitions", { ids });
  assert.equal(project.status, 413);
});
