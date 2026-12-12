import { spawn } from "node:child_process";
import { writeFileSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";

if (process.argv[2] !== "child") {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "child"], {
    windowsHide: true,
    stdio: "ignore",
  });
  child.on("error", (error) => { throw error; });
  const pending = `${process.argv[2]}.writing`;
  writeFileSync(pending, JSON.stringify({ pid: process.pid, childPid: child.pid }));
  renameSync(pending, process.argv[2]);
}
setInterval(() => {}, 1_000);
