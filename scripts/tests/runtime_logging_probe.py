import argparse
import concurrent.futures
import json
import os
from pathlib import Path
import sys
import threading
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mapillary-runtime"))

from runtime_logging import CONTEXT, initialize, operation, register_secret, submit_with_context, atomic_json
from runtime_reports import create_report


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["normal", "error", "thread", "fatal", "rotate", "unwritable", "maintenance-contention", "snapshot-contention", "capacity", "capacity-source"])
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    if args.mode == "rotate":
        from runtime_logging import logging_settings
        args.directory.mkdir(parents=True, exist_ok=True)
        settings = logging_settings(args.directory)
        settings.update(level="debug", debugExpiresAtMillis=int(time.time() * 1000) + 1800000)
        atomic_json(args.directory / "settings.json", settings)
    os.environ["PANOON_DIAGNOSTICS_DIR"] = str(args.directory.resolve())
    logger = initialize()
    if args.mode == "snapshot-contention":
        from runtime_log_writer import directory_lock
        held = threading.Event()

        def hold_snapshot():
            with directory_lock(logger.directory / "snapshot.guard", timeout=30):
                held.set()
                time.sleep(12)

        holder = threading.Thread(target=hold_snapshot)
        holder.start()
        if not held.wait(30):
            raise TimeoutError("没有取得检查所需的实际文件锁")
        logger.record_event("info", "operation.started", "同步确认检查", {"action": "snapshot-contention"})
        logger.flush_logs()
        holder.join()
        print(json.dumps(create_report(logger)))
    elif args.mode == "normal":
        with operation("context-check"):
            expected = dict(CONTEXT.get())
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
                actual = submit_with_context(executor, lambda: dict(CONTEXT.get())).result()
            if actual != expected:
                raise AssertionError("线程关联上下文发生变化")
        print(json.dumps(create_report(logger)))
    elif args.mode == "error":
        try:
            with operation("file-read"):
                (args.directory / "missing-input.json").read_text(encoding="utf-8")
        except FileNotFoundError as error:
            if not error.panoon_diagnostics.get("incidentId"):
                raise AssertionError("错误缺少 incidentId")
    elif args.mode == "thread":
        def fail():
            (args.directory / "missing-thread-input.json").read_bytes()
        thread = threading.Thread(target=fail)
        thread.start()
        thread.join()
    elif args.mode == "fatal":
        (args.directory / "missing-fatal-input.json").read_bytes()
    elif args.mode in ("maintenance-contention", "capacity"):
        if args.mode == "capacity":
            logger.cleanup()
        from runtime_log_writer import open_snapshot_source
        source = args.directory / "snapshot-python.jsonl"
        source.write_bytes(b'{"count":1}\n')
        with open_snapshot_source(source) as captured:
            length = os.fstat(captured.fileno()).st_size
            with source.open("ab") as output:
                output.write(b'{"count":2}\n')
            rotated = source.with_suffix(".rotated")
            source.rename(rotated)
            rotated.unlink()
            if captured.read(length) != b'{"count":1}\n':
                raise AssertionError("日志轮换后快照内容不一致")
        deadline = time.monotonic() + 60
        count = 0
        while not (args.directory / "contention-stop").exists():
            if time.monotonic() >= deadline:
                raise TimeoutError("并发日志检查超过允许时间")
            count += 1
            logger.record_event("info", "operation.progress", "并发日志保存检查", {"count": count, "action": "contention-python"})
            logger.flush_logs()
            atomic_json(args.directory / "progress-python.json", {"count": count, "identity": logger.identity})
            time.sleep(0.08)
        print(json.dumps(create_report(logger)))
    elif args.mode in ("rotate", "capacity-source"):
        for count in range(2200):
            logger.record_event("info", "operation.progress", "日志轮换检查", {"count": count, "summary": "x" * 7900})
        logger.flush_logs()
        if args.mode == "rotate":
            if not (logger.directory / "events.jsonl.1").is_file():
                raise AssertionError("未产生轮换文件")
            print(json.dumps(create_report(logger)))
    logger.close()
    if args.mode == "capacity-source":
        print(json.dumps({"completed": True, "count": 2200, "identity": logger.identity}))


if __name__ == "__main__":
    main()
