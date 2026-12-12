import { parseRegionGeometry, type RegionGeometry } from "./regionGeometry";

export const boundsFields = ["west", "south", "east", "north"] as const;
export type BoundsField = typeof boundsFields[number];
export type BoundsInputIssue =
  | "missing"
  | "not-finite"
  | "longitude-range"
  | "latitude-range"
  | "supported-latitude"
  | "longitude-order"
  | "latitude-order"
  | "longitude-span"
  | "geometry";

export type BoundsInputIssues = Partial<Record<BoundsField, BoundsInputIssue>>;
export type BoundsInputValidation =
  | { ok: true; geometry: RegionGeometry }
  | { ok: false; issues: BoundsInputIssues; detail?: string };

/** Input feedback only; the shared parser remains the authority for geometry. */
export function validateBoundsInput(input: readonly string[]): BoundsInputValidation {
  const values = boundsFields.map((_, index) => Number(input[index]?.trim()));
  const issues: BoundsInputIssues = {};

  boundsFields.forEach((field, index) => {
    if (!input[index]?.trim()) issues[field] = "missing";
    else if (!Number.isFinite(values[index])) issues[field] = "not-finite";
    else if (index % 2 === 0 && Math.abs(values[index]) > 180) issues[field] = "longitude-range";
    else if (index % 2 === 1 && Math.abs(values[index]) > 90) issues[field] = "latitude-range";
    // The current shared parser supports latitude only through ±85°.
    else if (index % 2 === 1 && Math.abs(values[index]) > 85) issues[field] = "supported-latitude";
  });

  if (!issues.west && !issues.east) {
    if (values[0] >= values[2]) issues.west = issues.east = "longitude-order";
    else if (values[2] - values[0] > 180) issues.west = issues.east = "longitude-span";
  }
  if (!issues.south && !issues.north && values[1] >= values[3]) {
    issues.south = issues.north = "latitude-order";
  }
  if (Object.keys(issues).length) return { ok: false, issues };

  try {
    return { ok: true, geometry: parseRegionGeometry(values) };
  } catch (reason) {
    return {
      ok: false,
      issues: Object.fromEntries(boundsFields.map((field) => [field, "geometry"])) as BoundsInputIssues,
      detail: reason instanceof Error ? reason.message : String(reason),
    };
  }
}

export type RegionJsonIssue = "missing" | "syntax" | "coordinates" | "vertices" | "longitude-span" | "geometry";
export type RegionJsonValidation =
  | { ok: true; geometry: RegionGeometry }
  | { ok: false; issue: RegionJsonIssue; detail?: string };

export function validateRegionJsonInput(input: string): RegionJsonValidation {
  if (!input.trim()) return { ok: false, issue: "missing" };

  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch (reason) {
    return { ok: false, issue: "syntax", detail: reason instanceof Error ? reason.message : String(reason) };
  }

  try {
    return { ok: true, geometry: parseRegionGeometry(value) };
  } catch (reason) {
    const detail = reason instanceof Error ? reason.message : String(reason);
    const issue = detail.includes("WGS84") ? "coordinates"
      : detail.includes("至少需要三个") ? "vertices"
      : detail.includes("经度跨度") ? "longitude-span"
      : "geometry";
    return { ok: false, issue, detail };
  }
}
