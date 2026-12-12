import os
import shutil
from pathlib import Path

import ijson
import requests

from json_storage import read_json, write_json
from runtime_logging import get_logger
from runtime_network import stream_request


class GoogleJournalCache:
    def __init__(self, directory, job_id):
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)
        self.path = self.directory / "google-journal.ndjson"
        self.state_path = self.directory / "google-journal-state.json"
        self.job_id = job_id
        self.offset = 0
        if self.state_path.exists():
            state = read_json(self.state_path)
            if state.get("jobId") != job_id:
                raise ValueError("本地 journal 缓存与当前采集任务不一致")
            self.offset = state["committedBytes"]
            if type(self.offset) is not int or self.offset < 0:
                raise ValueError("本地 journal 缓存长度无效")
        size = self.path.stat().st_size if self.path.exists() else 0
        if size < self.offset:
            raise ValueError("本地 journal 缓存缺少已经确认的记录")
        if size > self.offset:
            with self.path.open("r+b") as stream:
                stream.truncate(self.offset)
                stream.flush()
                os.fsync(stream.fileno())

    def validation_error(self, snapshot, error):
        result = snapshot.get("result")
        result = result if isinstance(result, dict) else {}
        event = get_logger().record_critical("journal.sync.failed", "Google journal 同步校验失败", error,
            "AREA_JOURNAL_SYNC_FAILED", {"summary": {"journalBytes": result.get("journalBytes"),
                "committedBytes": self.offset, "jobId": snapshot.get("jobId"),
                "executionId": snapshot.get("executionId"), "journalState": result.get("journalState")}})
        error.panoon_diagnostics = {"errorId": event["error"]["errorId"], "incidentId": event["error"]["incidentId"]}
        return error

    def check_state(self, snapshot):
        result = snapshot.get("result")
        state = result.get("journalState") if isinstance(result, dict) else None
        if state is None:
            raise self.validation_error(snapshot, RuntimeError(
                "控制服务需要支持 area-journal-recovery-v1，请升级控制服务"))
        if state == "failed":
            message = result.get("journalError")
            if not isinstance(message, str) or not message.strip():
                message = "控制服务未提供 journal 检查错误"
            raise self.validation_error(snapshot, RuntimeError("控制服务的 journal 检查失败：" + message))
        if state not in ("checking", "ready"):
            raise self.validation_error(snapshot, ValueError("控制服务的 journal 状态无效"))
        return state

    def sync(self, service_url, path, snapshot):
        if self.check_state(snapshot) != "ready":
            raise self.validation_error(snapshot, RuntimeError("控制服务的 journal 检查尚未完成"))
        committed = snapshot["result"].get("journalBytes")
        if type(committed) is not int or committed < 0:
            raise self.validation_error(snapshot, ValueError("控制服务的 journal 长度必须为非负整数"))
        if committed < self.offset:
            raise self.validation_error(snapshot, ValueError("控制服务的 journal 长度小于本地已确认长度"))
        if committed == self.offset:
            return
        temporary = self.directory / "google-journal-download.part"
        parameters = {"after": self.offset, "end": committed, "executionId": snapshot["executionId"]}
        with stream_request("GET", service_url + path + "/journal", endpoint="area-journal", params=parameters,
                            timeout=(5, 30), proxies={"http": "", "https": ""}) as (response, observation):
            response.raise_for_status()
            if (response.headers.get("x-area-execution-id") != snapshot["executionId"]
                    or int(response.headers["x-area-journal-start"]) != self.offset
                    or int(response.headers["x-area-journal-end"]) != committed):
                raise self.validation_error(snapshot, ValueError("控制服务返回的 journal 范围或执行标识不一致"))
            received = 0
            with temporary.open("wb") as stream:
                for chunk in response.iter_content(chunk_size=64 * 1024):
                    stream.write(chunk)
                    received += len(chunk)
                    observation.data["bytesRead"] += len(chunk)
                stream.flush()
                os.fsync(stream.fileno())
            if received != committed - self.offset:
                raise self.validation_error(snapshot, ValueError("journal 下载长度与已确认范围不一致"))
        with temporary.open("rb") as stream:
            first = True
            for record in ijson.items(stream, "", multiple_values=True, use_float=True):
                validate_journal_record(record, first and self.offset == 0)
                first = False
            if first:
                raise self.validation_error(snapshot, ValueError("journal 下载内容为空"))
        with self.path.open("r+b" if self.path.exists() else "wb") as target, temporary.open("rb") as source:
            target.seek(self.offset)
            shutil.copyfileobj(source, target, length=64 * 1024)
            target.flush()
            os.fsync(target.fileno())
        write_json(self.state_path, {"jobId": self.job_id, "committedBytes": committed})
        self.offset = committed
        temporary.unlink()

    def records(self):
        if not self.offset:
            return []
        records = {}
        with self.path.open("rb") as stream:
            for index, record in enumerate(ijson.items(stream, "", multiple_values=True, use_float=True)):
                validate_journal_record(record, index == 0)
                if record["type"] == "result":
                    records[record["item"]["panoId"]] = record["item"]
        return list(records.values())


def validate_journal_record(record, require_header):
    if not isinstance(record, dict):
        raise ValueError("journal 记录必须为 JSON object")
    kind = record.get("type")
    if require_header:
        if kind != "header" or record.get("version") not in (1, 2, 3):
            raise ValueError("journal 缺少有效的版本记录")
    elif kind == "result":
        if not isinstance(record.get("item"), dict) or not isinstance(record["item"].get("panoId"), str):
            raise ValueError("journal 元信息记录缺少 panoId")
    elif kind in ("probe", "probe-failed"):
        if not isinstance(record.get("key"), str):
            raise ValueError("journal 探测记录缺少 key")
    else:
        raise ValueError("journal 包含未知记录或重复的版本记录")


def download_google_result(service_url, path, directory, snapshot):
    metadata = snapshot.get("result")
    state = metadata.get("journalState") if isinstance(metadata, dict) else None
    if state is None:
        raise RuntimeError("控制服务需要支持 area-journal-recovery-v1，请升级控制服务")
    if state == "failed":
        message = metadata.get("journalError")
        if not isinstance(message, str) or not message.strip():
            message = "控制服务未提供 journal 检查错误"
        raise RuntimeError("控制服务的 journal 检查失败：" + message)
    if state != "ready":
        raise RuntimeError("控制服务的 journal 检查尚未完成，无法下载采集结果")
    directory = Path(directory)
    target = directory / "google-result.json"
    temporary = directory / "google-result-download.part"
    with stream_request("GET", service_url + path, endpoint="area-result", timeout=(5, 30),
                        proxies={"http": "", "https": ""}) as (response, observation):
        response.raise_for_status()
        if response.status_code != 200:
            raise RuntimeError(f"控制服务尚未提供采集结果：HTTP {response.status_code}")
        with temporary.open("wb") as stream:
            for chunk in response.iter_content(chunk_size=64 * 1024):
                stream.write(chunk)
                observation.data["bytesRead"] += len(chunk)
            stream.flush()
            os.fsync(stream.fileno())
    result = read_json(temporary)
    if result.get("jobId") != snapshot["jobId"] or result.get("executionId") != snapshot["executionId"]:
        raise ValueError("下载结果与当前任务或执行标识不一致")
    records = result.get("successResults")
    if not isinstance(records, list):
        raise ValueError("下载结果缺少 successResults 数组")
    if len(records) < (snapshot.get("progress") or {}).get("uniquePanoIds", 0):
        raise ValueError("下载结果数量少于任务已经确认的元信息数量")
    temporary.replace(target)
    write_json(directory / "partial.json", records)
    return result
