import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from streetlevel.streetview.depth import parse


def decode_depth(request):
    depth = parse(request["payload"])
    values = np.asarray(depth.data, dtype=np.float64)
    if values.shape != (depth.height, depth.width) or depth.width < 1 or depth.height < 1:
        raise ValueError("Google 深度尺寸无效")
    valid = np.isfinite(values) & (values >= 0)
    if not np.any(valid):
        raise ValueError("Google 深度数据没有有效距离")
    minimum = float(values[valid].min())
    maximum = float(values[valid].max())
    destination = request.get("outputPath")
    if destination:
        # 灰度只用于预览；255 表示天空或无有效距离，0 到 254 表示近处到远处。
        preview = np.full(values.shape, 255, dtype=np.uint8)
        if maximum > minimum:
            preview[valid] = np.rint((values[valid] - minimum) * 254 / (maximum - minimum)).astype(np.uint8)
        else:
            preview[valid] = 0
        path = Path(destination)
        path.parent.mkdir(parents=True, exist_ok=True)
        Image.fromarray(preview).save(path, format="PNG")
    return {
        "width": depth.width,
        "height": depth.height,
        "minimumDistanceMeters": minimum,
        "maximumDistanceMeters": maximum,
        "validPixels": int(valid.sum()),
        "decoder": "streetlevel 0.12.13",
        "previewEncoding": "linear-min-max-0-254-invalid-255",
    }


def run_depth_decoder():
    for line in sys.stdin:
        request = json.loads(line)
        from runtime_logging import operation
        with operation("depth.decode"):
            result = decode_depth(request)
        print(json.dumps(result, allow_nan=False), flush=True)
