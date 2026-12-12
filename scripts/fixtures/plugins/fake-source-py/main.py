"""fake-source in Python: the same records and switches as the Node.js
fake-source (design §20.3), through panoone-sdk.

source.discover settings: count, batchSize, delayMs, failAt.
A resume cursor is the number of records already emitted.
"""

import asyncio
import math
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "..", "sdk", "python", "src"))

from panoone_sdk import PluginError, run_plugin  # noqa: E402

NAMESPACE = "fake"
EPOCH = 1704067200000  # 2024-01-01T00:00:00Z
# One image per record from the fake CDN, as in the Node.js fake-source.
PLAN = {
    "planVersion": 1,
    "asset": {"kind": "image"},
    "stages": [],
    "fetch": {"strategy": "single", "url": "https://images.cdn.fake.test/{record.id}.jpg"},
    "output": {"template": "settings.namingTemplate"},
}


def _bbox(region):
    points = []

    def walk(value):
        if isinstance(value, list) and value and isinstance(value[0], (int, float)):
            points.append(value)
        elif isinstance(value, list):
            for item in value:
                walk(item)

    region = region or {}
    walk((region.get("geometry") or {}).get("coordinates") if region.get("type") == "Feature" else region.get("coordinates"))
    if not points:
        return 0, 0, 1, 1
    lons = [point[0] for point in points]
    lats = [point[1] for point in points]
    return min(lons), min(lats), max(lons), max(lats)


def _round7(value):
    # JavaScript's Math.round, so the records match the Node.js fake-source exactly.
    return math.floor(value * 1e7 + 0.5) / 1e7


def fake_record(index, region, bounds=None):
    west, south, east, north = bounds or _bbox(region)
    record_id = f"fake-{index:06d}"
    fx = (index * 0.618033988749895) % 1
    fy = (index * 0.754877666246693) % 1
    return {
        "id": record_id,
        "source_id": record_id,
        "source": NAMESPACE,
        "provider": NAMESPACE,
        "kind": "other",
        "longitude": _round7(west + fx * (east - west)),
        "latitude": _round7(south + fy * (north - south)),
        "location_source": "geometry",
        "captured_at": EPOCH + index * 60_000,
        "time_precision": "millisecond",
        "sequence_id": f"fake-seq-{index // 100}",
    }


async def discover(params, ctx):
    settings = {"count": 10, "batchSize": 1000, "delayMs": 0, **(params.get("settings") or {})}
    start = int((params.get("resume") or {}).get("cursor") or 0)
    count = settings["count"]
    ctx.progress({"stage": "discover", "done": start, "total": count, "unit": "records"})
    bounds = _bbox(params.get("region"))
    index = start
    while index < count:
        if settings.get("failAt") is not None and index >= settings["failAt"]:
            raise PluginError("network", "fake-source failed on purpose", code="fake_failure", retryable=True, retry_after_ms=10)
        end = min(count, index + settings["batchSize"])
        records = [fake_record(i, None, bounds) for i in range(index, end)]
        await ctx.emit_records(records, cursor=str(end))
        index = end
        ctx.progress({"stage": "discover", "done": index, "total": count, "unit": "records"})
        if settings["delayMs"]:
            await asyncio.sleep(settings["delayMs"] / 1000)
    return {"summary": {"records": count - start, "completeness": "complete"}}


async def parse_ids(params, ctx):
    ids, invalid = [], []
    for number, line in enumerate(str(params.get("text") or "").splitlines(), start=1):
        value = line.strip()
        if not value:
            continue
        if len(value) == 11 and value.startswith("fake-") and value[5:].isdigit():
            ids.append(value)
        else:
            invalid.append({"line": number, "source": value, "reason": "not a fake-source ID"})
    return {"ids": ids, "invalid": invalid}


async def resolve(params, ctx):
    return {"templates": [PLAN]}


async def check_credential(params, ctx):
    if params.get("credentialId") != "apiKey":
        raise PluginError("invalid_data", f"fake-source-py has no credential {params.get('credentialId')}", code="unknown_credential")
    return {"status": "unknown", "message": "fake-source-py does not check keys"}


async def command(params, ctx):
    args = params.get("arguments") or {}
    name = params.get("id")
    if name == "fake.env":
        return {"env": dict(os.environ), "cwd": os.getcwd(), "plugin": ctx.plugin}
    if name == "fake.sleep":
        loop = asyncio.get_running_loop()
        until = loop.time() + args.get("ms", 60_000) / 1000
        while loop.time() < until:
            try:
                await asyncio.sleep(until - loop.time())
            except asyncio.CancelledError:
                if not args.get("ignoreCancel"):
                    raise
                # Keeps sleeping through cancellation, as a misbehaving plugin would.
        return {"slept": args.get("ms")}
    if name == "fake.stdout":
        print("print from fake-source-py")
        sys.stdout.write("sys.stdout from fake-source-py\n")
        os.write(1, b"fd 1 from fake-source-py\n")
        return {"wrote": True}
    if name == "fake.fetch":
        response = await ctx.fetch(args["url"], inject=args.get("inject"))
        if args.get("check"):
            response.raise_for_status()
        return {"status": response.status, "body": response.text()}
    if name == "fake.kernel":
        try:
            return {"result": await ctx.request(args["method"], args.get("params"))}
        except Exception as error:  # noqa: BLE001
            return {"result": {"error": {"category": getattr(error, "category", "plugin_error"), "message": str(error)}}}
    if name == "fake.crash":
        os._exit(args.get("code", 3))
    raise PluginError("unsupported", f"fake-source-py has no command {name}", code="unknown_command")


if __name__ == "__main__":
    sys.exit(run_plugin(
        methods={"source.discover": discover, "source.parseIds": parse_ids, "source.resolve": resolve,
                 "source.checkCredential": check_credential, "command.run": command},
        capabilities={"fake": True, "runtime": "python"},
    ))
