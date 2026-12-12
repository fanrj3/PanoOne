import type { AgentSession, AgentTool } from './agentChat';
import { followedTaskStore, isFollowedTaskActive, type FollowedTask, type FollowedTaskStore } from './followedTasks';
import { readAgentToolOutput, summarizeAgentTool } from './agentToolResults';

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : undefined;
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const string = (value: unknown, maximum = 4096): value is string => typeof value === 'string' && value.length > 0 && value.length <= maximum && !/[\u0000-\u001f\u007f]/.test(value);
const states = new Set(['queued', 'running', 'pausing', 'paused', 'cancelling', 'completed', 'completed_with_errors', 'failed', 'cancelled', 'interrupted']);
const reportStates = new Set(['watching', 'ready', 'reporting', 'reported', 'failed']);
const followedToolNames = new Set(['panoon_download', 'panoon_job_status', 'panoon_wait', 'panoon_start_worker', 'panoon_pause_job', 'panoon_resume_job']);
// A cheap candidate filter only. createAgentFollowedTask still validates the
// completed result, origin, envelope and counters before registering anything.
function unparsedToolName(value: string): string {
  return value.replace(/^(?:mcp__panoone(?:-chat-[0-9a-f]{8,19})?__|panoone(?:-chat-[0-9a-f]{8,19})?[./:])/, '');
}
function isCompletedFollowCandidate(tool: AgentTool): boolean {
  return (tool.status === 'complete' || tool.status === 'completed') && followedToolNames.has(unparsedToolName(tool.name));
}

function snapshotTask(snapshot: ObjectValue, jobId: unknown, serverUrl: string | undefined, observedAt: number, now: number): FollowedTask | undefined {
  const cancelled = snapshot.cancelled ?? 0;
  if (!serverUrl || !string(jobId, 96) || !/^[A-Za-z0-9_-]{1,96}$/.test(jobId)
    || !string(snapshot.state, 64) || !states.has(snapshot.state)
    || !integer(snapshot.total) || !integer(snapshot.completed) || !integer(snapshot.failed) || !integer(cancelled)
    || !integer(snapshot.skippedExisting) || snapshot.skippedExisting > snapshot.completed
    || !Number.isSafeInteger(snapshot.completed + snapshot.failed + cancelled)
    || snapshot.completed + snapshot.failed + cancelled > snapshot.total
    || typeof snapshot.percent !== 'number' || !Number.isFinite(snapshot.percent) || snapshot.percent < 0 || snapshot.percent > 100
    || !string(snapshot.outputDir)) return;
  return {
    id: `agent:${serverUrl}/${jobId}`, jobId,
    name: string(snapshot.name, 120) ? snapshot.name : jobId,
    source: 'agent', serverUrl, pairingCode: '', state: snapshot.state,
    total: snapshot.total, completed: snapshot.completed + snapshot.failed + cancelled,
    success: snapshot.completed - snapshot.skippedExisting, failed: snapshot.failed,
    percent: snapshot.percent, outputDir: snapshot.outputDir,
    // MCP summaries do not carry the original job start time. These timestamps
    // record when the result was observed, not an invented download start.
    startedAtMillis: observedAt, updatedAtMillis: now,
  };
}

/** A local HTTP origin, matching the bundled MCP launcher's URL boundary. */
export function localAgentServiceUrl(value: unknown): string | undefined {
  if (!string(value, 2048) || value !== value.trim()) return;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || !url.port || Number(url.port) < 1024) return;
    return url.origin;
  } catch { return; }
}

function inputObject(tool: AgentTool): ObjectValue | undefined {
  if (typeof tool.input !== 'string') return object(tool.input);
  if (tool.input.length > 262144) return;
  try { return object(JSON.parse(tool.input)); } catch { return; }
}

function sameTurn(before: AgentTool, target: AgentTool) {
  return target.userMessageId ? before.userMessageId === target.userMessageId
    : Boolean(target.turnId && before.turnId === target.turnId);
}

function serviceForTool(session: AgentSession, tool: AgentTool, index: number, output: ObjectValue) {
  const input = inputObject(tool);
  if (tool.input !== undefined && !input) return;
  // An explicit remote or invalid origin must not fall back to a local status.
  if (input && Object.prototype.hasOwnProperty.call(input, 'serverUrl')) return localAgentServiceUrl(input.serverUrl);
  if (Object.prototype.hasOwnProperty.call(output, 'serviceUrl')) return localAgentServiceUrl(output.serviceUrl);
  for (let position = index - 1; position >= 0; position--) {
    const previous = session.tools[position];
    if (!sameTurn(previous, tool) || previous.createdAt > tool.createdAt) continue;
    if (unparsedToolName(previous.name) !== 'panoon_status') continue;
    const summary = summarizeAgentTool(previous);
    if (summary.name !== 'panoon_status') continue;
    if (summary.status !== 'completed') return;
    const status = readAgentToolOutput(previous.output);
    // Stop at the latest status even when it is invalid or unavailable. An
    // earlier origin must not silently replace the client's latest service.
    if (status.error || object(status.data?.health)?.ok !== true) return;
    return localAgentServiceUrl(status.data?.serviceUrl);
  }
}

