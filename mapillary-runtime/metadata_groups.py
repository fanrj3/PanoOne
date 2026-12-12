import copy
import hashlib
import json
import math
import heapq
from collections import Counter, defaultdict



GROUP_PREVIEW_LIMIT = 50
GROUP_MEMBER_PREVIEW_LIMIT = 100
GROUP_PAIR_PREVIEW_LIMIT = 100
GROUP_ID_PREVIEW_LIMIT = 200
EARTH_RADIUS = 6371008.8


def sample_groups(value):
    samples = value.get("sampleResults", []) if isinstance(value, dict) else []
    if not isinstance(samples, list):
        raise ValueError("sampleResults 必须为数组")
    result = []
    for sample in samples:
        if not isinstance(sample, dict) or not isinstance(sample.get("sampleId"), str) or not sample["sampleId"]:
            raise ValueError("采样关系缺少 sampleId")
        if not isinstance(sample.get("matches"), list):
            raise ValueError("采样关系缺少 matches 数组")
        for match in sample["matches"]:
            if (not isinstance(match, dict) or not isinstance(match.get("panoId"), str)
                    or not match["panoId"] or match.get("relation") not in ("current", "historic", "adjacent")):
                raise ValueError("采样关系包含无效影像身份或 relation")
        item = copy.deepcopy(sample)
        identity = json.dumps(sample, sort_keys=True, ensure_ascii=False, allow_nan=False).encode("utf-8")
        item.setdefault("groupId", "sample:" + hashlib.sha256(identity).hexdigest()[:24])
        if not isinstance(item["groupId"], str) or not item["groupId"]:
            raise ValueError("采样关系需要有效的 groupId")
        result.append(item)
    return result


def merge_samples(samples):
    result = {}
    for sample in samples:
        key = sample["groupId"]
        if key in result and result[key] != sample:
            raise ValueError("相同采样分组标识包含不同关系")
        result[key] = sample
    return [result[key] for key in sorted(result)]


def coordinates(row):
    location = row.get("location") or {}
    latitude = row.get("latitude", location.get("lat"))
    longitude = row.get("longitude", location.get("lng"))
    if row.get("location_source") in ("probe", "search", "default", "unknown"):
        return None
    for key, value, limit in (("latitude", latitude, 90), ("longitude", longitude, 180)):
        if (isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value)
                or abs(value) > limit or row.get("field_validity", {}).get(key) is False):
            return None
    return {"lat": latitude, "lng": longitude}


def distance(first, second):
    latitude, longitude = math.radians(first["lat"]), math.radians(first["lng"])
    other_latitude, other_longitude = math.radians(second["lat"]), math.radians(second["lng"])
    value = (math.sin((other_latitude - latitude) / 2) ** 2
             + math.cos(latitude) * math.cos(other_latitude) * math.sin((other_longitude - longitude) / 2) ** 2)
    return 2 * EARTH_RADIUS * math.asin(math.sqrt(min(1.0, max(0.0, value))))


def history_groups(records, samples):
    groups = {}

    def add(root, member, relation):
        if not isinstance(root, str) or not root or not isinstance(member, str) or not member:
            return
        group = groups.setdefault(root, {"groupId": "history:" + root, "rootPanoId": root, "matches": []})
        match = {"panoId": member, "relation": relation, "rootPanoId": root}
        if match not in group["matches"]:
            group["matches"].append(match)

    for sample in samples:
        root = sample.get("rootPanoId")
        for match in sample["matches"]:
            add(match.get("rootPanoId") or root, match["panoId"], match["relation"])
    for row in records:
        key = row.get("id", row.get("panoId", row.get("pano_id")))
        root = row.get("current_pano_id", row.get("_currentPanoId"))
        relation = row.get("capture_type", row.get("captureType"))
        if root and relation in ("current", "historic", "adjacent"):
            add(root, key, relation)
        for field, kind in (("historicPanoramas", "historic"), ("adjacentPanoramas", "adjacent")):
            for member in row.get(field) or []:
                member_id = member if isinstance(member, str) else member.get("panoId", member.get("id", member.get("pano_id")))
                add(key, key, "current")
                add(key, member_id, kind)
    for group in groups.values():
        group["matches"].sort(key=lambda item: (item["panoId"], item["relation"]))
    return [groups[key] for key in sorted(groups)]


def relation_document(records, samples):
    samples = merge_samples(samples)
    return {"version": 1, "sampleResults": samples, "historyGroups": history_groups(records, samples)}


def validate_relation_document(value):
    if not isinstance(value, dict) or value.get("version") != 1 or not isinstance(value.get("historyGroups"), list):
        raise ValueError("分组关系文件格式或版本不受支持")
    result = {"version": 1, "sampleResults": merge_samples(sample_groups(value)), "historyGroups": []}
    groups = {}
    for group in value["historyGroups"]:
        if not isinstance(group, dict) or not isinstance(group.get("groupId"), str) or not group["groupId"]:
            raise ValueError("历史关系缺少 groupId")
        checked = sample_groups({"sampleResults": [dict(group, sampleId=group["groupId"])]})[0]
        checked.pop("sampleId")
        existing = groups.setdefault(checked["groupId"], dict(checked, matches=[]))
        for match in checked["matches"]:
            if match not in existing["matches"]:
                existing["matches"].append(match)
    for group in groups.values():
        group["matches"].sort(key=lambda item: (item["panoId"], item["relation"]))
    result["historyGroups"] = [groups[key] for key in sorted(groups)]
    return result


def preview_groups(document):
    steps = document.get("steps", [])
    if not steps:
        return {}
    latest = steps[-1]
    groups = []
    for original in latest["groups"][:GROUP_PREVIEW_LIMIT]:
        limits = {"members": GROUP_MEMBER_PREVIEW_LIMIT, "pairs": GROUP_PAIR_PREVIEW_LIMIT,
                  **{key: GROUP_ID_PREVIEW_LIMIT for key in ("inputIds", "originalIds", "selectedIds", "selections", "excludedRelationIds", "excludedInputIds")}}
        group = {key: copy.deepcopy(value) for key, value in original.items() if key not in limits}
        selected = set(original["selectedIds"])
        counts, truncated = {}, []
        for key, limit in limits.items():
            values = original.get(key, [])
            counts[key] = len(values)
            if len(values) > limit:
                truncated.append(key)
            if key == "members":
                values = heapq.nsmallest(limit, values, key=lambda item: (item["id"] not in selected, item["id"]))
            elif key == "pairs":
                values = heapq.nsmallest(limit, values, key=lambda item: (not item.get("selected", False), item["oldestId"], item["newestId"]))
            elif key in ("inputIds", "originalIds"):
                values = heapq.nsmallest(limit, values, key=lambda item: (item not in selected, item))
            group[key] = copy.deepcopy(values[:limit])
        group.update(previewCounts=counts, truncatedFields=truncated,
                     membersTruncated="members" in truncated, pairsTruncated="pairs" in truncated)
        groups.append(group)
    return {"groupSummary": latest["summary"], "groups": groups,
            "groupCount": len(latest["groups"]), "groupsTruncated": len(latest["groups"]) > GROUP_PREVIEW_LIMIT}
