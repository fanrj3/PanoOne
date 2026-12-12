import { observeTask, type ObservedTask } from './taskNotifications';
/**
 * Followed service tasks: remote Worker jobs and explicit Agent downloads.
 *
 * When this device submits a task to a remote controller it does not create a
 * local task (Q8). The remote job is tracked here as a read-only follow entry
 * so the Activity page can show the global progress with a "follow (read-only)"
 * marker and cancel it with the pairing code. Agent entries instead retain
 * their local service and real job id, with a service-scoped store id. Tracking
 * them never changes the workbench controller or creates a second download.
 */

export const MAX_FOLLOWED_TASKS = 20;
export const MAX_ARCHIVED_FOLLOWED_TASKS = 20;

export type FollowedTask = {
  /** Agent jobs may use a separate bundled local service from the workbench. */
  source?: "agent";
  id: string;
  /** Agent entries have a service-scoped store id and retain the real job id here. */
  jobId?: string;
  name: string;
  serverUrl: string;
  pairingCode: string;
  state: string;
  total: number;
  completed: number;
  success: number;
  failed: number;
  percent: number;
  outputDir: string;
  startedAtMillis: number;
  updatedAtMillis: number;
  refreshFailed?: boolean;
  /** Timestamp of the confirmed Agent tool/report, separate from local refreshes. */
  agentSnapshotAtMillis?: number;
  /** Protect a fresher controller response from an older restored chat result. */
  progressUpdatedAtMillis?: number;
};

export type FollowedTaskProgress = {
  state?: string;
  total?: number;
  completed?: number;
  success?: number;
  failed?: number;
  percent?: number;
  refreshFailed?: boolean;
};

export function isFollowedTaskActive(task: FollowedTask): boolean {
  return !["completed", "completed_with_errors", "cancelled", "failed", "interrupted"].includes(task.state);
}

function limitFollowedTasks(tasks: readonly FollowedTask[]): FollowedTask[] {
  let archived = 0;
  let followed = 0;
  return [...tasks].sort((left, right) => right.updatedAtMillis - left.updatedAtMillis)
    .filter((task) => {
      if (task.state === "cancelled") {
        archived += 1;
        return archived <= MAX_ARCHIVED_FOLLOWED_TASKS;
      }
      followed += 1;
      return followed <= MAX_FOLLOWED_TASKS;
    });
}

export function upsertFollowedTask(tasks: readonly FollowedTask[], task: FollowedTask): FollowedTask[] {
  const existing = tasks.find(item => item.id === task.id);
  if (existing && Object.keys({ ...existing, ...task }).every(key => existing[key as keyof FollowedTask] === task[key as keyof FollowedTask])) return tasks as FollowedTask[];
  return limitFollowedTasks([task, ...tasks.filter((item) => item.id !== task.id)]);
}

export function updateFollowedTask(
  tasks: readonly FollowedTask[],
  id: string,
  progress: FollowedTaskProgress,
  now = Date.now(),
): FollowedTask[] {
  let changed = false;
  const next = tasks.map((task) => {
    if (task.id !== id) return task;
    const updated: FollowedTask = {
      ...task,
      state: progress.state ?? task.state,
      total: progress.total ?? task.total,
      completed: progress.completed ?? task.completed,
      success: progress.success ?? task.success,
      failed: progress.failed ?? task.failed,
      percent: progress.percent ?? task.percent,
      refreshFailed: progress.refreshFailed ?? task.refreshFailed,
      updatedAtMillis: now,
    };
    if (sameFollowedTask(task, updated)) return task;
    if (task.state !== updated.state || task.total !== updated.total || task.completed !== updated.completed
      || task.success !== updated.success || task.failed !== updated.failed || task.percent !== updated.percent) updated.progressUpdatedAtMillis = now;
    changed = true;
    return updated;
  });
  return changed ? limitFollowedTasks(next) : (tasks as FollowedTask[]);
}

