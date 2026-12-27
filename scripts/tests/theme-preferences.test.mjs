import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const repoRoot = process.cwd();
const helperPath = path.join(repoRoot, "src", "lib", "themePreferences.ts");
const helperSource = fs.readFileSync(helperPath, "utf8");
const helperJavaScript = ts.transpileModule(helperSource, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
  fileName: helperPath,
}).outputText;
const helperModuleUrl = `data:text/javascript;base64,${Buffer.from(helperJavaScript).toString("base64")}`;
const helpers = await import(helperModuleUrl);
const { readThemePreferences, normalizeTheme, normalizeContrast, themeStorageKey, contrastStorageKey,
  readPalettePreferences, normalizePalette, normalizeFlavor, themePaletteStorageKey, catppuccinFlavorStorageKey } = helpers;

class FakeStorage {
  #values = new Map();
  blocked = false;
  getItem(key) { if (this.blocked) throw new Error("storage blocked"); return this.#values.has(key) ? this.#values.get(key) : null; }
  setItem(key, value) { if (this.blocked) throw new Error("storage blocked"); this.#values.set(key, String(value)); }
  removeItem(key) { if (this.blocked) throw new Error("storage blocked"); this.#values.delete(key); }
  clear() { if (this.blocked) throw new Error("storage blocked"); this.#values.clear(); }
  snapshot() { return Object.fromEntries(this.#values); }
}

function withStorage(seed = {}, callback) {
  const storage = new FakeStorage();
  for (const [key, value] of Object.entries(seed)) storage.setItem(key, value);
  globalThis.window = { localStorage: storage };
  try { return callback(storage); } finally { delete globalThis.window; }
}

test("normalizers whitelist stored values", () => {
  assert.equal(normalizeTheme("light"), "light");
  assert.equal(normalizeTheme("dark"), "dark");
  assert.equal(normalizeTheme("system"), "system");
  assert.equal(normalizeTheme("midnight"), "system");
  assert.equal(normalizeTheme(null), "system");
  assert.equal(normalizeContrast("hard"), "hard");
  assert.equal(normalizeContrast("soft"), "soft");
  assert.equal(normalizeContrast("high"), "medium");
  assert.equal(normalizePalette("calcite"), "calcite");
  assert.equal(normalizePalette("everforest"), "everforest");
  assert.equal(normalizePalette("catppuccin"), "catppuccin");
  assert.equal(normalizePalette("unknown"), "calcite");
  assert.equal(normalizePalette(null), "calcite");
  assert.equal(normalizeFlavor("frappe"), "frappe");
  assert.equal(normalizeFlavor("unknown flavor"), "mocha");
});

test("palette preferences keep the previous display mode and Everforest contrast", () => {
  withStorage({ [themeStorageKey]: "system", [contrastStorageKey]: "soft",
    [themePaletteStorageKey]: "catppuccin", [catppuccinFlavorStorageKey]: "latte" }, storage => {
    assert.deepEqual(readPalettePreferences(), { palette: "catppuccin", flavor: "latte" });
    assert.deepEqual(readThemePreferences(), { mode: "system", contrast: "soft" });
    assert.equal(storage.getItem(themeStorageKey), "system");
  });
});

test("fresh and invalid palette storage use Calcite while retaining the Catppuccin flavor", () => {
  for (const seed of [{}, { [themePaletteStorageKey]: "unknown", [catppuccinFlavorStorageKey]: "latte" }]) {
    withStorage(seed, storage => {
      const expectedFlavor = seed[catppuccinFlavorStorageKey] ?? "mocha";
      assert.deepEqual(readPalettePreferences(), { palette: "calcite", flavor: expectedFlavor });
      assert.equal(storage.getItem(themePaletteStorageKey), "calcite");
      assert.equal(storage.getItem(catppuccinFlavorStorageKey), expectedFlavor);
    });
  }
});

test("each explicit palette survives normalization with its stored settings", () => {
  for (const palette of ["calcite", "everforest", "catppuccin"]) {
    for (const mode of ["light", "dark", "system"]) {
      withStorage({ [themePaletteStorageKey]: palette, [themeStorageKey]: mode,
        [contrastStorageKey]: "soft", [catppuccinFlavorStorageKey]: "macchiato" }, storage => {
        const before = storage.snapshot();
        assert.deepEqual(readPalettePreferences(), { palette, flavor: "macchiato" });
        assert.deepEqual(readThemePreferences(), { mode, contrast: "soft" });
        assert.deepEqual(storage.snapshot(), before);
      });
    }
  }
});

test("fresh storage uses Calcite/system/medium and writes only the new keys", () => {
  withStorage({}, (storage) => {
    assert.deepEqual(readThemePreferences(), { mode: "system", contrast: "medium" });
    assert.deepEqual(readPalettePreferences(), { palette: "calcite", flavor: "mocha" });
    assert.deepEqual(storage.snapshot(), { [themeStorageKey]: "system", [contrastStorageKey]: "medium",
      [themePaletteStorageKey]: "calcite", [catppuccinFlavorStorageKey]: "mocha" });
  });
});

test("legacy mode migrates while preserving the v1 key", () => {
  withStorage({ "panoon.theme.v1": "light", [contrastStorageKey]: "soft" }, (storage) => {
    assert.deepEqual(readThemePreferences(), { mode: "light", contrast: "soft" });
    assert.deepEqual(storage.snapshot(), {
      "panoon.theme.v1": "light",
      [themeStorageKey]: "light",
      [contrastStorageKey]: "soft",
    });
  });
});

test("invalid current values fall back without copying them", () => {
  withStorage({ [themeStorageKey]: "neon", "panoon.theme.v1": "system", [contrastStorageKey]: "wide" }, (storage) => {
    assert.deepEqual(readThemePreferences(), { mode: "system", contrast: "medium" });
    assert.equal(storage.getItem(themeStorageKey), "system");
    assert.equal(storage.getItem("panoon.theme.v1"), "system");
  });
});

test("blocked localStorage never prevents startup", () => {
  const storage = new FakeStorage();
  storage.blocked = true;
  globalThis.window = { localStorage: storage };
  try {
    assert.deepEqual(readThemePreferences(), { mode: "system", contrast: "medium" });
    assert.deepEqual(readPalettePreferences(), { palette: "calcite", flavor: "mocha" });
  } finally {
    delete globalThis.window;
  }
});

test("bootstrap and provider keep all three entry points on the same v2 policy", () => {
  const html = fs.readFileSync(path.join(repoRoot, "index.html"), "utf8");
  const main = fs.readFileSync(path.join(repoRoot, "src", "main.tsx"), "utf8");
  assert.match(html, /panoon\.theme\.v2/);
  assert.match(html, /panoon\.theme\.v1/);
  assert.match(html, /panoon\.contrast\.v1/);
  assert.match(html, /root\.classList\.toggle\("dark"/);
  assert.equal((main.match(/<AppThemeProvider>/g) ?? []).length, 4, "progress, start, main and failure roots share AppThemeProvider");
  assert.match(main, /import\(\"\.\/views\/DownloadProgressOverlay\"\)/);
});

function runBootstrap(seed = {}, { systemDark = false, blocked = false, readonly = false } = {}) {
  const html = fs.readFileSync(path.join(repoRoot, "index.html"), "utf8");
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/)?.[1];
  assert(script, "index.html must contain a first-paint theme bootstrap");
  const storage = new FakeStorage();
  for (const [key, value] of Object.entries(seed)) storage.setItem(key, value);
  storage.blocked = blocked;
  if (readonly) storage.setItem = () => { throw new Error("storage readonly"); };
  const classes = new Set();
  const root = {
    dataset: {}, style: {},
    classList: { toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name) },
  };
  vm.runInNewContext(script, {
    localStorage: storage,
    document: { documentElement: root },
    matchMedia: (query) => { assert.equal(query, "(prefers-color-scheme: dark)"); return { matches: systemDark }; },
  });
  return { storage, root, classes };
}

test("first paint resolves system mode without changing the stored preference", () => {
  for (const systemDark of [true, false]) {
    const { storage, root, classes } = runBootstrap({ "panoon.theme.v1": "system", [contrastStorageKey]: "hard" }, { systemDark });
    const resolved = systemDark ? "dark" : "light";
    assert.equal(root.dataset.theme, resolved);
    assert.equal(root.dataset.contrast, "hard");
    assert.equal(root.style.colorScheme, resolved);
    assert.equal(classes.has("dark"), systemDark);
    assert.equal(storage.getItem(themeStorageKey), "system");
    assert.equal(storage.getItem("panoon.theme.v1"), "system");
  }
});

test("first-paint policy matches helper results for current, legacy and invalid storage", () => {
  for (const seed of [
    {},
    { "panoon.theme.v1": "light" },
    { [themeStorageKey]: "light", "panoon.theme.v1": "dark", [contrastStorageKey]: "soft" },
    { [themeStorageKey]: "unexpected", "panoon.theme.v1": "light", [contrastStorageKey]: "unexpected" },
  ]) {
    const { root, storage, classes } = runBootstrap(seed);
    withStorage(seed, () => {
      const expected = readThemePreferences();
      const resolved = expected.mode === "system" ? "light" : expected.mode;
      assert.equal(root.dataset.theme, resolved);
      assert.equal(root.dataset.contrast, expected.contrast);
      assert.equal(classes.has("dark"), resolved === "dark");
      assert.equal(storage.getItem(themeStorageKey), expected.mode);
    });
  }
});

test("Calcite and Everforest first paint preserve each explicit mode and contrast", () => {
  for (const palette of ["calcite", "everforest"]) {
    for (const mode of ["light", "dark", "system"]) {
      for (const systemDark of [false, true]) {
        for (const readonly of [false, true]) {
          const { root, storage } = runBootstrap({ [themePaletteStorageKey]: palette,
            [themeStorageKey]: mode, [contrastStorageKey]: "soft",
            [catppuccinFlavorStorageKey]: "frappe" }, { systemDark, readonly });
          assert.equal(root.dataset.palette, palette);
          assert.equal(root.dataset.theme, mode === "system" ? (systemDark ? "dark" : "light") : mode);
          assert.equal(root.dataset.contrast, "soft");
          assert.equal(root.dataset.flavor, "frappe");
          assert.equal(storage.getItem(themePaletteStorageKey), palette);
          assert.equal(storage.getItem(themeStorageKey), mode);
        }
      }
    }
  }
  assert.equal(runBootstrap({ [themePaletteStorageKey]: "unknown" }).root.dataset.palette, "calcite");
});

test("first paint follows the system with blocked reads, and retains readable preferences if writes fail", () => {
  const blocked = runBootstrap({ [themeStorageKey]: "light" }, { blocked: true });
  assert.equal(blocked.root.dataset.theme, "light");
  assert.equal(blocked.root.dataset.contrast, "medium");
  const readonly = runBootstrap({ [themeStorageKey]: "light", [contrastStorageKey]: "soft" }, { readonly: true });
  assert.equal(readonly.root.dataset.theme, "light");
  assert.equal(readonly.root.dataset.contrast, "soft");
});

test("Catppuccin first paint uses its flavor scheme without overwriting the retained mode", () => {
  for (const flavor of ["latte", "frappe", "macchiato", "mocha"]) {
    for (const readonly of [false, true]) {
      const { root, classes, storage } = runBootstrap({ [themeStorageKey]: "system",
        [contrastStorageKey]: "hard", [themePaletteStorageKey]: "catppuccin",
        [catppuccinFlavorStorageKey]: flavor }, { systemDark: flavor === "latte", readonly });
      const mode = flavor === "latte" ? "light" : "dark";
      assert.equal(root.dataset.palette, "catppuccin");
      assert.equal(root.dataset.flavor, flavor);
      assert.equal(root.dataset.theme, mode);
      assert.equal(root.style.colorScheme, mode);
      assert.equal(classes.has("dark"), mode === "dark");
      assert.equal(storage.getItem(themeStorageKey), "system");
    }
  }
});

function installStorageSynchronization(storage) {
  const sourcePath = path.join(repoRoot, "src", "components", "AppThemeProvider.tsx");
  const output = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
    fileName: sourcePath,
  }).outputText;
  const listeners = new Map();
  const cleanups = [];
  const nextThemes = [];
  const updates = [];
  const root = { dataset: {} };
  const jsx = (type, props) => ({ type, props });
  const module = { exports: {} };
  const imports = {
    "react/jsx-runtime": { jsx, jsxs: jsx },
    react: {
      createContext: (initial) => ({ Provider: "ContrastProvider", initial }),
      useContext: (context) => context.initial,
      useCallback: (callback) => callback,
      useState: (initial) => [typeof initial === "function" ? initial() : initial, (value) => updates.push(value)],
      useLayoutEffect: (effect) => { const cleanup = effect(); if (cleanup) cleanups.push(cleanup); },
    },
    "next-themes": { ThemeProvider: "NextThemeProvider", useTheme: () => ({ theme: "light", setTheme: (theme) => { nextThemes.push(theme); storage.setItem(themeStorageKey, theme); }, resolvedTheme: "light" }) },
    "../lib/themePreferences": helpers,
    "./scroll/ScrollIndicators": { ScrollIndicators: () => null },
  };
  const fakeWindow = {
    localStorage: storage,
    matchMedia: () => ({ matches: false }),
    addEventListener: (type, handler, capture) => { assert.equal(type, "storage"); assert.equal(capture, true); listeners.set(type, handler); },
    removeEventListener: (type, handler, capture) => { assert.equal(capture, true); if (listeners.get(type) === handler) listeners.delete(type); },
    getComputedStyle: () => ({ opacity: "1" }),
    setTimeout: (callback) => { callback(); return 0; },
  };
  // Palette, flavor and contrast swaps add a no-transition style for one frame, then remove it.
  const transitionStyles = [];
  const fakeDocument = {
    documentElement: root, body: {},
    head: { appendChild: (node) => { node.attached = true; transitionStyles.push(node); } },
    createElement: (tag) => { assert.equal(tag, "style"); return { attached: false, appendChild() {}, remove() { this.attached = false; } }; },
    createTextNode: (text) => ({ text }),
  };
  vm.runInNewContext(output, {
    exports: module.exports, module,
    require: (id) => { assert(id in imports, `Unexpected provider dependency ${id}`); return imports[id]; },
    window: fakeWindow, document: fakeDocument,
  });
  globalThis.window = fakeWindow;
  try {
    const outer = module.exports.AppThemeProvider({ children: "content" });
    outer.props.children.type(outer.props.children.props);
  } finally { delete globalThis.window; }
  return {
    root, nextThemes, updates,
    dispatch(key, newValue) {
      let stopped = false;
      listeners.get("storage")({ key, newValue, storageArea: storage, stopImmediatePropagation: () => { stopped = true; } });
      return stopped;
    },
    cleanup() {
      cleanups.forEach((cleanup) => cleanup());
      assert.equal(listeners.size, 0);
      assert(transitionStyles.every((style) => !style.attached), "theme swaps must remove their no-transition style");
    },
  };
}

test("cross-window removal resets to defaults without resurrecting legacy v1", () => {
  withStorage({ [themeStorageKey]: "light", "panoon.theme.v1": "light", [contrastStorageKey]: "soft" }, (storage) => {
    const sync = installStorageSynchronization(storage);
    storage.removeItem(themeStorageKey);
    assert.equal(sync.dispatch(themeStorageKey, null), true);
    assert.equal(storage.getItem(themeStorageKey), "system");
    assert.equal(storage.getItem("panoon.theme.v1"), "light");
    assert.equal(sync.dispatch(themeStorageKey, "malformed"), true);
    assert.equal(sync.nextThemes.at(-1), "system");
    storage.clear();
    assert.equal(sync.dispatch(null, null), true);
    assert.equal(sync.nextThemes.at(-1), "system");
    assert(sync.updates.includes("medium"));
    assert.equal(storage.getItem(themePaletteStorageKey), "calcite");
    assert.equal(storage.getItem(catppuccinFlavorStorageKey), "mocha");
    assert.equal(sync.root.dataset.contrast, "medium");
    sync.cleanup();
  });
});

test("cross-window contrast events sanitize values and clean up their capture listener", () => {
  withStorage({ [themeStorageKey]: "dark", [contrastStorageKey]: "soft" }, (storage) => {
    const sync = installStorageSynchronization(storage);
    assert.equal(sync.dispatch(contrastStorageKey, "hard"), false);
    assert.equal(sync.root.dataset.contrast, "hard");
    assert.equal(storage.getItem(contrastStorageKey), "hard");
    assert.equal(sync.dispatch(contrastStorageKey, null), false);
    assert.equal(sync.root.dataset.contrast, "medium");
    assert.equal(sync.dispatch(contrastStorageKey, "unknown"), false);
    assert.equal(sync.root.dataset.contrast, "medium");
    sync.cleanup();
  });
});

test("cross-window palette and flavor changes sanitize independently", () => {
  withStorage({ [themeStorageKey]: "light", [contrastStorageKey]: "hard" }, storage => {
    const sync = installStorageSynchronization(storage);
    sync.dispatch(themePaletteStorageKey, "catppuccin");
    sync.dispatch(catppuccinFlavorStorageKey, "latte");
    assert.equal(sync.root.dataset.palette, "catppuccin");
    assert.equal(sync.root.dataset.flavor, "latte");
    assert.equal(storage.getItem(themeStorageKey), "light");
    sync.dispatch(catppuccinFlavorStorageKey, "malformed flavor");
    assert.equal(sync.root.dataset.flavor, "mocha");
    sync.dispatch(themePaletteStorageKey, null);
    assert.equal(sync.root.dataset.palette, "calcite");
    sync.dispatch(themePaletteStorageKey, "everforest");
    assert.equal(sync.root.dataset.palette, "everforest");
    sync.dispatch(themePaletteStorageKey, "calcite");
    assert.equal(sync.root.dataset.palette, "calcite");
    sync.dispatch(themePaletteStorageKey, "unknown palette");
    assert.equal(sync.root.dataset.palette, "calcite");
    sync.cleanup();
  });
});

 test("fresh first paint follows both system schemes and preserves explicit dark", () => {
  for (const systemDark of [false,true]) {
    for (const blocked of [false,true]) {
      const {root,storage}=runBootstrap({}, {systemDark,blocked});
      assert.equal(root.dataset.theme,systemDark?'dark':'light');
      assert.equal(root.dataset.palette,'calcite');
      assert.equal(root.dataset.contrast,'medium');
      if(!blocked)assert.equal(storage.getItem(themeStorageKey),'system');
    }
    assert.equal(runBootstrap({[themeStorageKey]:'dark'},{systemDark}).root.dataset.theme,'dark');
  }
});
