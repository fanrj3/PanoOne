// The egress gateway (design §7.7): plugin HTTP goes through loopback HTTP/1.1
// servers in worker threads, each with its own port and connection pools, so
// the kernel's event loop does not carry it. A plugin gets the ports it may use
// and spreads its requests across them (F-033: one thread adds tens of
// milliseconds at 512 requests in flight; four stay within budget). Its
// concurrency and rate limits are split across its threads, and a Retry-After
// hold seen by one thread is passed to the others. See egress-gateway-worker.js
// for the request format.
import { randomBytes } from "node:crypto";
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { validateCollectionProxy } from "../network-proxy.js";

/** Worker threads a gateway starts by default: four, or fewer on smaller machines. */
export const DEFAULT_GATEWAY_THREADS = Math.max(1, Math.min(4, availableParallelism()));

/** A plugin's gateway policy from its manifest: allowed hosts, injectable secrets, politeness. */
export function gatewayPolicy(manifest, { defaultMaxConcurrency = 512 } = {}) {
  const sources = manifest.contributes?.sources ?? [];
  const limits = sources.map((source) => source.politeness?.maxConcurrency).filter(Number.isInteger);
  const rates = {};
  for (const source of sources) {
    for (const [host, { requestsPerSecond } = {}] of Object.entries(source.politeness?.hosts ?? {})) {
      if (requestsPerSecond) rates[host] = Math.min(rates[host] ?? Infinity, requestsPerSecond);
    }
  }
  return {
    hosts: manifest.permissions?.network?.hosts ?? [],
    inject: manifest.permissions?.secrets?.inject ?? [],
    maxConcurrency: limits.length ? Math.max(...limits) : defaultMaxConcurrency,
    rates,
  };
}

/** Thread `index`'s part of a policy shared by `count` threads: the limits are split so that they add up to the plugin's. */
export function threadPolicy(policy, index, count) {
  const maxConcurrency = Math.floor(policy.maxConcurrency / count) + (index < policy.maxConcurrency % count ? 1 : 0);
  const rates = Object.fromEntries(Object.entries(policy.rates ?? {}).map(([host, rate]) => [host, rate / count]));
  return { ...policy, maxConcurrency, rates };
}

export class EgressGateway {
  #options;
  #workers = [];
  #urls = [];
  #acks = new Map();
  #nextAck = 1;
  #registered = new Map(); // pluginId → the number of threads it uses

  /**
   * @param options.network `{ proxyUrl, noProxy, inheritEnvironment }`, using the controller proxy when requested.
   * @param options.fixtureOrigin Tests only: send targets to this loopback fixture server (PANOONE_TEST_FIXTURE_ORIGIN).
   * @param options.log `(level, event, fields)`; each request is logged as `egress.request`.
   * @param options.headersTimeoutMs / bodyTimeoutMs Upstream timeouts (30 s / 60 s).
   * @param options.threads Worker threads (DEFAULT_GATEWAY_THREADS).
   */
  constructor({ network = {}, fixtureOrigin = null, desktopCredentialBroker = null, log, headersTimeoutMs, bodyTimeoutMs, threads = DEFAULT_GATEWAY_THREADS } = {}) {
    this.#options = { network, fixtureOrigin, desktopCredentialBroker, log, headersTimeoutMs, bodyTimeoutMs, threads: Math.max(1, threads) };
  }

  /** The first thread's base URL, once started. */
  get url() {
    return this.#urls[0] ?? null;
  }

  /** Every thread's base URL, once started. */
  get urls() {
    return [...this.#urls];
  }

  async start() {
    if (this.#workers.length) return this.url;
    const { network, fixtureOrigin, desktopCredentialBroker, headersTimeoutMs, bodyTimeoutMs, threads } = this.#options;
    const workerData = Object.fromEntries(Object.entries({ network, fixtureOrigin, desktopCredentialBroker, headersTimeoutMs, bodyTimeoutMs }).filter(([, value]) => value !== undefined));
    this.#workers = Array.from({ length: threads }, () => new Worker(new URL("./egress-gateway-worker.js", import.meta.url), { workerData }));
    const ports = await Promise.all(this.#workers.map((worker, index) => new Promise((resolve, reject) => {
      worker.once("error", reject);
      worker.on("message", (message) => {
        if (message.type === "listening") resolve(message.port);
        else if (message.type === "log") for (const line of message.lines) this.#options.log?.("info", "egress.request", line);
        else if (message.type === "hold") this.#workers.forEach((other, at) => at !== index && other.postMessage(message));
        else if (message.type === "ack") this.#acks.get(message.ack)?.();
        else if (message.type === "stopped") this.#acks.get(`stop:${index}`)?.();
      });
      worker.on("error", (error) => this.#options.log?.("error", "egress.worker_failed", { message: error.message }));
    })));
    this.#urls = ports.map((port) => `http://127.0.0.1:${port}`);
    return this.url;
  }