export function removeFollowedTask(tasks: readonly FollowedTask[], id: string): FollowedTask[] {
  return tasks.some(task => task.id === id) ? tasks.filter((task) => task.id !== id) : tasks as FollowedTask[];
}

function sameFollowedTask(left: FollowedTask, right: FollowedTask) {
  return left.state === right.state
    && left.total === right.total
    && left.completed === right.completed
    && left.success === right.success
    && left.failed === right.failed
    && left.percent === right.percent
    && left.refreshFailed === right.refreshFailed;
}

export type FollowedTaskStore = {
  getSnapshot(): FollowedTask[];
  subscribe(listener: () => void): () => void;
  publish(task: FollowedTask): void;
  updateProgress(id: string, progress: FollowedTaskProgress, now?: number): void;
  remove(id: string): void;
};

export function createFollowedTaskStore(initial: FollowedTask[] = [], onChange?: (tasks: FollowedTask[]) => void): FollowedTaskStore {
  let snapshot = limitFollowedTasks(initial);
  const listeners = new Set<() => void>();

  function commit(next: FollowedTask[]) {
    if (next === snapshot) return;
    snapshot = next;
    onChange?.(next);
    listeners.forEach((listener) => listener());
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish(task) {
      commit(upsertFollowedTask(snapshot, task));
    },
    updateProgress(id, progress, now) {
      commit(updateFollowedTask(snapshot, id, progress, now));
    },
    remove(id) {
      commit(removeFollowedTask(snapshot, id));
    },
  };
}

