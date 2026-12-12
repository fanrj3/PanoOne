import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { networkInterfaces } from "node:os";

const DEFAULT_RELAY_URL = "https://api.rjfan.org/panoon/discovery/v1/controllers/register";
const TTL_SECONDS = 120;
const RELAY_REQUEST_TIMEOUT_MS = 5000;
const DIRECT_HTTP_AGENT = new http.Agent({ keepAlive: true, proxyEnv: {} });
const DIRECT_HTTPS_AGENT = new https.Agent({ keepAlive: true, proxyEnv: {} });

// Keep registration usable even when a service is started with --jitless:
// fetch/undici needs WebAssembly to parse HTTP responses. Node's global HTTP
// agents can also inherit NODE_USE_ENV_PROXY, so use explicit direct agents.
function relayRequest(url, { method = "GET", headers = {}, body, signal } = {}) {
  const target = new URL(url);
  const transport = target.protocol === "https:" ? https : target.protocol === "http:" ? http : null;
  if (!transport) throw new Error(`unsupported relay URL protocol: ${target.protocol}`);
  return new Promise((resolve, reject) => {
    let settled = false;
    let timeout;
    const abort = () => {
      const reason = signal?.reason instanceof Error ? signal.reason : new Error("relay request aborted");
      finish(reason);
    };
    const cleanup = () => {
      if (timeout) clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    };
    const finish = (error, response) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        request.destroy(error);
        reject(error);
      } else {
        resolve(response);
      }
    };
    const agent = target.protocol === "https:" ? DIRECT_HTTPS_AGENT : DIRECT_HTTP_AGENT;
    const request = transport.request(target, { method, headers, agent }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("error", error => finish(error));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const status = response.statusCode ?? 0;
        finish(null, {
          ok: status >= 200 && status < 300,
          status,
          headers: response.headers,
          text: async () => text,
          json: async () => JSON.parse(text),
        });
      });
    });
    request.once("error", error => finish(error));
    timeout = setTimeout(() => finish(new Error("relay request timed out")), RELAY_REQUEST_TIMEOUT_MS);
    if (signal) {
      if (signal.aborted) {
        abort();
        return;
      }
      signal.addEventListener("abort", abort, { once: true });
    }
    if (body !== undefined) request.write(body);
    request.end();
  });
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function lookupKey(pairingCode) {
  return crypto.createHash("sha256").update(`panoon-relay-v1:${pairingCode}`).digest("hex");
}

function registrationUrl(value) {
  const configured = String(value ?? "").trim();
  if (!configured || configured === "0" || configured.toLowerCase() === "off") return null;
  try {
    const url = new URL(configured);
    if (/\/controllers\/(register|lookup)\/?$/.test(url.pathname)) {
      url.pathname = url.pathname.replace(/\/controllers\/(register|lookup)\/?$/, "/controllers/register");
      return url.toString();
    }
  } catch { /* Preserve custom values so the request reports invalid URLs. */ }
  return configured;
}

function addresses(port) {
  const configured = String(process.env.PANOON_DISCOVERY_ADVERTISE_ADDRESSES ?? "").split(",").map(value => value.trim()).filter(Boolean);
  const values = configured.length ? configured : Object.values(networkInterfaces()).flat()
    .filter(item => item?.family === "IPv4" && !item.internal)
    .map(item => item.address);
  return [...new Set(values)].slice(0, 16).map(address => `http://${address}:${port}`);
}

export function createRelayAnnouncer({ controllerId, controllerName: initialControllerName, protocolVersion = "p3.2", httpPort, pairingCode, deviceId, fingerprint, publicKey, privateKey, relayUrl = process.env.PANOON_DISCOVERY_RELAY_URL || DEFAULT_RELAY_URL, fetchImpl, now = () => Date.now() } = {}) {
  const registerUrl = registrationUrl(relayUrl);
  if (!registerUrl || !controllerId || !pairingCode || !deviceId || !fingerprint || !publicKey || !privateKey) return null;
  let enabled = false;
  let timer = null;
  let closed = false;
  let controllerName = initialControllerName;
  let privateKeyObject;
  try { privateKeyObject = crypto.createPrivateKey({ key: Buffer.from(privateKey, "base64"), format: "der", type: "pkcs8" }); }
  catch { return null; }
  async function announce() {
    if (closed || !enabled) return;
    const issuedAtMillis = now();
    const payload = {
      schemaVersion: 1,
      controllerId,
      deviceId,
      fingerprint,
      controllerName: [...String(controllerName || "PanoOne Controller")].slice(0, 80).join(""),
      protocolVersion,
      lookupKey: lookupKey(pairingCode),
      addresses: addresses(httpPort),
      ttlSeconds: TTL_SECONDS,
      issuedAtMillis,
    };
    const signature = crypto.sign(null, Buffer.from(canonicalJson(payload)), privateKeyObject).toString("base64");
    try {
      const request = fetchImpl ?? relayRequest;
      const response = await request(registerUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...payload, publicKey, signature }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`relay HTTP ${response.status}`);
    } catch (error) {
      process.stderr.write(`[panoon-relay] registration unavailable: ${String(error?.message ?? error)}\n`);
    }
  }
  function setEnabled(value) {
    enabled = Boolean(value);
    if (!enabled) return;
    void announce();
    if (!timer) timer = setInterval(() => void announce(), 30_000);
    timer.unref?.();
  }
  return {
    setEnabled,
    setControllerName(value) {
      controllerName = value;
      if (enabled) void announce();
    },
    close() { closed = true; enabled = false; if (timer) clearInterval(timer); timer = null; },
    announce,
  };
}

export function createP4Relay(relayBase, advertisedOrigins) {
  if (!relayBase) return undefined;
  const base = new URL(relayBase);
  if (base.username || base.password || base.search || base.hash
      || (base.protocol !== "https:" && !(base.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)))) {
    throw new Error("the p4 relay requires an HTTPS base URL");
  }
  let announcement;
  function post(action, body, token) {
    const url = new URL(base);
    url.pathname = `${base.pathname.replace(/\/$/, "")}/v2/controllers/${action}`;
    return relayRequest(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  }
  async function close() {
    if (!announcement) return;
    const { rendezvousId, token } = announcement;
    announcement = undefined;
    await post("close", { rendezvousId }, token).catch(() => {});
  }
  return {
    close,
    async register({ rendezvousId, controllerId, name, address, port }) {
      await close();
      // Only advertise the addresses the controller explicitly selected.
      const addresses = advertisedOrigins ?? (["0.0.0.0", "::"].includes(address) ? []
        : [`https://${address.includes(":") ? `[${address}]` : address}:${port}`]);
      if (!addresses.length) return false;
      const token = crypto.randomBytes(32).toString("base64url");
      // Keep the token even if the response is lost, so close can revoke it.
      announcement = { rendezvousId, token };
      try {
        return (await post("register", { rendezvousId, controllerId, name, addresses }, token)).ok;
      } catch {
        return false;
      }
    },
  };
}
