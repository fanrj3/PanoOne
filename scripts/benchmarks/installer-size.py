"""Installer-size report for the bundled CPython (design §7.3 K3, §18).

Estimates what a Windows installer weighs with the bundled CPython in place of the
PyInstaller-frozen data engine, without building a new installer:

1. Unpack a released Tauri NSIS installer (solid LZMA) and map every installed file
   to its data block, so the frozen runtime it shipped can be measured exactly.
2. Compress, with the encoder settings NSIS uses (LZMA1, 8 MiB dictionary, normal
   mode, 64 fast bytes, bt4), the whole unpacked payload: it should come out within
   about 1% of the real installer, which checks the encoder settings.
3. Compress the frozen runtime and the built `python-runtime` resource the same way,
   with and without candidate trims, and report
   installer - frozen runtime + bundled runtime.

0.6.6's frozen runtime was built from a conda environment, so it also carries
packages the data engine does not use (MKL, Tk, matplotlib and others). The
`lockOnly` figure drops every package outside `scripts/python-runtime/lock.json`
and conda's Intel and Tk libraries: it is smaller than a clean PyInstaller build
would be, so the growth measured against it is an upper bound.

Usage:
  python -I scripts/benchmarks/installer-size.py --installer <PanoOne_x.y.z_x64-setup.exe>
      [--runtime src-tauri/binaries/python-runtime] [--out <file.json>]
"""

import argparse
import json
import lzma
import os
import re
import struct
import tempfile
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
NSIS_SIGNATURE = b"\xef\xbe\xad\xdeNullsoftInst"
EW_EXTRACTFILE = 20
FROZEN_DIR = "panoon-mapillary-runtime"
NSIS_DICT = 8 << 20
# Import names of locked packages whose distribution name differs.
IMPORT_NAMES = {"scikit_learn": "sklearn", "pillow": "pil", "pyyaml": "yaml", "python_dateutil": "dateutil",
                "attrs": "attr", "protobuf": "google", "rpds_py": "rpds"}
CONDA_LIBRARIES = re.compile(r"^(mkl_.*|libmmd|libifcoremd|libiomp.*|tcl86t|tk86t|libzmq.*|libsodium|krb5_64"
                             r"|gssapi64|zstd|libexpat|liblzma|libbz2|zlib)\.dll$", re.I)


def encoder():
    return lzma.LZMACompressor(format=lzma.FORMAT_RAW, filters=[{
        "id": lzma.FILTER_LZMA1, "dict_size": NSIS_DICT, "lc": 3, "lp": 0, "pb": 2,
        "mode": lzma.MODE_NORMAL, "nice_len": 64, "mf": lzma.MF_BT4, "depth": 0}])


def unpack(installer, payload_path):
    """Decompress the installer's data into payload_path and list its files."""
    data = installer.read_bytes()
    position = -1
    while True:
        position = data.find(NSIS_SIGNATURE, position + 1)
        if position < 0:
            raise SystemExit(f"{installer} is not an NSIS installer")
        if (position - 4) % 512 == 0:
            break
    start = position - 4
    flags, length_of_header, following = struct.unpack_from("<I4x12xII", data, start)
    compressed = following - 28 - (0 if flags & 4 else 4)  # FH_FLAGS_NO_CRC
    offset = start + 28
    if data[offset] in (0, 1) and data[offset + 1] == 0x5D:
        offset += 1  # x86 filter flag
    props, dict_size = data[offset], struct.unpack_from("<I", data, offset + 1)[0]
    if props != 0x5D:
        raise SystemExit(f"unexpected LZMA properties {props:#x}; is the installer LZMA-compressed?")
    decoder = lzma.LZMADecompressor(format=lzma.FORMAT_RAW, filters=[{
        "id": lzma.FILTER_LZMA1, "dict_size": dict_size, "lc": 3, "lp": 0, "pb": 2}])
    stream = memoryview(data)[offset + 5:start + 28 + compressed]
    with open(payload_path, "wb") as out:
        for index in range(0, len(stream), 4 << 20):
            out.write(decoder.decompress(stream[index:index + (4 << 20)]))
    payload = Path(payload_path).read_bytes()

    (header_length,) = struct.unpack_from("<I", payload, 0)
    if header_length != length_of_header:
        raise SystemExit("the installer is not solid-compressed")
    header = payload[4:4 + header_length]
    blocks = [struct.unpack_from("<II", header, 4 + 8 * index) for index in range(8)]
    entries_offset, entries = blocks[2]
    strings_offset = blocks[3][0]

    def string_at(index):  # Unicode NSIS 3 string table
        characters, at = [], strings_offset + 2 * index
        while True:
            (code,) = struct.unpack_from("<H", header, at)
            at += 2
            if code == 0:
                return "".join(characters)
            if code in (1, 2, 3, 4):  # language, shell folder, variable, skip
                (value,) = struct.unpack_from("<H", header, at)
                at += 2
                characters.append(chr(value) if code == 4 else f"${{{code}:{value & 0x7FFF}}}")
            else:
                characters.append(chr(code))

    base = 4 + header_length
    sizes, at = {}, base
    while at < len(payload):
        (size,) = struct.unpack_from("<I", payload, at)
        sizes[at - base] = size & 0x7FFFFFFF
        at += 4 + (size & 0x7FFFFFFF)
    if at != len(payload):
        raise SystemExit("the installer's data blocks do not add up")
    files = []
    for index in range(entries):
        which, *parameters = struct.unpack_from("<7i", header, entries_offset + 28 * index)
        if which == EW_EXTRACTFILE:
            name = re.sub(r"^\$\{\d:\d+\}\\?", "", string_at(parameters[1])).replace("/", "\\")
            files.append({"name": name, "offset": parameters[2], "size": sizes[parameters[2]]})
    return {"installerBytes": len(data), "compressedBytes": compressed, "payloadBytes": len(payload),
            "headerBytes": header_length, "dictSize": dict_size, "files": files}


