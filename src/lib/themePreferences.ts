export const themeStorageKey = "panoon.theme.v2";
export const contrastStorageKey = "panoon.contrast.v1";
export const themePaletteStorageKey = "panoon.palette.v1";
export const catppuccinFlavorStorageKey = "panoon.catppuccin.flavor.v1";
export type ThemeMode = "light" | "dark" | "system";
export type ThemeContrast = "hard" | "medium" | "soft";
export type ThemePalette = "calcite" | "everforest" | "catppuccin";
export type CatppuccinFlavor = "latte" | "frappe" | "macchiato" | "mocha";

export function normalizePalette(value: unknown): ThemePalette {
  return value === "everforest" || value === "catppuccin" ? value : "calcite";
}

export function normalizeFlavor(value: unknown): CatppuccinFlavor {
  return value === "latte" || value === "frappe" || value === "macchiato" ? value : "mocha";
}

export function readPalettePreferences() {
  let palette: ThemePalette = "calcite";
  let flavor: CatppuccinFlavor = "mocha";
  try {
    palette = normalizePalette(window.localStorage.getItem(themePaletteStorageKey));
    flavor = normalizeFlavor(window.localStorage.getItem(catppuccinFlavorStorageKey));
    window.localStorage.setItem(themePaletteStorageKey, palette);
    window.localStorage.setItem(catppuccinFlavorStorageKey, flavor);
  } catch { /* Palette selection remains available in memory. */ }
  return { palette, flavor };
}

export function normalizeTheme(value: unknown): ThemeMode {
  return value === "light" || value === "dark" ? value : "system";
}

export function normalizeContrast(value: unknown): ThemeContrast {
  return value === "hard" || value === "soft" ? value : "medium";
}

export function readThemePreferences() {
  let mode: ThemeMode = "system";
  let contrast: ThemeContrast = "medium";
  try {
    const current = window.localStorage.getItem(themeStorageKey);
    mode = normalizeTheme(current === null ? window.localStorage.getItem("panoon.theme.v1") : current);
    contrast = normalizeContrast(window.localStorage.getItem(contrastStorageKey));
    window.localStorage.setItem(themeStorageKey, mode);
    window.localStorage.setItem(contrastStorageKey, contrast);
  } catch {
    // A read-only or blocked store must not prevent startup or in-memory changes.
  }
  return { mode, contrast };
}
