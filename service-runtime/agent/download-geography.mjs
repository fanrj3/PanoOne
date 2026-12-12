// Geography is joined only onto image files already verified by the inventory.
// Requested sample points, Agent text and coordinates embedded in names do not
// create images or coordinates. This module never performs geocoding/network I/O.
import fs from 'node:fs/promises';
import path from 'node:path';

const actualSources = new Set(['image']);
const providers = new Set(['google', 'mapillary']);
const identityConflict = Symbol('image_identity_conflict');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const filenameKey = value => process.platform === 'win32' ? value.toLowerCase() : value;
const coordinateEqual = (a, b) => Math.abs(a.latitude - b.latitude) < 1e-7 && Math.abs(a.longitude - b.longitude) < 1e-7;

function number(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) return null;
  const parsed = Number(value); return Number.isFinite(parsed) ? parsed : null;
}

export function imageCoordinates(row) {
  if (!object(row) || row.error === true) return null;
  const source = row.location_source ?? row.locationSource;
  if (source !== undefined && source !== '' && !actualSources.has(source)) return null;
  if (['sample', 'probe', 'search', 'default'].includes(row.kind) || row.isSample === true) return null;
  const geometry = row.computed_geometry || row.geometry;
  const longitude = number(row.longitude ?? row.lon ?? row.lng ?? row.location?.lng ?? (geometry?.type === 'Point' ? geometry.coordinates?.[0] : undefined));
  const latitude = number(row.latitude ?? row.lat ?? row.location?.lat ?? (geometry?.type === 'Point' ? geometry.coordinates?.[1] : undefined));
  if (longitude === null || latitude === null || longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90) return null;
  return { longitude: longitude === 180 ? -180 : longitude, latitude };
}

function imageIdentity(row, fallbackProvider) {
  const provider = row?.provider || fallbackProvider;
  if (!providers.has(provider)) return null;
  const ids = [row?.source_id, row?.panoid, row?.panoId, row?.id].filter(value => value !== undefined && value !== null && value !== '');
  if (!ids.length || ids.some(id => !(typeof id === 'string' || Number.isSafeInteger(id)) || !/^[A-Za-z0-9_-]{1,160}$/.test(String(id)))) return null;
  if (new Set(ids.map(String)).size > 1) return identityConflict;
  return `${provider}:${ids[0]}`;
}

function relativeFilename(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value) || path.isAbsolute(value) || /^[a-z]:/i.test(value)) return null;
  const normalized = value.replaceAll('\\', '/');
  return normalized.split('/').some(part => part === '..' || part === '.' || !part) ? null : filenameKey(normalized);
}

// The existing downloader's standard names can identify an image ID, but their
// latitude/longitude text is deliberately never treated as coordinate metadata.
function standardFilenameIdentity(filename, provider) {
  const basename = path.posix.basename(filename.replaceAll('\\', '/'));
  if (provider === 'google') {
    const match = /^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?_\d{4}-\d{1,2}_([A-Za-z0-9_-]+)_d-?\d+(?:\.\d+)?_z\d+\.jpe?g$/i.exec(basename);
    if (match) return `google:${match[1]}`;
  }
  if (provider === 'mapillary') { const match = /^(\d+)\.(?:jpe?g|png|webp)$/i.exec(basename); if (match) return `mapillary:${match[1]}`; }
  return null;
}

function csvRows(text, maximum) {
  const rows = []; let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = ''; if (row.some(value => value !== '')) rows.push(row); row = [];
      if (rows.length > maximum + 1) throw new Error('metadata_row_limit');
    } else field += char;
  }
  if (quoted) throw new Error('metadata_invalid');
  if (field || row.length) { row.push(field); rows.push(row); }
  if (rows.length > maximum + 1) throw new Error('metadata_row_limit');
  const headers = (rows.shift() || []).map(value => value.replace(/^\uFEFF/, '').trim());
  return rows.map(values => Object.fromEntries(headers.map((header, i) => [header, values[i] ?? ''])));
}

function longitudeArc(longitudes) {
  const values = longitudes.map(value => (value + 360) % 360).sort((a, b) => a - b);
  let gap = -1, start = values[0];
  for (let index = 0; index < values.length; index++) {
    const next = index + 1 < values.length ? values[index + 1] : values[0] + 360;
    if (next - values[index] > gap) { gap = next - values[index]; start = next % 360; }
  }
  const normalize = value => ((value + 180) % 360 + 360) % 360 - 180;
  const unwrapped = values.map(value => value < start ? value + 360 : value);
  return { west: normalize(start), east: normalize(start + 360 - gap), mean: normalize(unwrapped.reduce((sum, value) => sum + value, 0) / values.length) };
}

