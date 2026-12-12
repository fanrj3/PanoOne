import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { imageCoordinates, aggregateImageGeography, readImageGeography } from './download-geography.mjs';
import { readDownloadOverview } from './download-overview.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'panoone-geography-'));
  t.after(async () => { const absolute = path.resolve(root); assert.equal(path.dirname(absolute), path.resolve(os.tmpdir())); assert(path.basename(absolute).startsWith('panoone-geography-')); await fs.rm(absolute, { recursive: true, force: true }); });
  const write = async (file, value) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, typeof value === 'object' && !Buffer.isBuffer(value) ? JSON.stringify(value) : value); return file; };
  const output = path.join(root, 'images'), metadata = path.join(root, 'raw'); await fs.mkdir(output); await fs.mkdir(metadata);
  const files = [{ identity: 'one', filename: 'one.jpg' }, { identity: 'two', filename: 'two.jpg' }];
  const source = { path: output, files, metadataSources: [{ directory: metadata, provider: 'google' }] };
  const records = [{ provider: 'google', panoid: 'first', status: 'success', filename: 'one.jpg' }, { provider: 'google', panoid: 'second', status: 'exists', filename: 'two.jpg' }];
  return { root, write, output, metadata, files, source, records };
}

test('coordinate parsing accepts true zero and image geometry but rejects samples, blanks, coercion and out-of-range values', () => {
  assert.deepEqual(imageCoordinates({ latitude: '0', longitude: 0, location_source: 'image' }), { latitude: 0, longitude: 0 });
  assert.deepEqual(imageCoordinates({ computed_geometry: { type: 'Point', coordinates: [12, 35] }, location_source: 'image' }), { latitude: 35, longitude: 12 });
  for (const row of [{ latitude: '', longitude: 0 }, { latitude: true, longitude: 0 }, { latitude: 91, longitude: 0 }, { latitude: 0, longitude: -181 }, { latitude: '12 trailing', longitude: 0 }, { latitude: 2, longitude: 3, location_source: 'sample' }, { latitude: 2, longitude: 3, location_source: 'probe' }, { latitude: 2, longitude: 3, location_source: 'unknown' }, { latitude: 2, longitude: 3, isSample: true }]) assert.equal(imageCoordinates(row), null);
});

test('only verified filenames join output results and exact provider IDs to image metadata; extra sampled/failed rows do not become images', async t => {
  const f = await fixture(t); await f.write(path.join(f.output, 'distributed_download_results.json'), { outputDir: f.output, records: [...f.records, { provider: 'google', panoid: 'sample', filename: 'not-downloaded.jpg', status: 'success' }] });
  await f.write(path.join(f.metadata, 'points.csv'), '\uFEFFprovider,source_id,longitude,latitude,location_source\ngoogle,first,-73.98,40.75,image\ngoogle,second,-73.99,40.76,image\ngoogle,sample,2,3,image\n');
  const result = await readImageGeography([f.source], 2); assert.equal(result.locatedImages, 2); assert.equal(result.unlocatedImages, 0); assert.equal(result.complete, true); assert.equal(result.cells.reduce((sum, cell) => sum + cell.images, 0), 2); assert(Math.abs(result.bounds[0] + 73.99) < 1e-9); assert(Math.abs(result.bounds[2] + 73.98) < 1e-9); assert.equal(result.bounds[1], 40.75); assert.equal(result.bounds[3], 40.76);
  assert(!JSON.stringify(result).includes(f.root)); assert(!JSON.stringify(result).includes('first'));
});

test('wrong providers, duplicate conflicting coordinates and filename identity conflicts remain unlocated', async t => {
  const f = await fixture(t); await f.write(path.join(f.output, 'distributed_download_results.json'), { outputDir: f.output, records: f.records });
  await f.write(path.join(f.metadata, 'images.json'), [{ provider: 'mapillary', source_id: 'first', latitude: 1, longitude: 2, location_source: 'image' }, { provider: 'google', source_id: 'second', latitude: 3, longitude: 4, location_source: 'image' }, { provider: 'google', source_id: 'second', latitude: 5, longitude: 6, location_source: 'image' }]);
  const result = await readImageGeography([f.source], 2); assert.equal(result.locatedImages, 0); assert.equal(result.unlocatedImages, 2); assert(result.partialReasons.includes('coordinate_conflict'));
  await f.write(path.join(f.output, 'distributed_download_results.json'), { outputDir: f.output, records: [...f.records, { ...f.records[0], panoid: 'imposter' }] });
  const conflict = await readImageGeography([f.source], 2); assert(conflict.partialReasons.includes('image_identity_conflict')); assert.equal(conflict.locatedImages, 0);
  await f.write(path.join(f.output, 'distributed_download_results.json'), { outputDir: f.output, records: [{ ...f.records[0], source_id: 'conflicting-source' }] });
  await f.write(path.join(f.metadata, 'images.json'), [{ provider: 'google', source_id: 'first', latitude: 1, longitude: 2 }]);
  const aliases = await readImageGeography([f.source], 2); assert.equal(aliases.locatedImages, 0); assert(aliases.partialReasons.includes('image_identity_conflict'));
  await f.write(path.join(f.output, 'download_manifest.csv'), 'provider,panoid,status,filename,lat,lon\nmapillary,123,success,one.jpg,1,2\n');
  const directProvider = await readImageGeography([f.source], 2); assert.equal(directProvider.locatedImages, 0); assert(directProvider.partialReasons.includes('image_identity_conflict'));
});

