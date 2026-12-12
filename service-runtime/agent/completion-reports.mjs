import http from 'node:http';

const states = new Set(['queued', 'running', 'pausing', 'paused', 'cancelling', 'completed', 'completed_with_errors', 'failed', 'cancelled', 'interrupted']);
export const terminal = state => ['completed', 'completed_with_errors', 'failed', 'cancelled', 'interrupted'].includes(state);
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
const integer = value => Number.isSafeInteger(value) && value >= 0;
const text = (value, max = 4096) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);

export function localOrigin(value) {
  if (!text(value, 2048) || value !== value.trim()) return;
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash && Number(url.port) >= 1024) return url.origin;
  } catch {}
}

function output(value, depth = 0) {
  if (depth > 5) return;
  if (typeof value === 'string') {
    if (value.length > 262144) return;
    try { return output(JSON.parse(value), depth + 1); } catch { return; }
  }
  if (Array.isArray(value)) {
    if (!value.length || value.length > 16) return;
    const parts = value.map(item => item?.type === 'text' ? item.text : item?.type === 'content' && item.content?.type === 'text' ? item.content.text : undefined);
    if (parts.some(part => typeof part !== 'string') || parts.join('\n').length > 262144) return;
    return output(parts.join('\n'), depth + 1);
  }
  const data = object(value);
  if (!data || data.isError === true) return;
  if (data.structuredContent !== undefined) return output(data.structuredContent, depth + 1);
  if (Array.isArray(data.content)) return output(data.content, depth + 1);
  return data;
}
function name(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/^(?:mcp__panoone(?:-chat-[0-9a-f]{8,19})?__|panoone(?:-chat-[0-9a-f]{8,19})?[./:])/, '');
}
function snapshot(value, raw = false) {
  const data = object(value);
  if (!data || !text(data.jobId, 96) || !/^[A-Za-z0-9_-]{1,96}$/.test(data.jobId) || !states.has(data.state)) return;
  const p = raw ? object(data.progress) : data;
  const opts = raw ? object(data.options) : data;
  if (!p || !opts) return;
  const cancelled = p.cancelled ?? 0;
  if (![p.total, p.completed, p.failed, cancelled, p.skippedExisting].every(integer) || p.skippedExisting > p.completed || p.completed + p.failed + cancelled > p.total || !text(opts.outputDir)) return;
  const percent = p.percent ?? (p.total ? 100 * (p.completed + p.failed + cancelled) / p.total : 0);
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) return;
  return { jobId: data.jobId, jobState: data.state, snapshot: { total: p.total, completed: p.completed, failed: p.failed, cancelled, skippedExisting: p.skippedExisting, percent, outputDir: opts.outputDir, ...(text(opts.name, 120) ? { name: opts.name } : {}) } };
}

export function completionFromTool(session, tool) {
  const toolName = name(tool.name);
  if (!['complete', 'completed'].includes(tool.status) || !['panoon_download', 'panoon_job_status', 'panoon_wait', 'panoon_start_worker', 'panoon_pause_job', 'panoon_resume_job'].includes(toolName)) return;
  const result = output(tool.output);
  if (!result) return;
  let data = result;
  if (toolName === 'panoon_wait') { if (result.kind !== 'download' || result.snapshot?.jobId !== result.jobId) return; data = result.snapshot; }
  if (toolName === 'panoon_start_worker') { if (result.registered !== true || result.job?.kind !== 'download') return; data = result.job; }
  const parsed = snapshot(data);
  if (!parsed) return;
  let input = tool.input;
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { return; } }
  if (input !== undefined && !object(input)) return;
  let serviceUrl;
  if (input && Object.hasOwn(input, 'serverUrl')) serviceUrl = localOrigin(input.serverUrl);
  else if (Object.hasOwn(result, 'serviceUrl')) serviceUrl = localOrigin(result.serviceUrl);
  else {
    const index = session.tools.indexOf(tool);
    for (let i = index - 1; i >= 0; i--) {
      const previous = session.tools[i];
      if (previous.userMessageId !== tool.userMessageId || name(previous.name) !== 'panoon_status') continue;
      const status = output(previous.output);
      if (['complete', 'completed'].includes(previous.status) && status?.health?.ok === true) serviceUrl = localOrigin(status.serviceUrl);
      break;
    }
  }
  if (!serviceUrl) return;
  return { id: `agent:${serviceUrl}/${parsed.jobId}`, serviceUrl, ...parsed };
}

