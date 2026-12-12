from dataclasses import dataclass

from operations import Operation


@dataclass(frozen=True)
class CameraSelection:
    camera_type: str


def select_camera_type(records, params, context):
    selection = CameraSelection(params["camera_type"])
    return [row for row in records if row["camera_type"] == selection.camera_type]


def register_operations(register):
    register(Operation(
        name="user_camera_type",
        labels=("相机类型筛选", "Camera type", "Tipo de cámara", "カメラタイプ"),
        providers=("mapillary",),
        api_version=1,
        version="1",
        required_fields=("camera_type",),
        defaults={"camera_type": "spherical"},
        fields=({
            "key": "camera_type",
            "label": "相机类型",
            "type": "choice",
            "choices": ["spherical", "perspective", "fisheye"],
        },),
        execute=select_camera_type,
    ))
