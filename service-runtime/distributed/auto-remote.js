import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, mkdirSync } from "node:fs";
import { copyFile, lstat, mkdir, realpath, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

const pluginId = "panoone.autoremote";
const supportedImage = /\.(?:jpe?g|png|webp|avif|tiff?)$/i;
const sha256 = /^[a-f0-9]{64}$/;

function checkedName(value) {
  const parts = value.replaceAll("\\", "/").split("/");
  if (parts.some(part => !part || part === "." || part === ".." || /[\x00-\x1f:]/.test(part))) throw new Error("Invalid AutoRemote image path");
  return parts.join("/");
}

export function taskFolder(original, name) {
  const leaf = basename(original);
  const label = (name || (leaf.toLowerCase() === "images" ? basename(dirname(original)) : leaf)).normalize("NFC");
  const safe = label.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim().replace(/[. ]+$/g, "");
  return safe || "download";
}

async function fileDigest(path) {
  const hash = createHash("sha256");
  for await (const block of createReadStream(path)) hash.update(block);
  return hash.digest("hex");
}

async function containedFile(directory, path) {
  const actual = await realpath(path);
  const rel = relative(directory, actual);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || actual !== path) throw new Error("Unexpected AutoRemote cache path");
  const stat = await lstat(path);
  if (!stat.isFile()) throw new Error("Expected a cached image");
  return stat;
}

