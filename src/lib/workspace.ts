/**
 * Named workspace layout.
 *
 * One workspace owns one folder below a user-chosen root. Images, Area
 * metadata, and exports land in `<root>/<name>/<section>`, and the desktop
 * backend creates the same sibling folders described by `WORKSPACE_FOLDERS`
 * in `src-tauri/src/lib.rs`.
 */

/** Folder used when a workspace name sanitizes to nothing. Mirrors the Rust backend. */
export const fallbackWorkspaceName = "workspace";

/** Folders the desktop backend creates in every workspace. Mirrors `WORKSPACE_FOLDERS` in Rust. */
export const workspaceFolders = ["images", "processed", "thumbnails", "metadata", "exports"] as const;

/** Workspace folders that own one kind of output. */
export const workspaceSections = ["images", "metadata", "exports"] as const;

export type WorkspaceSection = (typeof workspaceSections)[number];

/** Replace characters that are invalid in a Windows folder name, then drop trailing dots. */
export function sanitizeWorkspaceName(name: string): string {
  return name.trim().replace(/[<>:"/\\|?*]/g, "-").replace(/\.+$/, "");
}

/** Folder name for a workspace, falling back to `fallbackWorkspaceName` for blank input. */
export function workspaceFolderName(name: string): string {
  return sanitizeWorkspaceName(name) || fallbackWorkspaceName;
}

/** Absolute folder for one workspace, or "" when no root is set. */
export function workspaceDir(root: string, name: string): string {
  const cleanRoot = root.trim().replace(/[\\/]+$/, "");
  if (!cleanRoot) return "";
  const separator = cleanRoot.includes("\\") ? "\\" : "/";
  return `${cleanRoot}${separator}${workspaceFolderName(name)}`;
}

/** Absolute output directory for one workspace section, or "" when no root is set. */
export function workspaceSectionDir(root: string, name: string, section: WorkspaceSection): string {
  const workspace = workspaceDir(root, name);
  if (!workspace) return "";
  const separator = workspace.includes("\\") ? "\\" : "/";
  return `${workspace}${separator}${section}`;
}

/** Absolute image directory for a workspace on any supported OS, or "" when no root is set. */
export function workspaceImageDir(root: string, name: string): string {
  return workspaceSectionDir(root, name, "images");
}
