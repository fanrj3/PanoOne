import type { MetadataWorkspaceData } from "../models/metadataSession";
import { regionCounts, sourceRegionGeometry } from "./regionGeometry";

function formatTypes(types: Record<string, number>): string {
  return Object.entries(types)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, ratio]) => `${name} ${(ratio * 100).toFixed(1)}%`)
    .join(", ");
}

function formatCoverage(types: Record<string, number>): string {
  const coverage = Object.values(types).reduce((total, ratio) => total + ratio, 0);
  return `${(coverage * 100).toFixed(1)}%`;
}

function formatExample(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  const compact = text.replace(/\s+/g, " ").replace(/\|/g, "\\|");
  return compact.length > 80 ? `${compact.slice(0, 77)}...` : compact;
}

function formatTimeRange(range: MetadataWorkspaceData["summary"]["timeRange"]): string {
  if (!range || !Number.isFinite(range.min) || !Number.isFinite(range.max)) return "";
  return `${new Date(range.min).toISOString()} .. ${new Date(range.max).toISOString()}`;
}

function formatSource(workspace: MetadataWorkspaceData): string {
  const source = workspace.source;
  if (source?.kind === "area") {
    const geometry = sourceRegionGeometry(source);
    if (geometry) {
      const counts = regionCounts(geometry);
      return `area with ${counts.polygons} polygons, ${counts.holes} holes and ${counts.vertices} vertices`;
    }
    if (source.bbox?.length === 4) return `area bbox [${source.bbox.join(", ")}]`;
    return "area";
  }
  if (source?.kind === "import") {
    const inputs = source.inputs?.map((item) => item.path) ?? [];
    return inputs.length ? `imported files: ${inputs.join(", ")}` : "imported metadata files";
  }
  return "";
}

export function buildSessionPrompt(workspace: MetadataWorkspaceData): string {
  const summary = workspace.summary;
  const provider = workspace.provider === "google" ? "Google Street View" : workspace.provider === "mapillary" ? "Mapillary" : "No metadata";
  const revision = workspace.manifest.revisions.find((item) => item.id === workspace.revision)?.name || workspace.revision;
  const lines = [
    "# Metadata processing request",
    "",
    "## Data overview",
    `- Task: ${workspace.manifest.name || workspace.workspaceDir} (${provider})`,
    `- Revision: ${revision}`,
    `- Records: ${summary.count} (unique IDs: ${summary.uniqueImages}, sequences: ${summary.sequenceCount})`,
  ];
  const timeRange = formatTimeRange(summary.timeRange);
  if (timeRange) lines.push(`- Time range (UTC): ${timeRange}`);
  const years = Object.entries(summary.years || {});
  if (years.length) lines.push(`- Years: ${years.map(([year, count]) => `${year}: ${count}`).join(", ")}`);
  const types = Object.entries(summary.types || {});
  if (types.length) lines.push(`- Image types: ${types.map(([type, count]) => `${type}: ${count}`).join(", ")}`);
  lines.push(`- Missing coordinates: ${summary.missingCoordinates}; missing dates: ${summary.missingDates}`);
  const source = formatSource(workspace);
  if (source) lines.push(`- Source: ${source}`);
  const files = Object.entries(workspace.files || {});
  if (files.length) {
    lines.push("- Files:");
    for (const [kind, path] of files) lines.push(`  - ${kind}: ${path}`);
  }
  if (workspace.fields?.length) {
    lines.push("", "## Field catalog", "| key | types | coverage | examples |", "| --- | --- | --- | --- |");
    for (const field of workspace.fields) {
      lines.push(`| ${field.key} | ${formatTypes(field.types)} | ${formatCoverage(field.types)} | ${field.examples.map(formatExample).join(", ")} |`);
    }
  }
  lines.push(
    "",
    "## Output format conventions",
    "- Output only JSON.",
    '- A processing plan must follow the PanoOn recipe schema: {"provider": "mapillary"|"google", "steps": [{"name": "...", ...}]}.',
    '- A key/value filter must be a condition array: [{"key": "...", "op": "==", "value": ..., "logic": "and"|"or"}].',
    "- Allowed operators: == != > >= < <= contains not_contains empty not_empty.",
    "- Do not add or modify image IDs; express uncertainty with empty/not_empty conditions.",
    "",
  );
  return lines.join("\n");
}
