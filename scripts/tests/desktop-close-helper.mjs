// Helpers for existing native checks: an application close now asks first.
// Only call after a close request on the isolated process owned by the caller.
import { setTimeout as delay } from 'node:timers/promises';

const disconnected = error => /closed|disconnected|destroyed/i.test(String(error));
async function invoke(page, command, args = {}) {
  let timer;
  try {
    return await Promise.race([page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Native ${command} timed out`)), 3000); })]);
  } finally { clearTimeout(timer); }
}

export async function acceptDesktopClose(page, { timeoutMs = 5000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let state;
    try { state = await invoke(page, 'get_app_close_state'); }
    catch (error) {
      if (disconnected(error)) return { disconnected: true };
      // Keep older packaged baselines runnable; they had no confirmation API.
      if (/not found|unknown command|command.*unavailable/i.test(String(error))) return { legacy: true };
      throw error;
    }
    if (state.status === 'confirming') {
      const confirm = page.locator('[data-app-close-confirm]').first();
      // Prefer UI confirmation so draft/preference save callbacks run.
      if (await confirm.count()) await confirm.evaluate(button => button.click());
      else await invoke(page, 'confirm_app_close', { requestId: state.requestId });
      return { confirmed: true, windowLabel: state.windowLabel };
    }
    if (state.status === 'saving') return { alreadySaving: true, windowLabel: state.windowLabel };
    if (state.status === 'error') throw new Error(`Native close reported an error: ${state.error ?? 'unknown'}`);
    await delay(25);
  }
  throw new Error('The native close request did not enter its confirmation state');
}

export async function requestDesktopClose(page, windowLabel = 'main') {
  try { await invoke(page, 'plugin:window|close', { label: windowLabel }); }
  catch (error) { if (disconnected(error)) return { disconnected: true }; throw error; }
  return acceptDesktopClose(page);
}
