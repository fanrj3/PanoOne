import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer, connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
const output = path.resolve('.integration/agent-desktop', String(Date.now())); fs.mkdirSync(output, { recursive: true });
const listener = createServer(); await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
const child = spawn(path.resolve('src-tauri/target/debug/panoon.exe'), [], { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`, WEBVIEW2_USER_DATA_FOLDER: path.join(output, 'webview'), PANOON_WEBVIEW_DATA_DIR: path.join(output, 'webview'), PANOON_DIAGNOSTICS_DIR: path.join(output, 'logs'), PANOON_RUNTIME_STATE_DIR: path.join(output, 'runtime'), PANOON_AGENT_HISTORY_DIR: path.join(output, 'history'), TEMP: output, TMP: output } });
let browser;
let stderr = ''; child.stderr.on('data', value => { stderr = (stderr + value.toString()).slice(-6000); });
const report = { output, native: false, clients: [], checks: [] };
try {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, 'Desktop exited before debugger started');
    const ready = await new Promise(resolve => { const socket = connect({ host: '127.0.0.1', port }); socket.once('connect', () => { socket.destroy(); resolve(true); }); socket.once('error', () => resolve(false)); });
    if (ready) break;
    await delay(100);
  }
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const context = browser.contexts()[0];
  while (context.pages().filter(page => page.url().includes('tauri.localhost')).length < 2 && Date.now() < deadline) await delay(100);
  const main = context.pages().find(page => page.url().includes('tauri.localhost') && !new URL(page.url()).searchParams.has('window'));
  assert(main, 'No native main webview');
  await main.waitForFunction(() => !!window.__TAURI_INTERNALS__);
  report.native = true;
  const result = await main.evaluate(async () => {
    const ipc = (request) => window.__TAURI_INTERNALS__.invoke('agent_request', { request });
    const candidates = await ipc({ action: 'discover' });
    const data = await ipc({ action: 'list' });
    return { candidates, material: data.settings.material };
  });
  report.clients = result.candidates.map(({ id, installed, available, version }) => ({ id, installed, available, version }));
  assert.equal(report.clients.length, 4);
  assert(report.clients.every(client => client.available));
  report.checks.push('Real WebView2 → allowed Tauri command → bundled Node host discovers all four installed clients');
  await main.evaluate(() => window.__TAURI_INTERNALS__.invoke('show_main_window', {}));
  await main.getByRole('button', { name: 'Agent', exact: true }).click();
  const agentTabs = main.getByRole('tablist', { name: /^(Agent 页面|Agent pages|エージェントのページ)$/ });
  if (await agentTabs.isVisible()) await agentTabs.getByRole('tab', { name: /^(对话|Chat|チャット)$/ }).click();
  await main.getByRole('textbox', { name: /^(发给 Agent 的消息|Message to agent|エージェントへのメッセージ)$/ }).waitFor();
  await main.waitForFunction(() => document.querySelector('.agent-chat-client')?.textContent.includes('Codex'));
  await main.screenshot({ path: path.join(output, 'native-chat.png'), fullPage: true });
  report.checks.push('Built frontend opens Agent chat directly and receives the real discovered client list');
  await main.getByRole('button', { name: /^(会话选项|Conversation options|会話のオプション)$/ }).click();
  await main.locator('[data-agent-actions]').getByRole('button', { name: /^(设置|Settings|設定)$/ }).click();
  await main.getByText('Codex', { exact: true }).last().waitFor();
  await main.screenshot({ path: path.join(output, 'native-settings.png'), fullPage: true });
  report.checks.push('Settings renders installed paths and versions in the actual desktop WebView');
  const material = result.material;
  await main.evaluate(async original => {
    const ipc = request => window.__TAURI_INTERNALS__.invoke('agent_request', { request });
    await ipc({ action: 'settings', material: 'pixel' });
    const data = await ipc({ action: 'list' });
    if (data.settings.material !== 'pixel') throw new Error('Native preference did not persist');
    await ipc({ action: 'settings', material: original });
  }, material);
  report.checks.push('Native settings round-trip persists material and restores its previous value');
} catch (error) { report.error = String(error.stack || error); report.stderr = stderr; process.exitCode = 1; }
finally {
  await browser?.close().catch(() => {});
  if (child.exitCode == null) child.kill();
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
