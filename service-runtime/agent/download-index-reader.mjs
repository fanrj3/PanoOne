import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const executeFile = promisify(execFile);

export async function verifyDownloadIndex(outputDirectory, environment) {
  const executable = environment.PANOON_WORKER_BINARY;
  if (typeof executable !== 'string' || !path.isAbsolute(executable)) throw new Error('download_index_verifier_unavailable');
  const { stdout } = await executeFile(executable, ['verify-download-index', '--output-dir', outputDirectory], {
    env: { ...process.env, ...environment }, shell: false, windowsHide: true, maxBuffer: 1024 * 1024,
  });
  const result = JSON.parse(stdout);
  for (const name of ['checked', 'valid', 'invalid']) count(result[name]);
  if (result.checked !== result.valid + result.invalid || !Array.isArray(result.errors)) throw new Error('download_index_verification_invalid');
  return result;
}

async function ordinaryFile(filename) {
  let status;
  try { status = await fs.lstat(filename); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!status.isFile() || status.isSymbolicLink()) throw new Error('download_index_path_invalid');
  return status;
}

function count(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('download_index_summary_invalid');
  return value;
}

export async function readDownloadIndex(outputDirectory) {
  const filename = path.join(outputDirectory, '.panoon', 'downloads.sqlite');
  if (!await ordinaryFile(filename)) return null;
  const parent = await fs.lstat(path.dirname(filename));
  if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('download_index_path_invalid');
  const database = new DatabaseSync(filename, { readOnly: true, timeout: 1000 });
  try {
    database.exec('BEGIN');
    if (database.prepare('PRAGMA user_version').get().user_version !== 1) throw new Error('download_index_version_unsupported');
    const metadata = Object.fromEntries(database.prepare('SELECT key, value FROM index_meta').all().map(row => [row.key, row.value]));
    if (metadata.schema_version !== '1' || !['managed', 'complete'].includes(metadata.coverage)) throw new Error('download_index_metadata_invalid');
    const summary = database.prepare('SELECT images, bytes, geolocated, revision, updated_at_millis FROM output_stats WHERE id = 1').get();
    if (!summary) throw new Error('download_index_summary_missing');
    for (const value of Object.values(summary)) count(value);
    if (summary.geolocated > summary.images) throw new Error('download_index_summary_invalid');
    let scale = 1;
    while (database.prepare('SELECT COUNT(*) AS count FROM (SELECT 1 FROM output_cells WHERE images > 0 GROUP BY CAST(lat_cell / ? AS INTEGER), CAST(lon_cell / ? AS INTEGER))').get(scale, scale).count > 256) scale *= 2;
    const cells = database.prepare(`SELECT CAST(lat_cell / ? AS INTEGER) * ? AS lat_cell, CAST(lon_cell / ? AS INTEGER) * ? AS lon_cell,
      SUM(images) AS images, SUM(sum_latitude) AS sum_latitude, SUM(sum_longitude) AS sum_longitude,
      MIN(min_latitude) AS min_latitude, MAX(max_latitude) AS max_latitude, MIN(min_longitude) AS min_longitude,
      MAX(max_longitude) AS max_longitude FROM output_cells WHERE images > 0 GROUP BY CAST(lat_cell / ? AS INTEGER), CAST(lon_cell / ? AS INTEGER)`).all(scale, scale, scale, scale, scale, scale);
    let located = 0;
    for (const cell of cells) {
      located += count(cell.images);
      if (!Number.isInteger(cell.lat_cell) || cell.lat_cell < 0 || cell.lat_cell > 719
          || !Number.isInteger(cell.lon_cell) || cell.lon_cell < 0 || cell.lon_cell > 1439
          || ![cell.sum_latitude, cell.sum_longitude, cell.min_latitude, cell.max_latitude, cell.min_longitude, cell.max_longitude].every(Number.isFinite)) {
        throw new Error('download_index_geography_invalid');
      }
    }
    if (located !== summary.geolocated) throw new Error('download_index_geography_count_invalid');
    const jobs = database.prepare(`SELECT job_id, state, updated_at_millis FROM jobs ORDER BY updated_at_millis DESC LIMIT 1000`).all();
    database.exec('COMMIT');
    return { coverage: metadata.coverage, images: summary.images, bytes: summary.bytes,
      locatedImages: summary.geolocated, revision: summary.revision, updatedAt: summary.updated_at_millis,
      checkedAt: metadata.verified_at_millis ? count(Number(metadata.verified_at_millis)) : null,
      resolutionDegrees: scale * 0.25, cells, jobs };
  } finally { database.close(); }
}

