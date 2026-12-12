import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readDownloadOverview, createDownloadOverviewReader, imageHeader } from '../../service-runtime/agent/download-overview.mjs';
import { readPersistentInventory } from '../../service-runtime/agent/download-inventory.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const directory = path.join(root, '.integration', 'download-inventory-real', randomUUID());
const output = path.join(directory, 'images');
await fs.mkdir(output, { recursive: true });
const sourceDirectory = path.join(root, '.integration', 'acceptance', 'mapillary', '2048-0x0-q95');
const identifiers = ['1003182790398760', '1000016098780998'];
const records = [];
let expectedBytes = 0;
for (const id of identifiers) {
  const filename = `${id}.jpg`;
  const source = path.join(sourceDirectory, filename);
  expectedBytes += (await fs.stat(source)).size;
  await fs.copyFile(source, path.join(output, filename));
  const metadata = JSON.parse(await fs.readFile(`${source}.metadata.json`, 'utf8'));
  records.push({ ...metadata, provider: 'mapillary', source_id: id, filename, status: 'success' });
}
await fs.link(path.join(output, `${identifiers[0]}.jpg`), path.join(output, 'same-image.jpg'));
await fs.writeFile(path.join(output, 'distributed_download_results.json'), JSON.stringify({ outputDir: output, records }));
await fs.writeFile(path.join(directory, 'session.json'), JSON.stringify({ version: 3, id: randomUUID(), batches: [], downloads: [{ outputDir: 'images', provider: 'mapillary' }] }));

const first = await readDownloadOverview([], { workspaceDirs: [directory], limits: { files: 1, durationMs: 10000 } });
assert.equal(first.verification.pending, true);
assert.equal(first.totals.images, 1);
const resumed = await readDownloadOverview([], { workspaceDirs: [directory], limits: { durationMs: 10000 } });
assert.equal(resumed.totals.images, 2);
assert.equal(resumed.totals.bytes, expectedBytes);
assert.equal(resumed.verification.pending, false);
assert(resumed.verification.checkedAt > 0);
assert.equal(resumed.geography.locatedImages, 2);
const warm = await readPersistentInventory({ path: output, providers: ['mapillary'] }, {
  deadline: performance.now() + 10000, limits: { files: 50000, entries: 60000, directories: 1000 },
  imageHeader, geographyDurationMs: 1000,
});
assert.equal(warm.inspectedFiles, 0);
assert.equal(warm.discoveredEntries, 0);
assert.equal(warm.images, 2);

let readerFileLimit = 100;
const reader = createDownloadOverviewReader({}, { read: (sessions, options) => readDownloadOverview(sessions,
  { ...options, limits: { files: readerFileLimit, durationMs: 10000 } }) });
await reader([], { workspaceDirs: [directory] });
readerFileLimit = 1;
const verifying = await reader([], { workspaceDirs: [directory], verifyFiles: true });
assert.equal(verifying.verification.pending, true);
assert.equal(verifying.totals.images, 2);
readerFileLimit = 100;
assert.equal((await reader([], { workspaceDirs: [directory], refresh: true })).verification.pending, false);

const boundedOutput = path.join(directory, 'bounded');
await fs.mkdir(boundedOutput);
for (let index = 0; index < 7; index++) await fs.copyFile(path.join(sourceDirectory, `${identifiers[index % 2]}.jpg`), path.join(boundedOutput, `${index}.jpg`));
const readBounded = target => readPersistentInventory({ path: target }, {
  deadline: performance.now() + 10000, limits: { files: 2, entries: 2, directories: 2 }, imageHeader, geographyDurationMs: 1000,
});
let bounded, calls = 0;
const previousProcess = JSON.parse((await promisify(execFile)(process.execPath,
  [path.join(root, 'scripts', 'tests', 'read_download_inventory_real.mjs'), boundedOutput, '2', '2'], { windowsHide: true })).stdout);
