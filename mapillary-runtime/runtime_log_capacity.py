from contextlib import nullcontext
import json
import time
from runtime_logging import atomic_json, logging_settings, utc_now


def reserve_events(root, directory, required):
    from runtime_log_writer import try_directory_lock
    # Historical maintenance can hold the shared ledger while scanning slow
    # storage. Contention means no ordinary-event allocation for this batch,
    # not a broken writer; critical events also retain their emergency copy.
    with try_directory_lock(root / "capacity.guard") as acquired:
        if not acquired:
            atomic_json(root / "capacity-omission.json", {"reason": "retention", "cause": "capacityContention",
                "timestamp": utc_now(), "unknownEventCount": True,
                "message": "日志容量维护中，部分普通事件已经省略；错误仍保留紧急记录"})
            return 0
        return _reserve_locked(root, directory, required)


def _reserve_locked(root, directory, required):
    from runtime_log_writer import directory_lock, try_directory_lock, process_lease_running
    with directory_lock(directory / "snapshot.guard"):
        settings = logging_settings(root)
        ledger_path = root / "capacity.json"
        ledger = json.loads(ledger_path.read_text(encoding="utf-8")) if ledger_path.is_file() else {"allocations": {}}
        allocations, candidates = {}, []
        for parent in (root / "runs").glob("*/processes"):
            for path in parent.iterdir():
                with nullcontext(True) if path == directory else try_directory_lock(path / "snapshot.guard") as acquired:
                    if not acquired:
                        if path.name not in ledger["allocations"]:
                            atomic_json(root / "capacity-omission.json", {"reason": "retention", "timestamp": utc_now(),
                                "unknownEventCount": True, "message": "日志容量正在确认，部分普通事件已经省略"})
                            return 0
                        allocations[path.name] = ledger["allocations"][path.name]
                        continue
                    state_path = path / "process.json"
                    state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.is_file() else None
                    running = state is None or process_lease_running(path, state["identity"]["pid"], state["identity"].get("leaseProtocol"))
                    size = 0
                    for name in ("events.jsonl", *(f"events.jsonl.{index}" for index in range(1, 8))):
                        file = path / name
                        try:
                            metadata = file.stat()
                        except FileNotFoundError:
                            continue
                        size += metadata.st_size
                        if name != "events.jsonl" or not running:
                            candidates.append((metadata.st_mtime_ns, file, path, metadata.st_size))
                    allocations[path.name] = max(size, ledger["allocations"].get(path.name, 0)) if running and path != directory else size
        total, removed = sum(allocations.values()), 0
        for modified, file, parent, size in sorted(candidates):
            if total + required <= settings["logBudgetBytes"] and time.time() - modified / 1e9 <= settings["logRetentionDays"] * 86400:
                continue
            with nullcontext(True) if parent == directory else try_directory_lock(parent / "snapshot.guard") as acquired:
                if not acquired:
                    continue
                try:
                    metadata = file.stat()
                except FileNotFoundError:
                    continue
                if metadata.st_size != size or metadata.st_mtime_ns != modified:
                    continue
                file.unlink()
                total -= size
                allocations[parent.name] -= size
                removed += size
        grant = min(1024 * 1024, settings["logBudgetBytes"] - total) if total + required <= settings["logBudgetBytes"] else 0
        allocations[directory.name] = allocations.get(directory.name, 0) + grant
        atomic_json(ledger_path, {"allocations": allocations})
        if removed or not grant:
            atomic_json(root / "capacity-omission.json", {"reason": "retention", "timestamp": utc_now(), "removedBytes": removed,
                "suppressedEventCount": 0 if grant else 1, "unknownEventCount": True, "message": "日志容量限制触发清理或记录省略"})
        return grant


def prepare_report(root, target, size):
    settings = logging_settings(root)
    files = [(path.stat().st_mtime_ns, path, path.stat().st_size) for path in (root / "reports").glob("*.json") if path != target]
    total, count = size + sum(item[2] for item in files), len(files) + 1
    for modified, path, size in sorted(files):
        if total <= settings["reportBudgetBytes"] and count <= settings["reportLimit"] and time.time() - modified / 1e9 <= settings["reportRetentionDays"] * 86400:
            continue
        path.unlink()
        total -= size
        count -= 1
