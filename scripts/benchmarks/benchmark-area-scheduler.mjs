import {
  assertBenchmarksPassed,
  printBenchmarkReport,
  writeBenchmarkReport,
} from "./benchmark-report.mjs";
import { runAreaSchedulerBenchmarkSuite } from "./area-scheduler-benchmark.mjs";

const report = await runAreaSchedulerBenchmarkSuite();
const outputPath = writeBenchmarkReport("area-scheduler", report);
printBenchmarkReport("area scheduler benchmark ok", outputPath, report);
assertBenchmarksPassed(report, "Area scheduler benchmark");
