import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { contrast, generatedCss, palette, semanticTheme } from "../theme/catppuccin.mjs";

assert.equal(palette.package, "@catppuccin/palette@1.8.0");
assert.deepEqual(Object.keys(palette.flavors).sort(), ["frappe", "latte", "macchiato", "mocha"]);
assert.equal(palette.default, "mocha");
assert.equal(readFileSync(new URL("../../src/themes/catppuccin.css", import.meta.url), "utf8").replace(/\r\n/g, "\n"), generatedCss(), "Generated Catppuccin CSS is stale");
const expectedBackgrounds = { latte: "#eff1f5", frappe: "#303446", macchiato: "#24273a", mocha: "#1e1e2e" };
const results = [];
for (const [name, flavor] of Object.entries(palette.flavors)) {
  assert.equal(Object.keys(flavor.colors).length, 26, `${name} retains every official raw color`);
  for (const [colorName, color] of Object.entries(flavor.colors)) {
    assert(/^#[\da-f]{6}$/i.test(color.hex), `${name}/${colorName} hex exists`);
    for (const format of ["rgb", "hsl", "oklch"]) {
      assert.equal(color[format].length, 3, `${name}/${colorName} retains ${format}`);
      assert(color[format].every(Number.isFinite), `${name}/${colorName} ${format} channels are numeric`);
    }
  }
  assert.equal(Object.keys(flavor.ansiColors).length, 8, `${name} retains eight ANSI color roles`);
  for (const color of Object.values(flavor.ansiColors)) for (const brightness of ["normal", "bright"]) {
    assert(/^#[\da-f]{6}$/i.test(color[brightness].hex), `${name} retains ${brightness} ANSI record`);
  }
  const { tokens, pairs } = semanticTheme(flavor);
  assert.equal(tokens.background, expectedBackgrounds[name]);
  assert.equal(tokens["outer-background"], flavor.colors.crust.hex);
  assert.equal(tokens.sidebar, flavor.colors.mantle.hex);
  assert.equal(tokens.card, flavor.colors.surface0.hex);
  assert.equal(tokens.border, flavor.colors.surface1.hex);
  assert.equal(tokens.accent, flavor.colors.surface2.hex);
  let minimumText = Infinity, minimumBoundary = Infinity;
  for (const pair of pairs) {
    const ratio = contrast(tokens[pair.foreground], tokens[pair.background]);
    assert(ratio >= pair.minimum, `${name} ${pair.foreground}/${pair.background}: ${ratio.toFixed(3)} < ${pair.minimum}`);
    if (pair.minimum === 4.5) minimumText = Math.min(minimumText, ratio);
    else minimumBoundary = Math.min(minimumBoundary, ratio);
  }
  results.push({ flavor: name, pairs: pairs.length, minimumText: +minimumText.toFixed(3), minimumBoundary: +minimumBoundary.toFixed(3) });
}
console.log(JSON.stringify({ contract: "catppuccin-semantic-contrast-v1", results, scope: "Opaque semantic text and control pairs; composited UI, disabled opacity, decorative borders and charts require rendered review." }, null, 2));
