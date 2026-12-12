from panoon_sdk import Operation, parameter, read_json
from .selection import annotate_selected


def prepare_selection(params, context):
    context.data["settings"] = read_json(context, "settings.json")


def select_capture_year(records, params, context):
    return annotate_selected(records, params["minimum_year"], context.data["settings"]["label"])


def register_operations(register):
    register(Operation(
        name="user_capture_year",
        labels=("拍摄年份选择", "Capture year selection", "Selección por año", "撮影年の選択"),
        providers=("google", "mapillary"),
        execute=select_capture_year,
        prepare=prepare_selection,
        required_fields=("year",),
        defaults={"minimum_year": 2018},
        fields=(parameter("minimum_year", "起始年份", "number", min=1, max=9999, integer=True),),
        version="1.0.0",
    ))
