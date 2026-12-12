import fs from "node:fs";
import path from "node:path";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const repoRoot = process.cwd();
const cargoToml = fs.readFileSync(path.join(repoRoot, "src-tauri", "Cargo.toml"), "utf8");
const buildRs = fs.readFileSync(path.join(repoRoot, "src-tauri", "build.rs"), "utf8");
const mainRs = fs.readFileSync(path.join(repoRoot, "src-tauri", "src", "main.rs"), "utf8");
const tuiSource = fs.readFileSync(
  path.join(repoRoot, "src-tauri", "src", "bin", "panoon-tui.rs"),
  "utf8",
);
const gsvDownloadSource = fs.readFileSync(
  path.join(repoRoot, "src-tauri", "src", "bin", "tui", "gsv_download.rs"),
  "utf8",
);
const workerSource = fs.readFileSync(
  path.join(repoRoot, "src-tauri", "src", "bin", "panoon-worker.rs"),
  "utf8",
);
const networkSource = fs.readFileSync(
  path.join(repoRoot, "src-tauri", "src", "network.rs"),
  "utf8",
);
const serviceSource = fs.readFileSync(path.join(repoRoot, "src-tauri", "src", "service.rs"), "utf8");
const cliConfigSource = fs.readFileSync(
  path.join(repoRoot, "src-tauri", "src", "cli_config.rs"),
  "utf8",
);
const terminalSource = fs.readFileSync(
  path.join(repoRoot, "src-tauri", "src", "panoon_curses.py"),
  "utf8",
);
const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));

// 1) tauri must be optional and gated behind a `desktop` feature so the CLI
//    binaries compile with --no-default-features and no GUI system libraries.
assert(
  /^desktop = \["tauri", "tauri-plugin-dialog", "tauri-plugin-notification", "tauri-plugin-process", "tauri-plugin-updater", "dep:keyring"\]$/m.test(cargoToml),
  "desktop feature 必须包含 Tauri、dialog、notification、process、updater 和 keyring",
);
assert(/^default = \["desktop"\]$/m.test(cargoToml), "Cargo.toml default feature must remain the desktop build");
assert(/tauri = \{ version = "2", features = \["macos-private-api"\], optional = true \}/.test(cargoToml), "tauri must be optional");
assert(/tauri-plugin-dialog = \{ version = "2", optional = true \}/.test(cargoToml), "tauri-plugin-dialog must be optional");
// Pinned to the release that supports the current tauri minor; newer releases require tauri ^2.12.
assert(/tauri-plugin-notification = \{ version = "=2\.4\.0", optional = true \}/.test(cargoToml), "tauri-plugin-notification must be optional");
assert(/tauri-plugin-process = \{ version = "2", optional = true \}/.test(cargoToml), "tauri-plugin-process must be optional");
assert(/tauri-plugin-updater = \{ version = "2", optional = true \}/.test(cargoToml), "tauri-plugin-updater must be optional");
assert(buildRs.includes('#[cfg(feature = "desktop")]'), "build.rs must gate tauri_build behind the desktop feature");
assert(mainRs.includes('#[cfg(feature = "desktop")]'), "main.rs must gate the desktop entry point behind the desktop feature");
assert(mainRs.includes('#[cfg(not(feature = "desktop"))]'), "main.rs must launch the curses UI in headless builds");
assert(terminalSource.includes("curses.wrapper(tui)"), "the headless panoon entry point must provide a full-screen curses UI");

// 2) shared terminal-facing modules must exist and be tauri-free.
assert(fs.existsSync(path.join(repoRoot, "src-tauri", "src", "service.rs")), "service.rs must exist");
assert(fs.existsSync(path.join(repoRoot, "src-tauri", "src", "cli_config.rs")), "cli_config.rs must exist");
assert(!/tauri::|use tauri|tauri_/.test(serviceSource), "service.rs must not reference tauri");
assert(!/tauri::|use tauri|tauri_/.test(cliConfigSource), "cli_config.rs must not reference tauri");

// 3) the TUI must expose the full GUI-core feature surface.
for (const marker of [
  "Status",
  "Area",
  "TilesPlan",
  "Start",
  "Poll",
  "Cancel",
  "Result",
  "Strategy",
  "Workers",
  "Pause",
  "Resume",
  "Job",
  "Config",
  "History",
]) {
  assert(tuiSource.includes(marker), `panoon-tui must expose the ${marker} command`);
}
for (const flag of [
  "auto_workers",
  "depth_maps",
  "resume",
  "retry_failed",
  "categories",
  "proxy_port",
]) {
  assert(tuiSource.includes(flag), `panoon-tui download must support --${flag}`);
}