export function aggregateImageGeography(locations, totalImages, options = {}) {
  let resolutionDegrees = 0.25, cells;
  const points = [...locations.values()].filter(Boolean);
  const maximumCells = Math.min(256, Math.max(1, options.maximumCells || 256));
  do {
    cells = new Map();
    for (const point of points) {
      const column = Math.floor((point.longitude + 180) / resolutionDegrees), row = Math.min(Math.ceil(180 / resolutionDegrees) - 1, Math.floor((point.latitude + 90) / resolutionDegrees));
      const id = `${resolutionDegrees}:${column}:${row}`;
      const cell = cells.get(id) || { id, longitudes: [], latitude: 0, images: 0, south: Infinity, north: -Infinity };
      cell.longitudes.push(point.longitude); cell.latitude += point.latitude; cell.images++;
      cell.south = Math.min(cell.south, point.latitude); cell.north = Math.max(cell.north, point.latitude);
      cells.set(id, cell);
    }
    if (cells.size > maximumCells) resolutionDegrees *= 2;
  } while (cells.size > maximumCells && resolutionDegrees <= 512);
  let bounds = null;
  if (points.length) {
    const arc = longitudeArc(points.map(point => point.longitude));
    bounds = [arc.west, points.reduce((south, point) => Math.min(south, point.latitude), Infinity), arc.east, points.reduce((north, point) => Math.max(north, point.latitude), -Infinity)];
  }
  const reasons = new Set(options.partialReasons || []);
  if (points.length < totalImages) reasons.add('unlocated_images');
  return { source: 'verified_image_metadata', locatedImages: points.length, unlocatedImages: Math.max(0, totalImages - points.length), complete: reasons.size === 0, partialReasons: [...reasons].sort(), bounds, resolutionDegrees,
    cells: [...cells.values()].map(cell => { const arc = longitudeArc(cell.longitudes); return { id: cell.id, longitude: arc.mean, latitude: cell.latitude / cell.images, images: cell.images, bounds: [arc.west, cell.south, arc.east, cell.north] }; }).sort((a, b) => b.images - a.images || a.id.localeCompare(b.id)) };
}

