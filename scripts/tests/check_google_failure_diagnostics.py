import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mapillary-runtime"))

from sessions import create_batch, fetch_google, initialize_session, read_manifest, source_parameters


root = Path(sys.argv[2])
initialize_session(root)
manifest = read_manifest(root)
request = {
    "provider": "google", "serviceUrl": sys.argv[1], "strategy": "official-metadata",
    "crawlingDistanceMeters": 463,
    "boundsCoordinates": [[145.02, -37.83], [145.0201, -37.83], [145.0201, -37.8301], [145.02, -37.8301]],
}
batch = create_batch(root, manifest, request, source_parameters(request))
events = []


def emit(**event):
    events.append(event)


try:
    fetch_google(root, manifest, batch, request, emit)
except RuntimeError as error:
    message = str(error)
    assert "configuration-error" in message, message
    assert "GOOGLE_MAPS_API_KEY" in message, message
    assert "jobId=" in message, message
    assert "google-error.json" in message, message
    assert events
    print(message)
else:
    raise AssertionError("缺少 API key 的采集任务应当报告配置错误")
