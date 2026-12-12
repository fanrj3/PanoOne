import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const repoRoot = process.cwd();
const modulePath = path.join(repoRoot, "src", "lib", "projectTree.ts");
const moduleSource = fs.readFileSync(modulePath, "utf8");
const moduleJavaScript = ts.transpileModule(moduleSource, {
  compilerOptions: {
    module: ts.ModuleKind.ES2022,
    target: ts.ScriptTarget.ES2020,
  },
  fileName: modulePath,
}).outputText;
const moduleUrl = `data:text/javascript;base64,${Buffer.from(moduleJavaScript).toString("base64")}`;
const {
  formatProjectTreeSize,
  formatProjectTreeJson,
  projectTreeEntryExtension,
  projectTreeFolderName,
  projectTreePreviewKind,
  projectTreeVisibleEntries,
  sortProjectTreeEntries,
} = await import(moduleUrl);

function entry(overrides = {}) {
  return {
    name: "file.txt",
    path: "/project/file.txt",
    kind: "file",
    size: 10,
    modifiedMs: null,
    ...overrides,
  };
}

test("display formatting preserves exact scientific values and escaped JSON source", () => {
  const source = '{"id":900719925474099312345,"number":1.2300e+99,"neg":-0,"escaped":"a\\\\b\\\"c","array":[],"object":{}}';
  const formatted = formatProjectTreeJson(source);
  assert(formatted.includes('900719925474099312345'));
  assert(formatted.includes('1.2300e+99'));
  assert(formatted.includes('"neg": -0'));
  assert(formatted.includes('"escaped": "a\\\\b\\\"c"'));
  assert.deepEqual(JSON.parse(formatted), JSON.parse(source));
  assert.equal(formatProjectTreeJson('{broken'), null);
  assert.equal(formatProjectTreeJson('['.repeat(101) + '0' + ']'.repeat(101)), null);
});

test("preview kind maps images, text and other formats", () => {
  assert.equal(projectTreePreviewKind("photo.JPG"), "image");
  assert.equal(projectTreePreviewKind("tile.jpeg"), "image");
  assert.equal(projectTreePreviewKind("cover.png"), "image");
  assert.equal(projectTreePreviewKind("images.json"), "text");
  assert.equal(projectTreePreviewKind("points.CSV"), "text");
  assert.equal(projectTreePreviewKind("notes.md"), "text");
  assert.equal(projectTreePreviewKind("area.geojson"), "text");
  assert.equal(projectTreePreviewKind("archive.zip"), "other");
  assert.equal(projectTreePreviewKind("no-extension"), "other");
});

test("entry extension ignores dotfiles and trailing dots", () => {
  assert.equal(projectTreeEntryExtension(".gitignore"), "");
  assert.equal(projectTreeEntryExtension("report."), "");
  assert.equal(projectTreeEntryExtension("points.CSV"), "csv");
});

test("visible entries hide dotfiles", () => {
  const entries = [
    entry({ name: ".DS_Store" }),
    entry({ name: "raw", kind: "directory" }),
    entry({ name: "images.json" }),
  ];
  assert.deepEqual(
    projectTreeVisibleEntries(entries).map((item) => item.name),
    ["raw", "images.json"],
  );
});

test("sorting puts directories first and compares numeric names", () => {
  const entries = [
    entry({ name: "part_10.json" }),
    entry({ name: "zeta", kind: "directory" }),
    entry({ name: "part_2.json" }),
    entry({ name: "alpha", kind: "directory" }),
  ];
  assert.deepEqual(
    sortProjectTreeEntries(entries).map((item) => item.name),
    ["alpha", "zeta", "part_2.json", "part_10.json"],
  );
});

test("size formatting uses binary units", () => {
  assert.equal(formatProjectTreeSize(0), "0 B");
  assert.equal(formatProjectTreeSize(512), "512 B");
  assert.equal(formatProjectTreeSize(1024), "1.00 KB");
  assert.equal(formatProjectTreeSize(1024 * 1024), "1.00 MB");
  assert.equal(formatProjectTreeSize(10 * 1024 * 1024), "10.0 MB");
  assert.equal(formatProjectTreeSize(200 * 1024 * 1024), "200 MB");
});

test("folder name is the last path segment", () => {
  assert.equal(projectTreeFolderName("/Users/lc/Documents/projects/singapore"), "singapore");
  assert.equal(projectTreeFolderName("C:\\data\\tasks\\singapore\\"), "singapore");
  assert.equal(projectTreeFolderName("singapore"), "singapore");
});
