# Theme sources

## Calcite

The default for new or invalid palette preferences is **Calcite / System / Medium**.
Calcite follows the system or the explicit Light/Dark selection; its fixed surface
contrast does not use Everforest's Hard/Medium/Soft control. All explicit stored
palette, mode, contrast and Catppuccin flavor choices remain intact when switching.

`calcite-palette.json` records documented color role/value facts from Esri's
official [Colors and theming](https://developers.arcgis.com/calcite-design-system/foundations/colors/)
page, retrieved 2026-11-06. It preserves the published raw roles as
`--calcite-color-*` variables. No Calcite component or runtime source is copied.
PanoOne's mapping and generation code are original project code.

The upstream source notice is **COPYRIGHT © 2025 Esri. All rights reserved.**
Esri's [license notice](https://github.com/Esri/calcite-design-system/blob/main/LICENSE.md)
identifies the **Esri Master License Agreement (MLA)**, including the
[MLA terms](https://www.esri.com/legal/pdfs/mla_e204_e300/english).
See also [Calcite licensing](https://developers.arcgis.com/calcite-design-system/resources/licensing/).
The upstream material is not described as MIT or Apache licensed.

| Source role | Light | Dark | Semantic use |
| --- | --- | --- | --- |
| `surface-1` | `#F7F7F7` | `#212121` | Background and outer background |
| `surface-2` | `#FFFFFF` | `#2B2B2B` | Cards and popovers |
| `surface-3` | `#F2F2F2` | `#363636` | Sidebar, secondary, muted and status surfaces |
| `surface-4` | `#EBEBEB` | `#404040` | Selection surface seed |
| `brand` | `#007AC2` | `#009AF2` | Primary action and focus seed |
| `text-1` / `text-3` | `#141414` / `#6B6B6B` | `#FFFFFF` / `#9E9E9E` | Main and secondary text seeds |
| `status-success` | `#288835` | `#36DA43` | Success only |

Interaction surfaces mix `surface-4` toward the raw blue `brand` by 8% in light
mode and 14% in dark mode. Status backgrounds remain neutral. Blue interaction
roles and green success remain separate; map data and geometry colors do not
derive from these interface neutrals.

The generator uses the existing 0.1% sRGB step helper to minimally strengthen
semantic text toward black or white until it reaches 4.5:1 across the four
source neutrals and the selection surface. Inverse action text reaches 4.5:1;
opaque input/focus tokens reach 3:1 on the same surfaces. The original source
values stay unchanged. These are scoped token checks, not whole-app WCAG claims.
Dark Input/Textarea use the official `bg-input/30` composition. Their foreground
and placeholder checks additionally cover `input` at 30% over background and
card; the effective background is rounded upward to the conservative 8-bit
surface. This strengthens only the semantic secondary text when needed and
retains the official primitive and raw palette values. The native dark-card
placeholder regression surface is `#4c4c4c`.
`calcite.css` owns the CSS-only `:root` fallback (light); the inline bootstrap
selects the effective system scheme before first paint.

```sh
node scripts/theme/generate-calcite.mjs
node scripts/theme/generate-calcite.mjs --check
node scripts/checks/check-calcite-contrast.mjs
```

## Everforest

`everforest-palette.json` preserves the original hex values for all six variants
from [sainnhe/everforest](https://github.com/sainnhe/everforest), retrieved
2026-11-05. The full upstream MIT license and modification notice ship in
[`public/licenses/everforest.txt`](../../public/licenses/everforest.txt).

Generate `everforest.css` with:

```sh
node scripts/theme/generate-everforest.mjs
node scripts/theme/generate-everforest.mjs --check
node scripts/checks/check-theme-contrast.mjs
```

The generator exposes unchanged `--ef-*` palette values plus semantic tokens.
An explicit Everforest selection uses root `data-palette="everforest"`,
`data-theme` and `data-contrast` to select its six variants. The first-paint
bootstrap resolves the OS scheme when System is selected. Page rules consume
semantic tokens, not raw colors.

Text colors are adjusted in 0.1% sRGB steps toward white (dark palettes) or black
(light palettes) to reach 4.5:1 across background, card, popover, sidebar, secondary,
muted, accent and status surfaces. Primary and destructive inverse text each reach
4.5:1 against their action color. Input and opaque focus tokens reach 3:1 across
the same surfaces. Raw colors and decorative border tokens are not subject to
those thresholds. Focus must be rendered opaque and offset from filled actions;
alpha rings and alpha control borders need separate rendered checks.

`--overlay` and `--shadow` are color values (not complete box-shadow declarations).
Chart colors preserve the palette and require labels or other redundant encoding.
Token checks are scoped evidence and do not establish full WCAG compliance.

The official Button outline integrates these tokens as opaque `background`
and `muted` surfaces with explicit `foreground`, retaining `dark:border-input`.
The registry's alpha input surfaces failed rendered text contrast on this
palette. This scoped adapter avoids altering original palette colors or text
tokens; browser checks cover default, hover and focus across all ten themes.
The primary action reuses the official secondary variant's 5% foreground-mix
hover pattern with `primary` as its base. Alpha hover over the light Card reduced
inverse text contrast to 4.20–4.27:1; the opaque mix keeps the action readable in
both modes while retaining a visible hover response.

The official Select trigger uses opaque `background` / `muted` surfaces and
explicit `foreground` text. The registry's dark alpha input surface measured
4.22:1 at rest and 3.01:1 on hover in Everforest dark/hard. Only these color
tokens are adapted; official structure, sizing, popup, selection and keyboard
behavior remain intact. Rendered regression checks cover all ten themes.

## Catppuccin

`catppuccin-palette.json` is the unmodified user-provided export from the official
[`@catppuccin/palette@1.8.0`](https://github.com/catppuccin/palette) npm package,
retrieved 2026-11-06. It preserves all four flavors, each with 26 color records
including the original hex, RGB, HSL and OKLCH values, plus the official
`ansiColors` normal/bright terminal mappings. The full upstream MIT license and
semantic-color modification notice ship in
[`public/licenses/catppuccin.txt`](../../public/licenses/catppuccin.txt).

| Flavor | Mode | Exact base background |
| --- | --- | --- |
| Latte | Light | `#eff1f5` |
| Frappé (`frappe`) | Dark | `#303446` |
| Macchiato | Dark | `#24273a` |
| Mocha | Dark; default Catppuccin flavor | `#1e1e2e` |

`catppuccin.css` selects a flavor with root
`data-palette="catppuccin"` and `data-flavor="latte|frappe|macchiato|mocha"`.
The shared provider manages these attributes and the matching light/dark mode.
Explicit existing Everforest and Catppuccin choices remain selected; missing or
invalid palette preferences use Calcite.

The generated raw variables retain the source values as `--ctp-<color>`,
`--ctp-<color>-rgb`, `--ctp-<color>-hsl` and `--ctp-<color>-oklch`. Application
components consume the shared semantic tokens:

| Semantic role | Catppuccin source |
| --- | --- |
| Outer background | `crust` |
| Sidebar | `mantle` |
| Main background | `base` |
| Card, popover and muted surface | `surface0` |
| Secondary surface and decorative border | `surface1` |
| Hover/selected accent surface | `surface2` |
| Main text / secondary text seeds | `text` / `subtext0` |
| Primary action / focus seed | `mauve` |
| Link and information text seed | `blue` |
| Success / warning / destructive text seeds | `green` / `yellow` / `red` |

The generator adjusts semantic text in the same deterministic 0.1% sRGB steps
used by Everforest. Text reaches 4.5:1 across the declared crust, mantle, base
and surface backgrounds; inverse action text reaches 4.5:1 against its action
color. Input and opaque focus tokens reach 3:1 across those surfaces. The four
flavors declare 141 pairs each. Original palette values, decorative borders
and chart colors remain unchanged; composited UI and disabled opacity still
require rendered review.

Generate and check Catppuccin independently with:

```sh
node scripts/theme/generate-catppuccin.mjs
node scripts/theme/generate-catppuccin.mjs --check
node scripts/checks/check-catppuccin-contrast.mjs
```

Use `npm run theme:generate` to regenerate all three palettes, or `npm run test:theme`
to verify generated CSS, declared contrast pairs and theme preference behavior.