assert.equal(previousProcess.complete, false);
assert(previousProcess.inspectedFiles > 0);
let inspectedAfterRestart = 0;
do {
  bounded = await readBounded(boundedOutput); calls++;
  inspectedAfterRestart += bounded.inspectedFiles;
  assert(bounded.discoveredEntries <= 2);
  assert(bounded.inspectedFiles <= 2);
} while (!bounded.complete && calls < 20);
assert.equal(bounded.complete, true);
assert.equal(bounded.images, 7);
assert.equal(inspectedAfterRestart + previousProcess.inspectedFiles, 7);
const priorBytes = bounded.bytes;
const replacedSource = path.join(sourceDirectory, `${identifiers[1]}.jpg`);
await fs.copyFile(replacedSource, path.join(boundedOutput, 'replacement.part'));
await fs.rename(path.join(boundedOutput, 'replacement.part'), path.join(boundedOutput, '0.jpg'));
do { bounded = await readBounded(boundedOutput); } while (!bounded.complete);
assert.equal(bounded.bytes, priorBytes - (await fs.stat(path.join(sourceDirectory, `${identifiers[0]}.jpg`))).size + (await fs.stat(replacedSource)).size);
const deepOutput = path.join(directory, 'depth');
let deepDirectory = deepOutput;
for (let index = 0; index < 7; index++) deepDirectory = path.join(deepDirectory, `level-${index}`);
await fs.mkdir(deepDirectory, { recursive: true });
await fs.copyFile(replacedSource, path.join(deepDirectory, 'image.jpg'));
let deep;
for (let index = 0; index < 8; index++) deep = await readBounded(deepOutput);
assert.equal(deep.complete, false);
assert(deep.partialReasons.includes('depth_limit'));
assert((await readBounded(deepOutput)).partialReasons.includes('depth_limit'));

const nested = path.join(output, 'nested');
await fs.mkdir(nested);
await fs.copyFile(path.join(sourceDirectory, `${identifiers[0]}.jpg`), path.join(nested, 'added.jpg'));
assert.equal((await readDownloadOverview([], { workspaceDirs: [directory], limits: { durationMs: 10000 } })).totals.images, 3);
await fs.unlink(path.join(nested, 'added.jpg'));
assert.equal((await readDownloadOverview([], { workspaceDirs: [directory], limits: { durationMs: 10000 } })).totals.images, 2);
const aliasOutput = path.join(directory, 'aliases');
await fs.mkdir(aliasOutput);
await fs.link(path.join(output, `${identifiers[0]}.jpg`), path.join(aliasOutput, 'shared.jpg'));
const manifest = JSON.parse(await fs.readFile(path.join(directory, 'session.json'), 'utf8'));
manifest.downloads.push({ outputDir: 'aliases', provider: 'mapillary' });
await fs.writeFile(path.join(directory, 'session.json'), JSON.stringify(manifest));
const overlapping = await readDownloadOverview([], { workspaceDirs: [directory], limits: { durationMs: 10000 } });
assert.equal(overlapping.totals.images, 2);
assert.equal(overlapping.totals.bytes, expectedBytes);
assert.equal(overlapping.geography.locatedImages, 2);
const queuedVerification = await readDownloadOverview([], { workspaceDirs: [directory], verifyFiles: true, limits: { durationMs: 0 } });
assert.equal(queuedVerification.sources.checkedOutputs, 2);
assert.equal(queuedVerification.verification.pending, true);

async function finishVerification() {
  let value = await readDownloadOverview([], { workspaceDirs: [directory], verifyFiles: true, limits: { durationMs: 10000 } });
  for (let attempt = 0; value.verification.pending && attempt < 20; attempt++) {
    value = await readDownloadOverview([], { workspaceDirs: [directory], limits: { durationMs: 10000 } });
  }
  assert.equal(value.verification.pending, false, JSON.stringify(value.partialReasons));
  return value;
}

await fs.unlink(path.join(output, `${identifiers[1]}.jpg`));
const deleted = await finishVerification();
assert.equal(deleted.totals.images, 1);
assert.equal(deleted.complete, true);
await fs.writeFile(path.join(output, `${identifiers[0]}.jpg`), 'corrupted image');
const invalid = await finishVerification();
assert.equal(invalid.totals.images, 0);
assert.equal(invalid.totals.bytes, 0);
await fs.writeFile(path.join(output, '.panoon', 'inventory.sqlite'), 'corrupted database');
await assert.rejects(readDownloadOverview([], { workspaceDirs: [directory] }), /database|SQLite/i);
const report = { directory, images: 2, bytes: expectedBytes, resumedPendingChecks: true, warmImageReads: warm.inspectedFiles,
  warmDirectoryEntries: warm.discoveredEntries, nestedChangesDetected: true, crossOutputDeduplicated: true, deletionVerified: true,
  corruptionVerified: true, boundedDirectoryEntries: true, atomicReplacementDetected: true, depthLimitPersisted: true,
  verificationProgressPreserved: true, allOutputsQueuedForVerification: true, processRestartReusesFileChecks: true };
await fs.writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report));
