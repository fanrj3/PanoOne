export type ProjectTreeEntry = {
  name: string;
  path: string;
  kind: "directory" | "file";
  size: number;
  modifiedMs: number | null;
};

export type ProjectTreeDirectoryPage = {
  entries: ProjectTreeEntry[];
  total: number;
  page: number;
  pageSize: number;
};

export const PROJECT_TREE_PAGE_SIZE = 200;

export type ProjectTreePreviewKind = "image" | "text" | "other";

/** Text previews require reading the whole file, so cap the readable size. */
export const PROJECT_TREE_TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
/** Matches the Rust read_preview_image limit for base64 image previews. */
export const PROJECT_TREE_IMAGE_PREVIEW_MAX_BYTES = 25 * 1024 * 1024;
/** Threshold used to identify long text previews; never truncates source data. */
export const PROJECT_TREE_TEXT_PREVIEW_MAX_CHARS = 200_000;

/** Display-only JSON whitespace formatting. Preserve numeric and string lexemes exactly. */
export function formatProjectTreeJson(source: string): string | null {
  try { JSON.parse(source); } catch { return null; }
  const tokens = source.match(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:]+/g) ?? [];
  const output: string[] = [];
  let depth = 0, length = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const previous = tokens[index - 1];
    const next = tokens[index + 1];
    const newline = () => `\n${"  ".repeat(depth)}`;
    let part = token;
    if (token === "{" || token === "[") {
      depth += 1;
      if (depth > 100) return null;
      if (next !== "}" && next !== "]") part += newline();
    } else if (token === "}" || token === "]") {
      depth -= 1;
      if (previous !== "{" && previous !== "[") part = newline() + token;
    } else if (token === ",") part += newline();
    else if (token === ":") part += " ";
    length += part.length;
    if (length > 8 * 1024 * 1024) return null;
    output.push(part);
  }
  return output.join("");
}

const IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png"]);
const TEXT_EXTENSIONS = new Set([
  "json", "jsonl", "csv", "tsv", "txt", "md", "log", "geojson",
  "yaml", "yml", "toml", "ini", "cfg", "xml", "srt",
]);

export function projectTreeEntryExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

export function projectTreePreviewKind(name: string): ProjectTreePreviewKind {
  const extension = projectTreeEntryExtension(name);
  if (IMAGE_EXTENSIONS.has(extension)) return "image";
  if (TEXT_EXTENSIONS.has(extension)) return "text";
  return "other";
}

/** Hide dotfiles (like .DS_Store) from the tree by default. */
export function projectTreeVisibleEntries(entries: ProjectTreeEntry[]): ProjectTreeEntry[] {
  return entries.filter((entry) => !entry.name.startsWith("."));
}

/** Directories first, then a case-insensitive natural comparison (part_2 before part_10). */
export function sortProjectTreeEntries(entries: ProjectTreeEntry[]): ProjectTreeEntry[] {
  return [...entries].sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
    return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" });
  });
}

export function projectTreeFolderName(pathValue: string): string {
  const parts = pathValue.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : pathValue;
}

export function formatProjectTreeSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = -1;
  do {
    value /= 1024;
    unit += 1;
  } while (value >= 1024 && unit < units.length - 1);
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unit]}`;
}
