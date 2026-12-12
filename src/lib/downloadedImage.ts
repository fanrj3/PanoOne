import { invoke } from "./invoke";
import type { JobSnapshot } from "../models/downloadSnapshot";
import type { ActivityDatasetBrowseResult } from "../stores/activityDataset";

type ManifestRow = ActivityDatasetBrowseResult["rows"][number];

export type DownloadedImage = {
  path: string;
  /** Present when the image came from the run manifest. */
  panoid?: string;
};

/**
 * The manifest's last rows, newest last. A Kernel ID task keeps the folder's
 * earlier records at the top of the manifest and writes its own rows after them,
 * so a run's rows are at the end: the last page (the command clamps the page
 * number) holds them.
 */
async function latestManifestRows(manifestPath: string): Promise<ManifestRow[]> {
  const result = await invoke<ActivityDatasetBrowseResult>("browse_dataset_manifest", {
    request: {
      manifestPath,
      filter: { query: "", status: "all", depthMapStatus: "all", missingOnly: false },
      page: Number.MAX_SAFE_INTEGER,
      pageSize: 200,
    },
  });
  return result.rows;
}

const rowFor = (id: string) => (row: ManifestRow) => row.sourceId === id || row.panoid === id;

/**
 * An image a finished run wrote or found on disk. Kernel acquisitions do not
 * report previewImagePath, so the run manifest is read instead. With `id`, the
 * row for that ID wins; otherwise the run's last image.
 */
export async function findDownloadedImage(
  snapshot: Pick<JobSnapshot, "previewImagePath" | "manifestPath">,
  id?: string,
): Promise<DownloadedImage | null> {
  if (snapshot.previewImagePath) return { path: snapshot.previewImagePath };
  if (!snapshot.manifestPath) return null;
  const latestFirst = (await latestManifestRows(snapshot.manifestPath)).filter((candidate) => candidate.exists && candidate.absolutePath
    && (candidate.status === "success" || candidate.status === "exists")).reverse();
  const row = (id ? latestFirst.find(rowFor(id)) : undefined) ?? latestFirst[0];
  return row ? { path: row.absolutePath, panoid: row.sourceId || row.panoid || undefined } : null;
}

/** Opens an image of a finished run in the viewer, or its folder when no image can be found. */
export function openDownloadedImage(
  snapshot: Pick<JobSnapshot, "previewImagePath" | "manifestPath">,
  openViewer: (path: string) => void,
  openFolder?: () => void,
): void {
  void findDownloadedImage(snapshot)
    .then((image) => { if (image) openViewer(image.path); else openFolder?.(); })
    .catch(() => openFolder?.());
}

/** Folder that holds a file, for "Show in folder". */
export function parentDirectory(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const at = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return at > 0 ? trimmed.slice(0, at) : trimmed;
}
