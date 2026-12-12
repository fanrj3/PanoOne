import { profileLimits } from "./profiles";

export function linkedOutputDimension(value: string, changed: "width" | "height"): string {
  if (!value.trim()) return "";
  const number = Number(value);
  if (!Number.isFinite(number)) return "";
  return String(changed === "width" ? number / 2 : number * 2);
}

export function validateOutputDimensions(widthText: string, heightText: string, lockAspectRatio: boolean):
  | { valid: true; width: number; height: number }
  | { valid: false; reason: "range" | "ratio" } {
  const width = Number(widthText);
  const height = Number(heightText);
  if (lockAspectRatio && widthText.trim() && heightText.trim()
    && (width !== height * 2 || !Number.isInteger(width / 2))) {
    return { valid: false, reason: "ratio" };
  }
  if (!widthText.trim() || !heightText.trim() || !Number.isInteger(width) || !Number.isInteger(height)
    || width < profileLimits.resizeWidth.min || width > profileLimits.resizeWidth.max
    || height < profileLimits.resizeHeight.min || height > profileLimits.resizeHeight.max) {
    return { valid: false, reason: "range" };
  }
  return { valid: true, width, height };
}
