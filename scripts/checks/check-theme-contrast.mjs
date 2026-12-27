import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { contrast, generatedCss, palette, semanticTheme } from "../theme/everforest.mjs";

assert.equal(Object.keys(palette.variants).length, 6, "Everforest must have six variants");
assert.equal(palette.default, "dark-medium", "New installations use the upstream default");
assert.equal(readFileSync(new URL("../../src/themes/everforest.css", import.meta.url), "utf8").replace(/\r\n/g, "\n"), generatedCss(), "Generated CSS is stale; run node scripts/theme/generate-everforest.mjs");

const results = [];
for (const [name, variant] of Object.entries(palette.variants)) {
  assert.equal(Object.keys(variant.colors).length, 27, `${name} must retain all 27 original colors`);
  const { tokens, pairs } = semanticTheme(variant);
  let minimumText = Infinity;
  let minimumBoundary = Infinity;
  for (const pair of pairs) {
    const ratio = contrast(tokens[pair.foreground], tokens[pair.background]);
    assert(ratio >= pair.minimum, `${name} ${pair.foreground}/${pair.background}: ${ratio.toFixed(3)} < ${pair.minimum}`);
    if (pair.minimum === 4.5) minimumText = Math.min(minimumText, ratio);
    else minimumBoundary = Math.min(minimumBoundary, ratio);
  }
  assert.equal(tokens.background, variant.colors.bg0, `${name} must preserve the exact upstream background`);
  results.push({ variant: name, pairs: pairs.length, minimumText: Number(minimumText.toFixed(3)), minimumBoundary: Number(minimumBoundary.toFixed(3)) });
}

// Published sRGB reference values guard the math independently of the generator.
assert.equal(contrast("#000000", "#ffffff"), 21);
assert.equal(contrast("#808080", "#808080"), 1);
assert(Math.abs(contrast("#777777", "#ffffff") - 4.478) < 0.001);
console.log(JSON.stringify({ contract: "everforest-semantic-contrast-v1", results, scope: "Opaque semantic pairs only; decorative dividers, disabled opacity, chart geometry and composited/overlaid content require rendered UI review." }, null, 2));
