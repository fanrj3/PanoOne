import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compositeSurface, contrast, generatedCss, palette, semanticTheme } from "../theme/calcite.mjs";

assert.equal(palette.source, "https://developers.arcgis.com/calcite-design-system/foundations/colors/");
assert.equal(palette.sourceLicense, "Esri Master License Agreement (MLA)");
assert.deepEqual(Object.keys(palette.variants).sort(), ["dark", "light"]);
assert.equal(readFileSync(new URL("../../src/themes/calcite.css", import.meta.url), "utf8").replace(/\r\n/g, "\n"), generatedCss(), "Generated Calcite CSS is stale");
const expected = {
  light: ["#F7F7F7", "#FFFFFF", "#F2F2F2", "#EBEBEB", "#007AC2"],
  dark: ["#212121", "#2B2B2B", "#363636", "#404040", "#009AF2"],
};
const results = [];
for (const [name, variant] of Object.entries(palette.variants)) {
  assert.deepEqual([1, 2, 3, 4].map(index => variant.colors[`surface-${index}`]).concat(variant.colors.brand), expected[name], `${name} preserves the official raw surfaces and brand`);
  for (const color of Object.values(variant.colors)) assert(/^#[\da-f]{6}$/i.test(color));
  const { tokens, pairs } = semanticTheme(variant);
  assert.equal(tokens.background, variant.colors["surface-1"]);
  assert.equal(tokens.card, variant.colors["surface-2"]);
  assert.equal(tokens.sidebar, variant.colors["surface-3"]);
  assert.notEqual(tokens.primary, tokens.success, "Blue interaction and green success remain separate roles");
  let minimumText = Infinity, minimumBoundary = Infinity;
  for (const pair of pairs) {
    const background = pair.overlay
      ? compositeSurface(tokens[pair.overlay], tokens[pair.background], pair.opacity, variant.dark)
      : tokens[pair.background];
    const ratio = contrast(tokens[pair.foreground], background);
    assert(ratio >= pair.minimum, `${name} ${pair.foreground}/${pair.background}: ${ratio.toFixed(3)} < ${pair.minimum}`);
    if (pair.minimum === 4.5) minimumText = Math.min(minimumText, ratio);
    else minimumBoundary = Math.min(minimumBoundary, ratio);
  }
  if (variant.dark) {
    assert.equal(compositeSurface(tokens.input, tokens.card, 0.3, true), "#4c4c4c", "Dark control composition retains the native observed worst-case 8-bit surface");
    assert(contrast(tokens["muted-foreground"], "#4c4c4c") >= 4.5, "Native dark input/textarea placeholder regression");
  }
  results.push({ mode: name, pairs: pairs.length, minimumText: +minimumText.toFixed(3), minimumBoundary: +minimumBoundary.toFixed(3) });
}
console.log(JSON.stringify({ contract: "calcite-semantic-contrast-v1", results, scope: "Opaque semantic text/control pairs plus dark input/30 text and placeholders over background/card. Decorative borders, chart/map geometry, disabled opacity and other composited UI need rendered review." }, null, 2));
