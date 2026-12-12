import { invoke } from "./invoke";

export function parentFolder(path: string) {
  const index = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return index > 0 ? path.slice(0, index) : path;
}

/** Opens the folder that holds a file the person just saved. */
export async function showInFolder(filePath: string): Promise<void> {
  await invoke("open_path", { path: parentFolder(filePath) });
}
