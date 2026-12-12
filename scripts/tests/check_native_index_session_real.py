import json
import os
from pathlib import Path
from datetime import datetime, timezone
import sqlite3
import sys
import uuid

ROOT = Path(__file__).resolve().parents[2]
output = Path(sys.argv[1]).resolve()
directory = output.parent / ("session-" + uuid.uuid4().hex)
directory.mkdir()
os.environ["PANOON_DIAGNOSTICS_DIR"] = str(directory / "diagnostics")
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

from sessions import initialize_session, inspect_session, read_manifest, save_manifest

connection = sqlite3.connect((output / ".panoon" / "downloads.sqlite").as_uri() + "?mode=ro", uri=True)
connection.row_factory = sqlite3.Row
rows = [dict(row) for row in connection.execute("SELECT * FROM jobs")]
connection.close()
assert rows
project = initialize_session(directory / "project", "下载摘要读取")
manifest = read_manifest(project)
manifest["downloads"] = [{"id": row["job_id"], "jobId": row["job_id"], "mode": "local", "outputDir": str(output)} for row in rows]
save_manifest(project, manifest)
before = (project / "session.json").read_bytes()
opened = inspect_session(project)
for entry, row in zip(opened["manifest"]["downloads"], rows):
    snapshot = entry["snapshot"]
    assert snapshot["id"] == row["job_id"]
    assert snapshot["state"] == row["state"]
    assert snapshot["total"] == row["total"]
    assert snapshot["queued"] == row["pending"]
    assert snapshot["success"] == row["success"]
    assert snapshot["exists"] == row["exists_count"]
    assert snapshot["completed"] == sum(row[key] for key in ("success", "exists_count", "failed", "no_metadata", "no_streetview"))
    assert snapshot["restoredCompleted"] == row["success"] + row["exists_count"]
assert (project / "session.json").read_bytes() == before
snapshots = [entry["snapshot"] for entry in opened["manifest"]["downloads"]]
copied_output = directory / "state-transitions"
(copied_output / ".panoon").mkdir(parents=True)
source_connection = sqlite3.connect((output / ".panoon" / "downloads.sqlite").as_uri() + "?mode=ro", uri=True)
copied_connection = sqlite3.connect(copied_output / ".panoon" / "downloads.sqlite")
source_connection.backup(copied_connection)
source_connection.close()
job_id = rows[0]["job_id"]
database_time = rows[0]["updated_at_millis"]
copied_connection.execute("UPDATE jobs SET state='running',updated_at_millis=? WHERE job_id=?", (database_time, job_id))
copied_connection.commit()
manifest["downloads"] = [{"id": job_id, "jobId": job_id, "mode": "local", "outputDir": str(copied_output),
    "state": "interrupted", "updatedAt": datetime.fromtimestamp((database_time + 1000) / 1000, timezone.utc).isoformat()}]
save_manifest(project, manifest)
before = (project / "session.json").read_bytes()
interrupted = inspect_session(project)["manifest"]["downloads"][0]
assert interrupted["state"] == interrupted["snapshot"]["state"] == "interrupted"
assert interrupted["snapshot"]["completed"] == snapshots[0]["completed"]
assert (project / "session.json").read_bytes() == before
copied_connection.execute("UPDATE jobs SET state='running',updated_at_millis=? WHERE job_id=?", (database_time + 2000, job_id))
copied_connection.commit()
copied_connection.close()
resumed = inspect_session(project)["manifest"]["downloads"][0]
assert resumed["state"] == resumed["snapshot"]["state"] == "running"
assert resumed["snapshot"]["completed"] == snapshots[0]["completed"]
assert (project / "session.json").read_bytes() == before
report = {"directory": str(directory), "jobs": len(rows), "snapshots": snapshots,
          "newerInterruptedPreserved": True, "laterDatabaseStateRestored": True}
(directory / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
print(json.dumps(report))
