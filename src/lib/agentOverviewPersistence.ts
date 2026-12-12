import type { AgentConversationOverviewData } from './agentOverview';
import type { AgentDownloadOverviewData } from './agentDownloadOverview';

export const overviewSnapshotStorageKey = 'panoone.agent.overview-snapshots.v1';
const maximumAge = 7 * 24 * 60 * 60 * 1000;
const maximumCharacters = 512 * 1024;
type Snapshot = { kind: 'conversation' | 'downloads'; key: string; savedAt: number; data: AgentConversationOverviewData | AgentDownloadOverviewData };
const snapshots = new Map<string, Snapshot>();
let hydrated = false;
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const nullableCount = (value: unknown) => value === null || count(value);
const nullableTime = (value: unknown) => value === null || typeof value === 'number' && Number.isFinite(value) && value >= 0;
const text = (value: unknown, maximum = 256): value is string => typeof value === 'string' && value.length <= maximum && !/[\u0000-\u001f\u007f]/.test(value);
const texts = (value: unknown, maximum = 100) => Array.isArray(value) && value.length <= maximum && value.every(item => text(item, 4096));
const localPath = (value: unknown) => text(value, 4096) && /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(value);
const bounds = (value: unknown) => value === null || Array.isArray(value) && value.length === 4 && value.every((item, index) => Number.isFinite(item) && Math.abs(item) <= (index % 2 ? 90 : 180));
const resourceReasons = new Set(['time_limit', 'geography_time_limit', 'file_limit', 'depth_limit', 'project_limit', 'output_limit', 'history_limit', 'checkpoint_limit', 'metadata_byte_limit', 'metadata_row_limit', 'metadata_source_limit']);

export function overviewResourceLimited(data: AgentDownloadOverviewData) {
  return [...data.partialReasons, ...(data.geography?.partialReasons || [])].some(reason => /_limit$/.test(reason));
}
export function overviewBudgetOnly(data: AgentDownloadOverviewData) {
  const reasons = [...data.partialReasons, ...(data.geography?.partialReasons || [])];
  return reasons.some(reason => resourceReasons.has(reason)) && reasons.every(reason => resourceReasons.has(reason) || ['outputs_unchecked', 'inventory_unknown', 'unlocated_images'].includes(reason));
}

function validDownload(value: unknown): value is AgentDownloadOverviewData {
  if (!object(value) || value.scope !== 'known_local_outputs' || typeof value.complete !== 'boolean' || !texts(value.partialReasons) || !object(value.totals) || !nullableCount(value.totals.images) || !nullableCount(value.totals.bytes) || !count(value.totals.projects) || !count(value.totals.datasets) || !object(value.tasks)) return false;
  if (!['total', 'running', 'queued', 'completed', 'failed', 'cancelled', 'unknown'].every(key => count(value.tasks[key])) || value.tasks.paused !== undefined && !count(value.tasks.paused) || value.tasks.updatedAt !== undefined && !nullableTime(value.tasks.updatedAt)) return false;
  if (value.verification !== undefined && (!object(value.verification) || !nullableTime(value.verification.checkedAt) || typeof value.verification.pending !== 'boolean')) return false;
  if (!object(value.sources) || !count(value.sources.checkedOutputs) || !count(value.sources.unavailable) || !texts(value.sources.workspacePaths) || !texts(value.sources.historyPaths) || ![...value.sources.workspacePaths, ...value.sources.historyPaths].every(localPath)) return false;
  if (!Array.isArray(value.recent) || value.recent.length > 3 || !value.recent.every(item => object(item) && text(item.id, 4096) && localPath(item.outputDir) && text(item.name, 160) && nullableCount(item.images) && nullableCount(item.bytes) && nullableTime(item.updatedAt) && text(item.state, 64))) return false;
  const geo = value.geography;
  if (geo !== undefined) {
    if (!object(geo) || geo.source !== 'verified_image_metadata' || !count(geo.locatedImages) || !count(geo.unlocatedImages) || typeof geo.complete !== 'boolean' || !texts(geo.partialReasons) || !bounds(geo.bounds) || !Array.isArray(geo.cells) || geo.cells.length > 256) return false;
    if (value.totals.images !== null && geo.locatedImages + geo.unlocatedImages !== value.totals.images) return false;
    if (!geo.cells.every(cell => object(cell) && text(cell.id) && count(cell.images) && cell.images > 0 && Number.isFinite(cell.latitude) && Math.abs(cell.latitude) <= 90 && Number.isFinite(cell.longitude) && Math.abs(cell.longitude) <= 180 && bounds(cell.bounds) && (cell.label === undefined || text(cell.label, 160)))) return false;
    if (geo.cells.reduce((sum, cell) => sum + cell.images, 0) !== geo.locatedImages || new Set(geo.cells.map(cell => cell.id)).size !== geo.cells.length) return false;
  }
  return true;
}

