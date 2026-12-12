import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { collectRuntimeSymbols } from "./collect-runtime-symbols.mjs";

if (process.platform !== "win32") throw new Error("release:windows must run on Windows");

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const appPackage = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const version = appPackage.version;
const productName = JSON.parse(fs.readFileSync(path.join(repoRoot, "src-tauri", "tauri.conf.json"), "utf8")).productName;
// Local builds use the shared key beside the checkout; the release workflow
// writes the repository secret to .private/ instead.
const sharedSigningKey = path.resolve(repoRoot, "..", "PanoOn-builds", "signing", "panoon.key");
const signingKey = process.env.PANOON_SIGNING_PRIVATE_KEY_PATH
  || (fs.existsSync(sharedSigningKey) ? sharedSigningKey : path.join(repoRoot, ".private", "panoon-updater.key"));
const releaseRoot = process.env.PANOON_RELEASE_DIR
  || path.resolve(repoRoot, "..", "PanoOn-builds", "releases", `v${version}`);
const windowsRoot = path.join(releaseRoot, "windows-x86_64");

function run(command, args, extraEnv = {}) {
  const isWindows = process.platform === "win32";
  const executable = isWindows ? (process.env.ComSpec || "cmd.exe") : command;
  const commandArgs = isWindows
    ? ["/d", "/s", "/c", [command, ...args].map((part) => {
        if (!/^[A-Za-z0-9@._:/\\-]+$/.test(part)) {
          throw new Error(`Unsafe release command argument: ${part}`);
        }
        return part;
      }).join(" ")]
    : args;
  const result = spawnSync(executable, commandArgs, {
    cwd: repoRoot,
    env: { ...process.env, ...extraEnv },
    stdio: "inherit",
  });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed with status ${result.status}`);
}

function commandOutput(command, args) {
  const result = spawnSync(command, args, { cwd: repoRoot, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

function commandStatus(command, args) {
  const result = spawnSync(command, args, { cwd: repoRoot, encoding: "utf8" });
  if (result.status === null || result.status > 1) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.status;
}

function releaseIdentity() {
  // Tauri rewrites src-tauri/gen/schemas during the build; those generated
  // files are not part of the release source state.
  const status = commandOutput("git", ["status", "--porcelain", "--untracked-files=all"])
    .split(/\r?\n/)
    .filter((line) => line
      && !line.includes("src-tauri/gen/schemas/")
      && !line.includes("mcp/src/server.bundle.mjs")
      && !line.includes("mcp/vendor/runtime-logging/storage.js"))
    .join("\n");
  if (status) throw new Error(`Release builds require a clean working tree:\n${status}`);
  const commit = commandOutput("git", ["rev-parse", "--short", "HEAD"]);
  const tags = commandOutput("git", ["tag", "--points-at", "HEAD"]).split(/\r?\n/).filter(Boolean);
  const expectedTag = `v${version}`;
  if (!tags.includes(expectedTag)) {
    throw new Error(`Release commit ${commit} must be tagged ${expectedTag} before building`);
  }
  return { commit, buildId: `${version}-${commit}`, gitDirty: false, tag: expectedTag };
}

function sha256(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function copyArtifact(source, destinationName = path.basename(source)) {
  if (!fs.existsSync(source)) throw new Error(`Missing release artifact: ${source}`);
  const destination = path.join(windowsRoot, destinationName);
  fs.copyFileSync(source, destination);
  const stat = fs.statSync(destination);
  return { file: destinationName, sizeBytes: stat.size, sha256: sha256(destination) };
}

const identity = releaseIdentity();
if (!fs.existsSync(signingKey)) throw new Error(`Updater signing key not found: ${signingKey}`);
const signingPrivateKey = fs.readFileSync(signingKey, "utf8").trim();
if (!signingPrivateKey) throw new Error(`Updater signing key is empty: ${signingKey}`);
fs.rmSync(windowsRoot, { recursive: true, force: true });
fs.mkdirSync(windowsRoot, { recursive: true });

run("npm.cmd", ["run", "test:release"]);
run("npm.cmd", ["run", "test:i18n"]);
run("npm.cmd", ["run", "tauri", "--", "build"], {
  PANOON_BUILD_ID: identity.buildId,
  TAURI_SIGNING_PRIVATE_KEY: signingPrivateKey,
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.PANOON_SIGNING_PRIVATE_KEY_PASSWORD || "",
});
run("npm.cmd", ["run", "test:desktop-startup"]);
run("npm.cmd", ["run", "test:release-build"]);
releaseIdentity();

const targetRoot = path.join(repoRoot, "src-tauri", "target", "release");
collectRuntimeSymbols(repoRoot, identity.buildId, targetRoot, process.platform, ["panoon"]);
// Windows ships the NSIS installer only (tauri.windows.conf.json); it is also
// what the updater installs.
const nsisName = `${productName}_${version}_x64-setup.exe`;
const nsis = path.join(targetRoot, "bundle", "nsis", nsisName);
const artifacts = [
  copyArtifact(nsis),
  copyArtifact(`${nsis}.sig`),
];

const baseUrl = "https://api.rjfan.org/panoon/releases";
const latest = {
  version,
  notes: `PanoOn ${version} stable release`,
  pub_date: new Date().toISOString(),
  platforms: {
    "windows-x86_64": {
      signature: fs.readFileSync(`${nsis}.sig`, "utf8").trim(),
      url: `${baseUrl}/v${version}/windows-x86_64/${nsisName}`,
    },
  },
};
fs.writeFileSync(path.join(releaseRoot, "latest.json"), `${JSON.stringify(latest, null, 2)}\n`, "utf8");
fs.writeFileSync(path.join(releaseRoot, "manifest.json"), `${JSON.stringify({
  version,
  ...identity,
  createdAt: new Date().toISOString(),
  artifacts,
}, null, 2)}\n`, "utf8");

console.log(JSON.stringify({ version, ...identity, releaseRoot, artifacts }, null, 2));
