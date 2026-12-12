import { readdir, readFile, stat } from "node:fs/promises";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// The font-subset contract that used to run from this file now lives in
// check-ui-contracts.mjs (P7 Feature 141).

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const localeDir = path.join(root, "src", "i18n", "locales");
const locales = ["en", "zh", "ja", "es"];
const baseLocale = "en";
const scannedSourceDirs = [path.join(root, "src"), path.join(root, "docs")];
const scannedSourceFiles = [path.join(root, "scripts", "checks", "check-i18n.mjs")];
const scannedExtensions = new Set([".ts", ".tsx", ".json", ".mjs", ".md"]);
const suspiciousFragments = [
  "\ufffd",
  "\u8133",
  "\u9365",
  "\u6d93",
  "\u4f28",
  "\u9287",
  "\u9288",
  "\u9289",
  "\u68f0",
  "\u7ee0",
  "\u6d63",
  "\u93c2",
  "\u93c3",
  "\u747e",
  "\u59dd",
  "\u9354",
  "\u93b5",
  "\u5bf0",
  "\u5e3d",
];
const visibleAttributePattern = /\b(?:placeholder|title|aria-label)="([^"{]*[A-Za-z][^"{]*)"/g;

async function readLocale(locale) {
  const file = path.join(localeDir, `${locale}.json`);
  return JSON.parse(await readFile(file, "utf8"));
}

function flatten(value, prefix = "") {
  if (typeof value === "string") return [[prefix, value]];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid i18n node at ${prefix || "<root>"}`);
  }
  return Object.entries(value).flatMap(([key, child]) => flatten(child, prefix ? `${prefix}.${key}` : key));
}

function keySet(resource) {
  return new Set(flatten(resource).map(([key]) => key));
}

async function collectSourceFiles(target) {
  const info = await stat(target);
  if (info.isFile()) return scannedExtensions.has(path.extname(target)) ? [target] : [];
  const children = await readdir(target);
  const nested = await Promise.all(children.map((child) => collectSourceFiles(path.join(target, child))));
  return nested.flat();
}

function lineForIndex(source, index) {
  return source.slice(0, index).split(/\r?\n/).length;
}

function visibleJsxText(source, file) {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const matches = [];
  function visit(node) {
    if (ts.isJsxText(node)) {
      const text = node.text.trim();
      const siblings = node.parent.children;
      const position = siblings.indexOf(node);
      const previous = siblings[position - 1];
      const next = siblings[position + 1];
      // Preserve the standalone-copy scope of the earlier check: a complete
      // literal between tag boundaries, including copy after a self-closing icon.
      // Mixed expression suffixes such as {bytes} MiB are a separate audit.
      const afterTag = !previous || ts.isJsxSelfClosingElement(previous);
      const beforeTag = !next || !ts.isJsxExpression(next);
      if (afterTag && beforeTag && /^[A-Za-z]/.test(text)) {
        matches.push({ text, index: node.pos + node.text.indexOf(text) });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return matches;
}

// JSX attributes may contain both arrow functions and comparisons. Only actual
// JSX text nodes count as visible copy, regardless of those expression tokens.
assert.deepEqual(visibleJsxText('const view = <p>Hello world</p>;', "visible.tsx").map(({ text }) => text), ["Hello world"]);
assert.deepEqual(visibleJsxText('const view = <p><Icon />Open folder</p>;', "icon-copy.tsx").map(({ text }) => text), ["Open folder"]);
assert.deepEqual(visibleJsxText('const view = <Button onClick={() => findMatch(matchIndex < 0 ? 0 : -1)}><ArrowUp /></Button>;', "callback.tsx"), []);
assert.deepEqual(visibleJsxText('const view = <p>{bytes} MiB</p>;', "mixed-copy.tsx"), []);

const resources = Object.fromEntries(await Promise.all(locales.map(async (locale) => [locale, await readLocale(locale)])));
const baseKeys = keySet(resources[baseLocale]);
const failures = [];

for (const locale of locales) {
  const entries = flatten(resources[locale]);
  const keys = new Set(entries.map(([key]) => key));
  for (const key of baseKeys) {
    if (!keys.has(key)) failures.push(`${locale} missing key: ${key}`);
  }
  for (const key of keys) {
    if (!baseKeys.has(key)) failures.push(`${locale} has extra key: ${key}`);
  }
  for (const [key, text] of entries) {
    if (!text.trim()) failures.push(`${locale}.${key} is empty`);
    for (const fragment of suspiciousFragments) {
      if (text.includes(fragment)) failures.push(`${locale}.${key} contains suspicious mojibake fragment: ${fragment}`);
    }
  }
}

const sourceFiles = [
  ...(await Promise.all(scannedSourceDirs.map(collectSourceFiles))).flat(),
  ...scannedSourceFiles,
];
for (const file of sourceFiles) {
  const source = await readFile(file, "utf8");
  for (const fragment of suspiciousFragments) {
    if (source.includes(fragment)) {
      failures.push(`${path.relative(root, file)} contains suspicious mojibake fragment: ${fragment}`);
    }
  }
  if (path.extname(file) === ".tsx") {
    for (const match of visibleJsxText(source, file)) {
      failures.push(`${path.relative(root, file)}:${lineForIndex(source, match.index)} contains inline visible JSX text: ${match.text}`);
    }
    for (const match of source.matchAll(visibleAttributePattern)) {
      // Keep the official shadcn Spinner source unchanged. Business callers
      // provide the localized live-status label and mark its icon aria-hidden.
      if (path.relative(root, file).replaceAll("\\", "/") === "src/components/ui/spinner.tsx"
        && match[0] === 'aria-label="Loading"') continue;
      failures.push(`${path.relative(root, file)}:${lineForIndex(source, match.index ?? 0)} contains inline visible JSX attribute text: ${match[1].trim()}`);
    }
  }
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}

console.log(`i18n coverage ok: ${locales.length} locales, ${baseKeys.size} keys`);
