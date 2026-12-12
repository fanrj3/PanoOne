def annotate_selected(records, minimum_year, label):
    return [dict(row, selection_label=label) for row in records if row["year"] >= minimum_year]