// 3a) TUI 检查所选代理；Worker 支持自动检测、手动代理和直接连接。
//     使用代理时，连接检查控制任务领取；主控通信保持直接连接。
// 自 M5 起，GSV 下载作为本机服务的采集任务执行：代理端口可选，指定时使用该代理，否则自动检测。
assert(
  tuiSource.includes("proxy_port: Option<u16>") &&
    gsvDownloadSource.includes('Some(port) => json!({"mode": "manual", "url": format!("http://127.0.0.1:{port}")})') &&
    gsvDownloadSource.includes('None => json!({"mode": "auto"})'),
  "GSV 下载必须把所选代理端口交给采集任务，未指定时自动检测",
);
assert(
  /if args\.provider == "google" \{\s*return gsv_download::run\(/.test(tuiSource) &&
    tuiSource.includes("Some(port) => Some(loopback_proxy_url(port)?)"),
  "Mapillary 下载必须使用所选代理端口",
);
assert(
  /#\[arg\(long,\s*value_name = "PORT"\)\]\s*proxy_port: Option<u16>/.test(workerSource) &&
    /#\[arg\(long,\s*default_value = "auto",\s*value_parser = \["auto", "manual", "direct"\]\)\]\s*proxy_mode: String/.test(workerSource) &&
    /#\[arg\(long,\s*default_value = ""\)\]\s*proxy_url: String/.test(workerSource),
  "Worker 必须支持可选代理端口、auto/manual/direct 模式和代理 URL，默认使用 auto",
);
assert(
  /let network = if let Some\(port\) = proxy_port\s*\{\s*panoon_lib::network::NetworkConfig\s*\{\s*mode: "manual"\.to_string\(\),\s*url: loopback_proxy_url\(port\)\?\s*\}\s*\}\s*else\s*\{\s*panoon_lib::network::NetworkConfig\s*\{\s*mode: proxy_mode\.to_string\(\),\s*url: explicit_proxy_url\.to_string\(\)\s*\}\s*\}/.test(workerSource) &&
    workerSource.includes("panoon_lib::network::resolve_proxy(&network)?"),
  "Worker 必须优先使用显式代理端口，否则通过共享解析函数处理所选模式和 URL",
);
assert(
  networkSource.includes('"direct" => Ok(None)') &&
    networkSource.includes('"manual" => Ok(Some(validate_proxy(&config.url)?))') &&
    networkSource.includes('"auto" => {') &&
    networkSource.includes("environment_proxy(") &&
    networkSource.includes('"HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"') &&
    networkSource.includes("validate_proxy(&value)?") &&
    networkSource.includes("system_proxy()"),
  "代理模式必须分别支持直接连接、验证手动 URL、从环境变量或系统配置检测代理",
);
assert(
  workerSource.includes("let online = Arc::new(AtomicBool::new(proxy_url.is_none()))") &&
    /if let Some\(url\) = proxy_url\.clone\(\)\s*\{\s*tokio::spawn\(proxy_health_loop\(/.test(workerSource),
  "Worker 直接连接时必须允许领取任务，配置代理时必须启动连接检查",
);
assert(
  workerSource.includes("async fn proxy_health_loop") &&
    workerSource.includes("https://www.google.com/generate_204"),
  "real panoon-worker runs must keep probing the per-user proxy",
);
assert(
  /proxy_health_loop\([\s\S]{0,160}Arc::clone\(&online\)/.test(workerSource),
  "the proxy probe must gate task leasing through the worker's online flag",
);
assert(
  workerSource.includes("let default_proxy_online = online.load(Ordering::SeqCst);") &&
    /pull_lease\(&client,\s*&server,\s*&registered,\s*default_proxy_online\)/.test(workerSource),
  "worker lanes must not lease tasks while the per-user proxy is offline",
);
assert(
  /fn worker_http_client\(\)[\s\S]{0,180}\.no_proxy\(\)/.test(workerSource),
  "Worker-to-controller LAN traffic must bypass the user download proxy",
);

// 3b) `workers job create` built legacy LAN jobs, which carried GSV downloads
//     only. Since M5 GSV downloads run as acquisition tasks, so the command
//     refuses with the acquisition message instead of creating a job.
assert(
  /WorkerJobCommands::Create \{ \.\. \} => \{\s*anyhow::bail!\([^)]*GSV_ACQUISITION_ONLY\)/.test(tuiSource) &&
    !tuiSource.includes("async fn run_worker_job_create("),
  "workers job create must refuse legacy LAN GSV jobs",
);

// 4) test/build wiring.
for (const script of ["build:cli", "build:cli:linux", "test:cli", "test:cli-parity", "test:terminal-tui"]) {
  assert(
    typeof packageJson.scripts?.[script] === "string",
    `package.json must expose ${script}`,
  );
}
assert(
  packageJson.scripts["test"].includes("npm run test:cli-parity"),
  "npm test chain must include test:cli-parity",
);

console.log("cli parity contract ok: tauri gated behind desktop, full TUI surface, Linux terminal build wired");
