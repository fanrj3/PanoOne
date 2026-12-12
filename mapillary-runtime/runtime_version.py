import json
import os
from pathlib import Path
import sys


def app_version():
    inherited = os.environ.get("PANOON_APP_VERSION", "").strip()
    if inherited:
        return inherited
    executable = Path(sys.executable).resolve()
    source = Path(__file__).resolve().parent.parent
    roots = [source, executable.parent, executable.parent.parent]
    # The bundled CPython (python-runtime/, marked by its runtime.json) sits in
    # the app's resources beside service-runtime/.
    if (source / "runtime.json").is_file():
        roots.append(source.parent)
    for root in roots:
        for manifest in (root / "package.json", root / "service-runtime" / "package.json"):
            try:
                version = json.loads(manifest.read_text(encoding="utf-8")).get("version")
                if isinstance(version, str) and version.strip():
                    return version.strip()
            except (OSError, ValueError, AttributeError):
                continue
    return "unknown"
