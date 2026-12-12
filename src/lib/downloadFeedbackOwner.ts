export type DownloadFeedbackOwner = "project" | "external" | "unscoped";

/** Null means the selected project has no local run; undefined preserves standalone embedding. */
export function downloadFeedbackOwner(
  snapshotJobId: string,
  expectedJobId?: string | null,
  externalJobId?: string | null,
): DownloadFeedbackOwner | null {
  if (externalJobId && snapshotJobId === externalJobId) return "external";
  if (expectedJobId === undefined) return "unscoped";
  return expectedJobId && snapshotJobId === expectedJobId ? "project" : null;
}
