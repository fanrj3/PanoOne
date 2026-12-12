import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import uuid

repository = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(repository / "mapillary-runtime"))
from runtime_log_writer import RuntimeLogger, directory_lock

parser = argparse.ArgumentParser()
parser.add_argument("--writer", action="store_true")
arguments = parser.parse_args()
source = Path(os.environ["PANOON_METADATA_REAL_SOURCE"])

if arguments.writer:
    logger = RuntimeLogger("metadata")
    print(json.dumps({"ready": True}), flush=True)
    assert json.loads(sys.stdin.readline())["read"]
    content = source.read_bytes()
    json.loads(content)
    logger.record_event("info", "operation.finished", "元信息文件读取完成",
        {"action": "read_metadata", "outcome": "completed", "bytesRead": len(content)})
    logger.flush_logs()
    logger.close()
    print(json.dumps({"bytesRead": len(content), "sourceSha256": hashlib.sha256(content).hexdigest()}), flush=True)
else:
    output = repository / ".integration" / "metadata-log-confirmation" / str(uuid.uuid4())
    root = output / "logs"
    output.mkdir(parents=True)
    run_id = str(uuid.uuid4())
    process_id = str(uuid.uuid4())
    directory = root / "runs" / run_id / "processes" / process_id
    environment = {key: value for key, value in os.environ.items() if not key.startswith("PANOON_LOG_")}
    environment.update(PANOON_DIAGNOSTICS_DIR=str(root), PANOON_LOG_RUN_ID=run_id,
        PANOON_LOG_PROCESS_ID=process_id, PYTHONIOENCODING="utf-8", TMP=str(output), TEMP=str(output), TMPDIR=str(output))
    child = subprocess.Popen([sys.executable, "-u", str(Path(__file__).resolve()), "--writer"],
        cwd=repository, env=environment, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, encoding="utf-8", creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    try:
        ready = child.stdout.readline()
        if not ready:
            raise RuntimeError(child.stderr.read())
        assert json.loads(ready)["ready"]
        with directory_lock(directory / "snapshot.guard"):
            child.stdin.write(json.dumps({"read": True}) + "\n")
            child.stdin.flush()
            started = time.monotonic()
            time.sleep(6.5)
            if child.poll() is not None:
                raise RuntimeError(child.stderr.read())
            held_seconds = time.monotonic() - started
        stdout, stderr = child.communicate(timeout=90)
        if child.returncode:
            raise RuntimeError(stderr)
        result = json.loads(stdout)
        assert result["bytesRead"] > 0
        assert json.loads((directory / "process.json").read_text(encoding="utf-8"))["state"] == "closed"
        assert (directory / "events.jsonl").stat().st_size > 0
        report = {"passed": True, "heldSeconds": held_seconds, **result, "output": str(output)}
        (output / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps(report, ensure_ascii=False))
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
