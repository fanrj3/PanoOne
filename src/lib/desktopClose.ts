import { useEffect, useSyncExternalStore } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

export type AppCloseState = {
  status: 'idle' | 'confirming' | 'saving' | 'error';
  windowLabel: 'main' | 'start';
  stage: 'downloads' | 'runtime' | 'diagnostics' | 'done' | 'confirm';
  completedSteps: number;
  totalSteps: number;
  elapsedMs: number;
  requestId: string;
  revision: number;
  error?: string;
};

let state: AppCloseState = { status: 'idle', windowLabel: 'main', stage: 'confirm', completedSteps: 0, totalSteps: 3, elapsedMs: 0, requestId: '', revision: 0 };
let observedAt = Date.now();
let initialization: Promise<void> | undefined;
let optimisticRequest: string | undefined;
const subscribers = new Set<() => void>();
const saveCallbacks = new Set<() => void | Promise<void>>();

function update(next: AppCloseState) {
  state = next;
  observedAt = Date.now();
  for (const subscriber of subscribers) subscriber();
}

function receive(next: AppCloseState) {
  // A snapshot requested before a close event must not restore an older dialog.
  if (!next || next.revision < state.revision) return;
  if (optimisticRequest === next.requestId && next.status === 'confirming' && next.revision === state.revision) return;
  if (next.status !== 'confirming') optimisticRequest = undefined;
  update(next);
}

export function isAppClosing() { return state.status === 'saving' || state.status === 'error' && state.stage !== 'confirm'; }
export function registerAppCloseSave(callback: () => void | Promise<void>) {
  saveCallbacks.add(callback);
  return () => { saveCallbacks.delete(callback); };
}
export function appCloseElapsed() {
  return state.elapsedMs + (state.status === 'saving' ? Math.max(0, Date.now() - observedAt) : 0);
}

export function initializeDesktopClose() {
  if (!isTauri()) return Promise.resolve();
  if (initialization) return initialization;
  initialization = (async () => {
    // Install before querying, so a click during startup is never lost.
    await listen<AppCloseState>('app-close-state', event => receive(event.payload));
    receive(await invoke<AppCloseState>('get_app_close_state'));
  })().catch(error => {
    initialization = undefined;
    throw error;
  });
  return initialization;
}

export async function confirmAppClose() {
  if (state.status !== 'confirming' && state.status !== 'error') return;
  const requestId = state.requestId;
  optimisticRequest = requestId;
  // Stop expected disconnect reporting before native shutdown can emit events.
  update({ ...state, status: 'saving', error: undefined });
  try {
    for (const callback of saveCallbacks) await callback();
    receive(await invoke<AppCloseState>('confirm_app_close', { requestId }));
  } catch (reason) {
    optimisticRequest = undefined;
    if (state.requestId !== requestId) return;
    update({ ...state, status: 'error', error: reason instanceof Error ? reason.message : String(reason) });
  }
}

export async function cancelAppClose() {
  if (state.status === 'saving' || state.status === 'idle') return;
  const requestId = state.requestId;
  try { receive(await invoke<AppCloseState>('cancel_app_close', { requestId })); }
  catch (reason) {
    if (state.requestId === requestId) update({ ...state, status: 'error', error: reason instanceof Error ? reason.message : String(reason) });
  }
}

const subscribe = (callback: () => void) => { subscribers.add(callback); return () => { subscribers.delete(callback); }; };
export function useDesktopClose() {
  const current = useSyncExternalStore(subscribe, () => state);
  useEffect(() => { void initializeDesktopClose().catch(() => undefined); }, []);
  return current;
}
