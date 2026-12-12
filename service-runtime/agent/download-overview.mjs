// 项目与已确认输出的持久统计查询。
import fs from 'node:fs/promises';
import path from 'node:path';
import { completionFromTool, localOrigin, restoreCompletionReport } from './completion-reports.mjs';
import { readImageGeography } from './download-geography.mjs';
import { readDownloadIndex, verifyDownloadIndex, aggregateIndexedGeography } from './download-index-reader.mjs';
import { readPersistentInventory, readInventoryIdentities, readInventoryFiles, readInventoryAggregate, saveInventoryAggregate } from './download-inventory.mjs';

const PROJECT_TOOLS = new Set(['panoon_project_create', 'panoon_project_open', 'panoon_project_import', 'panoon_project_process', 'panoon_project_prepare_download', 'panoon_project_list']);
const STATES = new Set(['queued', 'running', 'pausing', 'paused', 'cancelling', 'completed', 'completed_with_errors', 'failed', 'cancelled', 'interrupted']);
const inventoryAggregates = new Map();
const RESOURCE_REASONS = new Set(['time_limit', 'geography_time_limit', 'file_limit', 'depth_limit', 'project_limit', 'output_limit', 'history_limit', 'checkpoint_limit', 'metadata_byte_limit', 'metadata_row_limit', 'metadata_source_limit']);
const DERIVED_RESOURCE_REASONS = new Set(['outputs_unchecked', 'inventory_unknown', 'unlocated_images']);
const time = value => Number.isFinite(value) && value >= 0 ? value : typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const cleanName = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 160) : '';
const key = value => process.platform === 'win32' ? value.toLowerCase() : value;
const within = (parent, child) => { const rel = path.relative(parent, child); return rel === '' || !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`); };

export function localPath(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value) || !path.isAbsolute(value)) return null;
  // UNC/network namespaces are not local disk outputs. Never inventory roots.
  if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value)) return null;
  const resolved = path.resolve(value);
  return path.dirname(resolved) === resolved ? null : resolved;
}

function toolName(value) { return typeof value === 'string' ? value.replace(/^(?:mcp__panoone(?:-chat-[0-9a-f]{8,19})?__|panoone(?:-chat-[0-9a-f]{8,19})?[./:])/, '') : ''; }
function toolOutput(value, depth = 0) {
  if (depth > 6) return null;
  if (typeof value === 'string') { if (value.length > 262144) return null; try { return toolOutput(JSON.parse(value), depth + 1); } catch { return null; } }
  if (Array.isArray(value)) {
    if (!value.length || value.length > 16) return null;
    const texts = value.map(item => item?.type === 'text' ? item.text : item?.type === 'content' && item.content?.type === 'text' ? item.content.text : null);
    return texts.every(item => typeof item === 'string') ? toolOutput(texts.join('\n'), depth + 1) : null;
  }
  if (!value || typeof value !== 'object' || value.isError === true) return null;
  if (value.structuredContent !== undefined) return toolOutput(value.structuredContent, depth + 1);
  if (Array.isArray(value.content)) return toolOutput(value.content, depth + 1);
  return value;
}

export function collectDownloadSources(sessions, workspaceDirs = []) {
  const projects = new Map(), outputs = new Map(), jobs = new Map(), origins = new Set(), reasons = new Set();
  const addProject = (value, source, expectedId = null, enumerate = false) => {
    let directory = localPath(value); if (!directory) return;
    if (['session.json', 'project.pano'].includes(path.basename(directory))) directory = path.dirname(directory);
    const id = key(directory), previous = projects.get(id);
    if (!previous && projects.size >= 100) { reasons.add('project_limit'); return; }
    projects.set(id, { path: directory, source: previous?.source === 'workspace' ? 'workspace' : source, expectedId: expectedId || previous?.expectedId, enumerate: enumerate || previous?.enumerate });
  };
  const addJob = (record, at) => {
    const outputDir = localPath(record.snapshot.outputDir); if (!outputDir) return;
    if (!outputs.has(key(outputDir)) && outputs.size >= 100) { reasons.add('output_limit'); return; }
    if (!jobs.has(record.id) && jobs.size >= 1000) { reasons.add('history_limit'); return; }
    origins.add(record.serviceUrl);
    const previous = jobs.get(record.id);
    if (!previous || (at || 0) >= (previous.updatedAt || 0)) jobs.set(record.id, { id: record.id, jobId: record.jobId, serviceUrl: record.serviceUrl, state: record.jobState, outputDir, name: cleanName(record.snapshot.name), updatedAt: at, source: 'recorded' });
    outputs.set(key(outputDir), { path: outputDir, name: cleanName(record.snapshot.name), source: 'history' });
  };
  for (const directory of workspaceDirs.slice(0, 2)) addProject(directory, 'workspace', null, true);
  let tools = 0;
  const histories = Array.isArray(sessions) ? sessions : [];
  if (histories.length > 200) reasons.add('history_limit');
  for (const session of histories.slice(-200)) {
    for (const candidate of (session?.completionReports || []).slice(-100)) { const report = restoreCompletionReport(candidate); if (report) addJob(report, time(report.updatedAt)); }
    for (const tool of session?.tools || []) {
      if (++tools > 2000) { reasons.add('history_limit'); break; }
      if (!['complete', 'completed'].includes(tool?.status) || tool.truncated === true) continue;
      const completed = completionFromTool(session, tool);
      if (completed) addJob(completed, time(tool.completedAt) ?? time(tool.updatedAt) ?? time(tool.createdAt));
      const name = toolName(tool.name); if (!PROJECT_TOOLS.has(name)) continue;
      const result = toolOutput(tool.output); if (!result) continue;
      if (name === 'panoon_project_list') {
        for (const project of Array.isArray(result.projects) ? result.projects.slice(0, 100) : []) if (typeof project.id === 'string') addProject(project.workspaceDir, 'history', project.id);
      } else if (typeof result.project?.id === 'string') addProject(result.workspaceDir, 'history', result.project.id);
    }
    if (tools > 2000) break;
  }
  return { projects, outputs, jobs, origins, reasons };
}

async function ordinary(directory) { const stat = await fs.lstat(directory); return stat.isDirectory() && !stat.isSymbolicLink(); }
async function json(file, maximum = 2 * 1024 * 1024) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximum) throw new Error('metadata_invalid');
  const handle = await fs.open(file, 'r');
  try { const data = Buffer.alloc(stat.size + 1); const { bytesRead } = await handle.read(data, 0, data.length, 0); if (bytesRead !== stat.size) throw new Error('metadata_changed'); return { value: JSON.parse(data.subarray(0, bytesRead).toString('utf8')), updatedAt: stat.mtimeMs }; }
  finally { await handle.close(); }
}

async function insideProject(project, relative) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)) return null;
  const resolved = path.resolve(project, relative); if (!within(project, resolved) || resolved === project) return null;
  // Inspect each logical segment, without following a manifest's junctions.
  let current = project;
  for (const segment of path.relative(project, resolved).split(path.sep)) { current = path.join(current, segment); if (!await ordinary(current)) return null; }
  return resolved;
}

export async function imageHeader(file, extension) {
  const handle = await fs.open(file, 'r');
  try {
    const data = Buffer.alloc(12); const { bytesRead } = await handle.read(data, 0, 12, 0);
    if (['.jpg', '.jpeg'].includes(extension)) return bytesRead >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255;
    if (extension === '.png') return bytesRead >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    return extension === '.webp' && bytesRead === 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP';
  } finally { await handle.close(); }
}

export async function readDownloadOverview(sessions, options = {}) {
  const now = options.now ?? Date.now();
  const limits = { durationMs: 2500, files: 50000, entries: 60000, outputs: 100, directories: 1000, projects: 100, ...options.limits };
  let deadline = performance.now() + limits.durationMs;
  const workspaceDirs = (Array.isArray(options.workspaceDirs) ? options.workspaceDirs : options.workspaceDir ? [options.workspaceDir] : []).filter(value => localPath(value)).slice(0, 2);
  // A reader may supply one bounded source snapshot for its cold-read retry.
  // Clone it because checkpoint reconciliation and project metadata enrich the
  // local maps during each scan; neither scan may mutate the other's inputs.
  const known = options.sources ? structuredClone(options.sources) : collectDownloadSources(sessions, workspaceDirs);
  const { reasons, outputs, jobs } = known;
  const env = options.environment || {};
  const projects = new Map(), outputIdentities = new Set(), recent = [], inventories = [];
  let unavailable = 0, checkedOutputs = 0, visitedOutputs = 0, completeOutputs = 0, images = 0, bytes = 0, checkpointJobs = 0;
  const geographyDurationMs = Number.isFinite(options.geographyDurationMs) ? Math.max(0, Math.min(2500, options.geographyDurationMs)) : 1000;
  const expired = () => { if (performance.now() < deadline) return false; reasons.add('time_limit'); return true; };
  const unavailablePath = error => { unavailable++; reasons.add(error?.code === 'ENOENT' ? 'source_missing' : error?.code === 'EACCES' || error?.code === 'EPERM' ? 'source_unreadable' : 'source_invalid'); };

  // Read only the explicit runtime state locations. Port-scoped paths come
  // from previously verified local endpoints, never arbitrary URL/port scans.
  const origin = localOrigin(env.PANOON_SERVICE_URL); if (origin) known.origins.add(origin);
  const statePaths = new Map();
  const addState = (value, endpoint = origin) => { const file = localPath(value); if (file && endpoint) statePaths.set(key(file), { file, endpoint }); };
  addState(env.PANOON_DISTRIBUTED_STATE_FILE);
  if (localPath(env.PANOON_AREA_JOB_STATE_FILE)) addState(path.join(path.dirname(env.PANOON_AREA_JOB_STATE_FILE), 'distributed-jobs.json'));
  const runtime = localPath(env.PANOON_RUNTIME_STATE_DIR);
  if (runtime) for (const endpoint of known.origins) addState(path.join(runtime, 'mcp', new URL(endpoint).port, 'area-jobs', 'distributed-jobs.json'), endpoint);
  for (const { file: statePath, endpoint } of [...statePaths.values()].slice(0, 20)) {
    if (expired()) break;
    try {
      const { value, updatedAt } = await json(statePath, 8 * 1024 * 1024);
      if (value.version !== 1 || !Array.isArray(value.jobs)) throw new Error('checkpoint_invalid');
      for (const job of value.jobs.slice(0, 1000)) {
        const output = localPath(job?.options?.outputDir); if (!output || !STATES.has(job.state) || typeof job.jobId !== 'string') continue;
        // Match both output location and ID, so reused IDs in another local
        // controller cannot supersede the original job's record.
        const previous = [...jobs.values()].find(record => record.serviceUrl === endpoint && record.jobId === job.jobId && key(record.outputDir) === key(output));
        if (!previous) continue;
        const checkpointAt = time(job.updatedAtMillis) ?? updatedAt;
        if (checkpointAt >= (previous.updatedAt || 0)) Object.assign(previous, { state: job.state, updatedAt: checkpointAt, source: 'checkpoint' });
      }
    } catch (error) { if (error.code !== 'ENOENT') reasons.add('checkpoint_unreadable'); }
  }

  const readOutputTasks = async output => {
    const addTask = (record, updatedAt) => {
      if (!record || !STATES.has(record.state)) return;
      const jobId = record.jobId || record.taskId;
      if (typeof jobId !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(jobId)) return;
      if (record.config?.outputDir && key(localPath(record.config.outputDir) || '') !== key(output.path)) return;
      if (record.outputDir && key(localPath(record.outputDir) || '') !== key(output.path)) return;
      const matching = [...jobs.values()].find(job => job.jobId === jobId && key(job.outputDir) === key(output.path));
      const id = matching?.id || `local:${key(output.path)}/${jobId}`;
      const at = time(record.updatedAtMillis) ?? time(record.finishedAtMillis) ?? updatedAt;
      if (!matching || (at || 0) >= (matching.updatedAt || 0)) jobs.set(id, { ...matching, id, jobId, state: record.state, outputDir: output.path, updatedAt: at, source: 'checkpoint' });
    };
    for (const filename of ['download_run_summary.json', 'distributed_download_results.json']) {
      try { const record = await json(path.join(output.path, filename)); if (filename === 'download_run_summary.json' && record.value.type !== 'image-download') continue; addTask(record.value, record.updatedAt); }
      catch (error) { if (error.code !== 'ENOENT') reasons.add('checkpoint_unreadable'); }
    }
    try {
      const tasks = path.join(output.path, '.panoon', 'tasks');
      if (!await ordinary(path.dirname(tasks)) || !await ordinary(tasks)) throw new Error('checkpoint_link');
      const directory = await fs.opendir(tasks); let inspected = 0;
      for await (const entry of directory) {
        if (expired() || ++inspected > 100) { reasons.add('checkpoint_limit'); break; }
        if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.checkpoint.json')) continue;
        try { const record = await json(path.join(tasks, entry.name)); if (record.value.taskType === 'image-download' && Array.isArray(record.value.completed) && Array.isArray(record.value.skippedExisting)) addTask(record.value, record.updatedAt); }
        catch (error) { reasons.add('checkpoint_unreadable'); }
      }
    } catch (error) { if (error.code !== 'ENOENT') reasons.add('checkpoint_unreadable'); }
  };

  for (const candidate of known.projects.values()) {
    if (!options.verifyFiles && expired()) break;
    if (projects.size >= limits.projects) { reasons.add('project_limit'); break; }
    try {
      if (!await ordinary(candidate.path)) throw new Error('project_link');
      const readProject = async (directory, expectedId = null) => {
        const { value: manifest } = await json(path.join(directory, 'session.json'));
        if (![2, 3, 4].includes(manifest.version) || typeof manifest.id !== 'string' || !Array.isArray(manifest.batches) || !Array.isArray(manifest.downloads) || expectedId && manifest.id !== expectedId) throw new Error('project_invalid');
        const identity = key(await fs.realpath(directory));
        if (projects.has(identity)) return;
        projects.set(identity, { path: directory, id: manifest.id, source: candidate.source });
        for (const download of manifest.downloads.slice(0, limits.outputs)) {
          if (!options.verifyFiles && expired()) break;
          try {
            const output = await insideProject(directory, download.outputDir || download.imageDir);
            if (!output) { reasons.add('output_path_invalid'); continue; }
            const id = key(output); const previous = outputs.get(id);
            if (!previous && outputs.size >= limits.outputs) { reasons.add('output_limit'); break; }
            const metadataSources = previous?.metadataSources || [], metadataIssues = previous?.metadataIssues || [];
            const revisions = download.inputKind === 'raw' ? manifest.rawRevisions : manifest.revisions;
            const revision = Array.isArray(revisions) && revisions.find(entry => entry.id === download.revision && (!entry.provider || !download.provider || entry.provider === download.provider));
            if (revision?.directory && metadataSources.length < 4) {
              try {
                const metadataDirectory = await insideProject(directory, revision.directory);
                if (metadataDirectory) metadataSources.push({ directory: metadataDirectory, provider: download.provider || revision.provider, revisionId: revision.id });
                else metadataIssues.push('metadata_path_invalid');
              } catch (error) { metadataIssues.push(error.code === 'ENOENT' ? 'metadata_missing' : 'metadata_unreadable'); }
            }
            outputs.set(id, { path: output, name: cleanName(download.name) || previous?.name || path.basename(output), source: candidate.source, metadataSources, metadataIssues, providers: [...new Set([...(previous?.providers || []), download.provider].filter(Boolean))] });
          } catch (error) { unavailablePath(error); }
        }
        if (manifest.downloads.length > limits.outputs) reasons.add('output_limit');
      };
      try { await readProject(candidate.path, candidate.expectedId); }
      catch (error) {
        if (error.code !== 'ENOENT' || !candidate.enumerate) throw error;
        // A workspace parent is inspected one level only, with streaming and
        // a hard bound. Ordinary project folders are never recursively found.
        const directory = await fs.opendir(candidate.path); let children = 0;
        for await (const entry of directory) {
          if (++children > limits.projects || !options.verifyFiles && expired()) { reasons.add('project_limit'); break; }
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          try { await readProject(path.join(candidate.path, entry.name)); } catch (childError) { if (childError.code !== 'ENOENT') reasons.add('project_unreadable'); }
        }
      }
    } catch (error) { unavailablePath(error); }
  }

  for (const output of outputs.values()) {
    if (!options.verifyFiles && expired()) break;
    if (checkedOutputs >= limits.outputs) { reasons.add('output_limit'); break; }
    visitedOutputs++;
    try {
      if (!await ordinary(output.path)) throw new Error('output_link');
      const identity = key(await fs.realpath(output.path)); if (outputIdentities.has(identity)) continue; outputIdentities.add(identity);
      checkedOutputs++;
      let indexed = await readDownloadIndex(output.path);
      if (indexed && options.verifyFiles) {
        const started = performance.now();
        await verifyDownloadIndex(output.path, env);
        indexed = await readDownloadIndex(output.path);
        deadline += performance.now() - started;
      }
      if (indexed) {
        for (const job of indexed.jobs) {
          const matching = [...jobs.values()].find(record => record.jobId === job.job_id && key(record.outputDir) === key(output.path));
          const id = matching?.id || `local:${key(output.path)}/${job.job_id}`;
          jobs.set(id, { ...matching, id, jobId: job.job_id, state: job.state, outputDir: output.path,
            updatedAt: job.updated_at_millis, source: 'checkpoint' });
        }
      } else await readOutputTasks(output);
      const inventory = indexed?.coverage === 'complete'
        ? { ...indexed, complete: true, partialReasons: [], indexed: true }
        : await readPersistentInventory(output, { deadline, limits, imageHeader, verifyFiles: options.verifyFiles,
          geographyDurationMs, geographyLimits: options.geographyLimits });
      const local = { id: identity, outputDir: output.path, name: output.name || path.basename(output.path),
        images: inventory.images, bytes: inventory.bytes, updatedAt: inventory.updatedAt, state: 'unknown' };
      inventories.push({ ...inventory, output });
      for (const reason of inventory.partialReasons) reasons.add(reason);
      const matching = [...jobs.values()].filter(job => key(job.outputDir) === key(output.path)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      if (matching[0]) local.state = matching[0].state;
      if (inventory.complete) completeOutputs++;
      recent.push(local);
    } catch (error) {
      if (options.verifyFiles || /^download_(?:index|inventory)_/.test(error.message) || error.code?.startsWith('ERR_SQLITE') || error instanceof SyntaxError) throw error;
      unavailablePath(error);
    }
  }
  if (outputs.size > visitedOutputs) reasons.add('outputs_unchecked');
  checkpointJobs = [...jobs.values()].filter(job => job.source === 'checkpoint').length;
  const tasks = { total: jobs.size, running: 0, queued: 0, paused: 0, completed: 0, failed: 0, cancelled: 0, unknown: 0, source: checkpointJobs ? checkpointJobs >= jobs.size ? 'checkpoint' : 'mixed' : 'recorded', updatedAt: null };
  for (const job of jobs.values()) {
    const state = ['cancelling', 'pausing'].includes(job.state) ? 'running' : job.state === 'completed_with_errors' || job.state === 'interrupted' ? 'failed' : job.state;
    tasks[Object.hasOwn(tasks, state) ? state : 'unknown']++;
    if (job.updatedAt !== null) tasks.updatedAt = Math.max(tasks.updatedAt || 0, job.updatedAt);
  }
  const distinct = inventories.filter(inventory => !inventories.some(other => other !== inventory
    && key(other.output.path) !== key(inventory.output.path) && within(other.output.path, inventory.output.path)));
  const legacy = distinct.filter(inventory => !inventory.indexed);
  const native = distinct.filter(inventory => inventory.indexed);
  let legacyGeography;
  if (legacy.length > 1) {
    const signature = JSON.stringify(legacy.map(inventory => [inventory.filename, inventory.revision, inventory.geographyKey]));
    let aggregate = inventoryAggregates.get(signature) || readInventoryAggregate(legacy[0].filename, signature);
    if (!aggregate) {
      const identities = new Map(); let duplicated = false;
      for (const inventory of legacy) for (const file of readInventoryIdentities(inventory.filename)) {
        if (identities.has(file.identity)) duplicated = true;
        else identities.set(file.identity, file.bytes);
      }
      aggregate = { images: identities.size, bytes: [...identities.values()].reduce((sum, value) => sum + value, 0) };
      if (duplicated) aggregate.geography = await readImageGeography(legacy.map(inventory => ({ ...inventory.output, files: readInventoryFiles(inventory.filename) })), aggregate.images,
        { deadline: performance.now() + geographyDurationMs, limits: options.geographyLimits });
      saveInventoryAggregate(legacy[0].filename, signature, aggregate);
      inventoryAggregates.set(signature, aggregate);
      while (inventoryAggregates.size > 12) inventoryAggregates.delete(inventoryAggregates.keys().next().value);
    }
    images += aggregate.images; bytes += aggregate.bytes; legacyGeography = aggregate.geography;
  } else for (const inventory of legacy) { images += inventory.images; bytes += inventory.bytes; }
  for (const inventory of native) { images += inventory.images; bytes += inventory.bytes; }
  const measured = completeOutputs > 0 || images > 0 || outputs.size === 0 && projects.size > 0 && reasons.size === 0;
  const geographyReasons = new Set([...reasons, ...(!measured ? ['inventory_unknown'] : [])]);
  const savedGeography = legacyGeography ? [legacyGeography] : legacy.map(inventory => inventory.geography);
  for (const geography of savedGeography) for (const reason of geography.partialReasons) if (reason !== 'unlocated_images') geographyReasons.add(reason);
  const geographySummaries = [...native, ...savedGeography.map(geography => ({ resolutionDegrees: geography.resolutionDegrees, cells: geography.cells.map(cell => ({ images: cell.images,
    sum_latitude: cell.latitude * cell.images, sum_longitude: cell.longitude * cell.images,
    min_latitude: cell.bounds[1], max_latitude: cell.bounds[3], min_longitude: cell.bounds[0], max_longitude: cell.bounds[2] })) }))];
  const geography = options.geographyReader
    ? await options.geographyReader([], images, { deadline: performance.now() + geographyDurationMs, partialReasons: [...geographyReasons], limits: options.geographyLimits })
    : aggregateIndexedGeography(geographySummaries, images, { partialReasons: [...geographyReasons] });
  return { generatedAt: now, scope: 'known_local_outputs', complete: reasons.size === 0, partialReasons: [...reasons].sort(),
    totals: { images: measured ? images : null, bytes: measured ? bytes : null, projects: projects.size, datasets: checkedOutputs }, tasks, geography,
    recent: recent.filter(output => output.images > 0).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 3),
    verification: { checkedAt: inventories.length && inventories.every(inventory => inventory.checkedAt) ? Math.min(...inventories.map(inventory => inventory.checkedAt)) : null,
      pending: inventories.some(inventory => !inventory.complete) || outputs.size > visitedOutputs },
    sources: { workspacePaths: [...known.projects.values()].filter(project => project.source === 'workspace').map(project => project.path), historyPaths: [...known.projects.values()].filter(project => project.source === 'history').map(project => project.path).concat([...outputs.values()].filter(output => output.source === 'history').map(output => output.path)), checkedOutputs, unavailable } };
}

function overviewReasons(value) { return [...new Set([...(value.partialReasons || []), ...(value.geography?.partialReasons || [])])]; }
function resourcePartial(value) {
  const reasons = overviewReasons(value);
  return reasons.some(reason => RESOURCE_REASONS.has(reason))
    && reasons.every(reason => RESOURCE_REASONS.has(reason) || DERIVED_RESOURCE_REASONS.has(reason));
}
function stableSnapshot(value) {
  // Unlocated images are a valid scan result, not proof that scanning was
  // interrupted. Missing sources, corrupt metadata and conflicts are current
  // evidence and must never resurrect an older total or map.
  return value?.complete === true && overviewReasons(value).every(reason => reason === 'unlocated_images');
}
function strongerPartial(first, second) {
  if (!resourcePartial(first) || !resourcePartial(second)) return second;
  const images = value => value.totals?.images ?? -1;
  const located = value => value.geography?.locatedImages ?? -1;
  // Keep one internally consistent measured lower bound when the retry itself
  // hits a worse resource limit. Never combine counts/cells from two scans;
  // complete scans and genuine missing/conflicting evidence always win.
  return images(first) >= images(second) && located(first) >= located(second)
    && (images(first) > images(second) || located(first) > located(second)) ? first : second;
}

export function createDownloadOverviewReader(environment = {}, { read = readDownloadOverview, now = Date.now } = {}) {
  const cache = new Map();
  const trim = () => {
    for (const [signature, record] of cache) {
      if (cache.size <= 4) break;
      if (!record.pending) cache.delete(signature);
    }
  };
  return async function readOverview(sessions, request = {}) {
    const workspaceDirs = Array.isArray(request.workspaceDirs) ? request.workspaceDirs.slice(0, 2) : request.workspaceDir ? [request.workspaceDir] : [];
    const signature = JSON.stringify([workspaceDirs, sessions.map(session => [session.id, session.updatedAt, session.tools?.length, session.completionReports?.length])]);
    const existing = cache.get(signature);
    if (existing?.pending) return request.verifyFiles
      ? existing.pending.then(() => readOverview(sessions, request)) : existing.pending;
    if (!request.refresh && !request.verifyFiles && existing?.value && now() - existing.checkedAt < 30000) return existing.value;
    // Keep the previous committed value during refresh and on rejection.
    // In-flight requests for the same scope/revision share this exact record.
    const record = existing || {}; cache.set(signature, record);
    record.pending = (async () => {
      const options = { workspaceDirs, environment, now: now(), sources: collectDownloadSources(sessions, workspaceDirs), verifyFiles: request.verifyFiles === true };
      let value = await read(sessions, options);
      if (overviewReasons(value).some(reason => reason === 'time_limit' || reason === 'geography_time_limit')) {
        // One cold-read retry, over the same explicit sources and hard limits.
        // Never expand roots, loosen row/byte/file caps or poll indefinitely.
        const first = value;
        value = strongerPartial(first, await read(sessions, { ...options, now: now(), verifyFiles: false }));
      }
      if (resourcePartial(value) && stableSnapshot(record.value)) {
        // Preserve an actually complete same-revision snapshot, including its
        // original measurement time. Expose why refresh could not replace it.
        value = { ...record.value, verification: value.verification, refreshPartialReasons: overviewReasons(value).sort() };
      }
      record.value = value; record.checkedAt = now();
      return value;
    })().finally(() => { delete record.pending; trim(); });
    trim();
    return record.pending;
  };
}
