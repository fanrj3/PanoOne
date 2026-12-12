import argparse
import csv
import json
import os
from pathlib import Path
import subprocess


def main():
    parser = argparse.ArgumentParser(description="使用真实 Mapillary 服务验收 PanoOn 下载")
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--proxy-port", type=int)
    sources = parser.add_mutually_exclusive_group(required=True)
    sources.add_argument("--ids", nargs="+")
    sources.add_argument("--bbox", nargs=4, type=float)
    args = parser.parse_args()
    token = os.environ.get("MAPILLARY_ACCESS_TOKEN", "").strip()
    if not token:
        raise ValueError("需要设置 MAPILLARY_ACCESS_TOKEN")
    args.output.mkdir(parents=True, exist_ok=True)
    output = args.output.resolve()
    env = os.environ.copy()
    env["PANOON_CLI_CONFIG"] = str(output / "acceptance-cli-config.json")
    command = [str(args.cli.resolve()), "download", "--provider", "mapillary", "--output", str(output),
               "--naming-template", "{source_id}.jpg", "--workers", "16", "--timeout-secs", "30"]
    if args.proxy_port:
        command.extend(["--proxy-port", str(args.proxy_port)])
    if args.ids:
        command.extend(["--inline", " ".join(args.ids)])
    else:
        command.extend(["--bbox", ",".join(map(str, args.bbox)), "--mapillary-size", "256"])

    def run(extra):
        result = subprocess.run([*command, *extra], capture_output=True, text=True, encoding="utf-8", env=env)
        print(result.stdout.replace(token, "[redacted]"), flush=True)
        if result.returncode:
            raise RuntimeError(result.stderr.replace(token, "[redacted]"))
        return result.stdout

    if args.bbox:
        cancelled = run(["--cancel-after-ms", "1500"])
        if "state=cancelled" not in cancelled:
            raise AssertionError("取消验收需要区域任务在取消请求到达时仍在运行")
        run(["--resume"])
    else:
        run([])

    manifest = output / "download_manifest.csv"
    with manifest.open(encoding="utf-8-sig", newline="") as stream:
        rows = list(csv.DictReader(stream))
    if not rows:
        raise AssertionError("验收区域或 ID 列表需要包含可以下载的真实影像")
    if args.ids and {row["source_id"] for row in rows} != set(args.ids):
        raise AssertionError("清单中的 ID 与请求不一致")
    for row in rows:
        assert row["provider"] == "mapillary" and row["status"] in ("success", "exists"), row
        assert (output / row["filename"]).is_file()
        assert row["metadata_path"] == ""
        assert not (output / (row["filename"] + ".metadata.json")).exists()
        assert row["image_type"] in ("panorama", "perspective")
        assert int(row["width"]) > 0 and int(row["height"]) > 0
        if row["image_type"] == "panorama":
            assert int(row["width"]) == int(row["height"]) * 2
        if args.bbox:
            lon, lat = float(row["lon"]), float(row["lat"])
            west, south, east, north = args.bbox
            assert west <= lon <= east and south <= lat <= north
    run([])
    with manifest.open(encoding="utf-8-sig", newline="") as stream:
        repeated = list(csv.DictReader(stream))
    assert len(repeated) == len(rows) and all(row["status"] == "exists" for row in repeated)
    for path in output.rglob("*"):
        if path.is_file() and path.suffix in (".json", ".csv", ".txt"):
            assert token not in path.read_text(encoding="utf-8-sig"), str(path)
    report = {"images": len(rows), "imageTypes": sorted({row["image_type"] for row in rows}),
              "repeatedExists": len(repeated), "manifest": str(manifest), "rows": rows}
    (output / "acceptance-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"真实下载验收通过：{len(rows)} 张影像，重复下载和凭据检查通过", flush=True)


if __name__ == "__main__":
    main()
