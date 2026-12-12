import { fileURLToPath } from "node:url";

export const SERVICE_RUNTIME_DIR = fileURLToPath(new URL("..", import.meta.url));
export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
