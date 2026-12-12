"""Resolves the bundled CPython's packages into scripts/python-runtime/lock.json.

The data engine runs on a bundled python-build-standalone CPython (design
§7.3, K3) with packages installed at build time from pinned wheels. One lock
covers every platform the app ships on, so pip's resolver (which evaluates
markers for the machine it runs on) is not used: this script reads PyPI's
JSON API, resolves mapillary-runtime/requirements.txt and requirements.in
for each target, and records one wheel per package and target with its
SHA-256. build.mjs downloads and installs exactly those files.

The resolver is greedy: each package gets the newest release that satisfies
every requirement seen so far and has a wheel for every target that needs it.
A conflict is reported rather than backtracked; pin the package in
requirements.in to settle it.

    python scripts/python-runtime/lock.py [--check]

--check exits 1 when lock.json does not match what this script would write
(it still reads PyPI, so the newest releases may differ). Needs `packaging`.
"""

import argparse
import email.parser
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path

from packaging.markers import default_environment
from packaging.requirements import Requirement
from packaging.specifiers import SpecifierSet
from packaging.tags import compatible_tags, cpython_tags, mac_platforms
from packaging.utils import canonicalize_name, parse_wheel_filename
from packaging.version import InvalidVersion, Version

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
LOCK = HERE / "lock.json"
SOURCES = [ROOT / "mapillary-runtime" / "requirements.txt", HERE / "requirements.in"]
PYTHON = (3, 12)

# The newest systems the wheels may need: macOS 15 on Apple silicon (pyexiv2's
# arm64 wheels need it, and the PyInstaller build, run with pip on macOS 15,
# already shipped them) and glibc 2.28 (manylinux_2_28) on Linux; Windows
# wheels are win_amd64.
LINUX_PLATFORMS = [f"manylinux_2_{minor}_x86_64" for minor in range(28, 16, -1)] + ["manylinux2014_x86_64", "manylinux2010_x86_64", "manylinux1_x86_64"]
TARGETS = {
    "win32-x64": {
        "platforms": ["win_amd64"],
        "markers": {"sys_platform": "win32", "platform_system": "Windows", "os_name": "nt", "platform_machine": "AMD64"},
    },
    "darwin-arm64": {
        "platforms": list(mac_platforms((15, 0), "arm64")),
        "markers": {"sys_platform": "darwin", "platform_system": "Darwin", "os_name": "posix", "platform_machine": "arm64"},
    },
    "linux-x64": {
        "platforms": LINUX_PLATFORMS,
        "markers": {"sys_platform": "linux", "platform_system": "Linux", "os_name": "posix", "platform_machine": "x86_64"},
    },
}


def target_tags(platforms):
    """Tags a wheel may carry for CPython 3.12 on these platforms, best first."""
    interpreter = f"cp{PYTHON[0]}{PYTHON[1]}"
    return [str(tag) for tag in [*cpython_tags(PYTHON, [interpreter], platforms), *compatible_tags(PYTHON, interpreter, platforms)]]


def marker_environment(target):
    environment = default_environment()
    environment.update({
        "python_version": f"{PYTHON[0]}.{PYTHON[1]}",
        "python_full_version": f"{PYTHON[0]}.{PYTHON[1]}.0",
        "implementation_name": "cpython",
        "platform_python_implementation": "CPython",
        **TARGETS[target]["markers"],
    })
    return environment


def supports_python(file):
    """Whether a file's Requires-Python admits the bundled CPython."""
    try:
        return not file.get("requires_python") or SpecifierSet(file["requires_python"]).contains(f"{PYTHON[0]}.{PYTHON[1]}.0")
    except Exception:
        return False


def best_wheel(files, tags):
    """The file whose most specific tag ranks best for a target, or None."""
    rank = {tag: index for index, tag in enumerate(tags)}
    best = None
    for file in files:
        if file.get("packagetype") != "bdist_wheel" or file.get("yanked") or not supports_python(file):
            continue
        try:
            _, _, _, wheel_tags = parse_wheel_filename(file["filename"])
        except Exception:
            continue
        score = min((rank[str(tag)] for tag in wheel_tags if str(tag) in rank), default=None)
        if score is not None and (best is None or score < best[0]):
            best = (score, file)
    return best[1] if best else None


