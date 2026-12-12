import type { AreaJobSnapshot } from "./areaJobSnapshot";
import type { JobSnapshot } from "./downloadSnapshot";

export type DesktopTaskProgress = {
  kind: "download" | "area";
  state: string;
  stage: string;
  total: number;
  completed: number;
  percent: number;
};

function progressPercent(completed: number, total: number) {
  return total ? Math.min(100, Math.round((completed / total) * 100)) : 0;
}

export function imageDownloadProgress(snapshot: JobSnapshot): DesktopTaskProgress {
  return {
    kind: "download",
    state: snapshot.state,
    stage: snapshot.stage,
    total: snapshot.total,
    completed: snapshot.completed,
    percent: progressPercent(snapshot.completed, snapshot.total),
  };
}

export function areaDownloadProgress(snapshot: AreaJobSnapshot): DesktopTaskProgress {
  const total = snapshot.progress.totalLocations;
  const completed = snapshot.progress.checkedLocations;
  return {
    kind: "area",
    state: snapshot.state,
    stage: snapshot.stage,
    total,
    completed,
    percent: progressPercent(completed, total),
  };
}

export function isActiveDesktopProgress(progress: DesktopTaskProgress | null) {
  return !!progress && ["queued", "running", "cancelling"].includes(progress.state);
}

export function selectDesktopTaskProgress(
  download: DesktopTaskProgress | null,
  area: DesktopTaskProgress | null,
  preferArea: boolean,
) {
  const downloadActive = isActiveDesktopProgress(download);
  const areaActive = isActiveDesktopProgress(area);
  if (downloadActive && areaActive) return preferArea ? area : download;
  if (areaActive) return area;
  if (downloadActive) return download;
  return preferArea ? area ?? download : download ?? area;
}
