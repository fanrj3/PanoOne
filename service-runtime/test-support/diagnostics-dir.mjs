// Loaded with `node --import` by the service's test scripts (package.json). Tests that start the
// service or an area job without their own PANOON_DIAGNOSTICS_DIR log into one temporary folder
// for the run instead of the user's diagnostics folder (F-057). Test files and the processes they
// start inherit the variable; only the process that created the folder removes it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.PANOON_DIAGNOSTICS_DIR) {
  const directory = mkdtempSync(join(tmpdir(), "panoone-test-diagnostics-"));
  process.env.PANOON_DIAGNOSTICS_DIR = directory;
  process.once("exit", () => {
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  });
}