export async function readImageGeography(outputs, totalImages, options = {}) {
  const limits = { bytes: 16 * 1024 * 1024, fileBytes: 2 * 1024 * 1024, rows: 50000, sources: 100, ...options.limits };
  const deadline = options.deadline ?? performance.now() + 750;
  const reasons = new Set(options.partialReasons || []), locations = new Map(), metadataCache = new Map();
  let consumedBytes = 0, consumedRows = 0, sourceCount = 0;
  const expired = () => { if (performance.now() < deadline) return false; reasons.add('geography_time_limit'); return true; };
  const read = async file => {
    if (expired()) throw new Error('geography_time_limit');
    const info = await fs.lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('metadata_path_invalid');
    if (info.size > limits.fileBytes || consumedBytes + info.size > limits.bytes) throw new Error('metadata_byte_limit');
    consumedBytes += info.size;
    const handle = await fs.open(file, 'r');
    try { const data = Buffer.alloc(info.size + 1); const { bytesRead } = await handle.read(data, 0, data.length, 0); if (bytesRead !== info.size) throw new Error('metadata_changed'); return data.subarray(0, bytesRead).toString('utf8'); }
    finally { await handle.close(); }
  };
  const parsedRows = (text, filename) => {
    const remaining = limits.rows - consumedRows; let rows;
    if (filename.endsWith('.csv')) rows = csvRows(text, remaining);
    else if (filename.endsWith('.jsonl')) { const lines = text.split(/\r?\n/).filter(line => line.trim()); if (lines.length > remaining) throw new Error('metadata_row_limit'); rows = lines.map(line => JSON.parse(line)); }
    else { const value = JSON.parse(text); rows = Array.isArray(value) ? value : Array.isArray(value.records) ? value.records : []; }
    if (rows.length > remaining) throw new Error('metadata_row_limit'); consumedRows += rows.length; return rows;
  };
  const recordIssue = error => { if (error.code !== 'ENOENT') reasons.add(/^metadata_|^geography_/.test(error.message) ? error.message : 'metadata_unreadable'); };
  const merge = (map, id, value) => {
    if (!value) return;
    if (!map.has(id)) map.set(id, value);
    else if (map.get(id) && !coordinateEqual(map.get(id), value)) { map.set(id, null); reasons.add('coordinate_conflict'); }
  };
  const metadata = async source => {
    const cacheKey = `${source.provider || ''}:${filenameKey(source.directory)}`; if (metadataCache.has(cacheKey)) return metadataCache.get(cacheKey);
    const index = new Map(); metadataCache.set(cacheKey, index);
    if (++sourceCount > limits.sources) { reasons.add('metadata_source_limit'); return index; }
    try { const info = await fs.lstat(source.directory); if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('metadata_path_invalid'); }
    catch (error) { recordIssue(error); return index; }
    for (const filename of ['points.csv', 'images.json', 'images.jsonl']) {
      if (expired()) break;
      try {
        const rows = parsedRows(await read(path.join(source.directory, filename)), filename);
        for (const row of rows) {
          if (row?.provider && source.provider && row.provider !== source.provider) continue;
          const id = imageIdentity(row, source.provider);
          const coordinates = (row.location_source ?? row.locationSource) === 'image' ? imageCoordinates(row) : null;
          if (id === identityConflict) {
            reasons.add('image_identity_conflict');
            for (const alias of [row.source_id, row.panoid, row.panoId, row.id].filter(Boolean)) index.set(`${row.provider || source.provider}:${alias}`, null);
          } else if (id && coordinates) merge(index, id, coordinates);
        }
        // Native revision exports agree across these formats. Read one exact
        // image metadata export instead of scanning original/sample files.
        if (rows.length) break;
      } catch (error) { recordIssue(error); }
    }
    return index;
  };

  for (const output of outputs) {
    if (!output.files?.length) continue;
    for (const issue of output.metadataIssues || []) reasons.add(issue);
    if (expired()) break;
    const byFilename = new Map(output.files.map(file => [relativeFilename(file.filename), file]));
    byFilename.delete(null);
    const references = new Map(), direct = new Map();
    const expectedProviders = new Set([...(output.providers || []), ...(output.metadataSources || []).map(source => source.provider)].filter(provider => providers.has(provider)));
    for (const filename of ['download_manifest.csv', 'distributed_download_results.json']) {
      try {
        const text = await read(path.join(output.path, filename));
        if (filename.endsWith('.json')) { const result = JSON.parse(text); if (result.outputDir && filenameKey(path.resolve(result.outputDir)) !== filenameKey(path.resolve(output.path))) throw new Error('metadata_path_invalid'); }
        const rows = parsedRows(text, filename);
        for (const row of rows) {
          const file = relativeFilename(row.filename); if (!file || !byFilename.has(file) || !['success', 'exists'].includes(row.status)) continue;
          if (expectedProviders.size && row.provider && !expectedProviders.has(row.provider)) { references.set(file, null); reasons.add('image_identity_conflict'); continue; }
          const id = imageIdentity(row); if (!id) continue;
          if (id === identityConflict) { references.set(file, null); reasons.add('image_identity_conflict'); continue; }
          if (!references.has(file)) references.set(file, id);
          else if (references.get(file) !== id) { references.set(file, null); reasons.add('image_identity_conflict'); }
          merge(direct, file, imageCoordinates(row));
        }
      } catch (error) { recordIssue(error); }
    }
    const indices = [];
    for (const source of (output.metadataSources || []).slice(0, 4)) indices.push({ source, index: await metadata(source) });
    for (const [filename, file] of byFilename) {
      if (expired()) break;
      if (references.has(filename) && references.get(filename) === null) { locations.set(file.identity, null); continue; }
      const candidates = new Map();
      if (direct.has(filename)) candidates.set('direct', direct.get(filename));
      for (const { source, index } of indices) {
        const id = references.get(filename) || standardFilenameIdentity(file.filename, source.provider);
        if (id && (!source.provider || id.startsWith(`${source.provider}:`)) && index.has(id)) candidates.set(`${source.provider}:${source.directory}`, index.get(id));
      }
      if ([...candidates.values()].some(value => value === null)) { locations.set(file.identity, null); reasons.add('coordinate_conflict'); continue; }
      for (const coordinate of candidates.values()) merge(locations, file.identity, coordinate);
    }
  }
  return aggregateImageGeography(locations, totalImages, { partialReasons: [...reasons], maximumCells: options.maximumCells });
}