function validConversation(value: unknown): value is AgentConversationOverviewData {
  if (!object(value) || !['all', '30d', '7d'].includes(value.range) || !text(value.timeZone, 100) || !nullableCount(value.periodStart) || !['sessionCount', 'messageCount', 'userRequestCount', 'assistantReplyCount', 'activeDays', 'unrecordedModelReplies'].every(key => count(value[key]))) return false;
  if (value.peakHour !== null && (!object(value.peakHour) || !count(value.peakHour.hour) || value.peakHour.hour > 23 || !count(value.peakHour.count))) return false;
  if (value.tokens !== null && (!object(value.tokens) || !count(value.tokens.total) || !count(value.tokens.recordedReplies) || !nullableCount(value.tokens.input) || !nullableCount(value.tokens.output) || !['cacheRead', 'cacheWrite', 'reasoning'].every(key => value.tokens[key] === undefined || nullableCount(value.tokens[key])))) return false;
  if (!Array.isArray(value.models) || value.models.length > 256 || !value.models.every(model => object(model) && text(model.name) && count(model.replies) && nullableCount(model.tokens) && count(model.recordedReplies) && (model.sources === undefined || texts(model.sources, 20)))) return false;
  const date = (item: unknown) => typeof item === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item) && Number.isFinite(Date.parse(item));
  return date(value.calendarStart) && date(value.calendarEnd) && Array.isArray(value.activity) && value.activity.length <= 366 && value.activity.every(day => object(day) && date(day.date) && count(day.requests));
}

export function restoreOverviewSnapshots(serialized: string | null, now = Date.now()): Snapshot[] {
  if (!serialized || serialized.length > maximumCharacters) return [];
  try {
    const parsed: unknown = JSON.parse(serialized);
    if (!object(parsed) || parsed.version !== 1 || !Array.isArray(parsed.snapshots) || parsed.snapshots.length > 8) return [];
    return parsed.snapshots.filter((item: unknown): item is Snapshot => object(item) && ['conversation', 'downloads'].includes(item.kind) && text(item.key, 12000) && count(item.savedAt) && item.savedAt <= now + 60_000 && now - item.savedAt <= maximumAge && object(item.data) && count(item.data.generatedAt) && item.data.generatedAt <= now + 60_000 && now - item.data.generatedAt <= maximumAge && (item.kind === 'downloads' ? validDownload(item.data) && !overviewResourceLimited(item.data) : validConversation(item.data)));
  } catch { return []; }
}

function hydrate() {
  if (hydrated) return;
  hydrated = true;
  try { for (const snapshot of restoreOverviewSnapshots(window.localStorage.getItem(overviewSnapshotStorageKey))) snapshots.set(snapshot.kind + snapshot.key, snapshot); }
  catch { /* Local storage is optional; the memory cache remains usable. */ }
}
export function readSavedDownloadOverview(scope: string) {
  hydrate();
  const saved = snapshots.get('downloads' + scope);
  return saved && Date.now() - saved.data.generatedAt <= maximumAge ? saved.data as AgentDownloadOverviewData : undefined;
}
export function readSavedConversationOverview(key: string) {
  hydrate();
  const saved = snapshots.get('conversation' + key);
  return saved && Date.now() - saved.data.generatedAt <= maximumAge ? saved.data as AgentConversationOverviewData : undefined;
}
export function saveOverviewSnapshot(kind: Snapshot['kind'], key: string, data: Snapshot['data']) {
  hydrate();
  const identity = kind + key;
  if (kind === 'downloads' ? !validDownload(data) : !validConversation(data)) return;
  if (kind === 'downloads' && overviewResourceLimited(data as AgentDownloadOverviewData)) {
    if (!overviewBudgetOnly(data as AgentDownloadOverviewData)) {
      snapshots.delete(identity);
      try { window.localStorage.setItem(overviewSnapshotStorageKey, JSON.stringify({ version: 1, snapshots: [...snapshots.values()] })); } catch { /* Optional cache. */ }
    }
    return;
  }
  if ((snapshots.get(identity)?.data.generatedAt || 0) > data.generatedAt) return;
  snapshots.delete(identity); snapshots.set(identity, { kind, key, data, savedAt: Date.now() });
  while (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value!);
  try {
    let serialized = JSON.stringify({ version: 1, snapshots: [...snapshots.values()] });
    while (serialized.length > maximumCharacters && snapshots.size > 1) { snapshots.delete(snapshots.keys().next().value!); serialized = JSON.stringify({ version: 1, snapshots: [...snapshots.values()] }); }
    if (serialized.length <= maximumCharacters) window.localStorage.setItem(overviewSnapshotStorageKey, serialized);
  } catch { /* Cache persistence must never block conversations or refresh. */ }
}
