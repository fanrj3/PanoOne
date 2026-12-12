import { runAreaStrategyCli } from "./area-strategy-runner.mjs";

try {
  await runAreaStrategyCli(process.argv.slice(2));
} catch (error) {
  console.error(`area strategy runner failed: ${String(error?.message ?? error)}`);
  process.exitCode = 1;
}
