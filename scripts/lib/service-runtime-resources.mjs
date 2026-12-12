import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export function serviceRuntimeResources(repoRoot, platform = process.platform) {
  const configRoot = path.join(repoRoot, "src-tauri");
  const config = JSON.parse(readFileSync(path.join(configRoot, "tauri.conf.json"), "utf8"));
  const overlay = platform === "win32"
    ? JSON.parse(readFileSync(path.join(configRoot, "tauri.windows.conf.json"), "utf8")).bundle?.resources ?? {}
    : {};
  return Object.entries({ ...config.bundle.resources, ...overlay })
    // The service runtime also reads the shared contract schemas, shipped beside it at schemas/,
    // imports the Node SDK toolkits from sdk/node/ and the GSV collector from plugins/panoone.gsv.
    .filter(([, target]) => target.startsWith("service-runtime/") || target.startsWith("schemas/") || target.startsWith("sdk/node/")
      || target.startsWith("plugins/") || target.startsWith("sdk/python/"))
    .map(([source, target]) => ({ source: path.resolve(configRoot, source), target }));
}

export function checkServiceRuntimeResourceImports(repoRoot) {
  const files = new Map();
  const collect = (source, target) => {
    if (statSync(source).isDirectory()) {
      for (const entry of readdirSync(source)) collect(path.join(source, entry), path.posix.join(target, entry));
    } else files.set(target, source);
  };
  for (const resource of serviceRuntimeResources(repoRoot)) {
    // Production dependencies are installed later by prepare:runtime-deps.
    if (!resource.target.includes("/node_modules/") && !resource.target.includes("/observability/bin/")) {
      collect(resource.source, resource.target.replace(/\/$/, ""));
    }
  }
  for (const [target, source] of files) {
    if (!/\.[cm]?js$/.test(target) || /\.test\.[cm]?js$/.test(target)) continue;
    for (const specifier of relativeSpecifiers(source)) {
      const dependency = path.posix.normalize(path.posix.join(path.posix.dirname(target), specifier));
      if (!files.has(dependency)) throw new Error(`Tauri resource missing: ${dependency} (referenced by ${target})`);
    }
  }
  return files.size;
}

// The relative specifiers a JavaScript module imports, re-exports, requires or opens as
// new URL("<file>.js|.json", import.meta.url).
function relativeSpecifiers(source) {
  const tree = ts.createSourceFile(source, readFileSync(source, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const specifiers = [];
  const add = specifier => {
    if (specifier?.startsWith(".")) specifiers.push(specifier);
  };
  const visit = node => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier?.text);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.text === "require")) {
      if (ts.isStringLiteralLike(node.arguments[0])) add(node.arguments[0].text);
    }
    if (ts.isNewExpression(node) && node.expression.getText(tree) === "URL"
        && ts.isStringLiteralLike(node.arguments?.[0]) && /\.(?:[cm]?js|json)$/.test(node.arguments[0].text)) {
      add(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return specifiers;
}

export function stageServiceRuntimeResources(repoRoot, destination) {
  for (const { source, target } of serviceRuntimeResources(repoRoot)) {
    const output = path.join(destination, target);
    mkdirSync(path.dirname(output), { recursive: true });
    cpSync(source, output, { recursive: true, dereference: true });
  }
  return path.join(destination, "service-runtime");
}

// What the Linux package ships for the service beside its binaries (scripts/release/build-linux.mjs),
// at the desktop bundle's paths: the service runtime without tests and logs, the Node SDK toolkits,
// the bundled source plugins, Python SDK and contract schemas the desktop bundle ships.
export function linuxServiceTrees(repoRoot) {
  return [
    { source: path.join(repoRoot, "service-runtime"), target: "service-runtime", filter: source => !/\.(?:log|test\.js)$/i.test(source) },
    { source: path.join(repoRoot, "sdk", "node", "src"), target: "sdk/node/src" },
    ...serviceRuntimeResources(repoRoot, "linux").filter(({ target }) =>
      target.startsWith("schemas/") || target.startsWith("plugins/") || target.startsWith("sdk/python/")),
  ];
}

// The layout path -> source file lookup of trees such as linuxServiceTrees.
export function treeResolver(trees) {
  return target => {
    for (const tree of trees) {
      const root = tree.target.replace(/\/$/, "");
      if (target !== root && !target.startsWith(`${root}/`)) continue;
      const source = path.join(tree.source, ...target.slice(root.length).split("/").filter(Boolean));
      if (existsSync(source) && statSync(source).isFile() && (!tree.filter || tree.filter(source))) return source;
    }
    return null;
  };
}

// A .dockerignore line as a pattern over context-relative paths (*, ** and ? only).
function dockerignorePattern(line) {
  const source = line.replace(/^\/+/, "").split(/(\*\*\/|\*|\?)/).map(part => (part === "**/" ? "(?:.*/)?"
    : part === "*" ? "[^/]*" : part === "?" ? "[^/]" : part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))).join("");
  return new RegExp(`^${source}$`);
}

