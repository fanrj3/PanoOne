export function formatTemplate(template: string, values: Record<string, string | number>) {
  return Object.entries(values).reduce((result, [key, value]) => result.split(`{${key}}`).join(String(value)), template);
}

export function compactPath(value: string) {
  return value.length < 58 ? value : `${value.slice(0, 24)}…${value.slice(-30)}`;
}

/** Without a language the number keeps the old fixed "5.1" form; with one it uses that language's decimal mark. */
export function formatBytes(bytes: number, language?: string) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < 3) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : 1;
  const number = language ? value.toLocaleString(language, { minimumFractionDigits: digits, maximumFractionDigits: digits }) : value.toFixed(digits);
  return `${number} ${units[unit]}`;
}

export function formatSpeed(bytesPerSecond: number, language?: string) {
  return `${formatBytes(bytesPerSecond, language)}/s`;
}

/** "25 min 51 sec" in the UI language ("25分 51秒", "25 min 51 s"); an em dash when there is no estimate. */
export function formatDuration(seconds: number, language = "en") {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—";
  const total = Math.ceil(seconds);
  type Unit = "day" | "hour" | "minute" | "second";
  const [unitSeconds, unit, restSeconds, restUnit]: [number, Unit, number, Unit] = total < 3600
    ? [60, "minute", 1, "second"]
    : total < 86400
      ? [3600, "hour", 60, "minute"]
      : [86400, "day", 3600, "hour"];
  const format = (value: number, name: Unit) => new Intl.NumberFormat(language, { style: "unit", unit: name, unitDisplay: "short" }).format(value);
  const units = Math.floor(total / unitSeconds);
  const rest = Math.floor((total % unitSeconds) / restSeconds);
  if (!units) return format(rest, "second");
  return rest ? `${format(units, unit)} ${format(rest, restUnit)}` : format(units, unit);
}

export function formatDateTime(value: number) {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(value);
}
