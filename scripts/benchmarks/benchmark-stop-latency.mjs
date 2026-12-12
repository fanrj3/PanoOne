import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import {
  assertBenchmarksPassed,
  createBenchmarkReport,
  resolveOutputRoot,
  printBenchmarkReport,
  repoRoot,
  writeBenchmarkReport,
} from "./benchmark-report.mjs";

const binaryName = process.platform === "win32" ? "panoon-tui.exe" : "panoon-tui";
const tuiBinary = path.join(repoRoot, "src-tauri", "target", "debug", binaryName);
const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGP4z8DwHwAFgwJ/lFm1YQAAAABJRU5ErkJggg==",
  "base64",
);

function metadataBody(panoid, index) {
  const data = [];
  data[1] = [];
  data[1][0] = [];
  data[1][0][2] = [];
  data[1][0][2][3] = [];
  data[1][0][2][3][0] = [];
  data[1][0][2][3][0][1] = [[512, 1024]];
  data[1][0][5] = [];
  data[1][0][5][0] = [];
  data[1][0][5][0][1] = [];
  data[1][0][5][0][1][0] = [];
  data[1][0][5][0][1][0][2] = 35.681236 + index * 0.0001;
  data[1][0][5][0][1][0][3] = 139.767125 + index * 0.0001;
  data[1][0][5][0][1][2] = [180];
  data[1][0][6] = [];
  data[1][0][6][7] = [2024, 8];
  return ")]}'\n" + JSON.stringify(data).replaceAll("__PANOID__", panoid);
}

function startSlowMockServer({ tileDelayMillis }) {
  const counters = {
    metadataRequests: 0,
    tileRequests: 0,
    bytesServed: 0,
    abortedTileResponses: 0,
  };
  const panoidIndex = new Map();
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/metadata") {
      counters.metadataRequests += 1;
      const panoid = url.searchParams.get("panoid") || "unknown";
      if (!panoidIndex.has(panoid)) panoidIndex.set(panoid, panoidIndex.size);
      const body = Buffer.from(metadataBody(panoid, panoidIndex.get(panoid)), "utf8");
      counters.bytesServed += body.length;
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(body);
      return;
    }
    if (url.pathname === "/tile") {
      counters.tileRequests += 1;
      response.on("error", () => {
        counters.abortedTileResponses += 1;
      });
      setTimeout(() => {
        if (response.destroyed) {
          counters.abortedTileResponses += 1;
          return;
        }
        counters.bytesServed += tinyPng.length;
        response.writeHead(200, { "content-type": "image/png" });
        response.end(tinyPng);
      }, tileDelayMillis);
      return;
    }
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("not found");
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, counters, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function runProcess(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, options);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`${command} exited with ${code}\n${stdout}\n${stderr}`));
      }
    });
  });
}

function parseDoneLine(stdout) {
  const match = stdout.match(/done state=(\w+) success=(\d+) failed=(\d+) exists=(\d+) no_metadata=(\d+) no_streetview=(\d+)/);
  if (!match) return null;
  return {
    state: match[1],
    success: Number(match[2]),
    failed: Number(match[3]),
    exists: Number(match[4]),
    noMetadata: Number(match[5]),
    noStreetview: Number(match[6]),
  };
}

function parseCancelTiming(stdout) {
  const match = stdout.match(/cancel_timing requested_at_millis=(\d+) finished_at_millis=(\d+) latency_millis=(\d+)/);
  if (!match) return null;
  return {
    requestedAtMillis: Number(match[1]),
    finishedAtMillis: Number(match[2]),
    latencyMillis: Number(match[3]),
  };
}

