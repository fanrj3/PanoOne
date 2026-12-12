import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readDownloadOverview } from '../../service-runtime/agent/download-overview.mjs';
import { readDownloadIndex, verifyDownloadIndex } from '../../service-runtime/agent/download-index-reader.mjs';

const [source, worker, python] = process.argv.slice(2);
assert(source && worker && python, '需要真实 Rust 测试输出、worker 和 Python 路径');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const directory = path.join(root, '.integration', 'native-index-reader-real', randomUUID());
const output = path.join(directory, 'output');
await fs.mkdir(directory, { recursive: true });
const execute = promisify(execFile);
const pythonOptions = { windowsHide: true, env: { ...process.env, PANOON_DIAGNOSTICS_DIR: path.join(directory, 'python-diagnostics') } };
await execute(python, [path.join(root, 'scripts', 'tests', 'copy_native_index_real.py'), source, output], pythonOptions);
const indexed = await readDownloadIndex(output);
assert.equal(indexed.coverage, 'complete');
assert.equal(indexed.images, 2);
assert(indexed.checkedAt > 0);
const database = new DatabaseSync(path.join(output, '.panoon', 'downloads.sqlite'), { readOnly: true });
const selected = database.prepare(`SELECT a.filename,a.bytes FROM assets a JOIN items i ON i.source_id=a.source_id
  JOIN jobs j ON j.job_id=i.job_id AND j.provider=a.provider AND j.spec_hash=a.spec_hash LIMIT 1`).get();
database.close();
assert(selected);
const child = path.posix.dirname(selected.filename.replaceAll('\\', '/'));
assert.notEqual(child, '.');
await fs.writeFile(path.join(directory, 'session.json'), JSON.stringify({ version: 3, id: randomUUID(), batches: [],
  downloads: [{ outputDir: 'output', provider: 'mapillary' }, { outputDir: `output/${child}`, provider: 'mapillary' }] }));
const overview = await readDownloadOverview([], { workspaceDirs: [directory], limits: { durationMs: 30000 } });
assert.equal(overview.totals.images, indexed.images);
assert.equal(overview.totals.bytes, indexed.bytes);
assert.equal(overview.geography.locatedImages, indexed.locatedImages);
await assert.rejects(fs.stat(path.join(output, '.panoon', 'inventory.sqlite')), { code: 'ENOENT' });
const beforePython = await execute(python, [path.join(root, 'scripts', 'tests', 'check_native_index_session_real.py'), output], pythonOptions);
await fs.unlink(path.join(output, selected.filename));
assert.equal((await readDownloadIndex(output)).images, 2);
const verification = await verifyDownloadIndex(output, { PANOON_WORKER_BINARY: worker,
  PANOON_DIAGNOSTICS_DIR: path.join(directory, 'diagnostics') });
assert.equal(verification.checked, 2);
assert.equal(verification.invalid, 1, JSON.stringify(verification));
const verified = await readDownloadIndex(output);
assert.equal(verified.images, 1);
assert.equal(verified.bytes, indexed.bytes - selected.bytes);
const afterPython = await execute(python, [path.join(root, 'scripts', 'tests', 'check_native_index_session_real.py'), output], pythonOptions);
const report = { directory, nativeSummaryRead: true, nativeParentLegacyChildDeduplicated: true,
  nativeInventoryNotCreated: true, invalidFileReconciled: true,
  before: JSON.parse(beforePython.stdout), after: JSON.parse(afterPython.stdout) };
await fs.writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report));
