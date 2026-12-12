import json
import datetime
import os
from pathlib import Path
import shutil
import time
import uuid
from contextlib import ExitStack
from runtime_log_capacity import prepare_report

from runtime_logging import EVENT_BYTES, atomic_json, redact_text, sanitize, utc_now

OBSERVED_EVENT_LIMIT = 16384
PRODUCER_RANGE_LIMIT = 1024
SOURCE_METADATA_BYTES = 256 * 1024


def assign_incident(logger, event, *, recovering=False):
    from runtime_log_writer import directory_lock
    group = [event["runId"], event["context"].get("jobId"), None if event["context"].get("jobId") else event["context"].get("operationId"), event["component"],
             event["event"], event["error"]["code"], event["data"].get("stage"), event["data"].get("endpointName")]
    with directory_lock(logger.root / "incidents.guard"):
        reference_path = logger.root / "error-refs" / f"{event['error']['errorId']}.json"
        reference = _read_state(reference_path) if reference_path.exists() else None
        if reference:
            event["error"]["incidentId"] = reference["incidentId"]
        uuid.UUID(event["error"]["incidentId"])
        incident_path = logger.root / "incidents" / f"{event['error']['incidentId']}.json"
        incident = _read_state(incident_path) if incident_path.is_file() else None
        if recovering and reference and incident:
            # The reference is committed after the incident. Replaying an old
            # emergency record must not move the incident's last event backwards.
            return incident.get("state") != "ready" or incident.get("archivedEventId") != incident.get("lastEventId")
        if incident is None:
            incident = {"incidentId": event["error"]["incidentId"], "reportId": str(uuid.uuid4()), "revision": 0,
                        "occurrenceCount": 0, "firstSeenAt": event["timestamp"],
                        "runId": event["context"]["originRunId"] if event["error"]["code"] == "PROCESS_ABNORMAL_EXIT" else event["runId"],
                        "context": event["context"], "group": group, "originalError": event["error"], "triggerEvent": event, "state": "pending", "exportError": None}
        event["error"]["incidentId"] = incident["incidentId"]
        increment = event["data"].get("summary", {}).get("occurrences", 1) if isinstance(event["data"].get("summary", {}), dict) else 1
        count = incident["occurrenceCount"] + increment * int(not reference and (not incident["occurrenceCount"] or
            incident.get("lastErrorId") != event["error"]["errorId"] and incident["originalError"]["errorId"] != event["error"]["errorId"]))
        incident.update(occurrenceCount=count, lastErrorId=event["error"]["errorId"], lastSeenAt=event["timestamp"],
                        lastSeenAtMillis=int(time.time() * 1000), lastEventId=event["eventId"], lastEvent=event)
        atomic_json(logger.root / "incidents" / f"{incident['incidentId']}.json", incident)
        atomic_json(reference_path, {"incidentId": incident["incidentId"], "runId": incident["runId"], "errorId": event["error"]["errorId"]})
        return True


def _read_state(path):
    if path.stat().st_size > 1024 * 1024:
        raise ValueError("诊断状态文件超过 1 MiB")
    return json.loads(path.read_text(encoding="utf-8"))


def _priority(event):
    if event["level"] in ("error", "fatal"):
        return 0
    if event["event"] in ("operation.finished", "operation.failed", "application.closed"):
        return 1
    if event["event"].startswith("process.") or "stage" in event["event"]:
        return 2
    return 3 if event["event"].startswith("network.") else 4


