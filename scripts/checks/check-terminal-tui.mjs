import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const repoRoot = process.cwd();
const sourcePath = path.join(repoRoot, "src-tauri", "src", "panoon_curses.py");
const source = fs.readFileSync(sourcePath, "utf8");
const controllerOutputSource = fs.readFileSync(path.join(repoRoot, "service-runtime", "distributed", "artifacts.js"), "utf8");
const linuxBuild = fs.readFileSync(path.join(repoRoot, "scripts", "release", "build-linux.mjs"), "utf8");
const linuxAcceptance = fs.readFileSync(path.join(repoRoot, "scripts", "release", "verify-linux-candidate.sh"), "utf8");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

for (const marker of [
  "terminalUi",
  "proxyPort",
  "panoidFile",
  "outputDir",
  "test_proxy",
  "test_pairing_code",
  "ensure_valid_pairing_code",
  "update_pairing_code",
  "start_worker",
  "remembered_worker_settings",
  "resume_worker_flow",
  "create_distributed_job",
  "build_join_command",
  "tmux",
  "OSC52",
]) {
  assert(source.includes(marker), `terminal TUI must include ${marker}`);
}
assert(source.includes('"--real", "--proxy-port"'), "real background Workers must receive the remembered proxy port");
assert(source.includes('return f"panoon://join?{query}"'), "the TUI join screen must emit the desktop GUI command format");
assert(!/def build_join_command[\s\S]*?read -r -p/.test(source), "the GUI join command must not contain a Bash prompt");
assert(source.includes('"/v1/distributed/connect"'), "the TUI must validate pairing codes before Worker registration");
assert(source.includes("urllib.request.ProxyHandler({})"), "controller API calls must bypass shell internet proxies");
assert(!source.includes(".is_relative_to("), "the embedded TUI must remain compatible with the school server's Python");
assert(
  /def start_worker[\s\S]*?test_pairing_code[\s\S]*?tmux_command\("new-session"/.test(source),
  "a bad pairing code must be rejected before a tmux Worker pane is created",
);
assert(
  /def resume_worker_flow[\s\S]*?remembered_worker_settings\(config\)[\s\S]*?test_proxy\(proxy_port\)[\s\S]*?ensure_valid_pairing_code[\s\S]*?start_worker/.test(source),
  "stopped Workers must resume from remembered settings only after proxy and pairing preflight",
);
const stopWorkerSource = source.match(/def stop_worker[\s\S]*?(?=\ndef remembered_worker_settings)/)?.[0] ?? "";
assert(!stopWorkerSource.includes('["workerSpec"] = ""'), "stopping a Worker must retain the exact settings needed to resume it");
assert(source.includes('"续跑Worker"') && source.includes('config["terminalUi"].get("workerSpec")'), "the S action must visibly offer resume when settings are remembered");
assert(source.includes("progress.get('skippedExisting')"), "the dashboard must report results skipped by the controller");
for (const variable of ["PANOON_CLI_CONFIG", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
  assert(source.includes(`"${variable}"`), `terminal self-tests must isolate ${variable}`);
}
for (const marker of [
  'PROXY_PROBE_PANOID = "0aQbHE7xmr8y6B0_swzGXQ"',
  '"cb_client": "maps_sv.tactile"',
  '"User-Agent": PROXY_PROBE_USER_AGENT',
  'tile_status != 200',
  'tile_signature != b"\\xff\\xd8\\xff"',
]) {
  assert(source.includes(marker), `proxy preflight must validate a real Street View JPEG: ${marker}`);
}
assert(!source.includes('Request("https://streetviewpixels-pa.googleapis.com/v1/tile")'), "proxy preflight must not reject the bare tile endpoint's expected HTTP 403");
assert(source.includes('"workers", "job", "create"'), "new downloads must be submitted to the controller");
assert(source.includes("worker_session_state()"), "the dashboard must restore the per-user tmux Worker state");
assert(source.includes("choose_profile"), "download profiles must be selectable without typing their names");
assert(
  source.includes('f"tmux -L {TMUX_SOCKET} attach -t {session_name}"'),
  "the dashboard must print the exact attach command for the private tmux socket",
);
assert(
  source.includes('"/v1/distributed/jobs?limit=50"'),
  "the dashboard must read distributed job state from the controller",
);
assert(
  source.includes("AVERAGE_IMAGE_MEGABYTES = 0.53"),
  "the progress card must estimate MB/s at 0.53 MB per image like the web console",
);
assert(
  source.includes("SPEED_SAMPLE_LIMIT = 5") && source.includes("class SpeedTracker"),
  "the progress card must smooth speed over about five samples",
);
assert(source.includes("def format_eta("), "the progress card must show an estimated remaining time");
assert(source.includes("def aggregate_progress("), "the progress card must aggregate progress across controller jobs");
assert(source.includes("def carry_last_snapshot("), "network errors must keep the last known board visible");
assert(
  source.includes("总进度") && source.includes("预计剩余") && source.includes("采样中"),
  "the progress card must use the shared web-console wording",
);
assert(source.includes("def job_location("), "job rows must show the output city label");
assert(!source.includes("lastJobId"), "the TUI must not keep its own copy of the last distributed job id");
assert(source.includes("def recent_run_rows("), "recent runs must merge controller jobs with local runs");
assert(
  /def recent_run_rows[\s\S]*?snapshot\.get\("jobs"\)[\s\S]*?config\.get\("history"\)/.test(source),
  "recent runs must show controller jobs and local runs from one place",
);
assert(source.includes("def start_local_download("), "a local download must run in its own process");
assert(
  /def start_local_download[\s\S]*?tmux_command\(\s*"new-session"/.test(source),
  "the local download must run in its own tmux session like the Worker",
);
assert(
  source.includes("下载方式：本机直连[1] / 提交控制器[2]"),
  "new downloads must default to this machine and offer the controller path explicitly",
);
assert(source.includes("def stop_local_download("), "a running local download must be stoppable");
assert(
  source.includes('"最近任务"'),
  "the dashboard must show recent runs instead of an empty filler card",
);
assert(
  /def choose_profile[\s\S]*?stdscr\.erase\(\)/.test(source),
  "the profile menu must clear itself so wizard prompts do not stack on screen",
);
for (const marker of [
  "curses.use_default_colors()",
  "curses.init_pair(CP_TITLE, curses.COLOR_WHITE, curses.COLOR_BLACK)",
  "curses.init_pair(CP_PROMPT, curses.COLOR_BLACK, curses.COLOR_WHITE)",
  "curses.init_pair(CP_CARD, -1, -1)",
  "draw_title_bar",
]) {
  assert(source.includes(marker), `terminal TUI must follow the TensorMesh palette contract: ${marker}`);
}
assert(!source.includes("curses.A_REVERSE"), "terminal TUI must use explicit color pairs instead of theme-dependent reverse video");
assert(/def tui\(stdscr\)[\s\S]*?init_colors\(\)[\s\S]*?curses\.curs_set\(0\)/.test(source), "terminal TUI must initialize the palette before drawing");
assert(controllerOutputSource.includes("ensureControllerOutputWritable"), "the controller must reject unwritable final output paths before dispatch");
for (const binary of ['"panoon"', '"panoon-tui"', '"panoon-worker"']) {
  assert(linuxBuild.includes(binary), `Linux release must include ${binary}`);
}
for (const marker of [
  "PANOON_CLI_CONFIG",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "PANOON_TMUX_SOCKET",
  "PANOON_WORKER_SESSION",
  "protected_before",
  "trap cleanup EXIT INT TERM",
  'setsid "$release_dir/panoon-worker" controller',
  'kill -- "-$controller_pid"',
  "invalid_pairing_code",
  "workers pause",
  "workers resume",
  "completed real",
]) {
  assert(linuxAcceptance.includes(marker), `Linux candidate acceptance must enforce ${marker}`);
}

const candidates = [
  process.env.PANOON_PYTHON ? { command: process.env.PANOON_PYTHON, args: [] } : null,
  ...(process.platform === "win32" ? [{ command: "py", args: ["-3"] }] : []),
  { command: "python3", args: [] },
  { command: "python", args: [] },
].filter(Boolean);
let result = null;
let lastFailure = null;
for (const candidate of candidates) {
  const attempted = spawnSync(candidate.command, [...candidate.args, sourcePath, "--self-test"], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, PYTHONPATH: path.join(repoRoot, "mapillary-runtime"),
      PANOON_DIAGNOSTICS_DIR: path.join(repoRoot, ".integration/runtime-logging/terminal-self-test") },
  });
  if (attempted.error?.code === "ENOENT") continue;
  if (attempted.status === 0) {
    result = attempted;
    break;
  }
  lastFailure = attempted;
}
assert(result, `Python 3 is required to self-test the embedded curses UI: ${lastFailure?.stderr || lastFailure?.stdout || "no interpreter found"}`);
assert(result.stdout.includes("panoon curses self-test ok"), "terminal TUI self-test did not report success");

console.log("terminal TUI contract ok: TensorMesh palette, remembered form, tmux background Worker, restore dashboard, join command");
