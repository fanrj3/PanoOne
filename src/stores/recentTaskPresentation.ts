import type { RecentTaskSummary } from "./recentTasks";
import { formatBytes } from "../lib/uiFormatters";

export type RecentTaskPresentationLabels = {
  imageTitle: string;
  areaTitle: string;
  states: Readonly<Record<string, string>>;
  completedWithFailures?: string;
  total: string;
  success: string;
  failed: string;
  written: string;
  checked: string;
  unique: string;
  errors: string;
};

export function presentRecentTask(task: RecentTaskSummary, labels: RecentTaskPresentationLabels) {
  if (task.schemaVersion !== 2) {
    return { title: task.title, state: task.state, metrics: task.metrics };
  }
  const title = task.name?.trim() || (task.kind === "image" ? labels.imageTitle : labels.areaTitle);
  const partial = task.kind === "image" && task.statistics.failed > 0 && task.stateKey === "completed";
  const state = (partial ? labels.completedWithFailures : undefined) ?? labels.states[task.stateKey] ?? task.stateKey;
  const metrics = task.kind === "image" ? [
    { label: labels.total, value: task.statistics.total.toLocaleString() },
    { label: labels.success, value: task.statistics.success.toLocaleString() },
    { label: labels.failed, value: task.statistics.failed.toLocaleString() },
    { label: labels.written, value: formatBytes(task.statistics.bytesWritten) },
  ] : [
    { label: labels.checked, value: `${task.statistics.checkedLocations.toLocaleString()} / ${task.statistics.totalLocations.toLocaleString()}` },
    { label: labels.unique, value: task.statistics.uniquePanoIds.toLocaleString() },
    { label: labels.errors, value: task.statistics.errorCount.toLocaleString() },
  ];
  return { title, state, metrics };
}
