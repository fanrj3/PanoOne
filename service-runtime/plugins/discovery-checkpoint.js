import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const pageLimit = 4 * 1024 * 1024;

export function openDiscoveryCheckpoint(kernelDir, identity, project, params) {
  const workspace = project.workspaceDir ? resolve(project.workspaceDir) : resolve(project.parentDir, project.name);
  const key = JSON.stringify([
    workspace, project.batchId || "", project.batchName || "", identity.namespace, identity.plugin, identity.sha256,
    params.region, params.settings ?? {},
  ], (_, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]])) : value);
  const directory = join(kernelDir, "discovery-checkpoints");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, createHash("sha256").update(key).digest("hex") + ".sqlite"));
  try {
    // 同一任务只允许一个进程更新采集进度。
    db.exec(`
      PRAGMA locking_mode=EXCLUSIVE;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS journal (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, data TEXT NOT NULL);
      COMMIT;
    `);
    const insert = db.prepare("INSERT INTO journal(data) VALUES (?)");
    const page = db.prepare("SELECT id, data FROM journal WHERE id > ? ORDER BY id LIMIT 257");
    const read = db.prepare("SELECT data FROM settings WHERE key = ?");
    const put = db.prepare("INSERT OR REPLACE INTO settings(key, data) VALUES (?, ?)");
    return {
      append({ entries }) {
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const entry of entries) insert.run(JSON.stringify(entry));
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      list({ after = "0" }) {
        const offset = Number(after);
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("无效的采集进度位置");
        const entries = [];
        let bytes = 0, last = offset;
        for (const row of page.iterate(offset)) {
          bytes += Buffer.byteLength(row.data);
          if (entries.length && (bytes > pageLimit || entries.length === 256)) return { entries, next: String(last) };
          entries.push(JSON.parse(row.data));
          last = row.id;
        }
        return { entries, next: null };
      },
      get({ key }) {
        const row = read.get(key);
        return { value: row ? JSON.parse(row.data) : null };
      },
      put({ key, value }) {
        put.run(key, JSON.stringify(value));
      },
      close(complete) {
        try {
          if (complete) db.exec("BEGIN IMMEDIATE; DELETE FROM journal; DELETE FROM settings; COMMIT; VACUUM");
        } finally {
          db.close();
        }
      },
    };
  } catch (error) {
    db.close();
    if (error.errcode === 5) throw Object.assign(new Error("相同范围的采集任务正在运行"), { status: 409, code: "discovery_active" });
    throw error;
  }
}
