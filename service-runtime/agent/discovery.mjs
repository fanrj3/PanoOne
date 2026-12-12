import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn as nodeSpawn } from 'node:child_process';

const definitions = [
  { id: 'codex', name: 'Codex', package: '@openai/codex', entry: 'bin/codex.js', login: 'codex login' },
  { id: 'claude', name: 'Claude Code', package: '@anthropic-ai/claude-code', entry: 'cli.js', login: 'claude auth login' },
  { id: 'dsh', name: 'DSH', package: '@deepseek-ai/dsh', entry: 'bin/dsh.js', login: 'dsh' },
  { id: 'opencode', name: 'OpenCode', package: '@opencode/cli', entry: 'bin/opencode.exe', login: 'opencode auth login' },
];

function exists(file) { try { return fs.statSync(file).isFile(); } catch { return false; } }
function codexNativeEntry(dir) {
  const platforms = {
    'win32-x64': ['codex-win32-x64', 'x86_64-pc-windows-msvc', 'codex.exe'],
    'win32-arm64': ['codex-win32-arm64', 'aarch64-pc-windows-msvc', 'codex.exe'],
    'darwin-x64': ['codex-darwin-x64', 'x86_64-apple-darwin', 'codex'],
    'darwin-arm64': ['codex-darwin-arm64', 'aarch64-apple-darwin', 'codex'],
    'linux-x64': ['codex-linux-x64', 'x86_64-unknown-linux-musl', 'codex'],
    'linux-arm64': ['codex-linux-arm64', 'aarch64-unknown-linux-musl', 'codex'],
  };
  const platform = platforms[`${process.platform}-${process.arch}`];
  if (!platform) return null;
  const [name, triple, binary] = platform;
  const roots = [
    path.join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', name),
    path.join(dir, 'node_modules', '@openai', name),
    path.join(dir, 'node_modules', '@openai', 'codex'),
  ];
  for (const root of roots) {
    const candidate = path.join(root, 'vendor', triple, 'bin', binary);
    if (exists(candidate)) return candidate;
  }
  return null;
}
export function resolveCandidate(definition, { env = process.env, home = os.homedir(), bundledNode = process.execPath } = {}) {
  const dirs = [...new Set([
    ...(env.PATH || env.Path || '').split(path.delimiter), path.join(home, '.local', 'bin'),
    path.join(home, '.opencode', 'bin'), path.join(home, '.bun', 'bin'), path.join(home, '.cargo', 'bin'),
    env.APPDATA && path.join(env.APPDATA, 'npm'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin'),
  ].filter(Boolean))];
  for (const dir of dirs) {
    // App-server needs bidirectional inherited pipes; launch the official native
    // payload directly when npm has installed it instead of adding a JS wrapper.
    const codexNative = definition.id === 'codex' && codexNativeEntry(dir);
    if (codexNative) return { executable: codexNative, args: [], source: codexNative };
    // Resolve known npm shims to an executable + argv; never run user text through cmd.exe.
    const npmEntry = path.join(dir, 'node_modules', definition.package, definition.entry);
    if (exists(npmEntry)) return { executable: /\.exe$/i.test(npmEntry) ? npmEntry : bundledNode, args: /\.exe$/i.test(npmEntry) ? [] : [npmEntry], source: npmEntry };
    for (const suffix of process.platform === 'win32' ? ['.exe', '.cmd'] : ['', '.js']) {
      const file = path.join(dir, definition.id + suffix);
      if (!exists(file)) continue;
      if (suffix === '.cmd') {
        const contents = fs.readFileSync(file, 'utf8');
        if (definition.id === 'dsh' && contents.includes('ELECTRON_RUN_AS_NODE') && contents.includes('DeepSeek Harness.exe') && contents.includes('--expose-internals') && contents.includes('dsh-desktop-host\\lib\\cli.js')) {
          const install = path.resolve(dir, '../../../..');
          const electron = path.join(install, 'DeepSeek Harness.exe');
          const entry = path.join(install, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
          // Electron resolves asar contents virtually; node:fs cannot stat an entry inside it.
          if (exists(electron) && exists(path.join(install, 'resources', 'app.asar'))) return { executable: electron, args: ['--expose-internals', entry], env: { ELECTRON_RUN_AS_NODE: '1' }, source: file };
        }
        // npm has a fixed relative JS or native entry. Accept only a literal existing package entry.
        const references = [...contents.matchAll(/(?:%dp0%|%~dp0)([^"\r\n]*?\.(?:c?js|mjs|exe))/gi)];
        for (const match of references) {
          // %dp0% already includes its trailing separator. A shim may add another one;
          // treating that as an absolute path would drop the installation directory.
          const relative = match[1].replaceAll('\\', path.sep).replace(/^[\\/]+/, '');
          const target = path.resolve(dir, relative);
          const packageRoot = path.resolve(dir, 'node_modules');
          const packageRelative = path.relative(packageRoot, target);
          if (!packageRelative || packageRelative.startsWith('..' + path.sep) || path.isAbsolute(packageRelative)) continue;
          if (!exists(target) || !target.toLowerCase().includes(definition.id)) continue;
          return { executable: /\.exe$/i.test(target) ? target : bundledNode, args: /\.exe$/i.test(target) ? [] : [target], source: file };
        }
        continue;
      }
      return { executable: suffix === '.js' ? bundledNode : file, args: suffix === '.js' ? [file] : [], source: file };
    }
  }
  return null;
}

export function probeVersion(candidate, spawn = nodeSpawn) {
  return new Promise(resolve => {
    let output = '', settled = false;
    const finish = result => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    let child;
    try { child = spawn(candidate.executable, [...(candidate.args || []), '--version'], { env: { ...process.env, ...candidate.env }, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { resolve({ available: false, error: 'launch_failed' }); return; }
    const timer = setTimeout(() => { child.kill(); finish({ available: false, error: 'version_timeout' }); }, 12000);
    child.on('error', () => finish({ available: false, error: 'launch_failed' }));
    child.stdout?.on('data', data => { if (output.length < 4096) output += data; });
    child.stderr?.on('data', () => {});
    child.on('close', code => finish({ available: code === 0, version: output.trim().split(/\r?\n/)[0]?.slice(0, 120), error: code === 0 ? undefined : 'launch_failed' }));
  });
}

export async function discoverAgents(options = {}) {
  return Promise.all(definitions.map(async definition => {
    const candidate = resolveCandidate(definition, options);
    if (!candidate) return { id: definition.id, name: definition.name, available: false, installed: false, loginCommand: definition.login };
    return { ...definition, ...candidate, installed: true, ...(await probeVersion(candidate, options.spawn)), loginCommand: definition.login };
  }));
}
