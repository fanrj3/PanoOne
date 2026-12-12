import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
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

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])));
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function makePngTile(red, green, blue) {
  const width = 512;
  const height = 512;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * (width * 3 + 1);
    raw[rowOffset] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = rowOffset + 1 + x * 3;
      raw[offset] = (red + x) % 256;
      raw[offset + 1] = (green + y) % 256;
      raw[offset + 2] = blue;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 1 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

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

function startMockServer() {
  const counters = {
    metadataRequests: 0,
    tileRequests: 0,
    bytesServed: 0,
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
      const x = Number(url.searchParams.get("x") ?? 0);
      const y = Number(url.searchParams.get("y") ?? 0);
      const panoid = url.searchParams.get("panoid") || "";
      const seed = [...panoid].reduce((sum, char) => sum + char.charCodeAt(0), 0);
      const body = makePngTile((seed + x * 73) % 256, (seed + y * 91) % 256, (80 + x * 30 + y * 40) % 256);
      counters.bytesServed += body.length;
      response.writeHead(200, { "content-type": "image/png" });
      response.end(body);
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

function fileSizeSum(directory) {
  if (!fs.existsSync(directory)) return 0;
  return fs.readdirSync(directory, { withFileTypes: true }).reduce((sum, entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) return sum + fileSizeSum(absolute);
    return sum + fs.statSync(absolute).size;
  }, 0);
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

function ensureTuiBinary() {
  execFileSync("cargo", ["build", "--quiet", "--manifest-path", "src-tauri/Cargo.toml", "--bin", "panoon-tui"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
}

async function runBenchmark() {
  ensureTuiBinary();
  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const outputDir = path.join(resolveOutputRoot(), `image-download-${runId}`);
  fs.mkdirSync(outputDir, { recursive: true });
  const panoids = Array.from({ length: 8 }, (_, index) => `bench-panoid-${String(index + 1).padStart(3, "0")}`);
  const mock = await startMockServer();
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
    "4",
    "--metadata-retries",
    "1",
    "--tile-retries",
    "1",
    "--timeout-secs",
    "5",
    "--proxy-port",
    "1",
    "--jpeg-quality",
    "85",
    "--overwrite",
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
  const jpgCount = fs.readdirSync(outputDir).filter((name) => name.toLowerCase().endsWith(".jpg")).length;
  const bytesWritten = fileSizeSum(outputDir);
  const totalRequests = mock.counters.metadataRequests + mock.counters.tileRequests;
  const errorCount = (done?.failed ?? 0) + (done?.noMetadata ?? 0) + (done?.noStreetview ?? 0);
  const passed = done?.state === "completed" && done.success === panoids.length && jpgCount === panoids.length && errorCount === 0;

  return createBenchmarkReport([
    {
      name: "image-download-small-mock",
      type: "image-download",
      mode: "mock",
      durationMillis,
      panoids: panoids.length,
      workers: 4,
      zoom: 1,
      resize: "512x256",
      metadataRequests: mock.counters.metadataRequests,
      tileRequests: mock.counters.tileRequests,
      requestsServed: totalRequests,
      bytesServed: mock.counters.bytesServed,
      bytesWritten,
      imagesWritten: jpgCount,
      outputDir,
      throughput: {
        requestsPerSecond: Number((totalRequests / (durationMillis / 1000)).toFixed(2)),
        imagesPerMinute: Number((jpgCount / (durationMillis / 60000)).toFixed(2)),
        bytesPerSecond: Number((bytesWritten / (durationMillis / 1000)).toFixed(2)),
      },
      errors: errorCount,
      errorRate: Number((errorCount / panoids.length).toFixed(4)),
      memory: {
        rssBeforeBytes: memoryBefore,
        rssAfterBytes: memoryAfter,
        rssDeltaBytes: memoryAfter - memoryBefore,
      },
      summary: done,
      stdoutTail: processOutput.stdout.trim().split(/\r?\n/).slice(-4),
      stderrTail: processOutput.stderr.trim().split(/\r?\n/).filter(Boolean).slice(-4),
      passed,
    },
  ]);
}

const report = await runBenchmark();
const outputPath = writeBenchmarkReport("image-download", report);
printBenchmarkReport("image download benchmark ok", outputPath, report);
assertBenchmarksPassed(report, "Image download benchmark");