/** Build a follow entry from one confirmed download result; never starts a job. */
export function createAgentFollowedTask(session: AgentSession, toolId: string, now = Date.now()): FollowedTask | undefined {
  const index = session.tools.findIndex(tool => tool.id === toolId);
  if (index < 0) return;
  const tool = session.tools[index];
  if (!isCompletedFollowCandidate(tool)) return;
  const summary = summarizeAgentTool(tool);
  if (summary.status !== 'completed' || !followedToolNames.has(summary.name ?? '')) return;
  const result = readAgentToolOutput(tool.output);
  if (result.error || !result.data) return;
  const output = result.data;
  let snapshot = output;
  if (summary.name === 'panoon_wait') {
    if (output.kind !== 'download') return;
    const nested = object(output.snapshot);
    if (!nested || nested.jobId !== output.jobId) return;
    snapshot = nested;
  }
  if (summary.name === 'panoon_start_worker') {
    const nested = object(output.job);
    if (output.registered !== true || !nested || nested.kind !== 'download') return;
    snapshot = nested;
  }
  const jobId = summary.name === 'panoon_start_worker' ? snapshot.jobId : output.jobId;
  const serverUrl = serviceForTool(session, tool, index, output);
  const observedAt = Number.isFinite(tool.createdAt) ? tool.createdAt : now;
  return snapshotTask(snapshot, jobId, serverUrl, observedAt, now);
}

/** Summaries retain these confirmed job snapshots without loading message bodies. */
function reportTask(value: unknown): FollowedTask | undefined {
  const report = object(value);
  const snapshot = object(report?.snapshot);
  const serverUrl = localAgentServiceUrl(report?.serviceUrl);
  if (!report || !snapshot || !serverUrl || !integer(report.updatedAt) || !string(report.state, 64) || !reportStates.has(report.state)
    || report.id !== `agent:${serverUrl}/${report.jobId}`) return;
  const task = snapshotTask({ ...snapshot, state: report.jobState }, report.jobId, serverUrl, report.updatedAt, report.updatedAt);
  if (!task || (report.state === 'watching') !== isFollowedTaskActive(task)) return;
  return task;
}

/** Automatically follow confirmed Agent jobs on history load and tool updates.
 * Observation timestamps come from the saved result, never the current clock:
 * opening an old conversation must not overwrite a fresher controller response.
 */
export function syncAgentFollowedTasks(sessionOrSessions: AgentSession | readonly AgentSession[], store: FollowedTaskStore = followedTaskStore): void {
  const sessions = Array.isArray(sessionOrSessions) ? sessionOrSessions : [sessionOrSessions];
  const latest = new Map<string, FollowedTask>();
  function remember(task: FollowedTask | undefined) {
    if (!task) return;
    const previous = latest.get(task.id);
    if (previous && previous.updatedAtMillis > task.updatedAtMillis) return;
    latest.set(task.id, { ...task, startedAtMillis: Math.min(previous?.startedAtMillis ?? task.startedAtMillis, task.startedAtMillis) });
  }
  for (const session of sessions) {
    if (!session) continue;
    for (const tool of Array.isArray(session.tools) ? session.tools : []) {
      if (!isCompletedFollowCandidate(tool)) continue;
      const observedAt = integer(tool.completedAt) ? tool.completedAt : tool.createdAt;
      if (integer(observedAt)) remember(createAgentFollowedTask(session, tool.id, observedAt));
    }
    if (Array.isArray(session.completionReports)) for (const report of session.completionReports) remember(reportTask(report));
  }
  for (const task of latest.values()) {
    const current = store.getSnapshot().find(item => item.id === task.id);
    if (current) {
      if (current.source !== 'agent' || task.updatedAtMillis <= (current.agentSnapshotAtMillis ?? -1)
        || task.updatedAtMillis < (current.progressUpdatedAtMillis ?? current.updatedAtMillis)
        || (!isFollowedTaskActive(current) && isFollowedTaskActive(task))) continue;
      if (current.state === 'cancelling' && isFollowedTaskActive(task)) task.state = 'cancelling';
    }
    store.publish({ ...task, startedAtMillis: Math.min(current?.startedAtMillis ?? task.startedAtMillis, task.startedAtMillis), agentSnapshotAtMillis: task.updatedAtMillis });
  }
}
