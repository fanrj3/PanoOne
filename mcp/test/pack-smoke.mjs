import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { runNpm } from "../../scripts/lib/run-npm.mjs";

const root = path.resolve(import.meta.dirname, "..");
const scratchRoot = path.resolve(root, "..", ".build-tools", "mcp-pack-tests");
fs.mkdirSync(scratchRoot, { recursive: true });
const tmp = fs.mkdtempSync(path.join(scratchRoot, "panoon-mcp-pack-"));
const cache = path.resolve(root, "..", ".build-tools", "npm-cache");

function npm(args, { cwd = root, capture = false } = {}) {
  return runNpm(args, { cwd, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit" }).stdout || "";
}

try {
  const out = npm(["pack", "--ignore-scripts", "--pack-destination", tmp, "--json", "--cache", cache], { capture: true });
  const info = JSON.parse(out);
  const tgz = path.join(tmp, info[0].filename);
  if (!fs.existsSync(tgz)) throw new Error("npm pack did not produce a tarball");
  const installDir = path.join(tmp, "install");
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, "package.json"), JSON.stringify({ name: "panoon-mcp-pack-test", private: true, type: "module" }, null, 2));
  npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", cache, tgz], { cwd: installDir });
  const pkgRoot = path.join(installDir, "node_modules", "panoon-mcp");
  for (const file of ["panoon-mcp.mjs", "integration.json", "src/server.bundle.mjs", "vendor/runtime-logging/logger.js", "vendor/runtime-logging/logger-worker.js", "vendor/runtime-logging/runtime-event.schema.json", "THIRD-PARTY-NOTICES.md"]) {
    if (!fs.existsSync(path.join(pkgRoot, file))) throw new Error(`tarball missing ${file}`);
  }
  const smoke = `import { createRuntimeLogger } from "./vendor/runtime-logging/logger.js"; const l = createRuntimeLogger({ inProcess: true, root: ${JSON.stringify(path.join(tmp, "diag"))}, component: "mcp", version: "1.0.0" }); await l.ready; const e = await l.recordCritical("pack.test", "pack smoke", new Error("expected"), "PACK_TEST"); if (!e?.error?.incidentId) throw new Error("no incident"); await l.close(); console.log("pack smoke ok");`;
  fs.writeFileSync(path.join(pkgRoot, "smoke.mjs"), smoke);
  const run = spawnSync(process.execPath, ["smoke.mjs"], { cwd: pkgRoot, stdio: "inherit" });
  if (run.status !== 0) throw new Error(`tarball smoke failed: ${run.status}`);
  console.log(`pack smoke ok: ${info[0].filename}, ${info[0].size} bytes`);
} finally {
  const destination = path.relative(scratchRoot, tmp);
  if (!destination || destination.startsWith("..") || path.isAbsolute(destination)) throw new Error("Pack test cleanup escaped its scratch directory");
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
