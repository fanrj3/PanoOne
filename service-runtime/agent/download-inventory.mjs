import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readImageGeography } from './download-geography.mjs';

const skippedDirectories = new Set(['.panoon', '.panoon-worker-cache', 'depth', 'depth_maps', 'depth-maps', 'thumbnails', 'previews']);
const pendingReads = new Map();
const directoryReaders = new Map();
const filenameKey = value => process.platform === 'win32' ? value.toLowerCase() : value;
const signature = status => [String(status.dev), String(status.ino), String(status.size), String(status.mtimeNs), String(status.ctimeNs)];

async function fileStatus(filename) {
  try { return await fs.lstat(filename, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function metadataSignature(output) {
  const filenames = [path.join(output.path, 'download_manifest.csv'), path.join(output.path, 'distributed_download_results.json')];
  for (const source of output.metadataSources || []) {
    for (const name of ['points.csv', 'images.json', 'images.jsonl']) filenames.push(path.join(source.directory, name));
  }
  const values = [];
  for (const filename of filenames) {
    const status = await fileStatus(filename);
    values.push([filename, status ? signature(status) : null]);
  }
  return JSON.stringify([output.providers || [], output.metadataIssues || [], output.metadataSources || [], values]);
}

function initialize(database) {
  database.exec(`BEGIN IMMEDIATE;
    CREATE TABLE inventory_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE directories(filename TEXT PRIMARY KEY, depth INTEGER NOT NULL, discovered INTEGER NOT NULL, signature TEXT, limited INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE files(filename TEXT PRIMARY KEY, checked INTEGER NOT NULL, seen INTEGER NOT NULL,
      identity TEXT, bytes INTEGER, modified INTEGER);
    CREATE INDEX files_pending ON files(checked, seen);
    CREATE INDEX files_identity ON files(identity);
    INSERT INTO directories VALUES ('', 0, 0, NULL, 0);
    INSERT INTO inventory_meta VALUES ('complete', 'false');
    PRAGMA user_version = 3;
    COMMIT;`);
}

async function readInventory(output, options) {
  const directory = path.join(output.path, '.panoon');
  const directoryStatus = await fileStatus(directory);
  if (directoryStatus && (!directoryStatus.isDirectory() || directoryStatus.isSymbolicLink())) throw new Error('download_inventory_path_invalid');
  if (!directoryStatus) await fs.mkdir(directory);
  const filename = path.join(directory, 'inventory.sqlite');
  const previous = await fileStatus(filename);
  if (previous && (!previous.isFile() || previous.isSymbolicLink())) throw new Error('download_inventory_path_invalid');
  const database = new DatabaseSync(filename, { timeout: 1000 });
  try {
    if (!previous) initialize(database);
    let version = database.prepare('PRAGMA user_version').get().user_version;
    if (version === 1) database.exec(`BEGIN IMMEDIATE; ALTER TABLE directories ADD COLUMN signature TEXT;
      UPDATE directories SET discovered=0; UPDATE inventory_meta SET value='false' WHERE key='complete'; PRAGMA user_version=2; COMMIT;`);
    version = database.prepare('PRAGMA user_version').get().user_version;
    if (version === 2) database.exec(`BEGIN IMMEDIATE; ALTER TABLE directories ADD COLUMN limited INTEGER NOT NULL DEFAULT 0;
      UPDATE directories SET discovered=0; UPDATE files SET checked=0,seen=0;
      UPDATE inventory_meta SET value='false' WHERE key='complete'; PRAGMA user_version=3; COMMIT;`);
    else if (version !== 3) throw new Error('download_inventory_version_unsupported');
    const get = key => {
      const row = database.prepare('SELECT value FROM inventory_meta WHERE key = ?').get(key);
      return row ? JSON.parse(row.value) : null;
    };
    const set = (key, value) => database.prepare('INSERT INTO inventory_meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
    let complete = get('complete') === true;
    const changedDirectories = [];
    if (complete && !options.verifyFiles) {
      for (const row of database.prepare('SELECT filename, signature FROM directories').all()) {
        const status = await fileStatus(path.join(output.path, row.filename));
        const current = status?.isDirectory() && !status.isSymbolicLink() ? JSON.stringify(signature(status)) : null;
        if (current !== row.signature) changedDirectories.push(row.filename);
      }
    }
    if (options.verifyFiles || complete && changedDirectories.length) {
      database.exec('BEGIN IMMEDIATE');
      try {
        if (options.verifyFiles) database.exec('UPDATE directories SET discovered=0,limited=0; UPDATE files SET seen=0, checked=0;');
        else for (const relative of changedDirectories) {
          const prefix = relative ? relative + '/' : '';
          database.prepare('UPDATE directories SET discovered=0,limited=0 WHERE filename=?').run(relative);
          database.prepare("UPDATE files SET seen=0,checked=0 WHERE substr(filename,1,?)=? AND instr(substr(filename,?),'/')=0").run(prefix.length, prefix, prefix.length + 1);
        }
        set('complete', false); database.exec('COMMIT'); complete = false;
      } finally { if (database.isTransaction) database.exec('ROLLBACK'); }
    }
    const reasons = new Set();
    let inspectedFiles = 0, inspectedDirectories = 0, discoveredEntries = 0;
    if (!complete) {
      const addDirectory = database.prepare('INSERT INTO directories VALUES (?, ?, 0, NULL, 0) ON CONFLICT(filename) DO NOTHING');
      const addFile = database.prepare('INSERT INTO files VALUES (?, 0, 1, NULL, NULL, NULL) ON CONFLICT(filename) DO UPDATE SET seen=1');
      while (performance.now() < options.deadline && inspectedDirectories < options.limits.directories && discoveredEntries < options.limits.entries) {
        const current = database.prepare('SELECT filename, depth, signature, discovered FROM directories WHERE discovered<>1 ORDER BY depth, filename LIMIT 1').get();
        if (!current) break;
        const absolute = path.join(output.path, current.filename);
        const status = await fileStatus(absolute);
        if (!status || !status.isDirectory() || status.isSymbolicLink()) {
          const readerKey = filenameKey(absolute), reader = directoryReaders.get(readerKey);
          if (reader) { await reader.handle.close(); directoryReaders.delete(readerKey); }
          const prefix = current.filename ? current.filename + '/' : '';
          database.exec('BEGIN IMMEDIATE');
          try {
            database.prepare('UPDATE directories SET discovered=1, signature=NULL,limited=0 WHERE filename=?').run(current.filename);
            database.prepare('UPDATE files SET seen=0 WHERE substr(filename,1,?)=?').run(prefix.length, prefix);
            database.exec('COMMIT');
          } finally { if (database.isTransaction) database.exec('ROLLBACK'); }
          continue;
        }
        const readerKey = filenameKey(absolute);
        const currentSignature = JSON.stringify(signature(status));
        let reader = directoryReaders.get(readerKey);
        if (reader && (reader.signature !== currentSignature || current.discovered === 0)) {
          await reader.handle.close(); directoryReaders.delete(readerKey); reader = null;
        }
        if (!reader) {
          if (directoryReaders.size >= 64) {
            const [oldKey, oldReader] = directoryReaders.entries().next().value;
            await oldReader.handle.close(); directoryReaders.delete(oldKey);
          }
          reader = { handle: await fs.opendir(absolute, { bufferSize: 64 }), signature: currentSignature };
          directoryReaders.set(readerKey, reader);
          database.exec('BEGIN IMMEDIATE');
          try {
            if (current.signature !== currentSignature) {
              const prefix = current.filename ? current.filename + '/' : '';
              database.prepare("UPDATE files SET seen=0,checked=0 WHERE substr(filename,1,?)=? AND instr(substr(filename,?),'/')=0").run(prefix.length, prefix, prefix.length + 1);
            }
            database.prepare('UPDATE directories SET discovered=2, signature=?,limited=0 WHERE filename=?').run(currentSignature, current.filename);
            database.exec('COMMIT');
          } finally { if (database.isTransaction) database.exec('ROLLBACK'); }
        }
        const entries = [];
        let ended = false;
        while (entries.length < 64 && discoveredEntries + entries.length < options.limits.entries && performance.now() < options.deadline) {
          const entry = await reader.handle.read();
          if (!entry) { ended = true; break; }
          entries.push(entry);
        }
        database.exec('BEGIN IMMEDIATE');
        try {
          for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;
            const relative = path.posix.join(current.filename, entry.name);
            if (entry.isDirectory()) {
              if (skippedDirectories.has(entry.name.toLowerCase())) continue;
              if (current.depth >= 6) { database.prepare('UPDATE directories SET limited=1 WHERE filename=?').run(current.filename); continue; }
              addDirectory.run(relative, current.depth + 1);
            } else if (entry.isFile() && /\.(?:jpe?g|png|webp)$/i.test(entry.name)
                && !/(?:^|[_.-])(?:depth|preview|thumbnail)(?:[_.-]|$)/i.test(entry.name)) {
              addFile.run(relative);
            }
          }
          if (ended) database.prepare('UPDATE directories SET discovered=1 WHERE filename=?').run(current.filename);
          database.exec('COMMIT');
        } finally { if (database.isTransaction) database.exec('ROLLBACK'); }
        if (ended) {
          await reader.handle.close(); directoryReaders.delete(readerKey); inspectedDirectories++;
        }
        discoveredEntries += entries.length;
        if (!entries.length && !ended) break;
      }
      const record = database.prepare('UPDATE files SET checked=?, identity=?, bytes=?, modified=? WHERE filename=?');
      while (performance.now() < options.deadline && inspectedFiles < options.limits.files) {
        const pending = database.prepare('SELECT filename FROM files WHERE checked=0 AND seen=1 LIMIT ?').all(Math.min(64, options.limits.files - inspectedFiles));
        if (!pending.length) break;
        const checked = [];
        for (const file of pending) {
          if (performance.now() >= options.deadline) break;
          const absolute = path.join(output.path, file.filename);
          const status = await fileStatus(absolute);
          if (status?.isFile() && !status.isSymbolicLink() && status.size > 0n
              && await options.imageHeader(absolute, path.extname(file.filename).toLowerCase())) {
            const bytes = Number(status.size), modified = Number(status.mtimeMs);
            if (!Number.isSafeInteger(bytes)) throw new Error('download_inventory_size_invalid');
            const identity = status.ino !== 0n ? `${status.dev}:${status.ino}` : filenameKey(await fs.realpath(absolute));
            checked.push([1, identity, bytes, modified, file.filename]);
          } else checked.push([2, null, null, null, file.filename]);
          inspectedFiles++;
        }
        database.exec('BEGIN IMMEDIATE');
        try { for (const row of checked) record.run(...row); database.exec('COMMIT'); }
        finally { if (database.isTransaction) database.exec('ROLLBACK'); }
        if (!checked.length) break;
      }
      complete = !database.prepare('SELECT 1 FROM directories WHERE discovered<>1 LIMIT 1').get()
        && !database.prepare('SELECT 1 FROM files WHERE checked=0 AND seen=1 LIMIT 1').get();
      const finishedSignature = complete ? signature(await fs.lstat(output.path, { bigint: true })) : null;
      database.exec('BEGIN IMMEDIATE');
      try {
        if (complete) {
          database.exec('DELETE FROM files WHERE seen=0');
          set('complete', true); set('checkedAt', Date.now()); set('rootSignature', finishedSignature);
        } else reasons.add(performance.now() >= options.deadline ? 'time_limit' : 'file_limit');
        if (database.prepare('SELECT 1 FROM directories WHERE limited=1 LIMIT 1').get()) reasons.add('depth_limit');
        set('inventoryReasons', [...reasons]);
        const summary = database.prepare(`SELECT COUNT(*) AS images, COALESCE(SUM(bytes),0) AS bytes, MAX(modified) AS updatedAt
          FROM (SELECT identity, MAX(bytes) AS bytes, MAX(modified) AS modified FROM files WHERE checked=1 AND seen=1 GROUP BY identity)`).get();
        set('summary', summary); set('revision', (get('revision') || 0) + 1); database.exec('COMMIT');
      } finally { if (database.isTransaction) database.exec('ROLLBACK'); }
    }
    const summary = get('summary') || { images: 0, bytes: 0, updatedAt: null };
    const revision = get('revision') || 0;
    const metadata = await metadataSignature(output);
    const geographyKey = JSON.stringify([revision, metadata]);
    let geography = get('geography');
    if (!geography || get('geographyKey') !== geographyKey || geography.partialReasons.some(reason => reason === 'geography_time_limit')) {
      const files = database.prepare('SELECT filename, identity FROM files WHERE checked=1 AND seen=1').all();
      geography = await readImageGeography([{ ...output, files }], summary.images, {
        deadline: performance.now() + options.geographyDurationMs, limits: options.geographyLimits,
      });
      database.exec('BEGIN IMMEDIATE');
      try {
        set('geography', geography); set('geographyKey', geographyKey);
        set('geographyRevision', (get('geographyRevision') || 0) + 1); database.exec('COMMIT');
      } finally { if (database.isTransaction) database.exec('ROLLBACK'); }
    }
    const partialReasons = get('inventoryReasons') || [];
    return { ...summary, complete: complete && !partialReasons.length, partialReasons, geography,
      geographyKey: JSON.stringify([geographyKey, get('geographyRevision')]),
      revision, filename, checkedAt: get('checkedAt'), inspectedFiles, discoveredEntries };
  } finally { database.close(); }
}

export function readPersistentInventory(output, options) {
  const key = filenameKey(path.resolve(output.path));
  const previous = pendingReads.get(key);
  if (previous) return options.verifyFiles ? previous.then(() => readPersistentInventory(output, options)) : previous;
  const pending = readInventory(output, options).finally(() => pendingReads.delete(key));
  pendingReads.set(key, pending);
  return pending;
}

export function readInventoryIdentities(filename) {
  const database = new DatabaseSync(filename, { readOnly: true, timeout: 1000 });
  try {
    return database.prepare('SELECT identity, MAX(bytes) AS bytes FROM files WHERE checked=1 AND seen=1 GROUP BY identity').all();
  } finally { database.close(); }
}

export function readInventoryFiles(filename) {
  const database = new DatabaseSync(filename, { readOnly: true, timeout: 1000 });
  try { return database.prepare('SELECT filename, identity FROM files WHERE checked=1 AND seen=1').all(); }
  finally { database.close(); }
}

function aggregateKey(signature) { return 'aggregate:' + createHash('sha256').update(signature).digest('hex'); }

export function readInventoryAggregate(filename, signature) {
  const database = new DatabaseSync(filename, { readOnly: true, timeout: 1000 });
  try {
    const row = database.prepare('SELECT value FROM inventory_meta WHERE key=?').get(aggregateKey(signature));
    return row ? JSON.parse(row.value) : null;
  } finally { database.close(); }
}

export function saveInventoryAggregate(filename, signature, value) {
  const database = new DatabaseSync(filename, { timeout: 1000 });
  try {
    database.exec('BEGIN IMMEDIATE');
    database.prepare('INSERT OR REPLACE INTO inventory_meta VALUES (?,?)').run(aggregateKey(signature), JSON.stringify(value));
    database.exec("DELETE FROM inventory_meta WHERE key LIKE 'aggregate:%' AND rowid NOT IN (SELECT rowid FROM inventory_meta WHERE key LIKE 'aggregate:%' ORDER BY rowid DESC LIMIT 12); COMMIT;");
  } finally { database.close(); }
}