const persistedAgentTasksKey = 'panoone.agent-followed-tasks.v1';
const maxPersistedLength = 262144;
const knownStates = new Set(['queued', 'running', 'pausing', 'paused', 'cancelling', 'completed', 'completed_with_errors', 'failed', 'cancelled', 'interrupted']);
const safeText = (value: unknown, maximum: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= maximum && !/[\u0000-\u001f\u007f]/.test(value);
const safeCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/** Persistence contains only local Agent entries, never remote pairing credentials. */
export function serializeAgentFollowedTasks(tasks: readonly FollowedTask[]): string {
  const candidates = tasks.filter(task => task.source === 'agent').map(task => ({
    id: task.id, jobId: task.jobId, source: task.source, name: task.name, serverUrl: task.serverUrl,
    pairingCode: '', state: task.state, total: task.total, completed: task.completed, success: task.success,
    failed: task.failed, percent: task.percent, outputDir: task.outputDir, startedAtMillis: task.startedAtMillis,
    updatedAtMillis: task.updatedAtMillis, agentSnapshotAtMillis: task.agentSnapshotAtMillis,
    progressUpdatedAtMillis: task.progressUpdatedAtMillis,
  }));
  const bounded = normalizeAgentFollowedTasks(candidates);
  const prefix = '{"version":1,"tasks":[';
  let length = prefix.length + 2;
  const retained: string[] = [];
  // Keep the visible tasks first when long output paths fill the storage budget.
  const groups = [bounded.filter((task) => task.state !== "cancelled"), bounded.filter((task) => task.state === "cancelled")];
  for (const group of groups) {
    for (const task of group) {
      const entry = JSON.stringify(task);
      const addedLength = entry.length + (retained.length ? 1 : 0);
      if (length + addedLength > maxPersistedLength) break;
      retained.push(entry);
      length += addedLength;
    }
  }
  return prefix + retained.join(",") + "]}";
}

export function restoreAgentFollowedTasks(value: unknown): FollowedTask[] {
  if (typeof value !== 'string' || value.length > maxPersistedLength) return [];
  try {
    const document = JSON.parse(value);
    if (document?.version !== 1 || !Array.isArray(document.tasks)) return [];
    return normalizeAgentFollowedTasks(document.tasks);
  } catch { return []; }
}

function normalizeAgentFollowedTasks(candidates: unknown[]): FollowedTask[] {
  const tasks = new Map<string, FollowedTask>();
  for (const candidate of candidates) {
    if (typeof candidate !== 'object' || candidate === null) continue;
    const task = candidate as FollowedTask;
    if (task.source !== 'agent' || !safeText(task.serverUrl, 2048) || !safeText(task.jobId, 96) || !/^[A-Za-z0-9_-]+$/.test(task.jobId)) continue;
    let origin: URL;
    try { origin = new URL(task.serverUrl); } catch { continue; }
    if (origin.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
      || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash
      || !origin.port || Number(origin.port) < 1024 || origin.origin !== task.serverUrl
      || task.id !== `agent:${origin.origin}/${task.jobId}` || task.pairingCode !== ''
      || !safeText(task.name, 120) || !safeText(task.outputDir, 4096) || !knownStates.has(task.state)
      || !safeCount(task.total) || !safeCount(task.completed) || !safeCount(task.success) || !safeCount(task.failed)
      || task.completed > task.total || task.success + task.failed > task.completed
      || typeof task.percent !== 'number' || !Number.isFinite(task.percent) || task.percent < 0 || task.percent > 100
      || !safeCount(task.startedAtMillis) || !safeCount(task.updatedAtMillis)
      || (task.agentSnapshotAtMillis !== undefined && !safeCount(task.agentSnapshotAtMillis))
      || (task.progressUpdatedAtMillis !== undefined && !safeCount(task.progressUpdatedAtMillis))) continue;
    // Explicitly copy supported fields; persistence cannot supply arbitrary data.
    const restored: FollowedTask = {
      id: task.id, jobId: task.jobId, source: 'agent', serverUrl: task.serverUrl, pairingCode: '',
      name: task.name, state: task.state, total: task.total, completed: task.completed,
      success: task.success, failed: task.failed, percent: task.percent, outputDir: task.outputDir,
      startedAtMillis: task.startedAtMillis, updatedAtMillis: task.updatedAtMillis,
      ...(safeCount(task.agentSnapshotAtMillis) ? { agentSnapshotAtMillis: task.agentSnapshotAtMillis } : {}),
      ...(safeCount(task.progressUpdatedAtMillis) ? { progressUpdatedAtMillis: task.progressUpdatedAtMillis } : {}),
      // Restored running snapshots are confirmed again when Activity becomes visible.
      ...(isFollowedTaskActive(task) ? { refreshFailed: true } : {}),
    };
    if (!tasks.has(restored.id)) tasks.set(restored.id, restored);
  }
  return limitFollowedTasks([...tasks.values()]);
}

function persistedAgentTasks(): FollowedTask[] {
  if (typeof window === 'undefined') return [];
  try { return restoreAgentFollowedTasks(window.localStorage?.getItem(persistedAgentTasksKey)); } catch { return []; }
}
/** A followed job as the finish notifier sees it; ids match local download jobs, so one job is reported once. */
export function followedTaskObservation(task: FollowedTask): ObservedTask {
  return {
    key: `download:${task.jobId ?? task.id}`,
    kind: task.source === 'agent' ? 'download' : 'remote',
    name: task.name,
    state: task.state,
    total: task.total,
    saved: task.success,
    failed: task.failed,
    outputDir: task.outputDir,
  };
}

let lastPersistedAgentTasks: string | undefined;
export const followedTaskStore = createFollowedTaskStore(persistedAgentTasks(), tasks => {
  for (const task of tasks) observeTask(followedTaskObservation(task));
  try {
    if (typeof window === 'undefined') return;
    const serialized = serializeAgentFollowedTasks(tasks);
    if (serialized === lastPersistedAgentTasks) return;
    window.localStorage?.setItem(persistedAgentTasksKey, serialized);
    lastPersistedAgentTasks = serialized;
  } catch { /* A full or unavailable browser store must not interrupt tracking. */ }
});