function ensureTuiBinary() {
  execFileSync("cargo", ["build", "--quiet", "--manifest-path", "src-tauri/Cargo.toml", "--bin", "panoon-tui"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
}

async function runBenchmark() {
  ensureTuiBinary();
  const cancelAfterMillis = 350;
  const tileDelayMillis = 2_000;
  const latencyBudgetMillis = 1_200;
  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const outputDir = path.join(resolveOutputRoot(), `stop-latency-${runId}`);
  fs.mkdirSync(outputDir, { recursive: true });
  const panoids = Array.from({ length: 48 }, (_, index) => `stop-panoid-${String(index + 1).padStart(3, "0")}`);
  const mock = await startSlowMockServer({ tileDelayMillis });
  const env = {
    ...process.env,
    PANOON_PHOTO_META_URL_TEMPLATE: `${mock.baseUrl}/metadata?panoid={panoid}`,
    PANOON_TILE_URL_TEMPLATE: `${mock.baseUrl}/tile?panoid={panoid}&zoom={zoom}&x={x}&y={y}`,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    HTTP_PROXY: "",
    HTTPS_PROXY: "",
    ALL_PROXY: "",
    http_proxy: "",
    https_proxy: "",
    all_proxy: "",
  };
  const args = [
    "download",
    "--output",
    outputDir,
    "--inline",
    panoids.join("\n"),
    "--zoom",
    "1",
    "--resize",
    "512x256",
    "--workers",
    "16",
    "--metadata-retries",
    "1",
    "--tile-retries",
    "1",
    "--timeout-secs",
    "10",
    "--proxy-port",
    "1",
    "--jpeg-quality",
    "85",
    "--overwrite",
    "--cancel-after-ms",
    String(cancelAfterMillis),
    "--naming-template",
    "{panoid}_z{zoom}.jpg",
  ];

  const memoryBefore = process.memoryUsage().rss;
  const started = performance.now();
  let processOutput;
  try {
    processOutput = await runProcess(tuiBinary, args, { cwd: repoRoot, env, windowsHide: true });
  } finally {
    await new Promise((resolve) => mock.server.close(resolve));
  }
  const durationMillis = Math.max(1, Math.round(performance.now() - started));
  const memoryAfter = process.memoryUsage().rss;
  const done = parseDoneLine(processOutput.stdout);
  const cancelTiming = parseCancelTiming(processOutput.stdout);
  const passed = done?.state === "cancelled"
    && !!cancelTiming
    && cancelTiming.latencyMillis <= latencyBudgetMillis
    && done.success < panoids.length;

  return createBenchmarkReport([
    {
      name: "stop-latency-mock",
      type: "image-download-stop-latency",
      mode: "mock",
      durationMillis,
      cancelAfterMillis,
      tileDelayMillis,
      latencyBudgetMillis,
      stopLatencyMillis: cancelTiming?.latencyMillis ?? null,
      panoids: panoids.length,
      workers: 16,
      metadataRequests: mock.counters.metadataRequests,
      tileRequests: mock.counters.tileRequests,
      bytesServed: mock.counters.bytesServed,
      abortedTileResponses: mock.counters.abortedTileResponses,
      throughput: {
        requestsPerSecond: Number(((mock.counters.metadataRequests + mock.counters.tileRequests) / (durationMillis / 1000)).toFixed(2)),
      },
      errors: (done?.failed ?? 0) + (done?.noMetadata ?? 0) + (done?.noStreetview ?? 0),
      errorRate: Number((((done?.failed ?? 0) + (done?.noMetadata ?? 0) + (done?.noStreetview ?? 0)) / panoids.length).toFixed(4)),
      memory: {
        rssBeforeBytes: memoryBefore,
        rssAfterBytes: memoryAfter,
        rssDeltaBytes: memoryAfter - memoryBefore,
      },
      summary: done,
      cancelTiming,
      outputDir,
      stdoutTail: processOutput.stdout.trim().split(/\r?\n/).slice(-5),
      stderrTail: processOutput.stderr.trim().split(/\r?\n/).filter(Boolean).slice(-5),
      passed,
    },
  ]);
}

const report = await runBenchmark();
const outputPath = writeBenchmarkReport("stop-latency", report);
printBenchmarkReport("stop latency benchmark ok", outputPath, report);
assertBenchmarksPassed(report, "Stop latency benchmark");
