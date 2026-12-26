// Consolidated verification check: check-release.
// Merged from: check-versions.mjs, check-icons.mjs, check-release-checklist.mjs.
// Each contract keeps its original assertions; the shared runner stops at the
// first failing contract and names the module it came from.
import fs, { readFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { checkDistributedWorkerCompatibility } from "../../service-runtime/distributed/compat.js";
import { checkServiceRuntimeResourceImports } from "../lib/service-runtime-resources.mjs";

checkServiceRuntimeResourceImports(process.cwd());

const CONSOLIDATED_CHECKS = [];

async function check_versions() {
  // check-versions.mjs

const repoRoot = process.cwd();

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, relativePath), "utf8"));
}

function readText(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function cargoPackageVersion(cargoToml) {
  let inPackageSection = false;
  for (const line of cargoToml.split(/\r?\n/)) {
    if (/^\[/.test(line.trim())) {
      inPackageSection = line.trim() === "[package]";
      continue;
    }
    if (!inPackageSection) continue;
    const version = line.match(/^version\s*=\s*"([^"]+)"/)?.[1];
    if (version) return version;
  }
  throw new Error("src-tauri/Cargo.toml package.version is missing");
}

function cargoLockPackageVersion(cargoLock) {
  const match = cargoLock.match(/\[\[package\]\]\s*\nname = "panoon"\s*\nversion = "([^"]+)"/);
  if (!match) throw new Error("src-tauri/Cargo.lock panoon package.version is missing");
  return match[1];
}

function requiredMatch(source, pattern, label) {
  const value = source.match(pattern)?.[1];
  if (!value) throw new Error(`${label} is missing`);
  return value;
}

function assertSemver(version, label) {
  assert(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version), `${label} must be semver-like, got ${version}`);
}

const appPackage = readJson("package.json");
const packageLock = readJson("package-lock.json");
const tauriConfig = readJson("src-tauri/tauri.conf.json");
const cargoToml = readText("src-tauri/Cargo.toml");
const cargoLock = readText("src-tauri/Cargo.lock");
const servicePackage = readJson("service-runtime/package.json");
const loggingPackage = readJson("service-runtime/observability/package.json");
const servicePackageLock = readJson("service-runtime/package-lock.json");
const appSource = readText("src/App.tsx");
const serviceSource = readText("src-tauri/src/service.rs");
const workerSource = readText("src-tauri/src/bin/panoon-worker.rs");
const serverSource = readText("service-runtime/server.js") + readText("service-runtime/server-runtime.js");
const serverVersionSource = readText("service-runtime/util/version.js");
const distributedCompatSource = readText("service-runtime/distributed/compat.js");
const rustLoggingSource = readText("src-tauri/src/observability/mod.rs");
const dockerfile = readText("service-runtime/Dockerfile");
const compose = readText("service-runtime/docker-compose.yml");

const dockerVersion = requiredMatch(
  dockerfile,
  /^ARG PANOON_SERVER_VERSION=(.+)$/m,
  "Dockerfile PANOON_SERVER_VERSION",
);
const composeVersion = requiredMatch(
  compose,
  /PANOON_SERVER_VERSION:-([^}]+)/,
  "Compose PANOON_SERVER_VERSION",
);

const versions = {
  appPackage: appPackage.version,
  packageLock: packageLock.version,
  packageLockRoot: packageLock.packages?.[""]?.version,
  tauriBundle: tauriConfig.version,
  rustBackend: cargoPackageVersion(cargoToml),
  cargoLock: cargoLockPackageVersion(cargoLock),
  localService: servicePackage.version,
  runtimeLogging: loggingPackage.version,
  localServiceLock: servicePackageLock.version,
  localServiceLockRoot: servicePackageLock.packages?.[""]?.version,
  dockerfile: dockerVersion,
  compose: composeVersion,
};

for (const [label, version] of Object.entries(versions)) {
  assert(version, `${label} version is missing`);
  assertSemver(version, label);
}

const uniqueVersions = new Set(Object.values(versions));
assert(uniqueVersions.size === 1, `PanoOn versions are not aligned: ${JSON.stringify(versions)}`);

assert(serverVersionSource.includes("package.json"), "The local service should derive SERVER_VERSION from package.json");
assert(rustLoggingSource.includes('("PANOON_APP_VERSION".into(), self.identity.version.clone())'),
  "Child runtimes should inherit the current application version in PANOON_APP_VERSION");
assert(serverSource.includes("PANOON_SERVER_BUILD_ID"), "The local service should expose PANOON_SERVER_BUILD_ID as buildId");

