"""scripts/python-runtime/lock.py against a fake PyPI: tag selection, directives,
per-target markers and the metadata it reads dependencies from."""

import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python-runtime"))
import lock  # noqa: E402

ALL = set(lock.TARGETS)
WIN, MAC, LINUX = "win32-x64", "darwin-arm64", "linux-x64"


def wheel(name, version, tag="py3-none-any", requires_python=None, yanked=False):
    filename = f"{name}-{version}-{tag}.whl"
    return {"filename": filename, "url": f"https://files.example/{filename}", "digests": {"sha256": "a" * 64},
            "size": 100, "packagetype": "bdist_wheel", "requires_python": requires_python, "yanked": yanked}


def sdist(name, version):
    filename = f"{name}-{version}.tar.gz"
    return {"filename": filename, "url": f"https://files.example/{filename}", "digests": {"sha256": "b" * 64},
            "size": 7, "packagetype": "sdist", "requires_python": None, "yanked": False}


def native(name, version):
    """Wheels for every target the app ships on."""
    return [wheel(name, version, f"cp312-cp312-{platform}") for platform in ("win_amd64", "macosx_11_0_arm64", "manylinux_2_17_x86_64")]


class FakePyPI(lock.PyPI):
    """`projects` maps a name to {version: files}; `metadata` maps a wheel URL to its
    Requires-Dist (None serves a 404, so the JSON API's requires_dist is used)."""

    def __init__(self, projects, metadata=None, requires_dist=None):
        self.projects, self.metadata, self.requires_dist = projects, metadata or {}, requires_dist or {}
        self.fetched = []
        super().__init__(fetch=self._json, fetch_text=self._text)

    def _json(self, url):
        self.fetched.append(url)
        parts = url.removeprefix("https://pypi.org/pypi/").removesuffix("/json").split("/")
        if len(parts) == 1:
            return {"releases": self.projects[parts[0]]}
        return {"info": {"requires_dist": self.requires_dist.get(tuple(parts))}}

    def _text(self, url):
        self.fetched.append(url)
        requires = self.metadata.get(url.removesuffix(".metadata"))
        if requires is None:
            return None
        return "Metadata-Version: 2.1\nName: x\n" + "".join(f"Requires-Dist: {line}\n" for line in requires)


def resolve(text, pypi):
    with tempfile.TemporaryDirectory() as directory:
        source = Path(directory) / "requirements.in"
        source.write_text(text, encoding="utf-8")
        return {entry["name"]: entry for entry in lock.resolve(pypi, [source])}


class WheelSelectionTest(unittest.TestCase):
    def test_platform_wheel_ranks_above_pure_python_and_other_platforms_are_skipped(self):
        files = [wheel("numpy", "2.0"), *native("numpy", "2.0"), wheel("numpy", "2.0", "cp312-cp312-macosx_11_0_x86_64")]
        for target, platform in ((WIN, "win_amd64"), (MAC, "macosx_11_0_arm64"), (LINUX, "manylinux_2_17_x86_64")):
            chosen = lock.best_wheel(files, lock.target_tags(lock.TARGETS[target]["platforms"]))
            self.assertTrue(chosen["filename"].endswith(f"{platform}.whl"), (target, chosen["filename"]))

    def test_newer_systems_python_versions_and_yanked_files_are_not_chosen(self):
        mac = lock.target_tags(lock.TARGETS[MAC]["platforms"])
        linux = lock.target_tags(lock.TARGETS[LINUX]["platforms"])
        self.assertIsNone(lock.best_wheel([wheel("x", "1", "cp312-cp312-macosx_16_0_arm64")], mac))
        self.assertIsNone(lock.best_wheel([wheel("x", "1", "cp312-cp312-manylinux_2_34_x86_64")], linux))
        self.assertIsNone(lock.best_wheel([wheel("x", "1", "cp311-cp311-win_amd64")], lock.target_tags(["win_amd64"])))
        self.assertIsNone(lock.best_wheel([wheel("x", "1", requires_python=">=3.13")], linux))
        self.assertIsNone(lock.best_wheel([wheel("x", "1", yanked=True)], linux))
        self.assertIsNotNone(lock.best_wheel([wheel("x", "1", "cp312-abi3-manylinux_2_28_x86_64")], linux))


