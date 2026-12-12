import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { installProcessErrorGuards } from "../server.js";

installProcessErrorGuards();
if (process.argv[2] === "exception") setImmediate(() => readFileSync(process.argv[3]));
else if (process.argv[2] === "rejection") {
  async function readState() { await readFile(process.argv[3]); }
  void readState();
}
else throw new Error("异常验证模式无效。");
