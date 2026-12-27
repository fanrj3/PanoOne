import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { generatedCss } from "./calcite.mjs";

const output = new URL("../../src/themes/calcite.css", import.meta.url);
const expected = generatedCss();
if (process.argv.includes("--check")) {
  assert.equal(readFileSync(output, "utf8").replace(/\r\n/g, "\n"), expected, "Generated Calcite CSS is stale; run node scripts/theme/generate-calcite.mjs");
  console.log("Calcite generated CSS is current.");
} else {
  writeFileSync(output, expected);
  console.log("Generated src/themes/calcite.css from the documented light/dark color roles.");
}
