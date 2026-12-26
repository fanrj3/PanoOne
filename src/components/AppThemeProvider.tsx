import { createContext, useCallback, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { ThemeProvider, useTheme } from "next-themes";
import { ScrollIndicators } from "./scroll/ScrollIndicators";
import {
  contrastStorageKey, normalizeContrast, normalizeTheme, readThemePreferences,
  themeStorageKey, type ThemeContrast, type ThemeMode,
  themePaletteStorageKey, catppuccinFlavorStorageKey, normalizePalette, normalizeFlavor,
  readPalettePreferences, type ThemePalette, type CatppuccinFlavor,
} from "../lib/themePreferences";

const ContrastContext = createContext<{
  contrast: ThemeContrast;
  setContrast: (value: ThemeContrast) => void;
}>({ contrast: "medium", setContrast: () => undefined });

export const useThemeContrast = () => useContext(ContrastContext);

const PaletteContext = createContext<{
  palette: ThemePalette;
  flavor: CatppuccinFlavor;
  setPalette: (value: ThemePalette) => void;
  setFlavor: (value: CatppuccinFlavor) => void;
}>({ palette: "calcite", flavor: "mocha", setPalette: () => undefined, setFlavor: () => undefined });
export const usePalettePreferences = () => useContext(PaletteContext);

/** Same technique as next-themes' disableTransitionOnChange, for the palette,
 * flavor and contrast attributes it does not own: swap every color at once
 * instead of fading each element with a color transition. */
function withoutTransitions(apply: () => void) {
  const style = document.createElement("style");
  style.appendChild(document.createTextNode("*,*::before,*::after{transition:none!important}"));
  document.head.appendChild(style);
  apply();
  void window.getComputedStyle(document.body).opacity;
  window.setTimeout(() => style.remove(), 1);
}

function ThemeSynchronization({ children, initialContrast, onThemeReady, palette, flavor, setPalette, setFlavor }: {
  children: ReactNode;
  initialContrast: ThemeContrast;
  onThemeReady: () => void;
  palette: ThemePalette;
  flavor: CatppuccinFlavor;
  setPalette: (value: ThemePalette) => void;
  setFlavor: (value: CatppuccinFlavor) => void;
}) {
  const { theme, setTheme, resolvedTheme, forcedTheme } = useTheme();
  const [contrast, updateContrast] = useState(initialContrast);
  useLayoutEffect(() => {
    if (theme !== normalizeTheme(theme)) {
      setTheme(normalizeTheme(theme));
    } else {
      onThemeReady();
    }
  }, [theme, setTheme, onThemeReady]);
  const setContrast = useCallback((value: ThemeContrast) => {
    const next = normalizeContrast(value);
    withoutTransitions(() => { document.documentElement.dataset.contrast = next; });
    updateContrast(next);
    try { window.localStorage.setItem(contrastStorageKey, next); } catch { /* in-memory preference still works */ }
  }, []);

  useLayoutEffect(() => {
    document.documentElement.dataset.contrast = contrast;
  }, [contrast]);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = (forcedTheme ?? resolvedTheme) === "light" ? "light" : "dark";
    document.documentElement.dataset.palette = palette;
    document.documentElement.dataset.flavor = flavor;
  }, [resolvedTheme, forcedTheme, palette, flavor]);

  useLayoutEffect(() => {
    function synchronize(event: StorageEvent) {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (event.key === themeStorageKey || event.key === null) {
        // Capture before next-themes' listener, which accepts arbitrary stored values.
        event.stopImmediatePropagation();
        setTheme(normalizeTheme(event.key === null ? null : event.newValue));
        if (event.key === null) {
          setContrast("medium");
          setPalette("calcite");
          setFlavor("mocha");
        }
      } else if (event.key === contrastStorageKey) {
        setContrast(normalizeContrast(event.newValue));
      } else if (event.key === themePaletteStorageKey) {
        setPalette(normalizePalette(event.newValue));
      } else if (event.key === catppuccinFlavorStorageKey) {
        setFlavor(normalizeFlavor(event.newValue));
      }
    }
    window.addEventListener("storage", synchronize, true);
    return () => window.removeEventListener("storage", synchronize, true);
  }, [setContrast, setTheme, setPalette, setFlavor]);

  return (
    <ContrastContext.Provider value={{ contrast, setContrast }}>
      <PaletteContext.Provider value={{ palette, flavor, setPalette, setFlavor }}>{children}</PaletteContext.Provider>
    </ContrastContext.Provider>
  );
}

export function AppThemeProvider({ children }: { children: ReactNode }) {
  const [initial] = useState(readThemePreferences);
  const [initialPalette] = useState(readPalettePreferences);
  const [palette, updatePalette] = useState(initialPalette.palette);
  const [flavor, updateFlavor] = useState(initialPalette.flavor);
  const setPalette = useCallback((value: ThemePalette) => {
    const next = normalizePalette(value);
    withoutTransitions(() => { document.documentElement.dataset.palette = next; });
    updatePalette(next);
    try { window.localStorage.setItem(themePaletteStorageKey, next); } catch { /* in-memory selection */ }
  }, []);
  const setFlavor = useCallback((value: CatppuccinFlavor) => {
    const next = normalizeFlavor(value);
    withoutTransitions(() => { document.documentElement.dataset.flavor = next; });
    updateFlavor(next);
    try { window.localStorage.setItem(catppuccinFlavorStorageKey, next); } catch { /* in-memory selection */ }
  }, []);
  // next-themes reads storage itself. If writes are blocked, sanitizing the
  // persisted value can fail; force the safe initial mode until its state is
  // canonical so its script/effects never pass raw storage to classList.add.
  const [initialTheme, setInitialTheme] = useState<"light" | "dark" | undefined>(() =>
    initial.mode === "system" ? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : initial.mode);
  const releaseInitialTheme = useCallback(() => setInitialTheme(undefined), []);
  return (
    <ThemeProvider attribute={["class", "data-theme"]} defaultTheme={initial.mode satisfies ThemeMode}
      forcedTheme={palette === "catppuccin" ? (flavor === "latte" ? "light" : "dark") : initialTheme}
      enableSystem storageKey={themeStorageKey} disableTransitionOnChange>
      <ThemeSynchronization initialContrast={initial.contrast} onThemeReady={releaseInitialTheme}
        palette={palette} flavor={flavor} setPalette={setPalette} setFlavor={setFlavor}>
        <ScrollIndicators />
        {children}
      </ThemeSynchronization>
    </ThemeProvider>
  );
}
