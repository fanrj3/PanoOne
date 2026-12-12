import json
from pathlib import Path
import sys

import jsonschema
from referencing import Registry, Resource

root = Path(__file__).resolve().parents[2]
schema = json.loads((root / "service-runtime" / "observability" / "runtime-event.schema.json").read_text(encoding="utf-8"))
bundle_schema = json.loads((root / "docs" / "reference" / "diagnostics-bundle-v2.schema.json").read_text(encoding="utf-8"))
registry = Registry().with_resources([
    ("https://panoon.local/schema/runtime-event.schema.json", Resource.from_contents(schema)),
    ("https://panoon.local/schema/runtime-event-v1", Resource.from_contents(schema)),
])
event_validator = jsonschema.Draft202012Validator(schema, registry=registry, format_checker=jsonschema.FormatChecker())
bundle_validator = jsonschema.Draft202012Validator(bundle_schema, registry=registry, format_checker=jsonschema.FormatChecker())
event_count = 0
report_count = 0
directory = Path(sys.argv[1])
for path in directory.rglob("*.jsonl*"):
    if not path.is_file():
        continue
    if path.name not in ("events.jsonl", "emergency.jsonl", "fatal.jsonl", "panic.jsonl", *(f"events.jsonl.{index}" for index in range(1, 8))):
        continue
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        event_validator.validate(json.loads(line))
        event_count += 1
for path in directory.rglob("panoon-diagnostics-*.json"):
    value = json.loads(path.read_text(encoding="utf-8"))
    bundle_validator.validate(value)
    sources = value["bundle"]["collection"]["sources"]
    if value["bundle"]["collection"]["completeForRequestedScope"]:
        if sum(source["readEventCount"] for source in sources) < len(value["bundle"]["events"]):
            raise AssertionError("来源读取数量少于报告保留的事件数量")
    report_count += 1
if not event_count or not report_count:
    raise AssertionError("需要实际生成的日志和报告")
print(json.dumps({"events": event_count, "reports": report_count, "directory": str(directory)}))
