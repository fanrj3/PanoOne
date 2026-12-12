#!/usr/bin/env node
// Egress gateway budget (design §7.7, §18): at 512 requests in flight with
// small responses, the gateway adds at most 2 ms median and 10 ms p95 latency
// and sustains at least 3,000 requests/s.
//
//   node scripts/benchmarks/gateway.mjs [--requests 30000] [--concurrency 512]
//     [--upstream-delay-ms 50] [--threads N] [--out result.json]
//
// The upstream runs in its own process and answers after a delay, as a
// remote service would (GSV probes see 50 to 200 ms). Without a delay, 512
// clients that are always waiting only measure throughput: latency is then
// 512 / requests per second for both paths. The same requests go to the
// upstream directly and through the gateway, in alternating rounds, and the
// report compares the two. Requests rotate across the gateway's threads, as
// the SDKs do (F-033).
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus } from "node:os";
import { parseArgs } from "node:util";

import { EgressGateway } from "../../service-runtime/plugins/egress-gateway.js";

// undici is a dependency of service-runtime, not of the repository root.
const { Agent, request } = createRequire(new URL("../../service-runtime/package.json", import.meta.url))("undici");

const { values } = parseArgs({
  options: {
    requests: { type: "string", default: "30000" },
    "upstream-delay-ms": { type: "string", default: "50" },
    concurrency: { type: "string", default: "512" },
    threads: { type: "string" },
    warmup: { type: "string", default: "2000" },
    out: { type: "string" },
  },
});
const REQUESTS = Number(values.requests);
const CONCURRENCY = Number(values.concurrency);
const WARMUP = Number(values.warmup);
const DELAY_MS = Number(values["upstream-delay-ms"]);
const BUDGET = { addedMedianMs: 2, addedP95Ms: 10, requestsPerSecond: 3000 };

const UPSTREAM = `
const http = require("node:http");
const delay = Number(process.argv[1]);
const body = Buffer.from(JSON.stringify({ id: "fake-000001", lon: 116.39, lat: 39.91 }));
const answer = (res) => {
  res.writeHead(200, { "content-type": "application/json", "content-length": body.length });
  res.end(body);
};
// Windows fires timers on a 15.6 ms tick, which releases responses in clumps
// no real upstream sends. With a constant delay, responses are due in arrival
// order, so there a queue polled on every loop turn answers each one on time.
const due = [];
let head = 0;
let polling = false;
function poll() {
  const now = performance.now();
  while (head < due.length && due[head].at <= now) answer(due[head++].res);
  if (head > 4096) {
    due.splice(0, head);
    head = 0;
  }
  polling = head < due.length;
  if (polling) setImmediate(poll);
}
const server = http.createServer((req, res) => {
  if (delay <= 0) return answer(res);
  if (process.platform !== "win32") return setTimeout(answer, delay, res);
  due.push({ at: performance.now() + delay, res });
  if (!polling) {
    polling = true;
    setImmediate(poll);
  }
});
server.keepAliveTimeout = 120000;
server.listen(0, "127.0.0.1", () => process.stdout.write(server.address().port + "\\n"));
`;

function startUpstream() {
  const child = spawn(process.execPath, ["-e", UPSTREAM, String(DELAY_MS)], { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", (data) => resolve({ child, origin: `http://127.0.0.1:${String(data).trim()}` }));
  });
}

function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function run(label, count, send) {
  const latencies = new Float64Array(count);
  let next = 0;
  let failures = 0;
  const started = performance.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    for (let index = next++; index < count; index = next++) {
      const begin = performance.now();
      try {
        const response = await send();
        await response.body.dump();
        if (response.statusCode !== 200) failures += 1;
      } catch {
        failures += 1;
      }
      latencies[index] = performance.now() - begin;
    }
  }));
  const seconds = (performance.now() - started) / 1000;
  const sorted = Array.from(latencies).sort((a, b) => a - b);
  const round = (value) => Math.round(value * 100) / 100;
  return { label, requests: count, failures, seconds: round(seconds), requestsPerSecond: Math.round(count / seconds), medianMs: round(percentile(sorted, 50)), p95Ms: round(percentile(sorted, 95)), p99Ms: round(percentile(sorted, 99)) };
}

const { child, origin } = await startUpstream();
const gateway = new EgressGateway({ fixtureOrigin: origin, ...(values.threads ? { threads: Number(values.threads) } : {}) });
await gateway.start();
await gateway.register("bench.source", { hosts: ["bench.example.test"], inject: [], maxConcurrency: 4096, rates: {} });
const { PANOONE_EGRESS_URLS, PANOONE_EGRESS_TOKEN: token } = gateway.environment("bench.source");
const gatewayUrls = PANOONE_EGRESS_URLS.split(",");
let nextGateway = 0;
const agent = new Agent({ connections: CONCURRENCY, keepAliveTimeout: 30_000, pipelining: 1 });

const direct = () => request(`${origin}/bench.example.test/v1/items`, { dispatcher: agent });
const viaGateway = () => request(gatewayUrls[nextGateway++ % gatewayUrls.length], { dispatcher: agent, headers: { "x-panoone-token": token, "x-panoone-target": "https://bench.example.test/v1/items" } });

try {
  await run("warmup-direct", WARMUP, direct);
  await run("warmup-gateway", WARMUP, viaGateway);
  // Alternate, so drift on a shared machine affects both sides alike.
  const rounds = [];
  for (let round = 0; round < 3; round += 1) {
    rounds.push(await run("direct", Math.round(REQUESTS / 3), direct));
    rounds.push(await run("gateway", Math.round(REQUESTS / 3), viaGateway));
  }
  const median = (label, key) => {
    const list = rounds.filter((item) => item.label === label).map((item) => item[key]).sort((a, b) => a - b);
    return list[Math.floor(list.length / 2)];
  };
  const summary = {
    addedMedianMs: Math.round((median("gateway", "medianMs") - median("direct", "medianMs")) * 100) / 100,
    addedP95Ms: Math.round((median("gateway", "p95Ms") - median("direct", "p95Ms")) * 100) / 100,
    gatewayRequestsPerSecond: median("gateway", "requestsPerSecond"),
  };
  const verdict = {
    addedMedian: summary.addedMedianMs <= BUDGET.addedMedianMs,
    addedP95: summary.addedP95Ms <= BUDGET.addedP95Ms,
    throughput: summary.gatewayRequestsPerSecond >= BUDGET.requestsPerSecond,
  };
  const result = {
    benchmark: "egress-gateway",
    node: process.version,
    cpu: cpus()[0]?.model ?? "unknown",
    cores: cpus().length,
    concurrency: CONCURRENCY,
    gatewayThreads: gatewayUrls.length,
    upstreamDelayMs: DELAY_MS,
    budget: BUDGET,
    summary,
    withinBudget: Object.values(verdict).every(Boolean),
    verdict,
    rounds,
  };
  console.log(JSON.stringify(result, null, 2));
  if (values.out) writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
} finally {
  await agent.close();
  await gateway.stop();
  child.kill();
}
