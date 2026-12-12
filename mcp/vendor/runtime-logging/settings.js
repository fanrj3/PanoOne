import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export const defaultSettings = Object.freeze({ level: "info", logRetentionDays: 7, logBudgetBytes: 64 * 1024 ** 2,
  reportRetentionDays: 7, reportBudgetBytes: 32 * 1024 ** 2, reportLimit: 20, debugExpiresAtMillis: 0 });

export async function loggingSettings(root) {
  let settings;
  try { settings = JSON.parse(await readFile(join(root, "settings.json"), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; return { ...defaultSettings }; }
  if (!settings || typeof settings !== "object" || Object.keys(settings).some((key) => !(key in defaultSettings))
    || !["info", "debug"].includes(settings.level)
    || !Number.isInteger(settings.logRetentionDays) || settings.logRetentionDays < 1 || settings.logRetentionDays > 365
    || !Number.isInteger(settings.reportRetentionDays) || settings.reportRetentionDays < 1 || settings.reportRetentionDays > 365
    || !Number.isSafeInteger(settings.logBudgetBytes) || settings.logBudgetBytes < 16 * 1024 ** 2 || settings.logBudgetBytes > 16 * 1024 ** 3
    || !Number.isSafeInteger(settings.reportBudgetBytes) || settings.reportBudgetBytes < 8 * 1024 ** 2 || settings.reportBudgetBytes > 4 * 1024 ** 3
    || !Number.isInteger(settings.reportLimit) || settings.reportLimit < 1 || settings.reportLimit > 1000
    || settings.debugExpiresAtMillis !== undefined && (!Number.isSafeInteger(settings.debugExpiresAtMillis) || settings.debugExpiresAtMillis < 0)) throw new Error("日志设置超出允许范围");
  settings.debugExpiresAtMillis ??= 0;
  if (settings.level === "debug") {
    if (!settings.debugExpiresAtMillis) settings.debugExpiresAtMillis = Math.trunc((await stat(join(root, "settings.json"))).mtimeMs) + 1800000;
    if (Date.now() >= settings.debugExpiresAtMillis) settings.level = "info";
  }
  return settings;
}
