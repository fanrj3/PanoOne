import { runAreaBaselineComparisonCli } from "./area-baseline-comparison.mjs";

runAreaBaselineComparisonCli(process.argv.slice(2)).catch((error) => {
  console.error(`area baseline comparison failed: ${error?.message ?? error}`);
  process.exitCode = 1;
});
