import { spawn } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import Ajv2020 from "ajv/dist/2020.js";
import { writeTokenFile } from "../kernel-api/principals.js";
import { getLogger } from "../observability/logger.js";
import { observeStderr } from "../observability/stderr.js";
import { getContext } from "../observability/context.js";
import { MAX_ARTIFACT_BYTES } from "../util/env.js";
import { sanitizeRelativeArtifactName } from "./artifacts.js";
import { createNodeP4Groups } from "./node-p4-groups.js";

const NODE_SCHEMA = "urn:panoone:schema:node-p4-1";
const MAX_BODY = 8192;
const MAX_RESULT_BODY = 1024 * 1024;
const PAIR_START = "/v2/nodes/pair/start";
const PAIR_CONFIRM = "/v2/nodes/pair/confirm";
const REGISTER = "/v2/nodes/executors/register";
const EXECUTOR_ROUTE = /^\/v2\/nodes\/executors\/([A-Za-z0-9_-]{1,128})\/(heartbeat|leave|groups\/lease|groups\/([A-Za-z0-9_-]{1,128})\/input)$/;
const TASK_ROUTE = /^\/v2\/nodes\/executors\/([A-Za-z0-9_-]{1,128})\/tasks\/([A-Za-z0-9_-]{1,128})\/(start|result)$/;
const ARTIFACT_ROUTE = /^\/v2\/nodes\/executors\/([A-Za-z0-9_-]{1,128})\/tasks\/([A-Za-z0-9_-]{1,128})\/artifacts\/(.+)$/;
const LEASE_SECONDS = 60;

function validators() {
  const ajv = new Ajv2020({ strict: true, strictTypes: false, strictRequired: false });
  for (const filename of ["fetch-plan-1.json", "node-p4-1.json"]) {
    ajv.addSchema(JSON.parse(readFileSync(new URL(`../../schemas/${filename}`, import.meta.url), "utf8")));
  }
  return Object.fromEntries(["pairingStart", "pairingConfirm", "registerRequest",
    "heartbeat", "leaseRequest", "leaseResult", "taskStart", "taskResult", "leave"].map((name) => [
    name, ajv.getSchema(`${NODE_SCHEMA}#/$defs/${name}`),
  ]));
}

function nodeRoute(method, url) {
  if (method === "PUT") {
    const [, nodeId, taskId, rawName] = ARTIFACT_ROUTE.exec(url) ?? [];
    if (rawName) return { nodeId, taskId, rawName };
  }
  const [, nodeId, action, groupId] = EXECUTOR_ROUTE.exec(url) ?? [];
  if (groupId && method === "GET") return { nodeId, groupId };
  if (method !== "POST") return undefined;
  switch (url) {
    case PAIR_START: return { schema: "pairingStart", invalid: "invalid_pairing_request" };
    case PAIR_CONFIRM: return { schema: "pairingConfirm", invalid: "invalid_pairing_request" };
    case REGISTER: return { schema: "registerRequest", invalid: "invalid_registration" };
  }
  if (action === "heartbeat") return { nodeId, schema: "heartbeat", invalid: "invalid_heartbeat" };
  if (action === "leave") return { nodeId, schema: "leave", invalid: "invalid_leave_request" };
  if (action === "groups/lease") return { nodeId, schema: "leaseRequest", invalid: "invalid_lease_request" };
  const task = TASK_ROUTE.exec(url);
  if (task) {
    const [, nodeId, taskId, operation] = task;
    return {
      nodeId, taskId, schema: operation === "start" ? "taskStart" : "taskResult",
      invalid: `invalid_task_${operation}`,
    };
  }
  return undefined;
}

function pairingHelper(workerBinary) {
  const logger = getLogger();
  const child = spawn(workerBinary, ["pairing-helper"], {
    windowsHide: true, env: { ...process.env, ...logger.childEnvironment() },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = [];
  const lines = createInterface({ input: child.stdout });
  let failure;
  const fail = (error) => {
    failure ??= error;
    for (const request of pending.splice(0)) request.reject(failure);
  };
  child.on("error", fail);
  child.stdin.on("error", fail);
  const finished = new Promise((resolve) => child.once("close", () => {
    fail(new Error("p4 pairing helper exited"));
    resolve();
  }));
  observeStderr(child.stderr, logger, child.pid, getContext());
  lines.on("line", (line) => {
    const request = pending.shift();
    if (!request) return;
    try {
      const message = JSON.parse(line);
      if (message.error) request.reject(new Error(message.error));
      else request.resolve(message.result);
    } catch {
      request.reject(new Error("p4 pairing helper returned invalid JSON"));
    }
  });
  return {
    call(request) {
      if (failure) return Promise.reject(failure);
      if (pending.length >= 32) return Promise.reject(new Error("p4 pairing helper is busy"));
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
        child.stdin.write(`${JSON.stringify(request)}\n`);
      });
    },
    async close() {
      child.stdin.end();
      await finished;
      lines.close();
    },
  };
}

