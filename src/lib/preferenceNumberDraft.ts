export type PreferenceNumberIssue = "required" | "number" | "range" | "step";

export type PreferenceNumberResult =
  | { ok: true; value: number }
  | { ok: false; issue: PreferenceNumberIssue };

/** Validate an editable preference without coercing an empty draft to zero. */
export function parsePreferenceNumberDraft(
  draft: string,
  min: number,
  max: number,
  step = 1,
): PreferenceNumberResult {
  const text = draft.trim();
  if (!text) return { ok: false, issue: "required" };
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    return { ok: false, issue: "number" };
  }
  const value = Number(text);
  if (!Number.isFinite(value)) return { ok: false, issue: "number" };
  if (value < min || value > max) return { ok: false, issue: "range" };
  const increment = (value - min) / step;
  // Decimal steps can introduce floating point error even for valid values.
  if (!Number.isFinite(increment) || Math.abs(increment - Math.round(increment)) > 1e-8) {
    return { ok: false, issue: "step" };
  }
  return { ok: true, value };
}
