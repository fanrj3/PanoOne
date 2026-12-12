import { invoke, isTauri } from "./invoke";
import type { PairedControllerSetup } from "./appStorage";
import { startVisiblePolling } from "./visiblePolling";
import type { WorkerRuntimeConnection } from "../controllers/workersController";
export { generatePairingCode } from "./pairingCode";

/**
 * P5-S5/S6: instance-level Worker connection tracking.
 *
 * The runtime (`get_node_runtime_status`) reports every managed Worker child
 * process. The metadata gate derives from these connections: a Worker pointing
 * at a remote (non-loopback) controller locks metadata collection/processing
 * on this device. Browser previews never poll (R10).
 */

export const WORKER_GATE_POLL_INTERVAL_MS = 2_000;

export type WorkerConnectionSnapshot = {
  workers: WorkerRuntimeConnection[];
  /** True while at least one Worker connection targets a remote controller. */
  remoteWorkerActive: boolean;
};

export type WorkerConnectionStore = {
  getSnapshot(): WorkerConnectionSnapshot;
  getRemoteWorkerActiveSnapshot(): boolean;
  subscribe(listener: () => void): () => void;
  update(workers: WorkerRuntimeConnection[]): boolean;
};

export function isLoopbackControllerUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  let host: string;
  try {
    host = new URL(trimmed).hostname.toLowerCase();
  } catch {
    return true;
  }
  return host === "localhost"
    || host === "::1"
    || host === "[::1]"
    || host.startsWith("127.")
    || host.endsWith(".localhost");
}

export function hasRemoteWorkerConnection(workers: readonly WorkerRuntimeConnection[]): boolean {
  return workers.some((worker) => !isLoopbackControllerUrl(worker.serverUrl));
}

/** True only for a parsed, non-loopback controller URL. */
export function isRemoteControllerUrl(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && !isLoopbackControllerUrl(trimmed);
}

export function normalizeWorkerConnections(value: unknown): WorkerRuntimeConnection[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    .filter((item) => typeof item.serverUrl === "string" && item.serverUrl.trim().length > 0)
    .map((item) => ({
      serverUrl: String(item.serverUrl),
      ...(typeof item.nodeId === "string" ? { nodeId: item.nodeId } : {}),
      ...(typeof item.controllerId === "string" ? { controllerId: item.controllerId } : {}),
      ...(typeof item.connectionState === "string" ? { connectionState: item.connectionState } : {}),
      ...(typeof item.lastError === "string" ? { lastError: item.lastError } : {}),
      ...(typeof item.lastSeenMillis === "number" ? { lastSeenMillis: item.lastSeenMillis } : {}),
      nodeName: typeof item.nodeName === "string" ? item.nodeName : "",
      pid: typeof item.pid === "number" && Number.isFinite(item.pid) ? item.pid : 0,
      startedAtMillis: typeof item.startedAtMillis === "number" && Number.isFinite(item.startedAtMillis) ? item.startedAtMillis : 0,
      command: typeof item.command === "string" ? item.command : "",
    }));
}

export function createWorkerConnectionStore(
  initial: WorkerConnectionSnapshot = { workers: [], remoteWorkerActive: false },
): WorkerConnectionStore {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const getSnapshot = () => snapshot;
  const getRemoteWorkerActiveSnapshot = () => snapshot.remoteWorkerActive;

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function update(workers: WorkerRuntimeConnection[]) {
    const remoteWorkerActive = hasRemoteWorkerConnection(workers);
    if (
      remoteWorkerActive === snapshot.remoteWorkerActive
      && workers.length === snapshot.workers.length
      && workers.every((worker, index) => sameConnection(worker, snapshot.workers[index]))
    ) return false;
    snapshot = { workers, remoteWorkerActive };
    listeners.forEach((listener) => listener());
    return true;
  }

  return { getSnapshot, getRemoteWorkerActiveSnapshot, subscribe, update };
}