async function loadIdentity(helper, stateDir) {
  const path = stateDir && join(stateDir, "identity.json");
  if (path) {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const identity = await helper.call({ op: "identity" });
  if (path) writeTokenFile(path, JSON.stringify(identity));
  return identity;
}

function tokenHash(token) {
  return createHash("sha256").update(token).digest();
}

async function bodyOf(request, limit) {
  const bytes = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error("p4 node request is too large");
    bytes.push(chunk);
  }
  return JSON.parse(Buffer.concat(bytes).toString("utf8"));
}

function artifactRequest(req, rawName) {
  let name;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    return undefined;
  }
  const leaseId = req.headers["x-panoon-lease-id"];
  const sha256 = req.headers["x-panoon-sha256"];
  const length = req.headers["content-length"];
  if (name !== sanitizeRelativeArtifactName(name) || /[\u0000-\u001f?#]/u.test(name)
      || name.split("/").some((part) => part.endsWith(".") || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part))
      || !/^[A-Za-z0-9_-]{1,128}$/.test(leaseId ?? "")
      || !/^[a-f0-9]{64}$/.test(sha256 ?? "") || !/^[0-9]+$/.test(length ?? "")) return undefined;
  return { name, leaseId, sha256, size: Number(length) };
}

async function stageArtifact(req, path, artifact) {
  const hash = createHash("sha256");
  let size = 0;
  async function* chunks() {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > artifact.size) throw new Error("artifact exceeds declared size");
      hash.update(chunk);
      yield chunk;
    }
  }
  await writeFile(path, chunks(), { flag: "wx", mode: 0o600 });
  return size === artifact.size && hash.digest("hex") === artifact.sha256;
}

