import type { AgentConversationOverviewData, AgentOverviewRange } from './agentOverview';
import type { AgentDownloadOverviewData } from './agentDownloadOverview';
import { overviewBudgetOnly, overviewResourceLimited } from './agentOverviewPersistence';

export const OVERVIEW_CACHE_TTL = 30_000;
type CacheEntry<T> = { data?: T; fetchedAt: number; error?: unknown; pending?: Promise<T> };
export type OverviewCacheSnapshot<T> = CacheEntry<T> & { fresh: boolean };
/** Shared across Agent page mounts. Only exact scope/revision/range keys are reused. */
export function createOverviewCache<T>({ limit = 12, ttl = OVERVIEW_CACHE_TTL, now = () => Date.now(), accept }: { limit?: number; ttl?: number; now?: () => number; accept?: (next: T, previous?: T) => boolean } = {}) {
  const entries = new Map<string, CacheEntry<T>>();
  const trim = () => { while (entries.size > limit) entries.delete(entries.keys().next().value!); };
  const peek = (key: string): OverviewCacheSnapshot<T> => {
    const entry = entries.get(key);
    return { ...entry, fetchedAt: entry?.fetchedAt || 0, fresh: !!entry && entry.data !== undefined && !entry.error && !entry.pending && now() - entry.fetchedAt < ttl };
  };
  return {
    peek,
    get size() { return entries.size; },
    clear() { entries.clear(); },
    seed(key: string, data: T) {
      const existing = entries.get(key);
      if (existing) {
        // A persisted snapshot may arrive after a caller has started the read.
        // Fill its display data without replacing/cancelling the shared promise.
        if (existing.data === undefined) existing.data = data;
        return;
      }
      entries.set(key, { data, fetchedAt: 0 }); trim();
    },
    read(key: string, load: () => Promise<T>, force = false): Promise<T> {
      const existing = entries.get(key);
      if (existing?.pending) return existing.pending;
      if (!force && peek(key).fresh) {
        entries.delete(key); entries.set(key, existing!);
        return Promise.resolve(existing!.data!);
      }
      const entry: CacheEntry<T> = { data: existing?.data, fetchedAt: existing?.fetchedAt || 0 };
      entries.delete(key); entries.set(key, entry); trim();
      const pending = Promise.resolve().then(load).then(data => {
        if (accept && !accept(data, entry.data)) throw new Error('overview_incomplete_refresh');
        if (entries.get(key) === entry) {
          entry.data = data; entry.fetchedAt = now(); entry.error = undefined;
        }
        return data;
      }).catch(error => {
        if (entries.get(key) === entry) entry.error = error;
        throw error;
      }).finally(() => { if (entries.get(key) === entry) entry.pending = undefined; });
      entry.pending = pending;
      return pending;
    },
  };
}
export const conversationOverviewCache = createOverviewCache<AgentConversationOverviewData>();
export const downloadOverviewCache = createOverviewCache<AgentDownloadOverviewData>({ accept: (next, previous) => !previous || overviewResourceLimited(previous) || !overviewBudgetOnly(next) });

export function agentOverviewScope(workspaceDirs: string[] = []) {
  const normalize = (value: string) => {
    const path = value.replace(/\\/g, '/');
    return /^(?:[a-z]:\/|\/)$/i.test(path) ? path : path.replace(/\/+$/, '');
  };
  return JSON.stringify([...new Set(workspaceDirs.filter(Boolean).map(normalize))].sort().slice(0, 2));
}
export function agentOverviewRevision(sessions: { id: string; busy?: boolean; updatedAt: number }[]) {
  return sessions.map(session => session.id + ':' + (session.busy ? 'busy' : session.updatedAt)).sort().join('|');
}

export type AgentOverviewView = { tab: 'downloads' | 'overview' | 'models'; range: AgentOverviewRange };
const viewKey = 'panoone.agent.overview-view.v1';
const views = new Map<string, AgentOverviewView>();
let viewsHydrated = false;
function hydrateViews() {
  if (viewsHydrated) return;
  viewsHydrated = true;
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(viewKey) || '{}');
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      for (const [scope, value] of Object.entries(stored)) {
        // Preserve tabs written before separator/order normalization.
        let normalized = scope;
        try { const paths: unknown = JSON.parse(scope); if (Array.isArray(paths) && paths.length <= 2 && paths.every(path => typeof path === 'string' && path.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(path))) normalized = agentOverviewScope(paths); }
        catch { /* Legacy non-path keys remain isolated. */ }
        views.set(normalized, validView(value));
      }
    }
  } catch { /* In-memory view preferences remain usable. */ }
  trimViews();
}
function validView(value: unknown): AgentOverviewView {
  const v = value as Partial<AgentOverviewView> | null;
  return { tab: v?.tab === 'overview' || v?.tab === 'models' ? v.tab : 'downloads', range: v?.range === '30d' || v?.range === '7d' ? v.range : 'all' };
}
function trimViews() { while (views.size > 12) views.delete(views.keys().next().value!); }
export function readOverviewView(scope: string): AgentOverviewView {
  hydrateViews();
  const cached = views.get(scope);
  if (!cached) return { tab: 'downloads', range: 'all' };
  views.delete(scope); views.set(scope, cached); trimViews();
  return cached;
}
export function writeOverviewView(scope: string, view: AgentOverviewView) {
  hydrateViews();
  views.delete(scope); views.set(scope, validView(view)); trimViews();
  try { sessionStorage.setItem(viewKey, JSON.stringify(Object.fromEntries(views))); } catch { /* Keep the view in memory when storage is unavailable. */ }
}





