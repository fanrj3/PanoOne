import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { generatedCss } from "./catppuccin.mjs";

const output = new URL("../../src/themes/catppuccin.css", import.meta.url);
const expected = generatedCss();
if (process.argv.includes("--check")) {
  assert.equal(readFileSync(output, "utf8").replace(/\r\n/g, "\n"), expected, "Generated Catppuccin CSS is stale; run node scripts/theme/generate-catppuccin.mjs");
  console.log("Catppuccin generated CSS is current.");
} else {
  writeFileSync(output, expected);
  console.log("Generated src/themes/catppuccin.css from the four official flavors.");
}