export async function startNodeP4Pairing({ workerBinary, stateDir, host = "127.0.0.1", port = 0, now = Date.now }) {
  const validate = validators();
  const helper = pairingHelper(workerBinary);
  const credentials = new Map();
  const executors = new Map();
  const removeArtifact = (path) => rm(path, { force: true }).catch(() => {});
  const groups = createNodeP4Groups({
    now, leaseMillis: LEASE_SECONDS * 1000, validateLease: validate.leaseResult,
    discardArtifact: removeArtifact,
  });
  let stagingDir;
  const artifactDir = () => stagingDir ??= (async () => {
    const parent = stateDir ?? tmpdir();
    await mkdir(parent, { recursive: true });
    return mkdtemp(join(parent, "p4-uploads-"));
  })();
  function authenticates(nodeId, token) {
    const expected = credentials.get(nodeId);
    return Boolean(expected && typeof token === "string" && token.length === 43
      && timingSafeEqual(expected, tokenHash(token)));
  }
  let server;
  try {
    const identity = await loadIdentity(helper, stateDir);
    const certificate = new X509Certificate(identity.certificate);
    const fingerprint = tokenHash(certificate.raw).toString("base64url");
    const controllerId = fingerprint;
    const send = (res, status, value) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(value));
    };
    server = createServer({
      cert: identity.certificate, key: identity.privateKey, minVersion: "TLSv1.3",
      requestTimeout: 15000, headersTimeout: 5000,
    }, async (req, res) => {
      const route = nodeRoute(req.method, req.url);
      if (!route) return send(res, 404, { error: "not_found" });
      const { groupId, taskId, rawName, schema, invalid } = route;
      const registering = schema === "registerRequest";
      let body;
      if (schema) {
        try {
          body = await bodyOf(req, schema === "taskResult" ? MAX_RESULT_BODY : MAX_BODY);
        } catch {
          return send(res, 400, { error: invalid });
        }
        const protocolVersion = body?.protocolVersion;
        if (registering && typeof protocolVersion === "string"
            && /^p[0-9]+\.[0-9]+$/.test(protocolVersion) && protocolVersion !== "p4.0") {
          return send(res, 426, { error: "upgrade_required", protocolVersion: "p4.0" });
        }
        if (!validate[schema](body)) return send(res, 400, { error: invalid });
      }
      if (registering || route.nodeId) {
        const nodeId = route.nodeId ?? body.nodeId;
        const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization)?.[1];
        if (!authenticates(nodeId, token)) return send(res, 401, { error: "node_credential_required" });
        if (registering) {
          const previous = executors.get(nodeId);
          const heartbeat = previous?.heartbeat ?? { activeLeases: [], stats: {} };
          executors.set(nodeId, { registration: body, heartbeat, lastSeenAt: now(), directive: previous?.directive });
          return send(res, 200, {
            compatible: true, controllerId, leaseSeconds: LEASE_SECONDS,
            endpoints: {
              heartbeat: `/v2/nodes/executors/${nodeId}/heartbeat`,
              lease: `/v2/nodes/executors/${nodeId}/groups/lease`,
            },
          });
        }
        const executor = executors.get(nodeId);
        if (!executor) return send(res, 404, { error: "executor_not_registered" });
        if (rawName) {
          const artifact = artifactRequest(req, rawName);
          if (!artifact) return send(res, 400, { error: "invalid_artifact" });
          if (artifact.size > MAX_ARTIFACT_BYTES) return send(res, 413, { error: "artifact_too_large" });
          if (!groups.canUpload(nodeId, taskId, artifact.leaseId)) {
            return send(res, 409, { error: "task_lease_conflict" });
          }
          let path;
          try {
            path = join(await artifactDir(), randomUUID());
            if (!await stageArtifact(req, path, artifact)) {
              await removeArtifact(path);
              return send(res, 400, { error: "artifact_checksum_mismatch" });
            }
            const { name, size, sha256, leaseId } = artifact;
            if (!groups.acceptArtifact(nodeId, taskId, leaseId, { name, size, sha256, path })) {
              await removeArtifact(path);
              return send(res, 409, { error: "task_lease_conflict" });
            }
            return send(res, 201, { name, size, sha256 });
          } catch {
            if (path) await removeArtifact(path);
            return send(res, 500, { error: "artifact_write_failed" });
          }
        }
        if (groupId) {
          const input = groups.input(nodeId, groupId);
          return input ? send(res, 200, input) : send(res, 404, { error: "group_not_leased" });
        }
        if (schema === "leaseRequest") {
          if (executor.directive && executor.directive !== "resume") return send(res, 204);
          const lease = groups.lease(executor.registration, body.capacity);
          return lease ? send(res, 200, lease) : send(res, 204);
        }
        if (schema === "leave") {
          credentials.delete(nodeId);
          executors.delete(nodeId);
          groups.release(nodeId);
          return send(res, 204);
        }
        if (taskId) {
          const accepted = schema === "taskStart"
            ? groups.start(nodeId, taskId, body.leaseId)
            : groups.result(nodeId, taskId, body);
          return accepted ? send(res, 204) : send(res, 409, { error: "task_lease_conflict" });
        }
        executor.heartbeat = body;
        executor.lastSeenAt = now();
        if (executor.directive !== "stop") groups.renew(nodeId, body.activeLeases);
        return send(res, 200, { directives: executor.directive ? [executor.directive] : [] });
      }
      try {
        if (req.url === PAIR_START) {
          return send(res, 200, await helper.call({ op: "start", ...body, certificateFingerprint: fingerprint }));
        }
        const { nodeId, nodeCredential, confirmation } = await helper.call({ op: "confirm", ...body });
        credentials.set(nodeId, tokenHash(nodeCredential));
        executors.delete(nodeId);
        groups.release(nodeId);
        return send(res, 200, { nodeCredential, confirmation });
      } catch {
        return send(res, 403, { error: "pairing_refused" });
      }
    });
    const listening = once(server, "listening");
    server.listen(port, host);
    await listening;
    let closing;
    return {
      address: server.address(),
      fingerprint,
      controllerId,
      open: (fixedCode) => helper.call({ op: "open", fixedCode }),
      windowStatus: () => helper.call({ op: "status" }),
      closeWindow: () => helper.call({ op: "close" }),
      authenticates,
      enqueueJob: groups.enqueue,
      jobResults: groups.results,
      discardJob: groups.discard,
      registeredExecutors: () => structuredClone([...executors.values()].map(({ registration }) => registration)),
      listExecutors: () => structuredClone([...executors.values()].map(({ registration, heartbeat, lastSeenAt, directive }) =>
        ({ ...registration, ...heartbeat, lastSeenAt, directive }))),
      setDirective(nodeId, directive) {
        const executor = executors.get(nodeId);
        if (!executor) return false;
        executor.directive = directive;
        return true;
      },
      executorStatus: (nodeId) => {
        const executor = executors.get(nodeId);
        if (executor) return structuredClone({ ...executor.heartbeat, lastSeenAt: executor.lastSeenAt });
      },
      close: () => closing ??= (async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await helper.close();
      })(),
    };
  } catch (error) {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    await helper.close();
    throw error;
  }
}