export function createAutoRemote({ directory, plugins, interval = 2000, log = console.error }) {
  const owner = randomUUID();
  let db, running, stopped = false;
  function database() {
    if (db) return db;
    mkdirSync(directory, { recursive: true });
    db = new DatabaseSync(join(directory, "autoremote.sqlite"), { timeout: 5000 });
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY, cache TEXT NOT NULL, host TEXT NOT NULL, root TEXT NOT NULL,
        name TEXT NOT NULL, sha TEXT NOT NULL, bytes INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
        next INTEGER NOT NULL DEFAULT 0, error TEXT, UNIQUE(cache,name,sha));
      CREATE INDEX IF NOT EXISTS ready ON files(state,next,id);
      CREATE TABLE IF NOT EXISTS worker (id INTEGER PRIMARY KEY, owner TEXT, expires INTEGER);`);
    if (!db.prepare("PRAGMA table_info(files)").all().some(column => column.name === "local_name")) {
      db.exec("ALTER TABLE files ADD COLUMN local_name TEXT");
    }
    return db;
  }
  function config() {
    const manager = plugins?.manager;
    const status = manager?.status(pluginId);
    if (!status?.bundled || !["resolved", "active", "stopped", "restarting", "suspended"].includes(status.state)) return null;
    const settings = manager.settings(pluginId)?.config;
    return settings?.enabled === true ? settings : null;
  }
  async function bind(original, name) {
    await plugins?.ready;
    const settings = config();
    if (!settings) return null;
    const { host, remoteRoot, cacheRoot } = settings;
    if (!host || !/^[a-z0-9][a-z0-9_.@-]*$/i.test(host) || !remoteRoot?.startsWith("/") || remoteRoot.split("/").includes("..") || !cacheRoot || !isAbsolute(cacheRoot)) {
      throw new Error("AutoRemote 需要 SSH 主机、远端绝对目录和本地缓存绝对目录。");
    }
    const folder = taskFolder(original, name);
    const cache = join(cacheRoot, ".panoone-autoremote", randomUUID());
    await mkdir(cache, { recursive: true });
    return { cache: await realpath(cache), root: posix.join(remoteRoot, folder), host };
  }
  function enqueue(binding, file) {
    if (!binding || !supportedImage.test(file.relativePath)) return;
    const name = checkedName(file.relativePath);
    if (!sha256.test(file.sha256) || !Number.isSafeInteger(file.byteCount) || file.byteCount <= 0) throw new Error("Invalid AutoRemote image receipt");
    const localName = file.cacheName ? checkedName(file.cacheName) : name;
    database().prepare(`INSERT INTO files(cache,host,root,name,sha,bytes,local_name) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(cache,name,sha) DO UPDATE SET state='pending',next=0,error=NULL,local_name=excluded.local_name WHERE state='done'`)
      .run(binding.cache, binding.host, binding.root, name, file.sha256, file.byteCount, localName);
  }
  function verified(binding, file) {
    if (!binding) return false;
    return !!database().prepare("SELECT 1 FROM files WHERE cache=? AND name=? AND sha=? AND state IN ('verified','done')")
      .get(binding.cache, checkedName(file.relativePath), file.sha256);
  }
  function delay(row, error) {
    database().prepare("UPDATE files SET next=?,error=? WHERE id=?").run(Date.now() + 30000, String(error?.message || error).slice(-1000), row.id);
  }
  async function clean(row) {
    const path = resolve(row.cache, row.local_name ?? row.name);
    // Claim the exact directory entry before hashing. A new download at the original path survives cleanup.
    const hold = join(row.cache, ".autoremote-clean-" + row.id);
    try {
      await containedFile(row.cache, hold);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const exists = await containedFile(row.cache, path).catch(err => { if (err.code !== "ENOENT") throw err; });
      if (exists) await rename(path, hold);
    }
    const staged = await containedFile(row.cache, hold).catch(err => { if (err.code !== "ENOENT") throw err; });
    if (staged) {
      if (staged.size !== row.bytes || await fileDigest(hold) !== row.sha) {
        // Restore a replacement without overwriting a concurrent writer. Keep the claimed bytes on conflict.
        try {
          await copyFile(hold, path, constants.COPYFILE_EXCL);
        } catch (error) {
          if (error.code === "EEXIST") throw new Error("Changed cache preserved at " + hold);
          throw error;
        }
      }
      await unlink(hold);
    }
    database().prepare("UPDATE files SET state='done',error=NULL,next=0 WHERE id=?").run(row.id);
  }
  async function drain(conn) {
    const now = Date.now();
    const cleanup = conn.prepare("SELECT * FROM files WHERE state='verified' AND next<=? ORDER BY id LIMIT 128").all(now);
    for (const row of cleanup) {
      try { await clean(row); } catch (error) { delay(row, error); }
    }
    const first = conn.prepare("SELECT cache FROM files WHERE state='pending' AND next<=? ORDER BY id LIMIT 1").get(now);
    if (!first) return;
    const batch = conn.prepare("SELECT * FROM files WHERE cache=? AND state='pending' AND next<=? ORDER BY id LIMIT 64").all(first.cache, now);
    const files = [];
    for (const row of batch) {
      try {
        const path = resolve(row.cache, row.local_name ?? row.name);
        const stat = await containedFile(row.cache, path);
        if (stat.size !== row.bytes) throw new Error("Cached image size changed: " + row.name);
        files.push({ id: row.id, name: row.name, path, bytes: row.bytes, sha: row.sha });
      } catch (error) { delay(row, error); }
    }
    if (!files.length) return;
    try {
      const { receipts } = await plugins.manager.call(pluginId, "storage.transfer", {
        host: batch[0].host, root: batch[0].root, files, userHome: homedir(), agentSocket: process.env.SSH_AUTH_SOCK,
      }, { timeoutMs: 300000 });
      const received = new Map(receipts.map(item => [item.id, item]));
      for (const row of files) {
        const reply = received.get(row.id);
        if (reply?.sha === row.sha) conn.prepare("UPDATE files SET state='verified',next=0,error=NULL WHERE id=?").run(row.id);
        else delay(row, reply?.error || "Missing SHA-256 receipt");
      }
    } catch (error) { for (const row of files) delay(row, error); }
  }
  function tick() {
    if (stopped || running) return running;
    if (!config()) return;
    running = (async () => {
      const conn = database();
      const lease = conn.prepare(`INSERT INTO worker VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,
        expires=excluded.expires WHERE worker.expires<=? OR worker.owner=excluded.owner`);
      const renew = () => lease.run(owner, Date.now() + 60000, Date.now()).changes;
      if (!renew()) return;
      const heartbeat = setInterval(renew, 15000);
      heartbeat.unref();
      try { await drain(conn); }
      finally {
        clearInterval(heartbeat);
        conn.prepare("DELETE FROM worker WHERE id=1 AND owner=?").run(owner);
      }
    })().catch(error => log("AutoRemote: " + error.message)).finally(() => { running = null; });
    return running;
  }
  function status() {
    const conn = database();
    const counts = Object.fromEntries(conn.prepare("SELECT state,COUNT(*) AS n FROM files GROUP BY state").all().map(row => [row.state,row.n]));
    const last = conn.prepare("SELECT name,error FROM files WHERE error IS NOT NULL ORDER BY next DESC LIMIT 1").get();
    const settings = config();
    const destination = settings ? { host: settings.host, remoteRoot: settings.remoteRoot, cacheRoot: settings.cacheRoot } : null;
    return { destination, pending: (counts.pending || 0) + (counts.verified || 0), completed: counts.done || 0, error: last ? last.name + " · " + last.error : null };
  }
  const timer = setInterval(tick, interval);
  timer.unref();
  return { bind, enqueue, verified, status, tick, async close() {
    stopped = true;
    clearInterval(timer);
    await running;
    db?.close();
    db = null;
  } };
}