// The files of the service's Docker image (service-runtime/Dockerfile), as layout path -> source
// file. WORKDIR /app is service-runtime/; /sdk, /plugins and /schemas sit beside it as in the
// desktop bundle. Named build contexts come from docker-compose.yml, and .dockerignore applies to
// the service's own context.
export function dockerServiceFiles(repoRoot) {
  const serviceRoot = path.join(repoRoot, "service-runtime");
  const compose = readFileSync(path.join(serviceRoot, "docker-compose.yml"), "utf8");
  const contexts = new Map([["", serviceRoot]]);
  const block = compose.match(/additional_contexts:\r?\n((?:[ \t]+[\w-]+: \S+\r?\n?)+)/)?.[1] ?? "";
  for (const [, name, dir] of block.matchAll(/([\w-]+): (\S+)/g)) contexts.set(name, path.resolve(serviceRoot, dir));
  const ignore = readFileSync(path.join(serviceRoot, ".dockerignore"), "utf8").split(/\r?\n/)
    .map(line => line.trim()).filter(line => line && !line.startsWith("#")).map(dockerignorePattern);
  const ignored = relative => relative.split("/")
    .some((_, index, parts) => ignore.some(pattern => pattern.test(parts.slice(0, index + 1).join("/"))));
  const layoutPath = destination => (destination === "/app" || destination.startsWith("/app/")
    ? `service-runtime${destination.slice(4)}`
    : destination.startsWith("/") ? destination.slice(1) : path.posix.join("service-runtime", destination));
  const files = new Map();
  const add = (source, target, contextRoot, applyIgnore) => {
    if (applyIgnore && ignored(path.relative(contextRoot, source).split(path.sep).join("/"))) return;
    if (statSync(source).isDirectory()) {
      for (const entry of readdirSync(source)) add(path.join(source, entry), path.posix.join(target, entry), contextRoot, applyIgnore);
    } else files.set(target, source);
  };
  for (const line of readFileSync(path.join(serviceRoot, "Dockerfile"), "utf8").split(/\r?\n/)) {
    const match = line.match(/^COPY\s+(?:--from=(\S+)\s+)?(.+)$/);
    if (!match) continue;
    const contextRoot = contexts.get(match[1] ?? "");
    if (!contextRoot) throw new Error(`Dockerfile build context ${match[1]} is not in docker-compose.yml`);
    const parts = match[2].trim().split(/\s+/);
    const destination = layoutPath(parts.pop());
    for (const part of parts) {
      const source = path.join(contextRoot, part);
      if (!existsSync(source)) throw new Error(`Dockerfile COPY source missing: ${part}`);
      // COPY dir/ dest/ copies the folder's contents; COPY file dest/ keeps the file name.
      const target = statSync(source).isDirectory() ? destination.replace(/\/$/, "") : path.posix.join(destination, path.posix.basename(part));
      add(source, target, contextRoot, contextRoot === serviceRoot);
    }
  }
  return files;
}

// Follows the relative imports of the service and of the bundled GSV plugin from their entry
// points through a packaged layout. resolve(layoutPath) gives the source file the layout ships at
// that path, or nothing. Returns the number of files reached.
export function checkServiceLayoutImports(resolve, label, entries = ["service-runtime/server.js", "plugins/panoone.gsv/main.mjs"]) {
  const seen = new Set();
  const queue = entries.map(target => ({ target, from: null }));
  while (queue.length) {
    const { target, from } = queue.pop();
    if (seen.has(target)) continue;
    seen.add(target);
    const source = resolve(target);
    if (!source) throw new Error(`${label} is missing ${target}${from ? ` (referenced by ${from})` : ""}`);
    if (!/\.[cm]?js$/.test(target)) continue;
    for (const specifier of relativeSpecifiers(source)) {
      queue.push({ target: path.posix.normalize(path.posix.join(path.posix.dirname(target), specifier)), from: target });
    }
  }
  return seen.size;
}
