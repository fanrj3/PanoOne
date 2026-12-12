import json
import os
from collections.abc import Iterator
from pathlib import Path

import ijson
from runtime_logging import get_logger


def read_json(path):
    logger = get_logger()
    logger.record_event("info", "file.read.started", "读取 JSON 文件", {"pathHint": str(path), "fileKind": "json"})
    with Path(path).open("r", encoding="utf-8-sig") as stream:
        values = ijson.items(stream, "", use_float=True)
        missing = object()
        result = next(values, missing)
        if result is missing:
            raise ValueError(f"JSON 文件为空：{path}")
        if next(values, missing) is not missing:
            raise ValueError(f"JSON 文件必须包含一个完整的值：{path}")
        logger.record_event("info", "file.read.finished", "JSON 文件读取完成", {"pathHint": str(path), "fileKind": "json", "bytesRead": Path(path).stat().st_size,
                            "recordCount": len(result) if isinstance(result, (list, dict)) else 1})
        return result


def write_json(path, value):
    logger = get_logger()
    logger.record_event("info", "file.write.started", "保存 JSON 文件", {"pathHint": str(path), "fileKind": "json"})
    path = Path(path)
    temporary = path.with_suffix(path.suffix + ".part")
    record_count = len(value) if isinstance(value, (list, dict)) else 1
    buffer_size = 1024 * 1024 if isinstance(value, (list, Iterator)) else -1
    with temporary.open("w", buffering=buffer_size, encoding="utf-8", newline="\n") as stream:
        if isinstance(value, (list, Iterator)):
            stream.write("[")
            record_count = 0
            for item in value:
                if record_count:
                    stream.write(", ")
                stream.write(json.dumps(item, ensure_ascii=False, allow_nan=False))
                record_count += 1
            stream.write("]")
        else:
            json.dump(value, stream, ensure_ascii=False, allow_nan=False)
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(path)
    logger.record_event("info", "file.write.finished", "JSON 文件保存完成", {"pathHint": str(path), "fileKind": "json", "bytesWritten": path.stat().st_size,
                        "recordCount": record_count})
