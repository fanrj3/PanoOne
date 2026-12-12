import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const repoRoot = process.cwd();
const read = (relativePath) => fs.readFileSync(path.join(repoRoot, relativePath), "utf8");

const launcher = read("src-tauri/src/web_launcher.rs");
assert(launcher.includes('include_dir!("$CARGO_MANIFEST_DIR/../dist")'), "The web launcher must embed the frontend bundle at compile time");
assert(launcher.includes('"/api/invoke"'), "The web launcher must expose the invoke bridge route");
assert(launcher.includes('"/api/file"'), "The web launcher must serve local files for previews");
assert(launcher.includes('panoon_web_entered'), "First visits must be routed through the start page cookie");
assert(launcher.includes('"/?window=start"'), "First visits must land on the start page");
assert(launcher.includes("window.__PANOON_WEB__"), "The served index.html must mark the web runtime for the frontend bridge");
assert(launcher.includes("局域网访问"), "The launcher must print the LAN access URL");
assert(launcher.includes("panoon tui"), "The traditional TUI entry must stay documented");
for (const route of [
  '"metadata_request"',
  '"metadata_progress"',
  '"cancel_metadata"',
  '"read_text_file"',
  '"write_text_file"',
  '"list_project_directory"',
  '"default_workspace_root"',
  '"ensure_workspace"',
  '"read_preview_image"',
]) {
  assert(launcher.includes(route), `The web launcher dispatch must route ${route}`);
}

const mainRs = read("src-tauri/src/main.rs");
assert(mainRs.includes("web_launcher::run()"), "The headless entry point must start the web GUI by default");
assert(mainRs.includes("terminal_launcher::run()"), "The headless entry point must keep the curses TUI");
assert(mainRs.includes('Some("tui")'), "The curses TUI must be reachable through the `tui` argument");

const buildRs = read("src-tauri/build.rs");
assert(buildRs.includes("../dist"), "build.rs must keep the headless dist guard for bare checkouts");

const cargoToml = read("src-tauri/Cargo.toml");
assert(cargoToml.includes('tiny_http = "0.12"'), "The web launcher needs tiny_http");
assert(cargoToml.includes('include_dir = "0.7"'), "The web launcher needs include_dir");

const bridge = read("src/lib/webRuntime.ts");
assert(bridge.includes("export function isWebRuntime()"), "The frontend bridge must expose isWebRuntime");
assert(bridge.includes("export function installWebRuntimeBridge()"), "The frontend bridge must expose installWebRuntimeBridge");
assert(bridge.includes("__TAURI_INTERNALS__"), "The bridge must install the Tauri internals shim");
assert(bridge.includes("plugin:dialog|open"), "The bridge must intercept the open dialog for server paths");
assert(bridge.includes("plugin:dialog|save"), "The bridge must intercept the save dialog for server paths");
assert(bridge.includes('"/api/invoke"'), "The bridge must post commands to the invoke route");

const mainTsx = read("src/main.tsx");
assert(mainTsx.includes("installWebRuntimeBridge"), "main.tsx must install the web runtime bridge");

const startWindow = read("src/StartWindow.tsx");
assert(startWindow.includes("isWebRuntime"), "The start window must navigate within the browser tab in web runtime");
assert(startWindow.includes("panoon_web_entered"), "Entering the workbench must set the start-page cookie");

const appChrome = read("src/views/AppChrome.tsx");
assert(appChrome.includes("isWebRuntime"), "The sidebar home button must return to the start page in web runtime");

const linuxBuild = read("scripts/release/build-linux.mjs");
assert(linuxBuild.includes('"npm", ["run", "build"]'), "The Linux release build must build the frontend bundle first");
assert(linuxBuild.includes("PANOON_SKIP_FRONTEND_BUILD"), "The Linux release build must allow skipping the frontend build when dist is prebuilt");
assert(linuxBuild.includes("PanoOn web bundle was not built"), "The Linux release build must reject the placeholder bundle");

console.log(JSON.stringify({
  contract: "panoon-web-runtime-v1",
  embeddedBundle: true,
  invokeBridge: true,
  fileRoute: true,
  startPageRedirect: true,
  dialogInterception: true,
  tuiEntryRetained: true,
  frontendBuildGate: true,
}));