def _snapshot_sources(logger, run, sources, processes, snapshots, omissions, opened):
    from runtime_log_writer import directory_lock, open_snapshot_source, WRITE_LOCK_SECONDS
    source_metadata_bytes = 0
    with directory_lock(logger.root / "retention.guard", timeout=WRITE_LOCK_SECONDS):
        run_state = sanitize(_read_state(run / "run.json"))
        for directory in (run / "processes").iterdir():
            if not directory.is_dir():
                continue
            uuid.UUID(directory.name)
            with directory_lock(directory / "snapshot.guard"):
                state = _read_state(directory / "process.json")
                rotation_path = directory / "rotation.json"
                rotation = _read_state(rotation_path) if rotation_path.exists() else None
                source_metadata_bytes += len(json.dumps({"state": state, "rotation": rotation}, ensure_ascii=False).encode("utf-8")) + 4096
                if source_metadata_bytes > SOURCE_METADATA_BYTES:
                    omissions.append({"reason": "sizeLimit", "field": "sources", "message": "来源信息达到容量限制，后续来源数量和事件范围未知"})
                    break
                source = len(sources)
                sources.append({"processInstanceId": directory.name, "status": "available", "version": state["identity"]["version"],
                                "availableFirstSequence": None, "availableLastSequence": None,
                                "lastPersistedSequence": state["lastPersistedSequence"], "readEventCount": 0})
                processes.append(sanitize(state))
                if state["state"] == "abnormal" or state.get("unconfirmedRange"):
                    omissions.append({"reason": "unknownRange", "processInstanceId": directory.name,
                                      "unconfirmedRange": state.get("unconfirmedRange")})
                if state["state"] == "running" and directory != logger.directory:
                    omissions.append({"reason": "unacknowledgedProcess", "processInstanceId": directory.name,
                                      "lastPersistedSequence": state["lastPersistedSequence"]})
                if rotation is not None:
                    omissions.append({"reason": "retention", "processInstanceId": directory.name, "ranges": rotation})
                for name in ("events.jsonl", "emergency.jsonl", "fatal.jsonl", "panic.jsonl", *(f"events.jsonl.{index}" for index in range(1, 8))):
                    path = directory / name
                    if path.is_file():
                        stream = opened.enter_context(open_snapshot_source(path))
                        snapshots.append((stream, os.fstat(stream.fileno()).st_size, source))
    return run_state


def create_report(logger, scope=None, ui_context=None):
    from runtime_log_writer import directory_lock, export_slot
    scope = {"scope": "run"} if scope is None else scope
    if not isinstance(scope, dict) or set(scope) - {"scope", "runId", "incidentId", "operationId", "from", "to"}:
        raise ValueError("诊断导出范围字段无效")
    if scope.get("scope") not in ("run", "operation", "incident", "timeRange"):
        raise ValueError("诊断导出范围无效")
    for key in ("runId", "incidentId"):
        if key in scope:
            uuid.UUID(scope[key])
    if scope.get("scope") == "incident" and not scope.get("incidentId") or scope.get("scope") == "operation" and not scope.get("operationId"):
        raise ValueError("诊断导出范围缺少关联标识")
    if "operationId" in scope and (not isinstance(scope["operationId"], str) or not 1 <= len(scope["operationId"]) <= 256):
        raise ValueError("操作标识长度无效")
    if scope.get("scope") == "timeRange" and not all(key in scope for key in ("from", "to")):
        raise ValueError("时间范围缺少起止时间")
    bounds = {key: datetime.datetime.fromisoformat(scope[key].replace("Z", "+00:00")) for key in ("from", "to") if key in scope}
    if any(value.tzinfo is None for value in bounds.values()) or "from" in bounds and "to" in bounds and bounds["from"] > bounds["to"]:
        raise ValueError("诊断导出时间范围无效")
    with export_slot(logger.root):
        if scope.get("incidentId"):
            with directory_lock(logger.root / f"incident-{scope['incidentId']}.guard"):
                return _create_report(logger, scope, ui_context)
        return _create_report(logger, scope, ui_context)


