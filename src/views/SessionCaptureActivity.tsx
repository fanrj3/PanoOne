import { useMemo, useState } from "react";
import { ActivityCalendar, type ActivityDay, type ActivityLevel, type RankedItem } from "@/components/ui/activity-calendar";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { Locale } from "../i18n";

const LOCALE_TAGS: Record<Locale, string> = { zh: "zh-CN", en: "en", es: "es", ja: "ja" };
const RANKED_MONTHS = 3;
const DAY_MS = 86400000;

type YearData = { exact: Map<string, number>; monthOnly: Map<number, number>; total: number };

/** Groups "YYYY-MM-DD" and month-only "YYYY-MM" capture counts by year. */
function byYear(dates: Record<string, number>) {
  const years = new Map<number, YearData>();
  for (const [label, count] of Object.entries(dates)) {
    const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(label);
    if (!match || !(count > 0)) continue;
    const year = Number(match[1]);
    const data = years.get(year) ?? { exact: new Map(), monthOnly: new Map(), total: 0 };
    if (match[3]) data.exact.set(label, (data.exact.get(label) ?? 0) + count);
    else data.monthOnly.set(Number(match[2]), (data.monthOnly.get(Number(match[2])) ?? 0) + count);
    data.total += count;
    years.set(year, data);
  }
  return years;
}

const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** Whole weeks (Sunday first) covering the year; month-only counts are spread across their month. */
function yearDays(year: number, data: YearData) {
  const first = Date.UTC(year, 0, 1);
  const start = first - new Date(first).getUTCDay() * DAY_MS;
  const last = Date.UTC(year, 11, 31);
  const end = last + (6 - new Date(last).getUTCDay()) * DAY_MS;
  const values: { date: string; value: number; count: number }[] = [];
  for (let time = start; time <= end; time += DAY_MS) {
    const day = new Date(time);
    const date = day.toISOString().slice(0, 10);
    const inYear = day.getUTCFullYear() === year;
    const month = day.getUTCMonth() + 1;
    const count = inYear ? data.exact.get(date) ?? 0 : 0;
    const spread = inYear ? (data.monthOnly.get(month) ?? 0) / daysInMonth(year, month) : 0;
    values.push({ date, value: count + spread, count });
  }
  // Quartiles of the non-empty days keep one busy day from washing out the rest.
  const sorted = values.map((day) => day.value).filter((value) => value > 0).sort((a, b) => a - b);
  const cut = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  const bounds = [cut(0.25), cut(0.5), cut(0.75)];
  return values.map<ActivityDay>(({ date, value, count }) => ({
    date,
    count,
    level: (value <= 0 ? 0 : 1 + bounds.filter((bound) => value > bound).length) as ActivityLevel,
  }));
}

export function SessionCaptureActivity({ dates, language }: { dates: Record<string, number>; language: Locale }) {
  const text = (zh: string, en: string, es = en, ja = en) => ({ zh, en, es, ja })[language];
  const years = useMemo(() => byYear(dates), [dates]);
  const yearList = useMemo(() => [...years.keys()].sort((a, b) => b - a), [years]);
  const [picked, setPicked] = useState<number>();
  const year = picked !== undefined && years.has(picked) ? picked : yearList[0];
  const data = year === undefined ? undefined : years.get(year);
  const days = useMemo(() => (year === undefined || !data ? [] : yearDays(year, data)), [year, data]);
  if (year === undefined || !data) return null;

  const tag = LOCALE_TAGS[language];
  const months = Array.from({ length: 12 }, (_, index) => new Intl.DateTimeFormat(tag, { month: "short", timeZone: "UTC" }).format(Date.UTC(2000, index, 1)));
  const longMonth = (month: number) => new Intl.DateTimeFormat(tag, { year: "numeric", month: "long", timeZone: "UTC" }).format(Date.UTC(year, month - 1, 1));
  const dayName = (date: string) => new Intl.DateTimeFormat(tag, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }).format(Date.parse(`${date}T00:00:00Z`));
  const captures = (count: number) => text(`${count.toLocaleString(language)} 条`, `${count.toLocaleString(language)} ${count === 1 ? "capture" : "captures"}`, `${count.toLocaleString(language)} ${count === 1 ? "captura" : "capturas"}`, `${count.toLocaleString(language)} 件`);
  const describeDay = (day: ActivityDay) => {
    const parts = [`${dayName(day.date)} · ${day.count ? captures(day.count) : text("无精确日期记录", "no exact-date captures", "sin capturas con fecha exacta", "日付が確定した撮影なし")}`];
    const month = Number(day.date.slice(5, 7));
    const monthOnly = day.date.startsWith(`${year}-`) ? data.monthOnly.get(month) ?? 0 : 0;
    if (monthOnly) parts.push(text(`${longMonth(month)}另有 ${captures(monthOnly)}仅精确到月`, `plus ${captures(monthOnly)} dated only to ${longMonth(month)}`, `y ${captures(monthOnly)} solo con mes (${longMonth(month)})`, `${longMonth(month)}のみ判明 ${captures(monthOnly)}`));
    return parts.join(text("；", "; ", "; ", "、"));
  };
  const monthTotals = new Map<number, number>();
  for (const [date, count] of data.exact) monthTotals.set(Number(date.slice(5, 7)), (monthTotals.get(Number(date.slice(5, 7))) ?? 0) + count);
  for (const [month, count] of data.monthOnly) monthTotals.set(month, (monthTotals.get(month) ?? 0) + count);
  const ranked: RankedItem[] = [...monthTotals].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, RANKED_MONTHS)
    .map(([month, count]) => ({ name: longMonth(month), count, mark: String(month) }));
  const total = data.total.toLocaleString(language);

  return <ActivityCalendar
    className="session-capture-activity"
    days={days}
    ranked={ranked}
    labels={{
      heading: text(`${year} 年拍摄 ${total} 条`, `${total} captures in ${year}`, `${total} capturas en ${year}`, `${year}年の撮影 ${total} 件`),
      describeDay,
      months,
      ranked: text("拍摄最多的月份", "Busiest capture months", "Meses con más capturas", "撮影が多い月"),
      showRanked: text("显示拍摄最多的月份", "Show busiest months", "Mostrar meses con más capturas", "撮影が多い月を表示"),
      hideRanked: text("隐藏拍摄最多的月份", "Hide busiest months", "Ocultar meses con más capturas", "撮影が多い月を隠す"),
    }}
    toolbar={yearList.length > 1 ? <Select value={String(year)} onValueChange={(value) => setPicked(Number(value))}>
      <SelectTrigger size="sm" className="h-7 text-xs" aria-label={text("拍摄年份", "Capture year", "Año de captura", "撮影年")}><SelectValue /></SelectTrigger>
      <SelectContent position="popper" align="end">{yearList.map((item) => <SelectItem key={item} value={String(item)}>{item}</SelectItem>)}</SelectContent>
    </Select> : null}
  />;
}