function sameConnection(left: WorkerRuntimeConnection, right: WorkerRuntimeConnection | undefined) {
  return Boolean(right)
    && left.serverUrl === right!.serverUrl
    && left.nodeId === right!.nodeId
    && left.controllerId === right!.controllerId
    && left.connectionState === right!.connectionState
    && left.lastError === right!.lastError
    && left.lastSeenMillis === right!.lastSeenMillis
    && left.nodeName === right!.nodeName
    && left.pid === right!.pid
    && left.startedAtMillis === right!.startedAtMillis
    && left.command === right!.command;
}

export const workerConnectionStore = createWorkerConnectionStore();

export function publishWorkerConnections(workers: unknown): void {
  workerConnectionStore.update(normalizeWorkerConnections(workers));
}

let gatePollingStarted = false;
let gatePollingPort: number | null = null;

/**
 * Starts one shared, app-lifetime poll of the managed Worker connections.
 * Desktop only; the browser preview keeps the gate permanently open (R10).
 */
export function ensureWorkerConnectionPolling(controllerPort: number): void {
  if (!isTauri() || !Number.isFinite(controllerPort)) return;
  const port = Math.min(65535, Math.max(1024, Math.round(controllerPort)));
  if (gatePollingStarted && gatePollingPort === port) return;
  gatePollingPort = port;
  if (gatePollingStarted) return;
  gatePollingStarted = true;
  startVisiblePolling({
    intervalMs: WORKER_GATE_POLL_INTERVAL_MS,
    task: async () => {
      const runtime = await invoke<{ workers?: unknown }>("get_node_runtime_status", { controllerPort: gatePollingPort });
      publishWorkerConnections(runtime.workers);
    },
  });
}

export function validPairingCode(value: string): boolean {
  const code = value.trim();
  return code.length >= 4 && code.length <= 64 && /^[A-Za-z0-9_-]+$/.test(code);
}

export function normalizeControllerUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export function pairedControllerUrlValid(value: string): boolean {
  return /^https?:\/\/[^\s]+$/i.test(normalizeControllerUrl(value));
}

export function upsertPairedController(
  list: readonly PairedControllerSetup[],
  entry: PairedControllerSetup,
): PairedControllerSetup[] {
  const url = normalizeControllerUrl(entry.url);
  const next: PairedControllerSetup = {
    url,
    ...(entry.controllerId ? { controllerId: entry.controllerId.trim().slice(0, 128) } : {}),
    ...(entry.controllerName ? { controllerName: Array.from(entry.controllerName.trim()).slice(0, 128).join("") } : {}),
    pairingCode: entry.pairingCode.trim(),
    nodeName: entry.nodeName.trim().slice(0, 80),
    maxWorkers: Math.min(128, Math.max(1, Math.round(entry.maxWorkers))),
    proxyPort: entry.proxyPort === null || entry.proxyPort === undefined
      ? null
      : Math.min(65535, Math.max(1, Math.round(entry.proxyPort))),
  };
  return [next, ...list.filter((item) => normalizeControllerUrl(item.url) !== url
    && (!next.controllerId || item.controllerId !== next.controllerId))].slice(0, 16);
}

export function removePairedController(
  list: readonly PairedControllerSetup[],
  url: string,
): PairedControllerSetup[] {
  const target = normalizeControllerUrl(url);
  return list.filter((item) => normalizeControllerUrl(item.url) !== target);
}

/** Parses the `panoon://join?server=...&code=...` command shared with CLI/TUI. */
export function parsePanoonJoinCommand(command: string): { controllerUrl: string; pairingCode: string } {
  const parsed = new URL(command.trim());
  if (parsed.protocol !== "panoon:" || parsed.hostname !== "join") {
    throw new Error("This is not a PanoOn join command.");
  }
  const controllerUrl = normalizeControllerUrl(parsed.searchParams.get("server")?.trim() ?? "");
  const pairingCode = parsed.searchParams.get("code")?.trim() ?? "";
  if (!pairedControllerUrlValid(controllerUrl) || !validPairingCode(pairingCode)) {
    throw new Error("The PanoOn join command is incomplete.");
  }
  return { controllerUrl, pairingCode };
}