const workerProtocolVersion = requiredMatch(
  workerSource,
  /const WORKER_PROTOCOL_VERSION: &str = "([^"]+)"/,
  "Rust Worker protocol version",
);
const serviceProtocolVersion = requiredMatch(
  distributedCompatSource,
  /const DISTRIBUTED_PROTOCOL_VERSION = "([^"]+)"/,
  "Service distributed protocol version",
);
const minimumWorkerVersion = requiredMatch(
  distributedCompatSource,
  /const DISTRIBUTED_MIN_WORKER_VERSION = "([^"]+)"/,
  "Minimum Worker version",
);
const maximumWorkerVersion = requiredMatch(
  distributedCompatSource,
  /const DISTRIBUTED_MAX_WORKER_VERSION = "([^"]+)"/,
  "Maximum Worker version",
);
assert(
  workerProtocolVersion === serviceProtocolVersion,
  `Worker/service protocol versions are not aligned: worker=${workerProtocolVersion}, service=${serviceProtocolVersion}`,
);
assert(
  checkDistributedWorkerCompatibility(versions.rustBackend, workerProtocolVersion).compatible,
  `Current Worker ${versions.rustBackend} is outside the service compatibility range ${minimumWorkerVersion}..${maximumWorkerVersion}`,
);

assert(dockerfile.includes("ARG PANOON_SERVER_VERSION="), "The local-service Dockerfile should define PANOON_SERVER_VERSION");
assert(dockerfile.includes("ARG PANOON_SERVER_BUILD_ID="), "The local-service Dockerfile should define PANOON_SERVER_BUILD_ID");
assert(dockerfile.includes("org.opencontainers.image.version"), "The local-service Dockerfile should label image version");
assert(dockerfile.includes("org.opencontainers.image.revision"), "The local-service Dockerfile should label image revision/build id");
assert(dockerfile.includes("ENV PANOON_SERVER_BUILD_ID="), "The local-service Dockerfile should pass build id to runtime");

assert(compose.includes("image: panoon-service:${PANOON_SERVER_VERSION:-"), "docker-compose should tag the local-service image with a version variable");
assert(compose.includes("PANOON_SERVER_BUILD_ID:"), "docker-compose should pass PANOON_SERVER_BUILD_ID");

const defaultLocalServiceUrl = "http://127.0.0.1:8787";
assert(appSource.includes(`"${defaultLocalServiceUrl}"`), "desktop default service URL must use port 8787");
assert(appSource.includes("VITE_PANOON_SERVICE_URL"), "desktop service URL should support a build-time override");
assert(serviceSource.includes(`DEFAULT_SERVER_URL: &str = "${defaultLocalServiceUrl}"`), "Rust local-service fallback must use port 8787");
assert(serverSource.includes("process.env.PORT ?? 8787"), "The local-service listener must default to port 8787");
assert(dockerfile.includes("EXPOSE 8787"), "The local-service image must expose port 8787");
assert(compose.includes('"8787:8787"'), "docker-compose must publish port 8787");

console.log(`version alignment ok: ${JSON.stringify({
  versions,
  distributed: {
    protocolVersion: serviceProtocolVersion,
    minWorkerVersion: minimumWorkerVersion,
    maxWorkerVersion: maximumWorkerVersion,
  },
})}`);
}
CONSOLIDATED_CHECKS.push("check-versions.mjs", check_versions);

