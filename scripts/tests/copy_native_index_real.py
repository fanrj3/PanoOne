from pathlib import Path
import shutil
import sys

root = Path(__file__).resolve().parents[2]
source, destination = (Path(value).resolve() for value in sys.argv[1:])
assert source.is_relative_to(root / ".integration" / "download-index-tests")
assert destination.is_relative_to(root / ".integration" / "native-index-reader-real")
shutil.copytree(source, destination, copy_function=shutil.copy2)
for filename in source.rglob("*.jpg"):
    copied = destination / filename.relative_to(source)
    assert filename.stat().st_mtime_ns == copied.stat().st_mtime_ns