def _create_report(logger, scope, ui_context):
    from runtime_log_writer import directory_lock, WRITE_LOCK_SECONDS
    started = time.monotonic()
    logger._flush_policy(True)
    logger.flush_logs()
    bounds = {key: datetime.datetime.fromisoformat(scope[key].replace("Z", "+00:00")) for key in ("from", "to") if key in scope}
    incident = _read_state(logger.root / "incidents" / f"{scope['incidentId']}.json") if scope.get("incidentId") else None
    run_id = scope.get("runId") or (incident["runId"] if incident else logger.identity["runId"])
    uuid.UUID(run_id)
    run = logger.root / "runs" / run_id
    staging = logger.root / "staging" / str(uuid.uuid4())
    staging.mkdir(mode=0o700)
    opened = ExitStack()
    report_bytes = (2 if incident else 8) * 1024 * 1024
    try:
        sources, processes, snapshots, omissions = [], [], [], []
        with directory_lock(logger.root / "capacity-omission.guard", timeout=30):
            for name in ("capacity-omission.json",):
                if (logger.root / name).is_file():
                    omissions.append(_read_state(logger.root / name))
        run_state = _snapshot_sources(logger, run, sources, processes, snapshots, omissions, opened)
        now = utc_now()
        report_id = incident["reportId"] if incident else str(uuid.uuid4())
        revision = incident["revision"] + 1 if incident else 1
        bundle = {"schemaVersion": 2, "generatedAt": now,
                  "app": {"name": "PanoOn", "version": logger.identity["version"], "buildId": logger.identity["buildId"]},
                  "environment": {"os": os.name}, "service": None, "jobs": [], "recentErrors": [],
                  "files": {"logs": [], "manifests": [], "checkpoints": [], "runSummaries": [], "failedLists": []},
                  "report": {"reportId": report_id, "revision": revision, "createdAt": incident["firstSeenAt"] if incident else now,
                             "generatedAt": now, "trigger": "error" if incident else "manual", "incidentId": incident["incidentId"] if incident else None,
                             "durationMs": (time.monotonic() - started) * 1000},
                  "incident": sanitize({**{key: value for key, value in incident.items() if key not in ("triggerEvent", "lastEvent")}, "revision": revision, "state": "ready", "exportError": None}) if incident else None,
                  "runs": [run_state], "processes": processes,
                  "effectiveConfig": {}, "operations": [],
                  "redaction": {"applied": True, "policyVersion": 1, "rules": ["credentials", "url", "userHome", "workspace"],
                                "replacementCount": None, "locationPolicy": "单个错误可包含位置记录，常规事件保留数量摘要", "userHomePlaceholder": "<USER_HOME>"}}
        collection = {"scope": scope["scope"], "requestedRange": scope, "includedRange": {"runId": run_id, "through": now},
                      "sources": sources, "omittedEventCount": None if omissions else 0, "omittedBytes": None if omissions else 0,
                      "omissions": omissions, "completeForRequestedScope": not omissions}
        if len(json.dumps({"bundle": bundle, "collection": collection, "uiContext": sanitize(ui_context or {})}, ensure_ascii=False).encode("utf-8")) > 512 * 1024:
            raise ValueError("报告固定信息超过 512 KiB")
        def events():
            seen = set()
            observed = set()
            producer_range_count = 0
            included_bytes = 0
            for value in ([incident.get("triggerEvent"), incident.get("lastEvent")] if incident else []):
                if not value or uuid.UUID(value["eventId"]).int in seen:
                    continue
                trigger = sanitize(value)
                seen.add(uuid.UUID(trigger["eventId"]).int)
                included_bytes += len(json.dumps(trigger, ensure_ascii=False).encode("utf-8")) + 1
                yield trigger
            for priority in range(5):
                for input_file, length, source in snapshots:
                    input_file.seek(0)
                    while input_file.tell() < length:
                        position = input_file.tell()
                        line = input_file.readline(min(EVENT_BYTES + 1, length - position))
                        if not line:
                            break
                        try:
                            if len(line) > EVENT_BYTES:
                                while not line.endswith(b"\n") and input_file.tell() < length:
                                    line = input_file.readline(min(EVENT_BYTES + 1, length - input_file.tell()))
                                    if not line:
                                        break
                                raise ValueError("日志记录超过 256 KiB")
                            event = json.loads(line)
                            if event["schemaVersion"] != 1:
                                raise ValueError("日志格式版本不受支持")
                            if logger.validator is not None and next(logger.validator.iter_errors(event), None) is not None:
                                raise ValueError("日志事件格式无效")
                        except (ValueError, KeyError) as error:
                            if priority == 0:
                                reason = "incompleteTail" if input_file.tell() == length and not line.endswith(b"\n") else "corruptLog"
                                if len(omissions) < 512:
                                    omissions.append({"reason": reason, "source": source, "offsetBytes": position,
                                                      "bytes": input_file.tell() - position, "message": redact_text(error)[:256]})
                                else:
                                    collection["omittedDetailCount"] = collection.get("omittedDetailCount", 0) + 1
                                collection["omittedEventCount"] = None
                                collection["omittedBytes"] = None
                                collection["completeForRequestedScope"] = False
                            continue
                        if scope.get("operationId") and event["context"].get("operationId") != scope["operationId"]:
                            continue
                        instant = datetime.datetime.fromisoformat(event["timestamp"].replace("Z", "+00:00"))
                        if "from" in bounds and instant < bounds["from"] or "to" in bounds and instant > bounds["to"]:
                            continue
                        if incident:
                            related = ((event.get("error") or {}).get("incidentId") == incident["incidentId"]
                                       or incident["context"].get("operationId") and event["context"].get("operationId") == incident["context"]["operationId"]
                                       or incident["context"].get("jobId") and event["context"].get("jobId") == incident["context"]["jobId"])
                            first = datetime.datetime.fromisoformat(incident["firstSeenAt"].replace("Z", "+00:00"))
                            last = datetime.datetime.fromisoformat(incident["lastSeenAt"].replace("Z", "+00:00"))
                            in_window = -120 <= (instant - first).total_seconds() <= 30 or -120 <= (instant - last).total_seconds() <= 30
                            context_event = event["event"] in ("operation.started", "operation.finished", "operation.failed", "telemetry.summary") or (event.get("error") or {}).get("incidentId") == incident["incidentId"]
                            if not related and event["event"] != "telemetry.summary" or not in_window and not (related and context_event):
                                continue
                        identifier = uuid.UUID(event["eventId"]).int
                        key = (source, identifier)
                        if priority == 0:
                            summary = sources[source]
                            summary["readRecordCount"] = summary.get("readRecordCount", 0) + 1
                            if key not in observed:
                                if len(observed) < OBSERVED_EVENT_LIMIT:
                                    observed.add(key)
                                    if summary["readEventCount"] is not None:
                                        summary["readEventCount"] += 1
                                elif summary["readEventCount"] is not None:
                                    summary["readEventCount"] = None
                                    collection.update(completeForRequestedScope=False, omittedEventCount=None, omittedBytes=None)
                                    if len(omissions) < 512:
                                        omissions.append({"reason": "sizeLimit", "source": source, "field": "readEventCount",
                                                          "message": "去重统计达到容量限制，事件数量未知；readRecordCount 保留实际读取记录数量"})
                            number = event.get("writerSequence", event["sequence"])
                            if "writerSequence" in event and summary.get("sequenceKind") != "writerSequence":
                                summary.update(sequenceKind="writerSequence", availableFirstSequence=None, availableLastSequence=None)
                            if "writerSequence" in event or summary.get("sequenceKind") != "writerSequence":
                                summary.setdefault("sequenceKind", "producerSequence")
                                summary["availableFirstSequence"] = min(summary["availableFirstSequence"] or number, number)
                                summary["availableLastSequence"] = max(summary["availableLastSequence"] or 0, number)
                            ranges = summary.setdefault("producerRanges", [])
                            producer = next((item for item in ranges if item["producerId"] == event["producerId"]), None)
                            if producer is None and producer_range_count < PRODUCER_RANGE_LIMIT:
                                producer = {"producerId": event["producerId"], "fromSequence": event["sequence"], "toSequence": event["sequence"]}
                                ranges.append(producer)
                                producer_range_count += 1
                            if producer is not None:
                                producer["fromSequence"] = min(producer["fromSequence"], event["sequence"])
                                producer["toSequence"] = max(producer["toSequence"], event["sequence"])
                            elif not summary.get("producerRangesTruncated"):
                                summary["producerRangesTruncated"] = True
                                collection.update(completeForRequestedScope=False, omittedEventCount=None, omittedBytes=None)
                                if len(omissions) < 512:
                                    omissions.append({"reason": "sizeLimit", "source": source, "field": "producerRanges", "message": "来源序号范围达到容量限制"})
                        if _priority(event) != priority or identifier in seen:
                            continue
                        event = sanitize(event)
                        size = len(json.dumps(event, ensure_ascii=False).encode("utf-8")) + 1
                        if included_bytes + size > report_bytes - 1024 * 1024:
                            collection["omittedEventCount"] = None
                            collection["omittedBytes"] = None
                            collection["omittedRecordCount"] = collection.get("omittedRecordCount", 0) + 1
                            collection["omittedRecordBytes"] = collection.get("omittedRecordBytes", 0) + size
                            collection["completeForRequestedScope"] = False
                            continue
                        included_bytes += size
                        seen.add(identifier)
                        yield event
            if collection.get("omittedRecordCount"):
                omissions.append({"reason": "sizeLimit", "unknownCountReason": "重复记录可能位于保留内容之外，省略事件数量与逻辑字节数未知"})
        filename = incident.get("reportFile") if incident else None
        filename = filename or f"panoon-diagnostics-{int(time.time() * 1000)}-{report_id}.json"
        if Path(filename).name != filename:
            raise ValueError("报告文件标识无效")
        target = logger.root / "reports" / filename
        temporary = staging / "report.json"
        encoder = json.JSONEncoder(ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        with temporary.open("x", encoding="utf-8", newline="\n") as output:
            output.write('{"bundle":{')
            for key, value in bundle.items():
                output.write(encoder.encode(key))
                output.write(":")
                for fragment in encoder.iterencode(value):
                    output.write(fragment)
                output.write(",")
            output.write('"events":[')
            separator = ""
            for event in events():
                output.write(separator)
                for fragment in encoder.iterencode(event):
                    output.write(fragment)
                separator = ","
            output.write('],"collection":')
            for fragment in encoder.iterencode(collection):
                output.write(fragment)
            output.write('},"uiContext":')
            for fragment in encoder.iterencode(sanitize(ui_context or {})):
                output.write(fragment)
            output.write("}")
            output.flush()
            os.fsync(output.fileno())
        result = {"reportId": report_id, "filename": filename, "revision": revision, "generatedAt": now,
                  "incidentId": incident["incidentId"] if incident else None, "completeForRequestedScope": collection["completeForRequestedScope"]}
        if temporary.stat().st_size > report_bytes:
            raise ValueError("报告超过容量限制")
        with directory_lock(logger.root / "retention.guard", timeout=WRITE_LOCK_SECONDS):
            prepare_report(logger.root, target, temporary.stat().st_size)
            os.replace(temporary, target)
            atomic_json(logger.root / "reports" / f"{report_id}.index", result)
        if incident:
            path = logger.root / "incidents" / f"{incident['incidentId']}.json"
            with directory_lock(logger.root / "incidents.guard"):
                updated = _read_state(path)
                updated.update(revision=revision, state="ready", reportFile=filename, exportError=None,
                               archivedEventId=incident.get("lastEventId"), lastGeneratedAtMillis=int(time.time() * 1000))
                atomic_json(path, updated)
        return {**result, "path": str(target)}
    finally:
        opened.close()
        shutil.rmtree(staging)