DIRECTIVES = ("--no-deps", "--sdist", "--build-only")


def read_requirements(path):
    """(Requirement, flags) pairs. A line may start with directives:

    --no-deps     install the package without its dependencies
    --sdist       the package publishes no wheels; build its source release at
                  build time (pure-Python packages only: no compiler is used)
    --build-only  needed to build --sdist packages, then removed
    """
    result = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        flags = set()
        while line.startswith("--"):
            directive, _, line = line.partition(" ")
            if directive not in DIRECTIVES:
                raise SystemExit(f"{path.name}: unknown directive {directive}")
            flags.add(directive[2:])
            line = line.strip()
        result.append((Requirement(line), flags))
    return result


class PyPI:
    def __init__(self, fetch=None, fetch_text=None):
        self.fetch = fetch or self._fetch
        self.fetch_text = fetch_text or self._fetch_text
        self.cache = {}

    @staticmethod
    def _fetch(url):
        request = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "panoone-python-runtime-lock"})
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.load(response)

    @staticmethod
    def _fetch_text(url):
        request = urllib.request.Request(url, headers={"User-Agent": "panoone-python-runtime-lock"})
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return response.read().decode("utf-8")
        except urllib.error.HTTPError as error:
            if error.code == 404:
                return None
            raise

    def requires(self, name, version, wheel):
        """Requires-Dist of a release: from the wheel's own METADATA (PEP 658), which
        PyPI serves beside the wheel; the JSON API's requires_dist is sometimes empty."""
        key = ("requires", name, version)
        if key not in self.cache:
            metadata = self.fetch_text(wheel["url"] + ".metadata") if wheel else None
            if metadata is not None:
                self.cache[key] = email.parser.Parser().parsestr(metadata, headersonly=True).get_all("Requires-Dist") or []
            else:
                self.cache[key] = self.release(name, version)["info"].get("requires_dist") or []
        return self.cache[key]

    def project(self, name):
        key = ("project", name)
        if key not in self.cache:
            self.cache[key] = self.fetch(f"https://pypi.org/pypi/{name}/json")
        return self.cache[key]

    def release(self, name, version):
        key = ("release", name, version)
        if key not in self.cache:
            self.cache[key] = self.fetch(f"https://pypi.org/pypi/{name}/{version}/json")
        return self.cache[key]


def source_release(files):
    return next((file for file in files if file.get("packagetype") == "sdist" and not file.get("yanked") and supports_python(file)), None)


def file_entry(file):
    return {"file": file["filename"], "url": file["url"], "sha256": file["digests"]["sha256"], "size": file["size"]}


