import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { generatedCss } from "./everforest.mjs";

const output = new URL("../../src/themes/everforest.css", import.meta.url);
const expected = generatedCss();
if (process.argv.includes("--check")) {
  assert.equal(readFileSync(output, "utf8").replace(/\r\n/g, "\n"), expected, "Generated Everforest CSS is stale; run node scripts/theme/generate-everforest.mjs");
  console.log("Everforest generated CSS is current.");
} else {
  writeFileSync(output, expected);
  console.log("Generated src/themes/everforest.css from the six source palettes.");
}
