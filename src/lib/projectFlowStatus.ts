import type { MetadataWorkspaceData, SessionDownload } from "../models/metadataSession";

/**
 * Where the open project stands on each data-pipeline page, for the sidebar.
 * `null` everywhere means "not started"; the whole snapshot is `null` when no project is open.
 */
export type ProjectFlowStatus = {
  /** Metadata batches collected into the project. */
  batches: number;
  /** Records kept by the selected (or latest) processing result. */
  processedRecords: number | null;
  /** Images on disk from the latest project download. */
  downloadedImages: number | null;
  downloading: boolean;
};

type Listener = () => void;

let snapshot: ProjectFlowStatus | null = null;
const listeners = new Set<Listener>();

function same(a: ProjectFlowStatus | null, b: ProjectFlowStatus | null) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.batches === b.batches && a.processedRecords === b.processedRecords
    && a.downloadedImages === b.downloadedImages && a.downloading === b.downloading;
}

export const projectFlowStatusStore = {
  subscribe(listener: Listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  getSnapshot() {
    return snapshot;
  },
  set(next: ProjectFlowStatus | null) {
    if (same(snapshot, next)) return;
    snapshot = next;
    listeners.forEach((listener) => listener());
  },
};

function savedImageCount(download: SessionDownload | undefined): number | null {
  const saved = download?.snapshot;
  if (!saved) return null;
  const count = Number(saved.success ?? 0) + Number(saved.exists ?? 0);
  return Number.isFinite(count) && count > 0 ? count : null;
}

export function projectFlowStatusFor(
  workspace: MetadataWorkspaceData | null,
  live: { downloading: boolean; downloads: SessionDownload[] },
): ProjectFlowStatus | null {
  if (!workspace) return null;
  const revisions = workspace.manifest.revisions || [];
  const processed = revisions.find((item) => item.id === workspace.revision) ?? revisions[revisions.length - 1];
  const latestDownload = live.downloads[live.downloads.length - 1];
  return {
    batches: workspace.manifest.batches.length,
    processedRecords: processed ? processed.summary.count : null,
    downloadedImages: savedImageCount(latestDownload),
    downloading: live.downloading,
  };
}
