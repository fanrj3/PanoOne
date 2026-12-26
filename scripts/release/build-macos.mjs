import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { collectRuntimeSymbols } from "./collect-runtime-symbols.mjs";

if (process.platform !== "darwin") throw new Error("release:mac must run on macOS");

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const appPackage = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const version = appPackage.version;
const sharedSigningKey = path.resolve(repoRoot, "..", "PanoOn-builds", "signing", "panoon.key");
const signingKey = process.env.PANOON_SIGNING_PRIVATE_KEY_PATH
  || (fs.existsSync(sharedSigningKey) ? sharedSigningKey : path.join(repoRoot, ".private", "panoon-updater.key"));
const releaseRoot = process.env.PANOON_RELEASE_DIR
  || path.resolve(repoRoot, "..", "PanoOn-builds", "releases", `v${version}`);
const macArch = process.arch === "arm64" ? "aarch64" : "x86_64";
const macRoot = path.join(releaseRoot, `darwin-${macArch}`);

function run(command, args, extraEnv = {}) {
  const result = spawnSync(command, args, {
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
  const destination = path.join(macRoot, destinationName);
  fs.copyFileSync(source, destination);
  const stat = fs.statSync(destination);
  return { file: destinationName, sizeBytes: stat.size, sha256: sha256(destination) };
}

const identity = releaseIdentity();
// CI builds contain the real updater public key. The maintainer signs the
// verified artifacts locally, without exposing the private key to a runner.
const deferred = process.env.PANOONE_DEFER_SIGNING === "1";
const signingPrivateKey = deferred ? "" : fs.readFileSync(signingKey, "utf8").trim();
if (!deferred && !signingPrivateKey) throw new Error("Updater signing key is empty");
const buildArgs = deferred ? ["--config", "src-tauri/tauri.candidate.conf.json"] : [];
fs.rmSync(macRoot, { recursive: true, force: true });
fs.mkdirSync(macRoot, { recursive: true });

run("npm", ["run", "test:release"]);
run("npm", ["run", "test:i18n"]);
run("npm", ["run", "tauri", "--", "build", ...buildArgs], {
  PANOON_BUILD_ID: identity.buildId,
  ...(!deferred && {
    TAURI_SIGNING_PRIVATE_KEY: signingPrivateKey,
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.PANOON_SIGNING_PRIVATE_KEY_PASSWORD || "",
  }),
});
releaseIdentity();

const bundleRoot = path.join(repoRoot, "src-tauri", "target", "release", "bundle");
collectRuntimeSymbols(repoRoot, identity.buildId, path.dirname(bundleRoot), process.platform, ["panoon"]);
const appPath = path.join(bundleRoot, "macos", "PanoOne.app");
run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);
run(process.execPath, ["scripts/checks/check-macos-service-runtime.mjs", appPath]);
const dmgDir = path.join(bundleRoot, "dmg");
const dmgName = fs.readdirSync(dmgDir).find(name => name.startsWith(`PanoOne_${version}_`) && name.endsWith(".dmg"));
if (!dmgName) throw new Error(`macOS dmg for ${version} was not produced in ${dmgDir}`);
const dmgPath = path.join(dmgDir, dmgName);
const appTarPath = path.join(bundleRoot, "macos", "PanoOne.app.tar.gz");
run("hdiutil", ["verify", dmgPath]);
if (deferred) {
  run("tar", ["-czf", appTarPath, "-C", path.dirname(appPath), path.basename(appPath)], { COPYFILE_DISABLE: "1" });
  const check = fs.mkdtempSync(path.join(macRoot, "verify-"));
  run("tar", ["-xzf", appTarPath, "-C", check]);
  run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", path.join(check, "PanoOne.app")]);
  fs.rmSync(check, { recursive: true, force: true });
}
const artifacts = [
  copyArtifact(dmgPath),
  copyArtifact(appTarPath),
  ...(deferred ? [] : [copyArtifact(`${appTarPath}.sig`)]),
];
if (!deferred && fs.existsSync(`${dmgPath}.sig`)) artifacts.push(copyArtifact(`${dmgPath}.sig`));
if (artifacts[0].sizeBytes < 1_000_000) throw new Error("The macOS dmg is unexpectedly small");

// github-updater.mjs assembles latest.json only after both builds have passed.
fs.writeFileSync(path.join(macRoot, "manifest.json"), `${JSON.stringify({
  platform: `darwin-${macArch}`,
  version,
  ...identity,
  sourceCommit: commandOutput("git", ["rev-parse", "HEAD"]),
  createdAt: new Date().toISOString(),
  artifacts,
}, null, 2)}\n`, "utf8");

console.log(JSON.stringify({ version, ...identity, releaseRoot, artifacts }, null, 2));
