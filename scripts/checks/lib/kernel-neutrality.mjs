// The kernel neutrality gate (design §20.6, S1): kernel source trees contain
// no source-specific identifiers. The gate scans the kernel paths and the
// shipped non-code files, reports every match, and regenerates the companion
// code map (docs/architecture/all-in-plugin-code-map.md), keeping each file's
// destination and notes. It reports from M1 and blocks at M5.
//
// The kernel folders still carry their 0.6 names: service-runtime/ becomes
// kernel-service/ and mapillary-runtime/ becomes data-engine/ (Appendix F).
// Both names are scanned, so the gate keeps working across the rename.
//
// Allowed: each runtime's compatibility module, compat/legacy-sources.* (in
// Rust compat/legacy_sources.rs). It declares when it expires and the
// stored-format keys that cannot change, which are then allowed by name in
// every kernel file (F-039):
//
//   EXPIRES = "0.9.0"            (JS/TS: export const; Rust: pub const EXPIRES: &str)
//   STORED_KEYS = ["panoId"]     (Rust: pub const STORED_KEYS: &[&str] = &[...])
//
// Generated files under src-tauri/gen/ are listed but checked through their
// sources.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const TERMS = "mapillary|google|gsv|streetview|street_view|panoid|pano_id";

export const KERNEL_ROOTS = ["data-engine/", "kernel-service/", "mapillary-runtime/", "mcp/src/", "service-runtime/", "src-tauri/src/", "src/"];
const CODE = /\.(rs|ts|tsx|js|mjs|cjs|py)$/;
// Tests, checks and benchmarks move with their subject; vendored and built bundles are not kernel source.
const NOT_KERNEL_CODE = [/\.test\.[^/]+$/, /(^|\/)tests?\//, /_tests\.rs$/, /(^|\/)test[-_]support(\/|\.rs$)/, /\.bundle\.[^/]+$/, /(^|\/)vendor\//];
const SHIPPED = [
  /^src\/i18n\/locales\/[^/]+\.json$/,
  /^src-tauri\/permissions\/[^/]+\.toml$/,
  /^src-tauri\/tauri\.conf\.json$/,
  /^mcp\/(server|integration|package)\.json$/,
  /^mcp\/skills\//,
  /^src\/styles\.css$/,
];
const GENERATED = /^src-tauri\/gen\//;
const COMPAT = /(^|\/)compat\/legacy[-_]sources\.[a-z]+$/;

export const UNASSIGNED = "Unassigned";

/** "code", "compat", "shipped", "generated", or null when the gate does not scan the file. */
export function classify(file) {
  if (GENERATED.test(file)) return "generated";
  if (SHIPPED.some((pattern) => pattern.test(file))) return "shipped";
  if (!CODE.test(file) || !KERNEL_ROOTS.some((root) => file.startsWith(root))) return null;
  if (NOT_KERNEL_CODE.some((pattern) => pattern.test(file))) return null;
  return COMPAT.test(file) ? "compat" : "code";
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The lines that name a source, and which terms they use; declared stored keys are masked first. */
export function findMatches(text, storedKeys = []) {
  const masks = storedKeys.map((key) => new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(key)}(?![A-Za-z0-9_])`, "g"));
  const terms = new Set();
  let lines = 0;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw;
    for (const mask of masks) line = line.replace(mask, " ");
    const found = line.match(new RegExp(TERMS, "gi"));
    if (!found) continue;
    lines += 1;
    for (const term of found) terms.add(term.toLowerCase());
  }
  return { lines, terms: [...terms].sort() };
}

/** A compatibility module's expiry version and stored-format keys, in any of the kernel's languages. */
export function readCompatModule(text) {
  const expires = /\bEXPIRES\b[^=\n]*=\s*["'](\d+\.\d+\.\d+)["']/.exec(text)?.[1] ?? null;
  const list = /\bSTORED_KEYS\b[^=\n]*=\s*&?[[(]([^\])]*)[\])]/.exec(text)?.[1] ?? "";
  const storedKeys = [...list.matchAll(/["']([A-Za-z_][A-Za-z0-9_]*)["']/g)].map((match) => match[1]);
  return { expires, storedKeys };
}

export function compareVersions(a, b) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

/** Tracked files and new files git does not ignore, as forward-slash paths. */
export function listFiles(root) {
  let output;
  try {
    output = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw new Error(`git ls-files failed in ${root}: ${String(error.stderr || error.message).trim()}`);
  }
  return [...new Set(output.split("\0").filter(Boolean))].filter((file) => existsSync(path.join(root, file))).sort();
}

function readText(root, file) {
  const text = readFileSync(path.join(root, file), "utf8");
  return text.includes("\0") ? null : text;
}

/** Scans the files the gate covers; `files` are paths relative to `root`. */
export function scan(root, files, { version = null } = {}) {
  const scanned = { code: [], compat: [], shipped: [], generated: [] };
  for (const file of files) {
    const kind = classify(file);
    if (kind) scanned[kind].push(file);
  }
  const compat = scanned.compat.map((file) => {
    const text = readText(root, file) ?? "";
    const declared = readCompatModule(text);
    const problems = [];
    if (!declared.expires) problems.push("declares no EXPIRES version");
    else if (version && compareVersions(version, declared.expires) >= 0) problems.push(`expired at ${declared.expires} (the app is ${version})`);
    return { file, ...declared, ...findMatches(text), problems };
  });
  const storedKeys = [...new Set(compat.flatMap((module) => module.storedKeys))].sort();
  const matches = [];
  for (const kind of ["code", "compat", "shipped", "generated"]) {
    for (const file of scanned[kind]) {
      const text = readText(root, file);
      if (text === null) continue;
      const found = kind === "compat" ? findMatches(text) : findMatches(text, storedKeys);
      if (found.lines) matches.push({ file, kind, ...found });
    }
  }
  matches.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return { scanned, matches, compat, storedKeys };
}

function splitRow(line) {
  return line.replace(/^\|/, "").replace(/\|\s*$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim());
}

/** The destinations and notes recorded in the code map, by file. */
export function parseCodeMap(text) {
  const rows = new Map();
  const date = /Generated on (\d{4}-\d{2}-\d{2})/.exec(text)?.[1] ?? null;
  let inTable = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\|\s*File\s*\|\s*Destination\s*\|\s*Notes\s*\|\s*$/.test(line)) { inTable = true; continue; }
    if (!line.startsWith("|")) { inTable = false; continue; }
    if (!inTable || /^\|\s*-/.test(line)) continue;
    const [first, destination = "", notes = ""] = splitRow(line);
    const file = /^`([^`]+)`$/.exec(first)?.[1];
    if (file) rows.set(file, { destination, notes });
  }
  return { date, rows };
}

/** "kernel", "plugins", "generated" or "unassigned", from a destination. */
export function destinationGroup(destination) {
  if (destination === UNASSIGNED || !destination) return "unassigned";
  if (destination === "Generated") return "generated";
  return destination.startsWith("Kernel") ? "kernel" : "plugins";
}

function defaultEntry(kind) {
  if (kind === "generated") return { destination: "Generated", notes: "Checked through its source" };
  if (kind === "compat") return { destination: "Kernel compat module", notes: "Allowed until it expires" };
  return { destination: UNASSIGNED, notes: "" };
}

function areaOf(file) {
  return file.startsWith("mcp/") ? "mcp" : file.split("/")[0];
}

/** Each match with the destination and notes the map gives it, or a default for a new one. */
export function entries(matches, rows) {
  return matches.map((match) => ({ ...match, ...(rows.get(match.file) ?? defaultEntry(match.kind)) }));
}

/** The code map for these matches. */
export function renderCodeMap({ date, scanned, matches, rows }) {
  const all = entries(matches, rows);
  const code = all.filter((entry) => entry.kind === "code" || entry.kind === "compat");
  const other = all.filter((entry) => entry.kind === "shipped" || entry.kind === "generated");
  const scannedCode = [...scanned.code, ...scanned.compat];
  const roots = KERNEL_ROOTS.filter((root) => scannedCode.some((file) => file.startsWith(root)));
  const byArea = new Map();
  for (const entry of code) {
    const area = areaOf(entry.file);
    if (!byArea.has(area)) byArea.set(area, []);
    byArea.get(area).push(entry);
  }
  // Ordered as paths are, so `src-tauri/` comes before `src/`.
  const areas = [...byArea.keys()].sort((a, b) => (`${a}/` < `${b}/` ? -1 : 1));
  const count = (list, group) => list.filter((entry) => destinationGroup(entry.destination) === group).length;
  const showUnassigned = count(code, "unassigned") > 0;
  const row = (cells) => `| ${cells.join(" | ")} |`;
  const rootList = roots.map((root) => `\`${root}\``);
  const rootText = rootList.length > 1 ? `${rootList.slice(0, -1).join(", ")} and ${rootList.at(-1)}` : rootList.join("");

  const lines = [
    "# all-in-plugin code destination map",
    "",
    `Generated on ${date} by \`node scripts/checks/check-kernel-neutrality.mjs --write\``,
    `from a scan of the ${scannedCode.length} kernel source files: Rust, TypeScript, JavaScript and Python`,
    `under ${rootText},`,
    `excluding tests and vendored bundles. ${code.length} files match`,
    `\`${TERMS}\` (case-insensitive).`,
    "Every match is listed with its destination. The kernel-neutrality gate",
    "(§20.6 of [all-in-plugin.md](all-in-plugin.md)) regenerates this list and keeps each",
    `file's destination and notes; a new match is listed as ${UNASSIGNED} until it is given one.`,
    "A file may leave the list only by moving to a plugin or by losing its source identifiers.",
    "",
    "Tests, checks and benchmarks under `scripts/` and `*.test.*` files are not listed:",
    "each moves with its subject.",
    "",
    row(["Area", "Files", "To plugins (whole or split)", "Kernel", ...(showUnassigned ? [UNASSIGNED] : [])]),
    row(["---", "---", "---", "---", ...(showUnassigned ? ["---"] : [])]),
  ];
  for (const area of areas) {
    const list = byArea.get(area);
    lines.push(row([`\`${area}\``, list.length, count(list, "plugins"), count(list, "kernel"), ...(showUnassigned ? [count(list, "unassigned")] : [])]));
  }
  lines.push(row(["**Total**", `**${code.length}**`, `**${count(code, "plugins")}**`, `**${count(code, "kernel")}**`, ...(showUnassigned ? [`**${count(code, "unassigned")}**`] : [])]));
  const table = (list) => ["| File | Destination | Notes |", "| --- | --- | --- |", ...list.map((entry) => `| \`${entry.file}\` | ${entry.destination} | ${entry.notes} |`)];
  for (const area of areas) lines.push("", `## \`${area}\``, "", ...table(byArea.get(area)));
  if (other.length) {
    lines.push(
      "",
      "## Shipped non-code files",
      "",
      `${other.length} tracked files that ship with the app (locales, permissions, Tauri config, MCP manifests`,
      "and skills, the MCP package manifest and the stylesheet) also match. The neutrality gate",
      "scans them too (§20.6); generated files under `src-tauri/gen/` are checked through their sources.",
      "",
      ...table(other),
    );
  }
  return `${lines.join("\n")}\n`;
}

function localDate(now = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Runs the gate: scans `root`, compares the matches with the code map, and
 * writes the map again when `write` is set. `failures` is what blocking mode
 * (from M5) fails on: every match outside the allowed files, and each
 * compatibility module that has expired or declares no expiry.
 */
export function runGate({ root, mapFile, write = false, date = localDate(), files = listFiles(root) }) {
  const packageFile = path.join(root, "package.json");
  const version = existsSync(packageFile) ? JSON.parse(readFileSync(packageFile, "utf8")).version ?? null : null;
  const result = scan(root, files, { version });
  const existing = existsSync(mapFile) ? readFileSync(mapFile, "utf8") : null;
  const { date: mapDate, rows } = existing ? parseCodeMap(existing) : { date: null, rows: new Map() };
  const listed = entries(result.matches, rows);
  const matched = new Set(result.matches.map((match) => match.file));
  const current = existing !== null && renderCodeMap({ date: mapDate ?? date, ...result, rows }).replace(/\r\n/g, "\n") === existing.replace(/\r\n/g, "\n");
  let written = false;
  if (write && !current) {
    mkdirSync(path.dirname(mapFile), { recursive: true });
    writeFileSync(mapFile, renderCodeMap({ date, ...result, rows }));
    written = true;
  }
  const failures = [
    ...result.matches.filter((match) => match.kind === "code" || match.kind === "shipped").map((match) => ({ file: match.file, reason: `names ${match.terms.join(", ")} on ${match.lines} line${match.lines === 1 ? "" : "s"}` })),
    ...result.compat.flatMap((module) => module.problems.map((reason) => ({ file: module.file, reason }))),
  ];
  return {
    version,
    scanned: Object.fromEntries(Object.entries(result.scanned).map(([kind, list]) => [kind, list.length])),
    matches: listed,
    lines: result.matches.reduce((sum, match) => sum + match.lines, 0),
    compat: result.compat,
    storedKeys: result.storedKeys,
    added: listed.filter((entry) => !rows.has(entry.file)),
    removed: [...rows.keys()].filter((file) => !matched.has(file)).sort(),
    unassigned: listed.filter((entry) => destinationGroup(entry.destination) === "unassigned"),
    map: { file: mapFile, exists: existing !== null, current, written },
    failures,
  };
}

/** The report printed in report mode, as plain text or Markdown for a CI summary. */
export function formatReport(result, { markdown = false, mapPath = "docs/architecture/all-in-plugin-code-map.md" } = {}) {
  const code = result.matches.filter((entry) => entry.kind === "code" || entry.kind === "compat");
  const other = result.matches.filter((entry) => entry.kind === "shipped" || entry.kind === "generated");
  const group = (name) => code.filter((entry) => destinationGroup(entry.destination) === name).length;
  const item = (text) => (markdown ? `- ${text}` : `  ${text}`);
  const file = (name) => (markdown ? `\`${name}\`` : name);
  const lines = [
    markdown ? "## Kernel neutrality (report mode)" : "Kernel neutrality (design §20.6): report mode until M5",
    "",
    `Scanned ${result.scanned.code + result.scanned.compat} kernel source files and ${result.scanned.shipped + result.scanned.generated} shipped non-code files.`,
    `${code.length} source files and ${other.length} non-code files name a source, on ${result.lines} lines.`,
    `Destinations of the source files: ${group("plugins")} to plugins, ${group("kernel")} stay in the kernel, ${group("unassigned")} unassigned.`,
  ];
  if (result.added.length) {
    lines.push("", `New since the code map (${result.added.length}); each needs a destination:`);
    for (const entry of result.added) lines.push(item(`${file(entry.file)}: ${entry.terms.join(", ")} on ${entry.lines} line${entry.lines === 1 ? "" : "s"}`));
  }
  if (result.removed.length) {
    lines.push("", `No longer naming a source, or gone (${result.removed.length}); they leave the map when it is written:`);
    for (const name of result.removed) lines.push(item(file(name)));
  }
  const unassignedOld = result.unassigned.filter((entry) => !result.added.includes(entry));
  if (unassignedOld.length) {
    lines.push("", `Listed in the map without a destination (${unassignedOld.length}):`);
    for (const entry of unassignedOld) lines.push(item(file(entry.file)));
  }
  lines.push("", result.compat.length ? "Compatibility modules:" : "Compatibility modules: none yet.");
  for (const module of result.compat) {
    const keys = module.storedKeys.length ? `stored keys ${module.storedKeys.join(", ")}` : "no stored keys";
    lines.push(item(`${file(module.file)}: expires ${module.expires ?? "(not declared)"}, ${keys}${module.problems.length ? `; ${module.problems.join("; ")}` : ""}`));
  }
  lines.push("");
  if (result.map.written) lines.push(`Wrote ${mapPath}.`);
  else if (result.map.current) lines.push(`${mapPath} is current.`);
  else if (result.added.length || result.removed.length || !result.map.exists) lines.push(`${mapPath} is out of date: run \`node scripts/checks/check-kernel-neutrality.mjs --write\` and give new files a destination.`);
  else lines.push(`${mapPath} lists the right files, but its summary or layout is stale: run \`node scripts/checks/check-kernel-neutrality.mjs --write\`.`);
  lines.push(`Blocking mode (M5) would fail on ${result.failures.length} file${result.failures.length === 1 ? "" : "s"}.`);
  return `${lines.join("\n")}\n`;
}