test('native CSV supports quoted filenames and direct image coordinates, while linked or escaping rows cannot create a location', async t => {
  const f = await fixture(t); f.source.files = [{ identity: 'a', filename: 'one,quoted.jpg' }]; f.source.metadataSources = [];
  await f.write(path.join(f.output, 'download_manifest.csv'), 'provider,panoid,status,filename,lat,lon\ngoogle,pano,success,"one,quoted.jpg",0,0\ngoogle,escape,success,../one.jpg,50,50\n');
  const result = await readImageGeography([f.source], 1); assert.equal(result.locatedImages, 1); assert.deepEqual(result.bounds, [0, 0, 0, 0]); assert.equal(result.complete, true);
});

test('standard filenames supply only an ID; their coordinate text is ignored and sampled metadata is rejected', async t => {
  const f = await fixture(t); f.source.files = [{ identity: 'a', filename: '80.00,120.00_2026-01_real_id_d20_z3.jpg' }];
  await f.write(path.join(f.metadata, 'images.jsonl'), JSON.stringify({ provider: 'google', source_id: 'real_id', latitude: 10, longitude: 20, location_source: 'image' }) + '\n');
  const result = await readImageGeography([f.source], 1); assert.deepEqual(result.bounds, [20, 10, 20, 10]);
  await f.write(path.join(f.metadata, 'images.jsonl'), JSON.stringify({ provider: 'google', source_id: 'real_id', latitude: 10, longitude: 20, location_source: 'sample' }) + '\n');
  const sample = await readImageGeography([f.source], 1); assert.equal(sample.locatedImages, 0); assert.equal(sample.unlocatedImages, 1); assert.equal(sample.bounds, null);
  await f.write(path.join(f.metadata, 'images.jsonl'), JSON.stringify({ provider: 'google', source_id: 'real_id', latitude: 10, longitude: 20 }) + '\n');
  const unspecified = await readImageGeography([f.source], 1); assert.equal(unspecified.locatedImages, 0); assert.equal(unspecified.unlocatedImages, 1);
});

test('duplicate copies of one verified file identity contribute one location and conflicting copies do not silently win', async t => {
  const f = await fixture(t); f.source.files = [{ identity: 'same-file', filename: 'one.jpg' }, { identity: 'same-file', filename: 'two.jpg' }];
  await f.write(path.join(f.output, 'download_manifest.csv'), 'provider,panoid,status,filename,lat,lon\ngoogle,first,success,one.jpg,40,-70\ngoogle,first,exists,two.jpg,40,-70\n');
  const result = await readImageGeography([f.source, f.source], 1); assert.equal(result.locatedImages, 1); assert.equal(result.cells[0].images, 1);
  await f.write(path.join(f.output, 'download_manifest.csv'), 'provider,panoid,status,filename,lat,lon\ngoogle,first,success,one.jpg,40,-70\ngoogle,first,exists,two.jpg,41,-70\n');
  const conflicting = await readImageGeography([f.source], 1); assert.equal(conflicting.locatedImages, 0); assert(conflicting.partialReasons.includes('coordinate_conflict'));
});

test('byte/row/time budgets and metadata junctions leave explicit unlocated/partial geography without affecting image totals', async t => {
  const f = await fixture(t); await f.write(path.join(f.metadata, 'images.json'), [{ provider: 'google', source_id: 'first', latitude: 1, longitude: 2 }]);
  const limited = await readImageGeography([f.source], 2, { limits: { fileBytes: 1 } }); assert.equal(limited.locatedImages, 0); assert(limited.partialReasons.includes('metadata_byte_limit'));
  const timed = await readImageGeography([f.source], 2, { deadline: 0 }); assert.equal(timed.unlocatedImages, 2); assert(timed.partialReasons.includes('geography_time_limit'));
  const link = path.join(f.root, 'metadata-link'); await fs.symlink(f.metadata, link, process.platform === 'win32' ? 'junction' : 'dir');
  const linked = await readImageGeography([{ ...f.source, metadataSources: [{ directory: link, provider: 'google' }] }], 2); assert.equal(linked.locatedImages, 0); assert(linked.partialReasons.includes('metadata_path_invalid'));
  const rowLimited = await readImageGeography([f.source], 2, { limits: { rows: 0 } }); assert(rowLimited.partialReasons.includes('metadata_row_limit'));
});

