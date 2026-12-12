import hashlib
import json
import os
from pathlib import Path
import sys
import uuid

ROOT = Path(__file__).resolve().parents[2]
DIRECTORY = ROOT / ".integration" / "project-open-index-real" / uuid.uuid4().hex
DIRECTORY.mkdir(parents=True)
os.environ["PANOON_DIAGNOSTICS_DIR"] = str(DIRECTORY / "diagnostics")
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

from checkpoint_store import CollectionCheckpointStore
from sessions import initialize_session, create_batch, read_manifest, synchronize_batch, inspect_session, save_manifest


def checksum(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def google_records():
    source = ROOT / ".integration" / "gsv-coordinate-skip-20261104" / "philadelphia-result.json"
    result = json.loads(source.read_text(encoding="utf-8"))
    return result["successResults"][:6]


def google_case():
    root = initialize_session(DIRECTORY / "google", "Google 采集恢复")
    manifest = read_manifest(root)
    job_id = str(uuid.uuid4())
    batch = create_batch(root, manifest, {"provider": "google"}, {"kind": "area", "jobId": job_id})
    batch["status"] = "interrupted"
    directory = root / batch["directory"]
    records = google_records()
    assert len(records) == 6

    def write_journal(values):
        data = "\n".join(json.dumps(row, ensure_ascii=False) for row in [
            {"type": "header", "version": 1}, *({"type": "result", "item": item} for item in values)]) + "\n"
        (directory / "google-journal.ndjson").write_text(data, encoding="utf-8")
        (directory / "google-journal-state.json").write_text(json.dumps({"jobId": job_id,
            "committedBytes": (directory / "google-journal.ndjson").stat().st_size}), encoding="utf-8")

    write_journal(records[:2])
    save_manifest(root, manifest)
    synchronize_batch(root, manifest, batch)
    opened = inspect_session(root)
    assert opened["summary"]["count"] == 2
    before = checksum(root / "session.json")
    partial_before = (directory / "partial.json").stat().st_mtime_ns
    synchronize_batch(root, manifest, batch)
    assert checksum(root / "session.json") == before
    assert (directory / "partial.json").stat().st_mtime_ns == partial_before
    write_journal(records[:4])
    synchronize_batch(root, manifest, batch)
    assert inspect_session(root)["summary"]["count"] == 4
    assert len(manifest["rawRevisions"]) == 2
    final_path = directory / "google" / f"area-metadata-{job_id}.json"
    final_path.parent.mkdir()
    final_path.write_text(json.dumps({"state": "interrupted", "successResults": records[:4]}), encoding="utf-8")
    synchronize_batch(root, manifest, batch)
    before = checksum(root / "session.json")
    synchronize_batch(root, manifest, batch)
    assert checksum(root / "session.json") == before
    write_journal(records)
    synchronize_batch(root, manifest, batch)
    assert inspect_session(root)["summary"]["count"] == 6
    execution_id = str(uuid.uuid4())
    batch["source"]["executionId"] = execution_id
    final_path.unlink()
    write_journal(records[:2])
    (directory / "google-result.json").write_text(json.dumps({"jobId": job_id, "executionId": execution_id,
        "state": "interrupted", "successResults": records}), encoding="utf-8")
    synchronize_batch(root, manifest, batch)
    assert inspect_session(root)["summary"]["count"] == 6
    before = checksum(root / "session.json")
    synchronize_batch(root, manifest, batch)
    assert checksum(root / "session.json") == before
    batch["source"]["executionId"] = str(uuid.uuid4())
    synchronize_batch(root, manifest, batch)
    assert inspect_session(root)["summary"]["count"] == 2
    return {"unchangedManifest": True, "unchangedPartial": True, "addedRecords": 4,
            "journalAfterSavedResult": True, "downloadedResultRecovered": True, "previousExecutionExcluded": True}


def mapillary_case():
    root = initialize_session(DIRECTORY / "mapillary", "Mapillary 采集恢复")
    manifest = read_manifest(root)
    batch = create_batch(root, manifest, {"provider": "mapillary"}, {"kind": "area"})
    batch["status"] = "interrupted"
    directory = root / batch["directory"] / "mapillary" / ".discovery" / "real-records"
    directory.mkdir(parents=True)
    source = ROOT / ".integration" / "aggregate-legacy-21d32378" / "raw" / "原始元信息 002" / "original.json"
    records = json.loads(source.read_text(encoding="utf-8"))[:4]
    store = CollectionCheckpointStore(directory / "checkpoints.sqlite")
    store.save_records(records[:2])
    store.connection.close()
    save_manifest(root, manifest)
    synchronize_batch(root, manifest, batch)
    assert inspect_session(root)["summary"]["count"] == 2
    before = checksum(root / "session.json")
    synchronize_batch(root, manifest, batch)
    assert checksum(root / "session.json") == before
    store = CollectionCheckpointStore(directory / "checkpoints.sqlite")
    store.save_records(records[2:])
    store.connection.close()
    synchronize_batch(root, manifest, batch)
    assert inspect_session(root)["summary"]["count"] == 4
    return {"unchangedManifest": True, "addedRecords": 2}


report = {"directory": str(DIRECTORY), "google": google_case(), "mapillary": mapillary_case()}
(DIRECTORY / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
print(json.dumps(report, ensure_ascii=False))