def compressed_size(job):
    kind, source = job
    lzma_encoder, raw, out, started = encoder(), 0, 0, time.time()
    if kind == "payload":
        with open(source, "rb") as payload:
            while chunk := payload.read(8 << 20):
                raw += len(chunk)
                out += len(lzma_encoder.compress(chunk))
    elif kind == "blocks":
        path, offsets = source
        with open(path, "rb") as payload:
            (header_length,) = struct.unpack("<I", payload.read(4))
            for offset in offsets:
                payload.seek(4 + header_length + offset)
                prefix = payload.read(4)
                size = struct.unpack("<I", prefix)[0] & 0x7FFFFFFF
                raw += size
                out += len(lzma_encoder.compress(prefix + payload.read(size)))
    else:
        for path in source:
            chunk = Path(path).read_bytes()
            raw += len(chunk)
            out += len(lzma_encoder.compress(struct.pack("<I", len(chunk)) + chunk))
    out += len(lzma_encoder.flush())
    return {"files": len(source[1]) if kind == "blocks" else (len(source) if kind == "files" else None),
            "raw": raw, "compressed": out, "seconds": round(time.time() - started, 1)}


def is_pip(relative):
    parts = relative.split("/")
    if "site-packages" not in parts or len(parts) <= parts.index("site-packages") + 1:
        return False
    top = parts[parts.index("site-packages") + 1]
    return top == "pip" or top.startswith("pip-")


def has_bytecode(relative, path):
    if not relative.endswith(".py"):
        return False
    directory, name = os.path.split(path)
    return any(Path(directory, "__pycache__").glob(name[:-3] + ".cpython-*.pyc"))


def is_header(relative):
    return relative.startswith("python/include/")


TRIMS = {
    "none": lambda relative, path: False,
    "pip": lambda relative, path: is_pip(relative),
    "sources": has_bytecode,
    "headers": lambda relative, path: is_header(relative),
    "pip+sources+headers": lambda relative, path: is_pip(relative) or is_header(relative) or has_bytecode(relative, path),
}


def lock_only(files, lock_path):
    """Offsets of the frozen runtime's files that a lock-only build would keep."""
    locked = {entry["name"].lower().replace("-", "_") for entry in json.loads(lock_path.read_text(encoding="utf-8"))["packages"]}
    locked |= {IMPORT_NAMES.get(name, name) for name in locked}
    keep, dropped, seen = [], 0, set()
    for item in files:
        parts = item["name"].split("\\")
        if parts[0] != FROZEN_DIR or item["offset"] in seen:
            continue
        seen.add(item["offset"])
        if len(parts) == 3 and CONDA_LIBRARIES.match(parts[2]):
            dropped += item["size"]
            continue
        if len(parts) > 3 and parts[1] == "_internal":
            name = re.sub(r"(-[\d.]+)?\.(dist-info|libs|cp\d+-win_amd64\.pyd|pyd|py)$", "", parts[2]).lower().replace("-", "_")
            if name not in locked:
                dropped += item["size"]
                continue
        keep.append(item["offset"])
    return sorted(keep), dropped


