import json
import os
import sqlite3
import threading
import time

import ijson


class CollectionCheckpointStore:
    def __init__(self, path):
        self.connection = sqlite3.connect(path, check_same_thread=False)
        self.lock = threading.Lock()
        self.connection.execute("CREATE TABLE IF NOT EXISTS work (kind TEXT, key TEXT, status TEXT, after_cursor TEXT, last_error TEXT, updated_at INTEGER, PRIMARY KEY (kind, key))")
        self.connection.execute("CREATE TABLE IF NOT EXISTS collected_records (source_id TEXT PRIMARY KEY, payload TEXT NOT NULL)")
        self.connection.execute("CREATE TABLE IF NOT EXISTS imported_files (name TEXT PRIMARY KEY, signature TEXT NOT NULL)")
        self.connection.execute("CREATE TABLE IF NOT EXISTS checkpoint_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL)")
        self.connection.execute("INSERT OR IGNORE INTO checkpoint_state VALUES ('content_revision', 0)")
        tracking = self.connection.execute("SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN ('collected_records_insert', 'collected_records_update', 'collected_records_delete')").fetchone()[0] == 3
        saved_count = self.connection.execute("SELECT value FROM checkpoint_state WHERE key = 'record_count'").fetchone()
        if saved_count is None or not tracking:
            count = self.connection.execute("SELECT COUNT(*) FROM collected_records").fetchone()[0]
            self.connection.execute("INSERT INTO checkpoint_state VALUES ('record_count', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", (count,))
            self.connection.execute("UPDATE checkpoint_state SET value = value + 1 WHERE key = 'content_revision'")
        else:
            count = saved_count[0]
        self.connection.execute("""CREATE TRIGGER IF NOT EXISTS collected_records_insert AFTER INSERT ON collected_records BEGIN
            UPDATE checkpoint_state SET value = value + 1 WHERE key IN ('content_revision', 'record_count');
        END""")
        self.connection.execute("""CREATE TRIGGER IF NOT EXISTS collected_records_update AFTER UPDATE OF payload ON collected_records
            WHEN old.payload != new.payload BEGIN
            UPDATE checkpoint_state SET value = value + 1 WHERE key = 'content_revision';
        END""")
        self.connection.execute("""CREATE TRIGGER IF NOT EXISTS collected_records_delete AFTER DELETE ON collected_records BEGIN
            UPDATE checkpoint_state SET value = value + 1 WHERE key = 'content_revision';
            UPDATE checkpoint_state SET value = value - 1 WHERE key = 'record_count';
        END""")
        self.connection.commit()
        self.record_count = count

    def save_records(self, records):
        values = [(str(row["id"]), json.dumps(row, ensure_ascii=False, allow_nan=False, separators=(",", ":"))) for row in records]
        with self.lock:
            with self.connection:
                self.connection.executemany("INSERT OR IGNORE INTO collected_records VALUES (?, ?)", values)
                self.connection.executemany("UPDATE collected_records SET payload = ? WHERE source_id = ? AND payload != ?",
                                            [(payload, identifier, payload) for identifier, payload in values])
            self.record_count = self.connection.execute("SELECT value FROM checkpoint_state WHERE key = 'record_count'").fetchone()[0]

    def import_cache(self, path):
        status = path.stat()
        signature = json.dumps([status.st_size, status.st_mtime_ns, status.st_ctime_ns, status.st_ino])
        with self.lock:
            previous = self.connection.execute("SELECT signature FROM imported_files WHERE name = ?", (path.name,)).fetchone()
        if previous and previous[0] == signature:
            return
        prefix = "images.item" if path.name.endswith(".partial.json") else "item"
        batch = []
        with path.open("rb") as stream:
            for record in ijson.items(stream, prefix, use_float=True):
                batch.append(record)
                if len(batch) == 500:
                    self.save_records(batch)
                    batch.clear()
        if batch:
            self.save_records(batch)
        with self.lock, self.connection:
            self.connection.execute("INSERT INTO imported_files VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET signature=excluded.signature",
                                    (path.name, signature))

    def revision(self):
        with self.lock:
            values = dict(self.connection.execute("SELECT key, value FROM checkpoint_state"))
            return {"contentRevision": values["content_revision"], "recordCount": values["record_count"]}

    def completed(self, kind):
        with self.lock:
            return {key for (key,) in self.connection.execute("SELECT key FROM work WHERE kind = ? AND status = 'completed'", (kind,))}

    def preview_ids(self, limit=200):
        with self.lock:
            return [row[0] for row in self.connection.execute(
                "SELECT source_id FROM collected_records ORDER BY rowid LIMIT ?", (max(0, int(limit)),))]

    def export_records(self, path, on_progress=None):
        temporary = path.with_suffix(path.suffix + ".part")
        with self.lock, temporary.open("w", encoding="utf-8", newline="\n") as stream:
            stream.write("[")
            for index, (payload,) in enumerate(self.connection.execute("SELECT payload FROM collected_records ORDER BY rowid")):
                if index:
                    stream.write(",")
                stream.write(payload)
                if on_progress and (index + 1) % 1000 == 0:
                    on_progress(index + 1)
            stream.write("]")
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(path)
        if on_progress:
            on_progress(self.record_count)

    def pending(self, kind, keys):
        with self.lock:
            self.connection.executemany("INSERT OR IGNORE INTO work VALUES (?, ?, 'unfinished', NULL, NULL, ?)",
                                        [(kind, key, int(time.time() * 1000)) for key in keys])
            self.connection.commit()

    def update(self, kind, key, status, after=None, error=None):
        with self.lock:
            self.connection.execute("INSERT INTO work VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (kind, key) DO UPDATE SET status=excluded.status, after_cursor=excluded.after_cursor, last_error=excluded.last_error, updated_at=excluded.updated_at",
                                    (kind, key, status, after, error, int(time.time() * 1000)))
            self.connection.commit()
