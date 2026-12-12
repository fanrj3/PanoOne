#!/usr/bin/env node
// The plugin conformance kit (design §20.2) on the command line:
//
//   node scripts/plugins/conformance.mjs <plugin directory> [--scenario file.json]
//     [--first-party] [--python <exe>] [--kernel-version 0.7.0] [--json report.json]
//
// It prints one line per check and exits with 1 when a check fails. The
// checks and the scenario format are described in service-runtime/plugins/README.md.
// `panoone-tui plugin test <path>` will run the same kit once the TUI drives
// the plugin host.
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { formatReport, runConformance } from "../../service-runtime/plugins/conformance.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    scenario: { type: "string" },
    "first-party": { type: "boolean", default: false },
    python: { type: "string" },
    "kernel-version": { type: "string" },
    "plan-validator": { type: "string" },
    json: { type: "string" },
  },
});
if (positionals.length !== 1) {
  console.error("usage: node scripts/plugins/conformance.mjs <plugin directory> [--scenario file.json] [--first-party] [--python exe] [--json report.json]");
  process.exit(2);
}

const result = await runConformance(positionals[0], {
  scenario: values.scenario ? JSON.parse(readFileSync(values.scenario, "utf8")) : {},
  firstParty: values["first-party"],
  runtimes: values.python ? { python: values.python } : undefined,
  kernelVersion: values["kernel-version"],
  planValidator: values["plan-validator"],
});
console.log(formatReport(result));
if (values.json) writeFileSync(values.json, `${JSON.stringify(result, null, 2)}\n`);
process.exitCode = result.passed ? 0 : 1;
