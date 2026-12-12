from panoon_sdk import Operation, parameter


def select_images(records, params, context):
    selected = []
    for row in records:
        if row["is_pano"] == params["keep_panorama"]:
            row["selection_note"] = "保留全景影像" if row["is_pano"] else "保留普通影像"
            selected.append(row)
    return selected


def register_operations(register):
    register(Operation(
        name="user_image_type_note",
        labels=("影像类型与说明", "Image type and note", "Tipo de imagen y nota", "画像形式と説明"),
        providers=("mapillary",),
        api_version=1,
        version="1.0.0",
        required_fields=("is_pano",),
        defaults={"keep_panorama": True},
        fields=(parameter("keep_panorama", "保留全景影像", "boolean"),),
        execute=select_images,
    ))
