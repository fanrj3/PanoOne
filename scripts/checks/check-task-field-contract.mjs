// §3.5 实施要点 4：四端创建任务必须携带任务名（options.name），且服务端
// 快照按同一字段集合带出，供桌面 / MCP / CLI-TUI / 进度页读取。
// 覆盖：桌面 Rust（create_session_distributed_download）、MCP（panoon_download）、
// CLI/TUI（panoon-tui workers job create）、服务端（createDistributedJob 清洗 + 快照）。
import fs from "node:fs";
import path from "node:path";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const repoRoot = process.cwd();
const read = (relativePath) => fs.readFileSync(path.join(repoRoot, relativePath), "utf8");

function slice(source, start, end, label) {
  const startIndex = source.indexOf(start);
  assert(startIndex >= 0, `${label}: source marker not found: ${start}`);
  const rest = source.slice(startIndex);
  const endIndex = rest.indexOf(end, start.length);
  assert(endIndex > 0, `${label}: source end marker not found: ${end}`);
  return rest.slice(0, endIndex);
}

// 提取 options 对象字面量（大括号配对），并收集其中的键名。
function extractObject(source, marker, label) {
  const markerIndex = source.search(marker);
  assert(markerIndex >= 0, `${label}: options object not found`);
  const openIndex = source.indexOf("{", markerIndex);
  assert(openIndex >= 0, `${label}: options object has no opening brace`);
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex, index + 1);
    }
  }
  throw new Error(`${label}: options object is not balanced`);
}

function objectKeys(literal) {
  const inner = literal.slice(1, -1);
  const segments = [];
  let depth = 0;
  let segment = "";
  for (const char of inner) {
    if ("{[(".includes(char)) depth += 1;
    if ("}])".includes(char)) depth -= 1;
    if (char === "," && depth === 0) {
      segments.push(segment);
      segment = "";
      continue;
    }
    segment += char;
  }
  if (segment.trim()) segments.push(segment);
  const keys = [];
  for (const raw of segments) {
    const text = raw.trim();
    if (!text || text.startsWith("...")) continue;
    const match = text.match(/^(?:"([A-Za-z_$][\w$]*)"|([A-Za-z_$][\w$]*))\s*(?::|$)/);
    if (match) keys.push(match[1] ?? match[2]);
  }
  return [...new Set(keys)].sort();
}

const SHARED_FIELDS = ["storageMode", "outputDir", "overwrite"];

const desktopSource = read("src-tauri/src/commands/worker.rs");
const mcpDownloadSource = read("mcp/src/tools/download.mjs");
const mcpCommonSource = read("mcp/src/tools/common.mjs");
const tuiSource = read("src-tauri/src/bin/panoon-tui.rs");
const serverSource = [read("service-runtime/distributed/jobs.js"), read("service-runtime/distributed/tasks.js")].join("`n");