class RequirementsTest(unittest.TestCase):
    def test_directives_become_flags_and_unknown_ones_stop(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "requirements.in"
            source.write_text("# comment\n--no-deps streetlevel\n--sdist --no-deps Coordinates  # inline\nnumpy>=2\n", encoding="utf-8")
            parsed = [(str(requirement), flags) for requirement, flags in lock.read_requirements(source)]
            self.assertEqual(parsed, [("streetlevel", {"no-deps"}), ("Coordinates", {"sdist", "no-deps"}), ("numpy>=2", set())])
            source.write_text("--editable thing\n", encoding="utf-8")
            with self.assertRaises(SystemExit):
                lock.read_requirements(source)


class ResolverTest(unittest.TestCase):
    def test_markers_scope_dependencies_to_their_targets(self):
        pypi = FakePyPI({
            "alpha": {"2.0": [wheel("alpha", "2.0")]},
            "colorama": {"0.4": [wheel("colorama", "0.4")]},
            "gamma": {"1.0": native("gamma", "1.0")},
        }, metadata={wheel("alpha", "2.0")["url"]: ["colorama; sys_platform == 'win32'", "gamma>=1", "pytest; extra == 'test'"]})
        packages = resolve("alpha\n", pypi)
        self.assertEqual(sorted(packages), ["alpha", "colorama", "gamma"])
        self.assertEqual(sorted(packages["colorama"]["wheels"]), [WIN])
        self.assertEqual(sorted(packages["gamma"]["wheels"]), sorted(ALL))
        self.assertTrue(packages["gamma"]["wheels"][MAC]["file"].endswith("macosx_11_0_arm64.whl"))

    def test_newest_release_without_every_wheel_falls_back_to_an_older_one(self):
        newest = [wheel("delta", "3.0", f"cp312-cp312-{platform}") for platform in ("win_amd64", "macosx_16_0_arm64", "manylinux_2_17_x86_64")]
        pypi = FakePyPI({"delta": {"3.0": newest, "2.0": native("delta", "2.0"), "4.0rc1": native("delta", "4.0rc1")}})
        self.assertEqual(resolve("delta\n", pypi)["delta"]["version"], "2.0")

    def test_no_deps_sdist_and_build_only_are_recorded(self):
        pypi = FakePyPI({
            "streetlevel": {"1.0": [wheel("streetlevel", "1.0")]},
            "coordinates": {"0.1": [sdist("coordinates", "0.1")]},
            "setuptools": {"80.0": [wheel("setuptools", "80.0")]},
        }, requires_dist={("streetlevel", "1.0"): ["torch"]})
        packages = resolve("--no-deps streetlevel\n--sdist --no-deps coordinates\n--build-only --no-deps setuptools\n", pypi)
        self.assertEqual(sorted(packages), ["coordinates", "setuptools", "streetlevel"])
        self.assertTrue(packages["streetlevel"]["noDeps"])
        self.assertEqual(packages["coordinates"]["targets"], sorted(ALL))
        self.assertEqual(packages["coordinates"]["sdist"]["file"], "coordinates-0.1.tar.gz")
        self.assertNotIn("wheels", packages["coordinates"])
        self.assertTrue(packages["setuptools"]["buildOnly"])
        self.assertFalse(any("torch" in url for url in pypi.fetched))

    def test_declared_directives_apply_where_a_dependency_reaches_the_package(self):
        pypi = FakePyPI({
            "alpha": {"1.0": [wheel("alpha", "1.0")]},
            "coordinates": {"0.1": [sdist("coordinates", "0.1")]},
        }, metadata={wheel("alpha", "1.0")["url"]: ["Coordinates"]})
        packages = resolve("alpha\n--sdist --no-deps coordinates\n", pypi)
        self.assertIn("sdist", packages["coordinates"])

    def test_json_requires_dist_is_used_when_the_wheel_has_no_metadata_file(self):
        pypi = FakePyPI({"alpha": {"1.0": [wheel("alpha", "1.0")]}, "beta": {"1.0": [wheel("beta", "1.0")]}},
                        requires_dist={("alpha", "1.0"): ["beta"]})
        self.assertEqual(sorted(resolve("alpha\n", pypi)), ["alpha", "beta"])

    def test_a_conflict_is_reported_instead_of_backtracked(self):
        pypi = FakePyPI({"alpha": {"1.0": [wheel("alpha", "1.0")]}, "beta": {"2.0": [wheel("beta", "2.0")], "1.0": [wheel("beta", "1.0")]}},
                        metadata={wheel("alpha", "1.0")["url"]: ["beta<2"]})
        with self.assertRaises(SystemExit) as raised:
            resolve("beta\nalpha\n", pypi)
        self.assertIn("pin beta", str(raised.exception))

    def test_download_sizes_count_each_targets_files(self):
        packages = [{"name": "a", "wheels": {WIN: {"size": 5}, LINUX: {"size": 7}}}, {"name": "b", "targets": [WIN], "sdist": {"size": 3}}]
        self.assertEqual(lock.download_sizes({"packages": packages}), {WIN: 8, MAC: 0, LINUX: 7})


class LockFileTest(unittest.TestCase):
    def test_lock_pins_every_package_and_interpreter_for_every_target(self):
        data = json.loads(lock.LOCK.read_text(encoding="utf-8"))
        self.assertEqual(data["python"], "3.12")
        self.assertEqual(sorted(data["cpython"]["assets"]), sorted(ALL))
        for package in data["packages"]:
            files = list(package.get("wheels", {}).values()) + ([package["sdist"]] if "sdist" in package else [])
            covered = set(package.get("wheels", {})) | set(package.get("targets", []))
            self.assertTrue(covered, package["name"])
            for file in files:
                self.assertRegex(file["sha256"], r"^[0-9a-f]{64}$")
                self.assertTrue(file["url"].startswith("https://files.pythonhosted.org/"), file["url"])
        for asset in data["cpython"]["assets"].values():
            self.assertRegex(asset["sha256"], r"^[0-9a-f]{64}$")
            self.assertTrue(asset["url"].startswith("https://github.com/astral-sh/python-build-standalone/releases/download/"), asset["url"])


if __name__ == "__main__":
    unittest.main()
