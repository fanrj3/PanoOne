import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const version = process.argv[2]?.trim();

if (!version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error("Usage: npm run release:version -- <major.minor.patch>");
}

function absolute(relativePath) {
  return path.join(repoRoot, relativePath);
}

function writeText(relativePath, content) {
  fs.writeFileSync(absolute(relativePath), content.replace(/\r?\n/g, "\n"), "utf8");
}

function updateJson(relativePath, update) {
  const value = JSON.parse(fs.readFileSync(absolute(relativePath), "utf8"));
  update(value);
  writeText(relativePath, `${JSON.stringify(value, null, 2)}\n`);
}

function replaceRequired(relativePath, pattern, replacement, label) {
  const source = fs.readFileSync(absolute(relativePath), "utf8");
  if (!pattern.test(source)) throw new Error(`${label} was not found in ${relativePath}`);
  const next = source.replace(pattern, replacement);
  writeText(relativePath, next);
}

updateJson("package.json", (value) => {
  value.version = version;
});
updateJson("package-lock.json", (value) => {
  value.version = version;
  value.packages[""].version = version;
});
updateJson("src-tauri/tauri.conf.json", (value) => {
  value.version = version;
});
updateJson("service-runtime/package.json", (value) => {
  value.version = version;
});
updateJson("service-runtime/observability/package.json", (value) => {
  value.version = version;
});
updateJson("service-runtime/package-lock.json", (value) => {
  value.version = version;
  value.packages[""].version = version;
});

replaceRequired(
  "src-tauri/Cargo.toml",
  /(\[package\][\s\S]*?\nversion\s*=\s*")[^"]+("\s*\n)/,
  `$1${version}$2`,
  "Cargo package version",
);
replaceRequired(
  "src-tauri/Cargo.lock",
  /(\[\[package\]\]\s*\nname = "panoon"\s*\nversion = ")[^"]+("\s*\n)/,
  `$1${version}$2`,
  "Cargo lock package version",
);
replaceRequired(
  "service-runtime/Dockerfile",
  /^ARG PANOON_SERVER_VERSION=.*$/m,
  `ARG PANOON_SERVER_VERSION=${version}`,
  "Docker service version",
);

const composePath = "service-runtime/docker-compose.yml";
const compose = fs.readFileSync(absolute(composePath), "utf8");
if (!/\$\{PANOON_SERVER_VERSION:-[^}]+\}/.test(compose)) throw new Error("Compose service version was not found");
const nextCompose = compose.replace(/\$\{PANOON_SERVER_VERSION:-[^}]+\}/g, `\${PANOON_SERVER_VERSION:-${version}}`);
writeText(composePath, nextCompose);

const versionDocPath = "docs/release/version-alignment.md";
let versionDoc = fs.readFileSync(absolute(versionDocPath), "utf8");
versionDoc = versionDoc.replace(/^Last audited: .*$/m, `Last audited: ${new Date().toISOString().slice(0, 10)}`);
versionDoc = versionDoc.replace(/^更新日期：.*$/m, `更新日期：${new Date().toISOString().slice(0, 10)}`);
for (const label of [
  "App package version",
  "npm lockfile versions",
  "Tauri bundle version",
  "Rust backend version",
  "Rust lockfile package version",
  "Local service version",
  "Local service npm lockfile versions",
]) {
  const row = new RegExp(`(^\\| ${label.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")} \\|[^\\n]*?\\| )\`[^\`]+\`( \\|)`, "m");
  versionDoc = versionDoc.replace(row, `$1\`${version}\`$2`);
}
versionDoc = versionDoc.replace(/panoon-service:\$\{PANOON_SERVER_VERSION:-[^}]+\}/g, `panoon-service:\${PANOON_SERVER_VERSION:-${version}}`);
versionDoc = versionDoc.replace(/(org\.opencontainers\.image\.version` 默认值为 `)[^`]+(`)/, `$1${version}$2`);
writeText(versionDocPath, versionDoc);

console.log(`PanoOn version aligned to ${version}`);
