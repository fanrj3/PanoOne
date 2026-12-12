"""Capture counts per calendar day or month, for the capture-time heatmap.

Each record counts once under "YYYY-MM-DD" when its capture day is known, or
"YYYY-MM" when only the month is (sources that date by month); records without a month are
not counted. The time comes from the source catalog (design §9.2).
"""

from collections import Counter

from source_catalog import time as record_time


def capture_label(row):
    provider = row.get("provider") or row.get("source")
    parts = record_time(row, provider)
    if parts is None:
        # Flat rows may keep year and month at the top level.
        year, month = row.get("year"), row.get("month")
        if isinstance(year, int) and isinstance(month, int) and 1 <= month <= 12:
            return f"{year:04d}-{month:02d}"
        return None
    year, month, day, _ = parts
    if month is None:
        return None
    return f"{year:04d}-{month:02d}-{day:02d}" if day is not None else f"{year:04d}-{month:02d}"


class CaptureCalendar:
    """Counts capture labels as records stream past."""

    def __init__(self):
        self.counts = Counter()

    def add(self, row):
        label = capture_label(row)
        if label is not None:
            self.counts[label] += 1

    def result(self):
        return dict(sorted(self.counts.items()))


def capture_dates(records):
    calendar = CaptureCalendar()
    for row in records:
        calendar.add(row)
    return calendar.result()