// 1) 桌面 Rust：create_session_distributed_download body 含 options.name。
const desktopCreate = slice(
  desktopSource,
  "async fn create_session_distributed_download",
  "async fn cancel_session_distributed_download",
  "desktop",
);
assert(
  /body\["options"\]\["name"\]\s*=\s*serde_json::json!/.test(desktopCreate),
  "desktop create_session_distributed_download must write the task name into body.options.name",
);
assert(
  /name\.chars\(\)\.take\(120\)/.test(desktopCreate),
  "desktop task names must be capped at 120 chars before submission",
);
const desktopOptions = extractObject(desktopCreate, /"options"\s*:\s*\{/, "desktop");
assert(desktopOptions.includes('"storageMode": "upload-back"'), "desktop options must request upload-back storage");

// 2) MCP：panoon_download 携带 options.name（可选参数）。
assert(
  /name:\s*z\.string\(\)\.optional\(\)/.test(mcpDownloadSource),
  "MCP panoon_download must expose an optional name parameter",
);
assert(
  /requireString\(args\.name, "name", \{ max: 120 \}\)/.test(mcpDownloadSource),
  "MCP panoon_download must trim and cap the task name at 120 chars",
);
assert(
  /storageMode: "upload-back"/.test(mcpDownloadSource),
  "MCP options must request upload-back storage",
);
assert(
  /\.\.\.\(name \? \{ name \} : \{\}\)/.test(mcpDownloadSource),
  "MCP panoon_download must include options.name only when provided",
);
const mcpOptions = extractObject(mcpDownloadSource, /const options = \{/, "mcp");
assert(mcpOptions.includes('"upload-back"'), "MCP options must request upload-back storage");

// 3) CLI/TUI：workers job create body 含 options.name。
const tuiCreate = slice(tuiSource, "async fn run_worker_job_create", "async fn run_worker_job_list", "tui");
assert(
  /body\["options"\]\["name"\]\s*=\s*json!/.test(tuiCreate),
  "TUI workers job create must write the task name into body.options.name",
);
assert(
  /name\.chars\(\)\.take\(120\)/.test(tuiCreate),
  "TUI task names must be capped at 120 chars before submission",
);
const tuiOptions = extractObject(tuiCreate, /"options"\s*:\s*\{/, "tui");
assert(tuiOptions.includes('"storageMode": "upload-back"'), "TUI options must request upload-back storage");
const tuiCommand = slice(tuiSource, "enum WorkerJobCommands", "enum ConfigCommands", "tui-command");
assert(
  /name:\s*String/.test(tuiCommand) && /task name/i.test(tuiCommand),
  "TUI workers job create must expose a --name flag (clap derives it from the name field)",
);

// 4) 服务端：options.name 清洗 + 快照带出。
const serverCreate = slice(serverSource, "export function createDistributedJob", "export function sanitizeDistributedId", "server");
assert(
  /const name = normalizeDistributedJobName\(body\.options\?\.name\)/.test(serverCreate),
  "server must normalize body.options.name before storing the job",
);
assert(
  /\.\.\.\(name \? \{ name \} : \{\}\)/.test(serverCreate),
  "server job options must include the sanitized name only when present",
);
const serverOptions = extractObject(serverCreate, /options\s*:\s*\{/, "server");
assert(serverOptions.includes('"upload-back"'), "server job options must keep upload-back storage");
const serverNameNormalizer = slice(
  serverSource,
  "export function normalizeDistributedJobName",
  "export function createDistributedJob",
  "server-normalizer",
);
assert(
  /\.slice\(0, 120\)/.test(serverNameNormalizer),
  "server normalizeDistributedJobName must cap names at 120 chars",
);
assert(
  /replace\(\/\[\\u0000-\\u001f\\u007f-\\u009f\]\/g, " "\)/.test(serverNameNormalizer),
  "server normalizeDistributedJobName must strip control characters",
);
const serverSnapshot = slice(
  serverSource,
  "export function distributedJobSnapshot",
  "export function normalizedDistributedTaskState",
  "server-snapshot",
);
assert(
  /options:\s*job\.options/.test(serverSnapshot),
  "server job snapshot must expose job.options so every end reads options.name",
);

// 5) 读取端：MCP 摘要优先读取快照任务名（跨端字段集合一致）。
assert(
  /job\?\.options\?\.name/.test(mcpCommonSource),
  "MCP jobSummary must read options.name from the job snapshot",
);
assert(
  /export function jobSummary/.test(mcpCommonSource),
  "MCP jobSummary must be exported from tools/common.mjs",
);

// 6) 四端 options 字段集合一致（共享字段为 required 子集；name 由各方独立断言）。
const ends = {
  desktop: { file: "src-tauri/src/commands/worker.rs", optionKeys: objectKeys(desktopOptions) },
  mcp: { file: "mcp/src/tools/download.mjs", optionKeys: objectKeys(mcpOptions) },
  tui: { file: "src-tauri/src/bin/panoon-tui.rs", optionKeys: objectKeys(tuiOptions) },
  server: { file: "service-runtime/distributed/jobs.js", optionKeys: objectKeys(serverOptions) },
};
for (const [end, info] of Object.entries(ends)) {
  for (const field of SHARED_FIELDS) {
    assert(
      info.optionKeys.includes(field),
      `${end} options are missing the shared task field ${field}: ${info.optionKeys.join(", ")}`,
    );
  }
}

const report = {
  check: "task-field-contract",
  sharedOptionFields: SHARED_FIELDS,
  nameField: "options.name",
  ends,
  snapshot: {
    server: "distributedJobSnapshot exposes options (with name)",
    mcp: "jobSummary reads options.name",
  },
};
console.log(`task field contract ok: ${JSON.stringify(report)}`);