test('adaptive world heatmap stays at most 256 cells, preserves totals and accepts polar/dateline coordinates', () => {
  const points = new Map(); let id = 0;
  for (let latitude = -85; latitude <= 85; latitude += 5) for (let longitude = -175; longitude <= 175; longitude += 5) points.set(String(id++), { latitude, longitude });
  points.set('north-pole', { latitude: 90, longitude: -180 });
  const result = aggregateImageGeography(points, points.size); assert(result.cells.length <= 256); assert(result.resolutionDegrees > .25); assert.equal(result.cells.reduce((sum, cell) => sum + cell.images, 0), points.size); assert.equal(result.locatedImages, points.size); assert.equal(result.complete, true);
  assert(result.cells.every(cell => Number.isFinite(cell.latitude) && cell.latitude >= -90 && cell.latitude <= 90 && cell.longitude >= -180 && cell.longitude <= 180));
});

test('dateline bounds use the minimal wrapped arc and a merged hotspot stays near the dateline', () => {
  const points = new Map([['west', { latitude: 10, longitude: 179 }], ['east', { latitude: 12, longitude: -179 }]]);
  const result = aggregateImageGeography(points, 2, { maximumCells: 1 });
  assert.equal(result.cells.length, 1); assert.deepEqual(result.bounds, [179, 10, -179, 12]); assert.deepEqual(result.cells[0].bounds, [179, 10, -179, 12]); assert.equal(result.cells[0].longitude, -180); assert.equal(result.cells[0].latitude, 11);
});

test('overview chooses download revision rather than active revision and retains image totals with partial geography', async t => {
  const f = await fixture(t); const project = path.join(f.root, 'project'), output = path.join(project, 'downloads/images'), metadata = path.join(project, 'raw/exact');
  await f.write(path.join(project, 'session.json'), { version: 3, id: 'project', batches: [], rawRevision: 'wrong', rawRevisions: [{ id: 'exact', directory: 'raw/exact', provider: 'google' }, { id: 'wrong', directory: 'raw/wrong', provider: 'google' }], downloads: [{ id: 'd', provider: 'google', inputKind: 'raw', revision: 'exact', outputDir: 'downloads/images' }] });
  const jpeg = Buffer.alloc(40); jpeg.set([255, 216, 255]); await f.write(path.join(output, 'one.jpg'), jpeg);
  await f.write(path.join(output, 'distributed_download_results.json'), { outputDir: output, records: [f.records[0]] });
  await f.write(path.join(metadata, 'points.csv'), 'provider,source_id,latitude,longitude,location_source\ngoogle,first,12,34,image\n');
  await f.write(path.join(project, 'raw/wrong/points.csv'), 'provider,source_id,latitude,longitude,location_source\ngoogle,first,60,60,image\n');
  const result = await readDownloadOverview([], { workspaceDirs: [project] }); assert.equal(result.totals.images, 1); assert.equal(result.totals.bytes, 40); assert.equal(result.geography.locatedImages, 1); assert.deepEqual(result.geography.bounds, [34, 12, 34, 12]);
  await fs.unlink(path.join(metadata, 'points.csv'));
  const missing = await readDownloadOverview([], { workspaceDirs: [project] }); assert.equal(missing.totals.images, 1); assert.equal(missing.complete, true); assert.equal(missing.geography.complete, false); assert.equal(missing.geography.unlocatedImages, 1);
});

test('overview retains hardlink filenames for geography so one counted image cannot silently accept conflicting aliases', async t => {
  const f = await fixture(t), project = path.join(f.root, 'hardlink-project'), output = path.join(project, 'images');
  await f.write(path.join(project, 'session.json'), { version: 3, id: 'project', batches: [], downloads: [{ outputDir: 'images' }] });
  const jpeg = Buffer.alloc(40); jpeg.set([255, 216, 255]); await f.write(path.join(output, 'one.jpg'), jpeg); await fs.link(path.join(output, 'one.jpg'), path.join(output, 'two.jpg'));
  await f.write(path.join(output, 'download_manifest.csv'), 'provider,panoid,status,filename,lat,lon\ngoogle,pano,success,one.jpg,12,34\ngoogle,pano,exists,two.jpg,13,35\n');
  const result = await readDownloadOverview([], { workspaceDirs: [project] }); assert.equal(result.totals.images, 1); assert.equal(result.totals.bytes, 40); assert.equal(result.geography.locatedImages, 0); assert.equal(result.geography.unlocatedImages, 1); assert(result.geography.partialReasons.includes('coordinate_conflict'));
});