export function readJob(serviceUrl, jobId) {
  if (localOrigin(serviceUrl) !== serviceUrl || typeof jobId !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(jobId)) return Promise.reject(new Error('invalid_origin'));
  return new Promise((resolve, reject) => {
    const request = http.get(`${serviceUrl}/v1/distributed/jobs/${encodeURIComponent(jobId)}`, { timeout: 5000, headers: { accept: 'application/json' } }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error('status')); return; }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; if (body.length > 262144) request.destroy(new Error('status_too_large')); });
      response.on('error', reject);
      response.on('end', () => { try { const value = JSON.parse(body); const result = snapshot(value.job || value, true); if (!result || result.jobId !== jobId) throw new Error('invalid'); resolve(result); } catch (error) { reject(error); } });
    });
    request.on('timeout', () => request.destroy(new Error('status_timeout')));
    request.on('error', reject);
  });
}

export function restoreCompletionReport(value) {
  if (!object(value) || localOrigin(value.serviceUrl) !== value.serviceUrl || value.id !== `agent:${value.serviceUrl}/${value.jobId}` || !['watching', 'ready', 'reporting', 'reported', 'failed'].includes(value.state)) return;
  const parsed = snapshot({ ...object(value.snapshot), jobId: value.jobId, state: value.jobState });
  if (!parsed) return;
  if (value.state === 'watching' ? terminal(parsed.jobState) : !terminal(parsed.jobState)) return;
  const record = { id: value.id, serviceUrl: value.serviceUrl, ...parsed, state: value.state, updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : Date.now() };
  for (const field of ['error', 'reportUserMessageId', 'reportReplyId', 'terminalObservedTurnId']) if (text(value[field], 512)) record[field] = value[field];
  return record;
}

function intentText(value) {
  return value.replace(/(?:暂时|目前|现在|先)?(?:请)?(?:不要|不需要|不必|勿|禁止)(?:启动|开始|进行|执行|提交)?(?:下载|采集)(?:任务)?/gu, '')
    .replace(/\b(?:without\s+(?:(?:starting|initiating)\s+)?(?:a\s+)?(?:download|collection)|(?:do\s+not|don't)\s+(?:(?:start|initiate)\s+)?(?:a\s+)?(?:download|collect)(?:ion)?)\b/gi, '');
}
function progressQuestion(value) {
  return /^(?:(?:请|帮我)?(?:看看|查看|检查|查询)(?:一下)?)?(?:现在|目前|当前|任务|下载|采集|这个任务|它|的|还有|进度|状态|情况|怎么样|如何|多少|到哪|完成|是|哪里|呢|了吗|了|[?？!！。.，,\s])+$/u.test(value)
    || /^(?:what(?:'s| is) (?:the )?(?:current )?(?:progress|status)|how (?:is|are) (?:the )?(?:download|task|job)(?: going)?)[?!.\s]*$/i.test(value);
}
function taskRequest(value) {
  const intent = intentText(value);
  return !progressQuestion(intent) && /(?:下载|采集|构建.{0,20}数据集|收集.{0,20}街景|\b(?:download|collect|build.{0,20}dataset)\b)/i.test(intent.replace(/(?:下载|采集)(?:的)?(?:进度|状态|速度|速率)/gu, ''));
}
function setupOnly(value) {
  const intent = intentText(value);
  return /^(?:这是\s*PanoOne|只读连接验收)/i.test(intent) || /^(?:你好|您好|在吗|继续|开始|好的)[!！,.，。?？\s]*$/u.test(intent) || !taskRequest(intent) && /^(?:(?:请)?(?:检查|测试|验证|查看).{0,40}(?:服务状态|连接|工具|网络|MCP)|(?:test|check|hello|hi)\b)/i.test(intent);
}
export function conversationTitle(messages) {
  let fallback = '';
  for (const message of messages || []) {
    if (message.role !== 'user' || message.origin === 'task_completion' || typeof message.text !== 'string') continue;
    const value = message.text.trim().replace(/\s+/g, ' ');
    if (!value || setupOnly(value)) continue;
    const cleaned = value.replace(/^(?:(?:请|麻烦|帮我|我想要|我想|我需要|能否|可以帮我)[，,\s]*)+/u, '').replace(/(?:输出|保存)(?:到|至|路径为)\s*[A-Za-z]:\\[^，。\s]+/gu, '').trim().replace(/[，,;；、。]+$/u, '');
    if (cleaned) {
      if (taskRequest(value)) return cleaned.slice(0, 60);
      if (!fallback) fallback = cleaned.slice(0, 60);
    }
  }
  return fallback;
}

export function genericConversationTitle(value) {
  if (typeof value !== 'string' || !value.trim()) return true;
  const title = value.trim();
  return setupOnly(title) || progressQuestion(title);
}