def runtime_files(root, skip):
    picked = []
    for directory, subdirectories, names in os.walk(root):
        subdirectories.sort()
        for name in sorted(names):
            path = os.path.join(directory, name)
            if not skip(os.path.relpath(path, root).replace("\\", "/"), path):
                picked.append(path)
    return picked


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--installer", type=Path, required=True)
    parser.add_argument("--runtime", type=Path, default=ROOT / "src-tauri" / "binaries" / "python-runtime")
    parser.add_argument("--out", type=Path)
    options = parser.parse_args()
    manifest = json.loads((options.runtime / "runtime.json").read_text(encoding="utf-8"))

    with tempfile.TemporaryDirectory(prefix="panoone-installer-size-") as scratch:
        payload = os.path.join(scratch, "payload.bin")
        listing = unpack(options.installer, payload)
        folders = {}
        for item in listing["files"]:
            top = item["name"].split("\\")[0] if "\\" in item["name"] else "(top level)"
            folder = folders.setdefault(top, {"files": 0, "raw": 0, "offsets": set()})
            folder["files"] += 1
            if item["offset"] not in folder["offsets"]:
                folder["offsets"].add(item["offset"])
                folder["raw"] += item["size"]
        frozen = sorted(folders.get(FROZEN_DIR, {"offsets": set()})["offsets"])
        if not frozen:
            raise SystemExit(f"{options.installer} has no {FROZEN_DIR}/")
        lean, dropped = lock_only(listing["files"], ROOT / "scripts" / "python-runtime" / "lock.json")
        jobs = {"installer": ("payload", payload), "frozen": ("blocks", (payload, frozen)),
                "frozen:lockOnly": ("blocks", (payload, lean))}
        for trim, skip in TRIMS.items():
            jobs[f"bundled:{trim}"] = ("files", runtime_files(options.runtime, skip))
        with ProcessPoolExecutor(max_workers=min(len(jobs), os.cpu_count() or 1)) as pool:
            sizes = dict(zip(jobs, pool.map(compressed_size, jobs.values())))

    installer = listing["installerBytes"]
    calibration = sizes["installer"]["compressed"] / listing["compressedBytes"]
    frozen_size, lean_size = sizes["frozen"]["compressed"], sizes["frozen:lockOnly"]["compressed"]
    bundled = {}
    for trim in TRIMS:
        size = sizes[f"bundled:{trim}"]
        estimate = installer - frozen_size + size["compressed"]
        bundled[trim] = {**size, "installerEstimate": estimate, "growth": round(estimate / installer - 1, 6),
                         "growthAgainstLockOnly": round((size["compressed"] - lean_size) / (installer - frozen_size + lean_size), 6)}
    report = {
        "installer": {"file": options.installer.name, "bytes": installer, "compressedBytes": listing["compressedBytes"],
                      "payloadBytes": listing["payloadBytes"], "dictSize": listing["dictSize"],
                      "folders": {name: {"files": value["files"], "raw": value["raw"]}
                                  for name, value in sorted(folders.items(), key=lambda kv: -kv[1]["raw"])}},
        "calibration": {"recompressed": sizes["installer"]["compressed"], "ratioToInstaller": round(calibration, 4)},
        "frozen": {"asShipped": sizes["frozen"], "lockOnly": {**sizes["frozen:lockOnly"], "droppedRaw": dropped}},
        "bundled": {"target": manifest["target"], "cpython": manifest["cpython"]["version"],
                    "packages": len(manifest["packages"]), "trims": bundled},
        "decisionPoint": 0.25,
    }
    if options.out:
        options.out.parent.mkdir(parents=True, exist_ok=True)
        options.out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    mib = 1 << 20
    print(f"{options.installer.name}: {installer / mib:.1f} MiB; recompressed payload {calibration:.1%} of the original")
    for label, key in (("frozen runtime as shipped", "frozen"), ("frozen runtime, lock only", "frozen:lockOnly")):
        print(f"{label:27s}: {sizes[key]['raw'] / mib:6.1f} MiB raw, {sizes[key]['compressed'] / mib:6.1f} MiB compressed")
    for trim, value in bundled.items():
        print(f"bundled, trimmed {trim:20s}: {value['raw'] / mib:6.1f} MiB raw, {value['compressed'] / mib:6.1f} MiB compressed, "
              f"installer {value['installerEstimate'] / mib:6.1f} MiB ({value['growth']:+.1%}; "
              f"{value['growthAgainstLockOnly']:+.1%} against lock only)")


if __name__ == "__main__":
    main()
