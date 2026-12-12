import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runNpm } from "./lib/run-npm.mjs";

function assertInside(root, target) {
  const absoluteRoot = resolve(root);
  const absoluteTarget = resolve(target);
  const destination = relative(absoluteRoot, absoluteTarget);
  if (!destination || destination.startsWith("..") || isAbsolute(destination)) {
    throw new Error(`MCP build path is outside the workspace: ${absoluteTarget}`);
  }
  return absoluteTarget;
}

export function prepareMcpDist(repoRoot) {
  const workspace = resolve(repoRoot);
  const mcp = assertInside(workspace, join(workspace, "mcp"));
  const staging = assertInside(workspace, join(workspace, ".build-tools", "mcp-dist-staging"));
  const dist = assertInside(mcp, join(mcp, "dist"));
  const cache = assertInside(workspace, join(workspace, ".build-tools", "npm-cache"));
  const files = [
    "panoon-mcp.mjs", "package.json", "package-lock.json", "integration.json", "server.json",
    "README.md", "THIRD-PARTY-NOTICES.md", "src/server.bundle.mjs", "src/version.mjs", "vendor", "skills",
  ];
  for (const file of files) {
    if (!existsSync(join(mcp, file))) throw new Error(`MCP build is missing ${file}; run npm run build:mcp first.`);
  }
  const pkg = JSON.parse(readFileSync(join(mcp, "package.json"), "utf8"));
  const integration = JSON.parse(readFileSync(join(mcp, "integration.json"), "utf8"));
  if (integration.version !== pkg.version || !Array.isArray(integration.tools) || !integration.tools.length
    || integration.tools.some((tool) => typeof tool !== "string") || new Set(integration.tools).size !== integration.tools.length) {
    throw new Error("MCP integration metadata does not match the built package.");
  }

  // Both recursive targets above are resolved and checked against this workspace.
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  for (const file of files) {
    const destination = assertInside(staging, join(staging, file));
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(mcp, file), destination, { recursive: true });
  }
  runNpm(["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", cache], { cwd: staging });
  const installed = JSON.parse(readFileSync(join(staging, "node_modules", ".package-lock.json"), "utf8")).packages;
  for (const [name, metadata] of Object.entries(installed)) {
    if (metadata.dev) throw new Error(`A development dependency leaked into the desktop MCP runtime: ${name}`);
  }
  for (const module of Object.keys(pkg.dependencies)) {
    if (!existsSync(join(staging, "node_modules", module, "package.json"))) throw new Error(`MCP production dependency missing: ${module}`);
  }
  if (!readFileSync(join(mcp, "src", "server.bundle.mjs")).equals(readFileSync(join(staging, "src", "server.bundle.mjs")))) {
    throw new Error("MCP distribution bundle differs from the build output.");
  }
  rmSync(dist, { recursive: true, force: true });
  cpSync(staging, dist, { recursive: true });
  console.log(`MCP desktop runtime ready: ${dist} (${integration.version}, ${integration.tools.length} tools)`);
  return dist;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareMcpDist(resolve(fileURLToPath(new URL("../", import.meta.url))));
}
