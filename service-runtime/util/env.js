import { readFileSync } from "node:fs";

import { parsePositiveInteger } from "./values.js";

export const MAX_BODY_BYTES = parsePositiveInteger(process.env.PANOON_MAX_BODY_BYTES, 16 * 1024 * 1024);
export const MAX_ARTIFACT_BYTES = Number(process.env.DISTRIBUTED_MAX_ARTIFACT_BYTES ?? 512 * 1024 * 1024);

export function readGoogleMapsKey() {
  if (process.env.GOOGLE_MAPS_API_KEY) return process.env.GOOGLE_MAPS_API_KEY.trim();
  if (!process.env.GOOGLE_MAPS_API_KEY_FILE) return "";
  try {
    return readFileSync(process.env.GOOGLE_MAPS_API_KEY_FILE, "utf8").trim();
  } catch {
    return "";
  }
}
