import csv
import io
import json

from operations import API_VERSION, OPERATION_API_VERSION, Operation, OperationContext, OperationV2, field_value


def parameter(key, label, kind, **options):
    return {"key": key, "label": label, "type": kind, **options}


def read_json(context, path):
    return json.loads(context.read_file(path))


def read_csv(context, path):
    return list(csv.DictReader(io.StringIO(context.read_file(path))))


__all__ = ["API_VERSION", "OPERATION_API_VERSION", "Operation", "OperationV2", "OperationContext",
           "field_value", "parameter", "read_json", "read_csv"]