async function check_icons() {
  // check-icons.mjs

const repoRoot = process.cwd();
const tauriConfigPath = path.join(repoRoot, "src-tauri", "tauri.conf.json");
const buildScriptPath = path.join(repoRoot, "src-tauri", "build.rs");
const appPath = path.join(repoRoot, "src", "App.tsx");
const appChromePath = path.join(repoRoot, "src", "views", "AppChrome.tsx");
const aboutPath = path.join(repoRoot, "src", "views", "AboutView.tsx");
const progressOverlayPath = path.join(repoRoot, "src", "views", "DownloadProgressOverlay.tsx");
const iconPath = path.join(repoRoot, "src-tauri", "icons", "icon.ico");
const brandPath = path.join(repoRoot, "src", "assets", "panorama-logo.png");
const releaseResourceIconPath = path.join(repoRoot, "src-tauri", "target", "release", "resources", "icon.ico");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function sha256(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function readPngSize(filePath) {
  const data = fs.readFileSync(filePath);
  assert(data.length >= 24, `${filePath} is too small to be a PNG`);
  assert(data.toString("hex", 0, 8) === "89504e470d0a1a0a", `${filePath} is not a PNG`);
  return {
    width: data.readUInt32BE(16),
    height: data.readUInt32BE(20),
  };
}

function readIcoEntries(filePath) {
  const data = fs.readFileSync(filePath);
  assert(data.length >= 6, `${filePath} is too small to be an ICO`);
  assert(data.readUInt16LE(0) === 0, `${filePath} has an invalid ICO reserved field`);
  assert(data.readUInt16LE(2) === 1, `${filePath} is not an ICO image`);
  const count = data.readUInt16LE(4);
  assert(count > 0, `${filePath} has no ICO entries`);
  assert(data.length >= 6 + count * 16, `${filePath} has a truncated ICO directory`);
  return Array.from({ length: count }, (_, index) => {
    const offset = 6 + index * 16;
    const width = data[offset] === 0 ? 256 : data[offset];
    const height = data[offset + 1] === 0 ? 256 : data[offset + 1];
    const bitDepth = data.readUInt16LE(offset + 6);
    const bytes = data.readUInt32LE(offset + 8);
    return { width, height, bitDepth, bytes };
  });
}

function hasIcoSize(entries, size) {
  return entries.some((entry) => entry.width === size && entry.height === size);
}

assert(fs.existsSync(tauriConfigPath), "Tauri config is missing");
assert(fs.existsSync(buildScriptPath), "Tauri build script is missing");
assert(fs.existsSync(appPath), "App.tsx is missing");
assert(fs.existsSync(appChromePath), "AppChrome.tsx is missing");
assert(fs.existsSync(iconPath), "Desktop ICO is missing at src-tauri/icons/icon.ico");
assert(fs.existsSync(brandPath), "Sidebar brand PNG is missing at src/assets/panorama-logo.png");

const tauriConfig = readJson(tauriConfigPath);
assert(tauriConfig.productName === "PanoOne", "Tauri productName should be PanoOne (0.3.1 rename)");
assert(Array.isArray(tauriConfig.bundle?.icon), "Tauri bundle.icon must be an array");
assert(tauriConfig.bundle.icon.includes("icons/icon.ico"), "Tauri bundle.icon must include icons/icon.ico");

const appSource = fs.readFileSync(appPath, "utf8");
const appChromeSource = fs.readFileSync(appChromePath, "utf8");
const aboutSource = fs.readFileSync(aboutPath, "utf8");
const progressOverlaySource = fs.readFileSync(progressOverlayPath, "utf8");
assert(appSource.includes('from "./views/AppChrome"'), "App must statically own the chrome module");
assert(!appChromeSource.includes("panorama-logo.png"), "App sidebar branding must remain text-only");
assert(aboutSource.includes("panorama-logo.png"), "About view must retain the panorama logo asset");
assert(progressOverlaySource.includes("panorama-logo.png"), "Progress overlay must retain the panorama logo asset");

const buildSource = fs.readFileSync(buildScriptPath, "utf8");
assert(buildSource.includes("rerun-if-changed=icons/icon.ico"), "build.rs must rerun when the ICO changes");

const pngSize = readPngSize(brandPath);
assert(pngSize.width === pngSize.height, "Sidebar brand PNG should be square");
assert(pngSize.width >= 128, "Sidebar brand PNG should be at least 128px");

const icoEntries = readIcoEntries(iconPath);
for (const size of [16, 32, 48, 64, 128, 256]) {
  assert(hasIcoSize(icoEntries, size), `Desktop ICO should include ${size}x${size}`);
}

const iconHash = sha256(iconPath);
const brandHash = sha256(brandPath);
const releaseResource = fs.existsSync(releaseResourceIconPath)
  ? {
      path: path.relative(repoRoot, releaseResourceIconPath),
      sha256: sha256(releaseResourceIconPath),
      entries: readIcoEntries(releaseResourceIconPath),
      matchesSource: sha256(releaseResourceIconPath) === iconHash,
      note: "Tauri/Windows may normalize icon resources; visual Explorer verification still requires a clean build or fresh filename.",
    }
  : null;

if (releaseResource) {
  for (const size of [16, 32, 48, 64, 128, 256]) {
    assert(releaseResource.entries.some((entry) => entry.width === size && entry.height === size), `Release resource icon should include ${size}x${size}`);
  }
}

const report = {
  desktopIcon: {
    path: path.relative(repoRoot, iconPath),
    sha256: iconHash,
    entries: icoEntries,
  },
  sidebarBrand: {
    path: path.relative(repoRoot, brandPath),
    sha256: brandHash,
    ...pngSize,
  },
  targets: {
    windowIcon: "covered by Tauri default window icon from bundle.icon",
    sidebarAppBrand: "intentionally text-only; the application icon is omitted from navigation chrome",
    aboutAppBrand: "covered by AboutView.tsx import of panorama-logo.png",
    progressOverlayBrand: "covered by DownloadProgressOverlay.tsx import of panorama-logo.png",
    taskbarIcon: "covered by Windows exe resources generated from bundle.icon",
    exeIcon: "covered by Windows exe resources generated from bundle.icon",
    installerIcon: "covered by Tauri bundler icon input",
    uninstallerIcon: "covered by Tauri bundler icon input when installer target is built",
    explorerFileIcon: "covered after clean build or fresh filename to avoid Explorer cache",
  },
  releaseResource,
};

console.log(`icon audit ok: ${JSON.stringify(report)}`);
}
CONSOLIDATED_CHECKS.push("check-icons.mjs", check_icons);

async function check_release_checklist() {
  // check-release-checklist.mjs

const repoRoot = process.cwd();
const checklistPath = path.join(repoRoot, "docs", "release", "release-checklist.md");
const packagePath = path.join(repoRoot, "package.json");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function readText(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

assert(fs.existsSync(checklistPath), "docs/release/release-checklist.md is missing");

const checklist = fs.readFileSync(checklistPath, "utf8");
const packageJson = JSON.parse(fs.readFileSync(packagePath, "utf8"));
// The release-area gate runs the consolidated Area benchmark contract; the
// former five granular Area scripts were merged into test:area-benchmarks.
const releaseAreaValidationSteps = [
  "test:area-benchmarks",
];

const requiredSections = [
  "# PanoOn Release Checklist",
  "## Release Record",
  "## 1. Source And Version Gate",
  "## 2. Full Test Gate",
  "## 3. Desktop Build Gate",
  "## 4. Icon Verification Gate",
  "## 5. Local Service Build Gate",
  "## 6. Smoke Gate",
  "## 7. Artifact Handoff",
  "## Pass Criteria",
];

const requiredPhrases = [
  "git status --short",
  "git diff --exit-code",
  "git tag --points-at HEAD",
  "npm run test:release",
  "Worker/service self-compatibility",
  "npm test",
  "npm run test:release-area-validation",
  "does not invoke the live area runner or make live Google/API requests",
  "Do not regenerate or edit a baseline only to make the release gate pass",
  "docs/benchmarks/area-benchmark-regression-interpretation.md",
  "npm run build",
  "PANOON_BUILD_ID",
  "npm run tauri -- build --no-bundle",
  "npm run tauri -- build",
  "npm run test:release-build",
  "npm run release:windows",
  "npm run release:linux",
  "cargo-zigbuild",
  "x86_64-unknown-linux-gnu.2.31",
  "no required glibc symbol above 2.31",
  "gitDirty: false",
  "About",
  "taskbar icon",
  "Explorer",
  "PANOON_SERVER_VERSION",
  "PANOON_SERVER_BUILD_ID",
  "docker compose -f service-runtime/docker-compose.yml build",
  "docker compose -f service-runtime/docker-compose.yml up -d",
  "/health",
  "/version",
  "does not include secrets",
  "Export a diagnostics bundle",
  "Get-FileHash",
  "no debug logs",
  "no release artifact or support bundle exposes secrets",
];

for (const section of requiredSections) {
  assert(checklist.includes(section), `Release checklist is missing section: ${section}`);
}

for (const phrase of requiredPhrases) {
  assert(checklist.includes(phrase), `Release checklist is missing required phrase: ${phrase}`);
}

assert(packageJson.scripts?.["test:release"] === "node scripts/checks/check-release.mjs", "package.json must expose test:release");
assert(packageJson.scripts?.["test:release-build"] === "node scripts/checks/check-release-build.mjs", "package.json must expose test:release-build");
assert(packageJson.scripts?.test?.includes("npm run test:release"), "npm test must include test:release");

const expectedReleaseAreaValidation = releaseAreaValidationSteps.map((name) => `npm run ${name}`).join(" && ");
const releaseAreaValidation = packageJson.scripts?.["test:release-area-validation"];
assert(releaseAreaValidation === expectedReleaseAreaValidation, "test:release-area-validation must run the exact stable non-live gate sequence");
assert(!releaseAreaValidation.includes("live"), "test:release-area-validation must not invoke a live gate");
assert(!releaseAreaValidation.includes("record:"), "test:release-area-validation must never rewrite a baseline");
for (const scriptName of releaseAreaValidationSteps) {
  assert(typeof packageJson.scripts?.[scriptName] === "string", `Release area validation step is missing: ${scriptName}`);
  assert(packageJson.scripts.test.includes(`npm run ${scriptName}`), `npm test must independently include ${scriptName}`);
}

const aboutSource = readText("src/views/AboutView.tsx");
const appSource = readText("src/App.tsx");
const mainSource = readText("src/main.tsx");
const updateControllerSource = readText("src/controllers/updateController.ts");
const tauriConfig = readText("src-tauri/tauri.conf.json");
const linuxRelease = readText("scripts/release/build-linux.mjs");
const macRelease = readText("scripts/release/build-macos.mjs");
const macConfig = JSON.parse(readText("src-tauri/tauri.macos.conf.json"));
assert(macConfig.bundle?.macOS?.entitlements === "entitlements.macos.plist", "macOS bundles must apply the Node runtime entitlements");
const macEntitlements = readText("src-tauri/entitlements.macos.plist");
for (const entitlement of ["com.apple.security.cs.allow-jit", "com.apple.security.cs.disable-library-validation"]) {
  assert(macEntitlements.includes(`<key>${entitlement}</key>`), `macOS service entitlement missing: ${entitlement}`);
}
assert(fs.existsSync(path.join(repoRoot, "scripts/checks/check-macos-service-runtime.mjs")), "The signed macOS service runtime smoke test must exist");
assert(macRelease.includes('run(process.execPath, ["scripts/checks/check-macos-service-runtime.mjs", appPath])'), "macOS releases must test the service runtime after app signing");
assert(readText(".github/workflows/macos-build-test.yml").includes("node scripts/checks/check-macos-service-runtime.mjs src-tauri/target/release/bundle/macos/PanoOne.app"), "macOS CI build tests must run the signed app service smoke test");
assert(mainSource.includes('checkForUpdates("startup")'), "The regular application window must check for updates after startup");
assert(updateControllerSource.includes('await import("@tauri-apps/plugin-updater")'), "The shared updater must remain lazy");
assert(updateControllerSource.includes("downloadAndInstall"), "The shared updater must expose download and installation");
assert(updateControllerSource.includes('await import("@tauri-apps/plugin-process")'), "The shared updater must relaunch after installation");
assert(aboutSource.includes('checkForUpdates("manual")'), "About must retain the manual updater check");
assert(appSource.includes("<AppFeedback "), "The application shell must mount automatic update reminders");
assert(!appSource.includes('@tauri-apps/plugin-updater'), "The application root must not statically load updater code");
const endpoints = JSON.parse(tauriConfig).plugins.updater.endpoints;
const releases = "https://github.com/fanrj3/PanoOne/releases";
assert(endpoints.length === 1 && endpoints[0] === `${releases}/latest/download/latest.json`,
  "The desktop updater must use the public PanoOne GitHub release feed");
const feed = readText("scripts/release/github-updater.mjs");
assert(feed.includes(releases) && feed.includes("PanoOne.app.tar.gz"),
  "The updater manifest must reference PanoOne assets on GitHub Releases");
assert(linuxRelease.includes('"zigbuild"'), "Linux release builds must use cargo-zigbuild");
assert(linuxRelease.includes('PANOON_LINUX_GLIBC_VERSION || "2.31"'), "Linux release builds must default to glibc 2.31");
assert(linuxRelease.includes('requiredGlibcVersion'), "Linux release builds must inspect required glibc symbols");

console.log("release checklist ok");
}
CONSOLIDATED_CHECKS.push("check-release-checklist.mjs", check_release_checklist);

const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const groupScript = "test:release";
const groupCommand = "node scripts/checks/check-release.mjs";
if (packageJson.scripts?.[groupScript] !== groupCommand) {
  throw new Error(`package.json must expose ${groupScript} = ${groupCommand}`);
}
if (!packageJson.scripts?.test?.includes(`npm run ${groupScript}`)) {
  throw new Error(`npm test must include ${groupScript}`);
}

const merged = [];
for (let index = 0; index < CONSOLIDATED_CHECKS.length; index += 2) {
  const label = CONSOLIDATED_CHECKS[index];
  const run = CONSOLIDATED_CHECKS[index + 1];
  try {
    await run();
    merged.push(label.replace(/^check-/, "").replace(/\.mjs$/, ""));
  } catch (error) {
    console.error(`consolidated contract failed: ${label}`);
    throw error;
  }
}
const GROUP_LABEL = "check-release";
console.log(`${GROUP_LABEL} ok: ${merged.length} merged contracts (${merged.join(", ")})`);
