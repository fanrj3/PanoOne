import type { AgentTool } from './agentChat';

type JsonObject = Record<string, unknown>;
export type AgentToolState = 'completed' | 'failed' | 'running' | 'interrupted' | 'recorded';
export type AgentToolFact = { label: string; value: string | number | boolean; format?: 'count' | 'percent' | 'taskState' | 'health' | 'route' };
export type AgentToolPath = { kind: 'project' | 'output' | 'saved'; path: string };
export type AgentToolResult = { name?: string; status: AgentToolState; facts: AgentToolFact[]; paths: AgentToolPath[]; jobId?: string; timedOut?: boolean; partial?: boolean };
type PathPlatform = 'windows' | 'posix';
const MAX_JSON_CHARACTERS = 262144;
const toolNames = new Set([
  'panoon_status', 'panoon_network_status', 'panoon_workers', 'panoon_start_worker', 'panoon_jobs',
  'panoon_download', 'panoon_job_status', 'panoon_cancel_job', 'panoon_pause_job', 'panoon_resume_job', 'panoon_wait',
  'panoon_area_scan', 'panoon_area_status', 'panoon_area_result', 'panoon_area_cancel',
  'panoon_project_create', 'panoon_project_open', 'panoon_project_list', 'panoon_project_import',
  'panoon_project_operations', 'panoon_project_process', 'panoon_project_prepare_download',
]);
const object = (value: unknown): JsonObject | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
const text = (value: unknown, maximum = 4096): string | undefined => typeof value === 'string' && value.length > 0 && value.length <= maximum && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
const count = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** Only the actual bundled MCP namespace/name forms receive semantic summaries. */
function knownToolName(value: string) {
  // DSH namespaces the injected server per conversation to avoid collisions
  // with a user's global MCP entry. Only its generated PanoOne shape is known.
  const name = value.replace(/^(?:mcp__panoone(?:-chat-[0-9a-f]{8,19})?__|panoone(?:-chat-[0-9a-f]{8,19})?[./:])/, '');
  return toolNames.has(name) ? name : undefined;
}

/** Accept complete JSON text/content envelopes, never JSON fragments in prose. */
export function readAgentToolOutput(value: unknown, depth = 0): { data?: JsonObject; error: boolean } {
  if (depth > 5) return { error: false };
  if (typeof value === 'string') {
    if (!value.length || value.length > MAX_JSON_CHARACTERS) return { error: false };
    try { return readAgentToolOutput(JSON.parse(value), depth + 1); } catch { return { error: false }; }
  }
  if (Array.isArray(value)) {
    if (!value.length || value.length > 16) return { error: false };
    const parts: string[] = [];
    for (const item of value) {
      const block = object(item);
      const nested = object(block?.content);
      const part = block?.type === 'text' ? block.text : block?.type === 'content' && nested?.type === 'text' ? nested.text : undefined;
      if (typeof part !== 'string' || part.length > MAX_JSON_CHARACTERS) return { error: false };
      parts.push(part);
    }
    const joined = parts.join('\n');
    return joined.length <= MAX_JSON_CHARACTERS ? readAgentToolOutput(joined, depth + 1) : { error: false };
  }
  const data = object(value);
  if (!data) return { error: false };
  if (data.isError === true) return { error: true };
  if (data.structuredContent !== undefined) return readAgentToolOutput(data.structuredContent, depth + 1);
  if (Array.isArray(data.content)) return readAgentToolOutput(data.content, depth + 1);
  return { data, error: false };
}

