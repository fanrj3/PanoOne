import fs from "node:fs";
import path from "node:path";
import {
  assertBenchmarksPassed,
  repoRoot,
  validateBenchmarkReport,
} from "./benchmark-report.mjs";
import { runAreaSchedulerBenchmarkSuite } from "./area-scheduler-benchmark.mjs";

export const AREA_SCHEDULER_BASELINE_PATH = path.join(
  repoRoot,
  "baselines",
  "area-scheduler",
  "p6.2",
  "adaptive-vs-conservative.json",
);

const report = await runAreaSchedulerBenchmarkSuite();
validateBenchmarkReport(report);
assertBenchmarksPassed(report, "Area scheduler recorded baseline");
fs.mkdirSync(path.dirname(AREA_SCHEDULER_BASELINE_PATH), { recursive: true });
fs.writeFileSync(AREA_SCHEDULER_BASELINE_PATH, `${JSON.stringify(report, null, 2)}\n`);
console.log(`area scheduler baseline recorded: ${AREA_SCHEDULER_BASELINE_PATH}`);
