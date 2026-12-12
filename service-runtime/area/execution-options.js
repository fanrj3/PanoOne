export const AREA_EXECUTION_OPTION_NAMES = Object.freeze([
  "googleMapsKey", "concurrency", "initialConcurrency", "schedulerMode", "fetchTimeoutMs", "searchMode",
  "stallMillis", "retryBaseMillis", "legacyRequestIntervalMs", "planningMemoryBudgetBytes",
]);

export function areaExecutionOptions(options) {
  const result = {};
  for (const name of AREA_EXECUTION_OPTION_NAMES) {
    const value = options[name];
    if (value === undefined) continue;
    if (!["string", "number", "boolean"].includes(typeof value) || typeof value === "number" && !Number.isFinite(value)) {
      throw new Error(`区域执行参数 ${name} 无法通过进程通信传递。`);
    }
    result[name] = value;
  }
  return result;
}