function longitudeArc(values) {
  const sorted = values.map(value => (value + 360) % 360).sort((a, b) => a - b);
  let gap = -1, start = sorted[0];
  for (let index = 0; index < sorted.length; index++) {
    const next = index + 1 < sorted.length ? sorted[index + 1] : sorted[0] + 360;
    if (next - sorted[index] > gap) { gap = next - sorted[index]; start = next % 360; }
  }
  const normalize = value => ((value + 180) % 360 + 360) % 360 - 180;
  return { start, west: normalize(start), east: normalize(start + 360 - gap), normalize };
}

export function aggregateIndexedGeography(summaries, totalImages, options = {}) {
  const sourceCells = summaries.flatMap(summary => summary.cells);
  const locatedImages = sourceCells.reduce((sum, cell) => sum + cell.images, 0);
  const maximumCells = Math.min(256, Math.max(1, options.maximumCells || 256));
  let resolutionDegrees = Math.max(0.25, ...summaries.map(summary => summary.resolutionDegrees || 0.25)), cells;
  do {
    cells = new Map();
    for (const source of sourceCells) {
      const latitude = source.sum_latitude / source.images, longitude = source.sum_longitude / source.images;
      const column = Math.floor((longitude + 180) / resolutionDegrees);
      const row = Math.min(Math.ceil(180 / resolutionDegrees) - 1, Math.floor((latitude + 90) / resolutionDegrees));
      const id = `${resolutionDegrees}:${column}:${row}`;
      const cell = cells.get(id) || { id, images: 0, sumLatitude: 0, sources: [], south: Infinity, north: -Infinity };
      cell.images += source.images; cell.sumLatitude += source.sum_latitude; cell.sources.push(source);
      cell.south = Math.min(cell.south, source.min_latitude); cell.north = Math.max(cell.north, source.max_latitude);
      cells.set(id, cell);
    }
    if (cells.size > maximumCells) resolutionDegrees *= 2;
  } while (cells.size > maximumCells && resolutionDegrees <= 512);
  const reasons = new Set(options.partialReasons || []);
  if (locatedImages < totalImages) reasons.add('unlocated_images');
  const longitudes = sourceCells.flatMap(cell => [cell.min_longitude, cell.max_longitude]);
  const arc = longitudes.length ? longitudeArc(longitudes) : null;
  return { source: 'verified_image_metadata', locatedImages, unlocatedImages: Math.max(0, totalImages - locatedImages),
    complete: reasons.size === 0, partialReasons: [...reasons].sort(), resolutionDegrees,
    bounds: arc ? [arc.west, sourceCells.reduce((minimum, cell) => Math.min(minimum, cell.min_latitude), Infinity), arc.east,
      sourceCells.reduce((maximum, cell) => Math.max(maximum, cell.max_latitude), -Infinity)] : null,
    cells: [...cells.values()].map(cell => {
      const bounds = longitudeArc(cell.sources.flatMap(source => [source.min_longitude, source.max_longitude]));
      let total = 0;
      for (const source of cell.sources) {
        const mean = (source.sum_longitude / source.images + 360) % 360;
        total += (mean < bounds.start ? mean + 360 : mean) * source.images;
      }
      return { id: cell.id, longitude: bounds.normalize(total / cell.images), latitude: cell.sumLatitude / cell.images,
        images: cell.images, bounds: [bounds.west, cell.south, bounds.east, cell.north] };
    }).sort((a, b) => b.images - a.images || a.id.localeCompare(b.id)) };
}
