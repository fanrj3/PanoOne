// The kernel neutrality gate (design §20.6) in report mode: prints which
// kernel files still name a source and whether the code map is current, and
// exits 0. --blocking exits 1 when any file would fail (from M5).
//
//   node scripts/checks/check-kernel-neutrality.mjs [--write] [--json] [--blocking]
//
// --write regenerates docs/architecture/all-in-plugin-code-map.md, keeping
// each file's destination and notes; a new match is listed as Unassigned.
// --root and --map point the gate at another checkout (used by the tests).
import { appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { formatReport, runGate } from "./lib/kernel-neutrality.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const known = new Set(["--write", "--json", "--blocking", "--root", "--map"]);
const unknown = args.filter((arg, index) => arg.startsWith("--") && !known.has(arg) && !["--root", "--map"].includes(args[index - 1]));
if (unknown.length) {
  console.error(`Unknown option ${unknown[0]}. Usage: check-kernel-neutrality.mjs [--write] [--json] [--blocking]`);
  process.exit(2);
}

const root = path.resolve(option("--root", path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")));
const mapPath = option("--map", "docs/architecture/all-in-plugin-code-map.md");
let result;
try {
  result = runGate({ root, mapFile: path.resolve(root, mapPath), write: args.includes("--write") });
} catch (error) {
  console.error(`Kernel neutrality gate: ${error.message}`);
  process.exit(2);
}

if (args.includes("--json")) console.log(JSON.stringify(result, null, 2));
else process.stdout.write(formatReport(result, { mapPath }));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatReport(result, { markdown: true, mapPath }));
if (args.includes("--blocking") && result.failures.length) process.exitCode = 1;
