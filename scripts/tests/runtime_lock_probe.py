import json
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mapillary-runtime"))
from runtime_log_writer import directory_lock, RuntimeLogger

root = Path(sys.argv[1]).resolve()
mode = sys.argv[2]
logger = RuntimeLogger(root=root) if mode in ("hold", "permissions") else None
if mode == "permissions":
    print(json.dumps({"ready": True}), flush=True)
    sys.stdin.readline()
    logger.record_event("info", "operation.started", "目录写入权限检查")
    logger.flush_logs()
    raise RuntimeError("目录禁止写入后，日志仍然确认保存成功")
manager = directory_lock(root / "probe.guard", timeout=0)
try:
    manager.__enter__()
except TimeoutError:
    print(json.dumps({"acquired": False}), flush=True)
else:
    try:
        print(json.dumps({"acquired": True}), flush=True)
        if mode == "hold":
            while True:
                time.sleep(1)
    finally:
        manager.__exit__(None, None, None)
if logger:
    logger.close()
