import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

export const repoRoot = process.cwd();
// Resolve the output root lazily: several contract checks point
// PANOON_BENCH_OUTPUT_DIR at their own temporary directory, and a merged check
// process imports this module once for all of them.
export function resolveOutputRoot() {
  return process.env.PANOON_BENCH_OUTPUT_DIR || path.join(repoRoot, "benchmark-results");
}

const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function gitCommit() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  } catch {
    return gitCommitFromHead();
  }
}

function gitCommitFromHead() {
  try {
    const head = fs.readFileSync(path.join(repoRoot, ".git", "HEAD"), "utf8").trim();
    if (!head.startsWith("ref: ")) return head.slice(0, 12);
    const refPath = head.slice(5).trim().replaceAll("/", path.sep);
    const ref = fs.readFileSync(path.join(repoRoot, ".git", refPath), "utf8").trim();
    return ref.slice(0, 12);
  } catch {
    return "unknown";
  }
}

export function benchmarkEnvironment() {
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuCount: os.cpus().length,
  };
}

export function createBenchmarkReport(benchmarks, fields = {}) {
  return {
    schemaVersion: 1,
    createdAtMillis: Date.now(),
    gitCommit: gitCommit(),
    appVersion: packageJson.version,
    environment: benchmarkEnvironment(),
    ...fields,
    benchmarks,
  };
}

export function validateBenchmarkReport(report) {
  assert(report && typeof report === "object", "Benchmark report must be an object");
  assert(report.schemaVersion === 1, "Benchmark report schemaVersion must be 1");
  assert(Number.isFinite(report.createdAtMillis) && report.createdAtMillis > 0, "Benchmark report must include createdAtMillis");
  assert(typeof report.gitCommit === "string" && report.gitCommit.length > 0, "Benchmark report must include gitCommit");
  assert(typeof report.appVersion === "string" && report.appVersion.length > 0, "Benchmark report must include appVersion");
  assert(Array.isArray(report.benchmarks) && report.benchmarks.length > 0, "Benchmark report must include benchmarks");
  for (const benchmark of report.benchmarks) {
    assert(typeof benchmark.name === "string" && benchmark.name.length > 0, "Benchmark item must include name");
    assert(Number.isFinite(benchmark.durationMillis) && benchmark.durationMillis >= 0, `${benchmark.name} must include durationMillis`);
    assert(benchmark.throughput && typeof benchmark.throughput === "object", `${benchmark.name} must include throughput`);
    assert(typeof benchmark.passed === "boolean", `${benchmark.name} must include passed`);
  }
}

export function writeBenchmarkReport(prefix, report) {
  validateBenchmarkReport(report);
  const outputRoot = resolveOutputRoot();
  fs.mkdirSync(outputRoot, { recursive: true });
  const timestamp = new Date(report.createdAtMillis).toISOString().replace(/[:.]/g, "-");
  const outputPath = path.join(outputRoot, `${prefix}-benchmark-${timestamp}.json`);
  fs.writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  return outputPath;
}

export function printBenchmarkReport(message, outputPath, report) {
  console.log(`${message}: ${outputPath}`);
  console.log(JSON.stringify(report, null, 2));
}

export function assertBenchmarksPassed(report, label) {
  const failed = report.benchmarks.filter((benchmark) => !benchmark.passed);
  if (failed.length > 0) {
    throw new Error(`${label} failed: ${failed.map((benchmark) => benchmark.name).join(", ")}`);
  }
}
