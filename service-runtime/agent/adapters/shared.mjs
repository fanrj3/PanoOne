import { spawn as nodeSpawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export const DEFAULT_REQUEST_TIMEOUT = 60_000;

export function launch(candidate, args, { cwd, env, spawn = nodeSpawn } = {}) {
  if (!candidate?.executable) throw new Error('Agent executable is missing. Rescan installed agents.');
  if (/\.(?:cmd|bat|ps1)$/i.test(candidate.executable)) {
    throw new Error('Resolve the agent launcher to its executable or JavaScript entry point before starting it.');
  }
  return spawn(candidate.executable, [...(candidate.args ?? []), ...args], {
    cwd,
    env: { ...process.env, ...candidate.env, ...env },
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export function jsonLines(stream, onMessage, onError, maxBytes = 4 * 1024 * 1024) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let failed = false;
  const fail = (error) => {
    if (failed) return;
    failed = true;
    onError(error);
  };
  const consume = (chunk, final = false) => {
    if (failed) return;
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      if (Buffer.byteLength(line) > maxBytes) return fail(new Error('Agent protocol message exceeded its size limit.'));
      try { onMessage(JSON.parse(line)); } catch (error) { return fail(new Error(`Invalid agent JSON message: ${error.message}`)); }
    }
    if (Buffer.byteLength(buffer) > maxBytes) return fail(new Error('Agent protocol message exceeded its size limit.'));
    if (final && buffer.trim()) {
      try { onMessage(JSON.parse(buffer)); } catch { fail(new Error('Agent ended with an incomplete JSON message.')); }
      buffer = '';
    }
  };
  stream.on('data', (chunk) => consume(decoder.write(chunk)));
  stream.on('end', () => consume(decoder.end(), true));
  stream.on('error', fail);
}

export function writeJson(child, message) {
  if (!child?.stdin || child.stdin.destroyed || child.stdin.writableEnded) throw new Error('Agent connection is closed.');
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

export function boundedStderr(child, limit = 8192) {
  let value = '';
  child.stderr?.on('data', (chunk) => { value = (value + chunk.toString('utf8')).slice(-limit); });
  return () => value.trim()
    .replace(/\b(?:sk|sk-ant|ghp|gho)-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/(bearer\s+)[\w.+/=-]+/gi, '$1[redacted]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[=:]\s*)[^\s,;}]+/gi, '$1[redacted]');
}

export function makePending(timeoutMs = DEFAULT_REQUEST_TIMEOUT) {
  const pending = new Map();
  return {
    wait(id, send) {
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => { pending.delete(id); reject(new Error('Agent request timed out.')); }, timeoutMs);
        timeout.unref?.();
        pending.set(id, { resolve, reject, timeout });
        try { send(); } catch (error) { clearTimeout(timeout); pending.delete(id); reject(error); }
      });
    },
    settle(id, result, error) {
      const item = pending.get(id);
      if (!item) return false;
      pending.delete(id);
      clearTimeout(item.timeout);
      if (error) item.reject(error instanceof Error ? error : new Error(error.message ?? String(error)));
      else item.resolve(result);
      return true;
    },
    rejectAll(error) {
      for (const item of pending.values()) { clearTimeout(item.timeout); item.reject(error); }
      pending.clear();
    },
  };
}

export function mcpServer(mcp) {
  if (!mcp?.command) throw new Error('The bundled PanoOne MCP command is unavailable.');
  return { command: mcp.command, args: mcp.args ?? ['mcp'], ...(mcp.env ? { env: mcp.env } : {}), ...(mcp.cwd ? { cwd: mcp.cwd } : {}) };
}

export function toolEvent(item, status) {
  const name = item.tool ?? item.name ?? (item.type === 'commandExecution' ? 'command' : item.type);
  return {
    type: 'tool', id: item.id, name: item.server ? `${item.server}.${name}` : name,
    input: item.arguments ?? item.input ?? item.command ?? item.changes,
    output: item.result ?? item.output ?? item.aggregatedOutput ?? item.error,
    status: item.status ?? status,
  };
}

export async function stopChild(child) {
  if (!child || child.exitCode != null || child.signalCode != null) return;
  const closed = new Promise((resolve) => {
    if (typeof child.once !== 'function') { resolve(); return; }
    child.once('close', resolve);
  });
  child.stdin?.end();
  try { child.kill(); } catch { /* The process may have exited between the checks. */ }
  // Windows tree termination is asynchronous. Do not let the host
  // acknowledge shutdown while MCP or Node descendants are alive.
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, 5_000); });
  try { await Promise.race([closed, timeout]); }
  finally { clearTimeout(timer); }
}
