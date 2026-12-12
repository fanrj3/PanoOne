export type RecentProject = {
  path: string;
  name: string;
  openedAt: number;
};

export const RECENT_PROJECTS_STORAGE_KEY = "panoon.recent-projects.v1";
export const MAX_RECENT_PROJECTS = 6;

function projectName(pathValue: string): string {
  const normalized = pathValue.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || normalized || "Project";
}

export function loadRecentProjects(storage: Storage | null = typeof window === "undefined" ? null : window.localStorage): RecentProject[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(RECENT_PROJECTS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) as unknown : null;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Partial<RecentProject> => !!item && typeof item === "object")
      .map((item) => ({
        path: typeof item.path === "string" ? item.path.trim() : "",
        name: typeof item.name === "string" ? item.name.trim() : "",
        openedAt: typeof item.openedAt === "number" && Number.isFinite(item.openedAt) ? item.openedAt : 0,
      }))
      .filter((item) => item.path)
      .sort((left, right) => right.openedAt - left.openedAt)
      .slice(0, MAX_RECENT_PROJECTS);
  } catch {
    return [];
  }
}

function persistRecentProjects(projects: RecentProject[], storage: Storage | null): RecentProject[] {
  const next = projects.slice(0, MAX_RECENT_PROJECTS);
  try {
    storage?.setItem(RECENT_PROJECTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage can be unavailable in browser previews; the in-memory result is still useful.
  }
  return next;
}

export function rememberRecentProject(pathValue: string, storage: Storage | null = typeof window === "undefined" ? null : window.localStorage): RecentProject[] {
  const path = pathValue.trim();
  if (!path) return loadRecentProjects(storage);
  const next: RecentProject = { path, name: projectName(path), openedAt: Date.now() };
  return persistRecentProjects([next, ...loadRecentProjects(storage).filter((item) => item.path !== path)], storage);
}

export function removeRecentProject(pathValue: string, storage: Storage | null = typeof window === "undefined" ? null : window.localStorage): RecentProject[] {
  return persistRecentProjects(loadRecentProjects(storage).filter((item) => item.path !== pathValue), storage);
}