/** Filesystem paths only: no URL schemes, UNC shares, devices or shell strings. */
export function isLocalAgentResultPath(value: unknown, platform?: PathPlatform): value is string {
  if (!text(value) || typeof value !== 'string' || value !== value.trim() || /["<>|;&`$\u0000-\u001f\u007f]/.test(value)) return false;
  if (/^(?:\\\\|\/\/)/.test(value) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value)) return false;
  const windows = /^[A-Za-z]:[\\/]/.test(value) && !/[:?*]/.test(value.slice(2));
  const posix = value.startsWith('/') && !value.includes('\\') && !value.includes('://');
  return platform === 'windows' ? windows : platform === 'posix' ? posix : windows || posix;
}

function localController(input: unknown) {
  let data = object(input);
  if (typeof input === 'string' && input.length <= MAX_JSON_CHARACTERS) {
    try { data = object(JSON.parse(input)); } catch { return false; }
  }
  if (!data?.serverUrl) return true; // Bundled MCP defaults to the local service.
  if (typeof data.serverUrl !== 'string') return false;
  try {
    const url = new URL(data.serverUrl);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

export function summarizeAgentTool(tool: AgentTool, { platform }: { platform?: PathPlatform } = {}): AgentToolResult {
  const output = readAgentToolOutput(tool.output);
  const status = output.error || ['failed', 'error'].includes(tool.status || '') ? 'failed'
    : ['complete', 'completed'].includes(tool.status || '') ? 'completed'
      : ['running', 'inProgress', 'in_progress', 'pending'].includes(tool.status || '') ? 'running'
        : tool.status === 'interrupted' || tool.status === 'cancelled' ? 'interrupted' : 'recorded';
  const result: AgentToolResult = { name: knownToolName(tool.name), status, facts: [], paths: [] };
  if (!result.name || status !== 'completed' || !output.data) return result;
  const data = output.data;
  const add = (label: string, value: unknown, format?: AgentToolFact['format']) => {
    const accepted = format === 'count' ? count(value) : format === 'percent' ? typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined
      : typeof value === 'boolean' ? value : text(value);
    if (accepted !== undefined) result.facts.push({ label, value: accepted, ...(format ? { format } : {}) });
  };
  const path = (kind: AgentToolPath['kind'], value: unknown, local = true) => {
    const label = kind === 'project' ? 'workspace' : kind === 'output' ? 'output' : 'saved';
    add(label, value);
    if (local && isLocalAgentResultPath(value, platform) && !result.paths.some(item => item.path === value)) result.paths.push({ kind, path: value });
  };
  const job = (source: JsonObject) => {
    const id = text(source.jobId, 256);
    if (id) { result.jobId = id; add('job', id); }
    add('taskState', source.state, 'taskState');
  };
  const download = (source: JsonObject) => {
    add('total', source.total, 'count'); add('completed', source.completed, 'count');
    add('failed', source.failed, 'count'); add('skipped', source.skippedExisting, 'count');
    add('percent', source.percent, 'percent'); path('output', source.outputDir, !!result.jobId && localController(tool.input));
  };
  const area = (source: JsonObject) => {
    add('checked', source.checkedLocations, 'count'); add('locations', source.totalLocations, 'count');
    add('panoIds', source.uniquePanoIds, 'count'); add('errors', source.errorCount, 'count');
  };
  if (result.name === 'panoon_status') {
    const health = object(data.health); if (typeof health?.ok === 'boolean') add('health', health.ok, 'health');
    add('version', data.version); add('service', data.serviceUrl);
  } else if (result.name === 'panoon_network_status') {
    const request = object(data.mcpRequest); add('route', request?.route, 'route');
    if (typeof data.checked === 'boolean') add('networkChecked', data.checked, 'health');
  } else if (result.name === 'panoon_workers' || result.name === 'panoon_start_worker') {
    add('onlineWorkers', object(data.summary)?.online, 'count');
    if (Array.isArray(data.workers)) add('listedWorkers', data.workers.length, 'count');
    if (result.name === 'panoon_start_worker') {
      if (typeof data.registered === 'boolean') add('workerRegistered', data.registered, 'health');
      const existing = object(data.job);
      if (existing) { job(existing); download(existing); }
    }
  } else if (result.name === 'panoon_jobs') {
    if (Array.isArray(data.jobs)) add('listedJobs', data.jobs.length, 'count');
  } else if (result.name === 'panoon_project_list') {
    if (Array.isArray(data.projects)) add('listedProjects', data.projects.length, 'count');
    add('parent', data.parentDir); result.partial = data.nextCursor !== undefined;
  } else if (result.name === 'panoon_project_operations') {
    if (Array.isArray(data.operations)) add('operations', data.operations.length, 'count');
  } else if (result.name.startsWith('panoon_project_')) {
    const project = object(data.project); const summary = object(data.summary); const prepared = object(data.download);
    add('project', project?.name); add('projectId', project?.id); add('revision', data.revision);
    add('records', summary?.count, 'count'); path('project', data.workspaceDir, !!text(project?.id, 256));
    if (result.name === 'panoon_project_prepare_download' && prepared) {
      add('preparedCount', prepared.count, 'count'); add('taskState', prepared.state, 'taskState');
      path('output', prepared.outputDir, !!text(project?.id, 256) && prepared.state === 'prepared');
    }
  } else if (result.name === 'panoon_wait') {
    job(data); result.timedOut = data.timedOut === true;
    const snapshot = object(data.snapshot);
    if (snapshot && (!snapshot.jobId || snapshot.jobId === data.jobId)) {
      if (data.kind === 'download') download(snapshot);
      else if (data.kind === 'area') area(snapshot);
    }
  } else if (result.name === 'panoon_download' || result.name === 'panoon_job_status' || result.name === 'panoon_pause_job' || result.name === 'panoon_resume_job') {
    job(data); download(data);
  } else if (result.name === 'panoon_area_result') {
    job(data); add('checked', data.checkedLocations, 'count'); add('panoIds', data.uniquePanoIds, 'count');
    add('successfulLocations', data.successResults, 'count'); add('failedLocations', data.errorResults, 'count');
    path('saved', data.savedPath, !!result.jobId); result.partial = data.truncated === true || data.countsExact === false;
  } else if (result.name === 'panoon_area_scan' || result.name === 'panoon_area_status') {
    job(data); area(data);
  } else if (result.name === 'panoon_cancel_job' || result.name === 'panoon_area_cancel') {
    job(data); if (typeof data.accepted === 'boolean') add('cancelAccepted', data.accepted, 'health');
  }
  return result;
}
