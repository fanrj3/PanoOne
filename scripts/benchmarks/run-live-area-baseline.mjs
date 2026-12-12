import { runLiveAreaBaselineCli } from "./live-area-baseline-runner.mjs";

runLiveAreaBaselineCli(process.argv.slice(2)).catch((error) => {
  console.error(`live area baseline failed: ${error?.message ?? error}`);
  process.exitCode = 1;
});