  /**
   * Allows a plugin through the gateway with `policy` (`gatewayPolicy(manifest)`) and its injectable secret values.
   * The plugin uses as many threads as its concurrency limit allows, each with its share of the limits.
   */
  register(pluginId, policy, secrets = {}) {
    const count = Math.max(1, Math.min(this.#options.threads, policy.maxConcurrency));
    this.#registered.set(pluginId, count);
    return this.#post((index) => (index < count
      ? { type: "register", pluginId, policy: threadPolicy(policy, index, count), secrets }
      : { type: "unregister", pluginId }));
  }

  /** Replaces a registered plugin's injectable secret values, for example after the user changes a token. */
  setSecrets(pluginId, secrets) {
    return this.#post({ type: "secrets", pluginId, secrets });
  }

  /** Removes a plugin and revokes its tokens. */
  unregister(pluginId) {
    this.#registered.delete(pluginId);
    return this.#post({ type: "unregister", pluginId });
  }

  /** Applies new proxy settings to requests that start from now on. */
  setNetwork(network) {
    this.#options.network = network;
    return this.#post({ type: "network", network });
  }

  /** Delivers request log lines the threads have not sent yet (they batch them for up to 100 ms). */
  flushLog() {
    return this.#post({ type: "flush" });
  }

  /** Issues a new token for a plugin process, revoking the previous one. */
  issueToken(pluginId) {
    const token = randomBytes(32).toString("hex");
    this.#post({ type: "token", pluginId, token });
    return token;
  }

  /** Runs one plugin call with a separate egress token and proxy route. Null selects direct. */
  async withProxy(pluginId, proxyUrl, call) {
    if (!this.#registered.has(pluginId)) throw new Error("the plugin has no egress gateway");
    const validated = proxyUrl === null ? null : validateCollectionProxy(proxyUrl);
    const token = randomBytes(32).toString("hex");
    await this.#post({ type: "scopedToken", pluginId, token, proxyUrl: validated });
    try {
      return await call(token);
    } finally {
      if (this.#workers.length) await this.#post({ type: "revokeToken", token });
    }
  }

  /**
   * The environment a plugin process gets for the gateway: the URLs of the
   * threads it uses (PANOONE_EGRESS_URLS, comma-separated, to spread requests
   * across; PANOONE_EGRESS_URL is the first) and a new token. Empty for plugins
   * that are not registered (direct network mode). Pass it as the plugin host's
   * `extraEnv`.
   */
  environment(pluginId) {
    const count = this.#registered.get(pluginId);
    if (!this.#urls.length || !count) return {};
    const urls = this.#urls.slice(0, count);
    return { PANOONE_EGRESS_URL: urls[0], PANOONE_EGRESS_URLS: urls.join(","), PANOONE_EGRESS_TOKEN: this.issueToken(pluginId) };
  }

  async stop() {
    const workers = this.#workers;
    if (!workers.length) return;
    this.#workers = [];
    this.#urls = [];
    await Promise.all(workers.map(async (worker, index) => {
      const stopped = new Promise((resolve) => this.#acks.set(`stop:${index}`, resolve));
      worker.postMessage({ type: "stop" });
      await Promise.race([stopped, new Promise((resolve) => setTimeout(resolve, 2000).unref())]);
      this.#acks.delete(`stop:${index}`);
      await worker.terminate();
    }));
  }

  // Messages are applied in order; the promise settles once every thread has
  // applied this one. `message` is an object, or a function of the thread index.
  #post(message) {
    if (!this.#workers.length) throw new Error("the egress gateway is not running");
    return Promise.all(this.#workers.map((worker, index) => {
      const ack = this.#nextAck++;
      const applied = new Promise((resolve) => this.#acks.set(ack, () => {
        this.#acks.delete(ack);
        resolve();
      }));
      worker.postMessage({ ...(typeof message === "function" ? message(index) : message), ack });
      return applied;
    })).then(() => undefined);
  }
}