class Resolver:
    def __init__(self, pypi):
        self.pypi = pypi
        self.tags = {target: target_tags(spec["platforms"]) for target, spec in TARGETS.items()}
        self.environments = {target: marker_environment(target) for target in TARGETS}
        self.pins = {}  # name -> {"version", "targets", "flags", "files", "extras"}
        self.declared = {}  # name -> directives from the requirement files, wherever the package is reached

    def _candidates(self, name):
        releases = self.pypi.project(name)["releases"]
        versions = []
        for text, files in releases.items():
            try:
                version = Version(text)
            except InvalidVersion:
                continue
            if version.is_prerelease or not files or all(file.get("yanked") for file in files):
                continue
            versions.append((version, files))
        return sorted(versions, key=lambda item: item[0], reverse=True)

    def _available(self, files, targets, flags):
        if "sdist" in flags:
            return source_release(files) is not None
        return all(best_wheel(files, self.tags[target]) for target in targets)

    def _choose(self, name, specifier, targets, flags):
        for version, files in self._candidates(name):
            if specifier.contains(version, prereleases=False) and self._available(files, targets, flags):
                return str(version), files
        if "sdist" in flags:
            raise SystemExit(f"No release of {name} matching '{specifier or '*'}' has a source release")
        raise SystemExit(f"No release of {name} matching '{specifier or '*'}' has wheels for {', '.join(sorted(targets))} "
                         f"on CPython {PYTHON[0]}.{PYTHON[1]}; if it publishes no wheels at all, mark it --sdist in requirements.in")

    def add(self, requirement, targets, flags=frozenset(), parent=None):
        targets = {target for target in targets if requirement.marker is None or requirement.marker.evaluate(self.environments[target])}
        if not targets:
            return
        name = canonicalize_name(requirement.name)
        flags = set(flags) | self.declared.get(name, set())
        pin = self.pins.get(name)
        if pin is None:
            version, files = self._choose(name, requirement.specifier, targets, flags)
            pin = self.pins[name] = {"version": version, "targets": set(), "flags": set(flags), "files": files, "extras": set()}
        elif not requirement.specifier.contains(Version(pin["version"]), prereleases=True):
            raise SystemExit(f"{name} {pin['version']} was chosen, but {parent or 'a top-level requirement'} needs '{requirement.specifier}'; pin {name} in requirements.in")
        pin["flags"] |= set(flags)
        new_targets = targets - pin["targets"]
        new_extras = set(requirement.extras) - pin["extras"]
        if new_targets and not self._available(pin["files"], pin["targets"] | new_targets, pin["flags"]):
            raise SystemExit(f"{name} {pin['version']} has no wheel for {', '.join(sorted(new_targets))}; pin another version in requirements.in")
        pin["targets"] |= new_targets
        pin["extras"] |= new_extras
        if "no-deps" in pin["flags"] or not (new_targets or new_extras):
            return
        wheel = None if "sdist" in pin["flags"] else best_wheel(pin["files"], self.tags[sorted(pin["targets"])[0]])
        for text in self.pypi.requires(name, pin["version"], wheel):
            dependency = Requirement(text)
            for target in sorted(pin["targets"]):
                environment = self.environments[target]
                if dependency.marker is not None:
                    extras = pin["extras"] or {""}
                    if not any(dependency.marker.evaluate({**environment, "extra": extra}) for extra in extras):
                        continue
                self.add(Requirement(str(dependency).split(";", 1)[0]), {target}, parent=f"{name} {pin['version']}")

    def lock(self):
        packages = []
        for name in sorted(self.pins):
            pin = self.pins[name]
            entry = {"name": name, "version": pin["version"]}
            if "sdist" in pin["flags"]:
                entry["targets"] = sorted(pin["targets"])
                entry["sdist"] = file_entry(source_release(pin["files"]))
            else:
                entry["wheels"] = {target: file_entry(best_wheel(pin["files"], self.tags[target])) for target in sorted(pin["targets"])}
            for flag, key in (("no-deps", "noDeps"), ("build-only", "buildOnly")):
                if flag in pin["flags"]:
                    entry[key] = True
            packages.append(entry)
        return packages


def resolve(pypi=None, sources=SOURCES):
    resolver = Resolver(pypi or PyPI())
    requirements = [entry for source in sources for entry in read_requirements(source)]
    for requirement, flags in requirements:
        resolver.declared.setdefault(canonicalize_name(requirement.name), set()).update(flags)
    for requirement, flags in requirements:
        resolver.add(requirement, set(TARGETS), flags=flags)
    return resolver.lock()


def download_sizes(lock):
    """Bytes build.mjs downloads for each target's packages."""
    sizes = {}
    for target in TARGETS:
        total = 0
        for package in lock["packages"]:
            if target in package.get("wheels", {}):
                total += package["wheels"][target]["size"]
            elif target in package.get("targets", []):
                total += package["sdist"]["size"]
        sizes[target] = total
    return sizes


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="exit 1 when lock.json is not what this script would write")
    options = parser.parse_args()
    existing = json.loads(LOCK.read_text(encoding="utf-8")) if LOCK.is_file() else {}
    lock = {
        "comment": "Generated by scripts/python-runtime/lock.py from mapillary-runtime/requirements.txt and requirements.in; cpython is pinned by hand.",
        "cpython": existing.get("cpython"),
        "python": f"{PYTHON[0]}.{PYTHON[1]}",
        "packages": resolve(),
    }
    text = json.dumps(lock, indent=2) + "\n"
    if options.check:
        if LOCK.is_file() and LOCK.read_text(encoding="utf-8").replace("\r\n", "\n") == text:
            print("lock.json is current")
            return 0
        print("lock.json is out of date: run python scripts/python-runtime/lock.py", file=sys.stderr)
        return 1
    LOCK.write_text(text, encoding="utf-8", newline="\n")
    print(json.dumps({"packages": len(lock["packages"]), "downloadBytes": download_sizes(lock)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
