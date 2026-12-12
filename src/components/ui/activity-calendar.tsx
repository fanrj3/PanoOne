/*
 * Activity calendar adapted from "GitHub Activity" in Rare UI (https://rareui.com), by Swami Malode.
 * Source: https://github.com/swamimalode07/rare-ui (registry item "github-activity"), retrieved 2026-11-25.
 * Copyright (c) 2026 Swami Malode. MIT + Commons Clause License Condition v1.0 + Attribution;
 * see public/licenses/rare-ui.txt. Keep this notice.
 *
 * PanoOne changes: renamed and made data-only (no GitHub requests, avatars or
 * links), localized heading, tooltip, month names and panel labels, a "ranked"
 * list of any items in place of repositories, and semantic theme tokens.
 */
import * as React from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion, type Transition } from "motion/react";
import { cn } from "@/lib/utils";

export type ActivityLevel = 0 | 1 | 2 | 3 | 4;

export type ActivityDay = {
  /** "YYYY-MM-DD"; the first day must be a Sunday so columns are weeks. */
  date: string;
  count: number;
  level: ActivityLevel;
};

export type RankedItem = {
  name: string;
  count: number;
  /** Shown in the round badge; defaults to the first character of the name. */
  mark?: React.ReactNode;
};

const DEFAULT_CELL_SIZE = 11;
const DEFAULT_MONTHS = 12;
const WEEKS_PER_MONTH = 365.25 / 12 / 7;
const STACK_LIMIT = 3;
const MIN_CARD_WIDTH = 320;
const MIN_LABEL_WEEKS = 3;
// the p-4 on the card, both sides; the width math below has to add it back
const CARD_PADDING = 32;

const gapFor = (cellSize: number) => Math.max(2, Math.round(cellSize / 4));
// never zero: weeks.slice(-0) would hand back the whole history instead of nothing
const weeksFor = (months: number) => Math.max(1, Math.ceil(months * WEEKS_PER_MONTH));

const EASE_OUT = [0.22, 1, 0.36, 1] as const;
const SPRING = { type: "spring", bounce: 0.2, duration: 0.62 } as const;
const HEADER_SPRING = { ...SPRING, bounce: 0.45 } as const;
const ROW_SPRING = { ...SPRING, bounce: 0.26, delay: 0.08 } as const;
const ROW_OFFSET = 16;
const CELL_FADE = { duration: 0.2, ease: EASE_OUT } as const;
const TOOLTIP_FADE = { duration: 0.14, ease: EASE_OUT } as const;
const TOOLTIP_EDGE = 8;
const COLUMN_STAGGER = 0.012;
const LABEL_BLUR = 6;
const LABEL_REVEAL = { duration: 0.45, ease: EASE_OUT } as const;

const LEVEL_OPACITY: Record<ActivityLevel, number> = { 0: 0, 1: 0.3, 2: 0.52, 3: 0.76, 4: 1 };

type HoveredDay = { day: ActivityDay; x: number; y: number };

export type ActivityCalendarLabels = {
  /** Heading above the grid, e.g. "1,204 captures in 2023". */
  heading: string;
  /** Tooltip for one cell. */
  describeDay: (day: ActivityDay) => string;
  /** Twelve short month names, January first. */
  months: string[];
  /** Title of the ranked panel. */
  ranked: string;
  showRanked: string;
  hideRanked: string;
};

function toMonthLabels(weeks: ActivityDay[][], names: string[]) {
  const labels: (string | null)[] = weeks.map(() => null);
  const monthAt = (index: number) => weeks[index]?.[0]?.date.slice(5, 7);
  let start = 0;
  for (let i = 1; i <= weeks.length; i++) {
    if (i < weeks.length && monthAt(i) === monthAt(start)) continue;
    // a shorter run is narrower than the label itself, so it would sit under the next month
    if (i - start >= MIN_LABEL_WEEKS) labels[start] = names[Number(monthAt(start)) - 1] ?? null;
    start = i;
  }
  return labels;
}

function toWeeks(days: ActivityDay[]) {
  const weeks: ActivityDay[][] = [];
  for (let i = 0; i < days.length; i += 7) weeks.push(days.slice(i, i + 7));
  return weeks;
}

function useFittedColumns(cellSize: number, gap: number) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [columns, setColumns] = React.useState<number>();
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setColumns(Math.max(1, Math.floor((el.clientWidth + gap) / (cellSize + gap))));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [cellSize, gap]);
  return [ref, columns] as const;
}

function Tooltip({ hovered, text, reduceMotion }: { hovered: HoveredDay; text: string; reduceMotion: boolean | null }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [left, setLeft] = React.useState(hovered.x);
  React.useLayoutEffect(() => {
    const half = (ref.current?.offsetWidth ?? 0) / 2;
    const edge = TOOLTIP_EDGE + half;
    setLeft(Math.min(Math.max(hovered.x, edge), window.innerWidth - edge));
  }, [hovered]);
  return createPortal(
    <div className="pointer-events-none fixed z-50" style={{ left, top: hovered.y, transform: "translate(-50%, calc(-100% - 8px))" }}>
      <motion.div
        ref={ref}
        className="whitespace-nowrap rounded-lg bg-foreground px-2 py-1 text-[11px] font-medium text-background shadow-md"
        initial={reduceMotion ? false : { opacity: 0, scale: 0.94 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.94 }}
        transition={reduceMotion ? { duration: 0 } : TOOLTIP_FADE}
      >
        {text}
      </motion.div>
    </div>,
    document.body,
  );
}

function ActivityGrid({ days, accent, cellSize, months, showMonths, labels, reduceMotion }: {
  days: ActivityDay[]; accent: string; cellSize: number; months: number; showMonths: boolean; labels: ActivityCalendarLabels; reduceMotion: boolean | null;
}) {
  const weeks = React.useMemo(() => toWeeks(days), [days]);
  const gap = gapFor(cellSize);
  const [ref, columns] = useFittedColumns(cellSize, gap);
  const [hovered, setHovered] = React.useState<HoveredDay>();
  const cap = Math.min(weeks.length, weeksFor(months));
  const visible = weeks.slice(-Math.min(cap, columns ?? cap));
  const sweepEnd = (visible.length - 1) * COLUMN_STAGGER + CELL_FADE.duration;
  const hover = (day: ActivityDay) => (event: React.PointerEvent) => {
    const cell = event.currentTarget.getBoundingClientRect();
    setHovered({ day, x: cell.left + cell.width / 2, y: cell.top });
  };

  return (
    <div ref={ref} data-slot="activity-calendar-grid" role="img" aria-label={labels.heading} className="relative">
      {showMonths && (
        <motion.div
          className="flex justify-center"
          style={{ gap, marginBottom: gap }}
          initial={reduceMotion ? false : { opacity: 0, filter: `blur(${LABEL_BLUR}px)` }}
          animate={{ opacity: 1, filter: "blur(0px)" }}
          transition={{ ...LABEL_REVEAL, delay: reduceMotion ? 0 : sweepEnd }}
        >
          {toMonthLabels(visible, labels.months).map((month, index) => (
            <div key={index} className="relative h-3 shrink-0" style={{ width: cellSize }}>
              {month && <span className="absolute left-0 top-0 whitespace-nowrap text-[10px] leading-none text-muted-foreground">{month}</span>}
            </div>
          ))}
        </motion.div>
      )}
      <div className="flex justify-center overflow-hidden" style={{ gap }} onPointerLeave={() => setHovered(undefined)}>
        {visible.map((week, weekIndex) => (
          <div key={weekIndex} className="flex flex-col" style={{ gap }}>
            {week.map((day) => (
              <motion.div
                key={day.date}
                onPointerEnter={hover(day)}
                className="shrink-0 rounded-[3px] bg-foreground/[0.08]"
                style={{ width: cellSize, height: cellSize }}
                initial={reduceMotion ? false : { opacity: 0, scale: 0.4 }}
                animate={{ opacity: 1, scale: 1 }}
                transition={{ ...CELL_FADE, delay: reduceMotion ? 0 : weekIndex * COLUMN_STAGGER }}
              >
                <div className="h-full w-full rounded-[3px]" style={{ backgroundColor: accent, opacity: LEVEL_OPACITY[day.level] }} />
              </motion.div>
            ))}
          </div>
        ))}
      </div>
      <AnimatePresence>
        {hovered && <Tooltip key="tooltip" hovered={hovered} text={labels.describeDay(hovered.day)} reduceMotion={reduceMotion} />}
      </AnimatePresence>
    </div>
  );
}

function Badge({ item, layoutId, transition, className }: { item: RankedItem; layoutId: string; transition: Transition; className?: string }) {
  return (
    <motion.span
      layoutId={layoutId}
      transition={transition}
      className={cn("grid size-7 shrink-0 place-items-center overflow-hidden rounded-full bg-muted text-[10px] font-medium text-muted-foreground ring-2 ring-card", className)}
    >
      {item.mark ?? item.name.charAt(0)}
    </motion.span>
  );
}

function Chevron({ open, transition }: { open: boolean; transition: Transition }) {
  return (
    <motion.svg
      viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden
      className="size-7 text-muted-foreground"
      initial={false}
      animate={{ rotate: open ? 180 : 0 }}
      transition={transition}
    >
      <circle cx="12" cy="12" r="10" />
      <path d="m16 10-4 4-4-4" />
    </motion.svg>
  );
}

export type ActivityCalendarProps = React.ComponentProps<"div"> & {
  days: ActivityDay[];
  ranked?: RankedItem[];
  labels: ActivityCalendarLabels;
  /** Cell color; levels set its opacity. */
  accent?: string;
  cellSize?: number;
  months?: number;
  showMonths?: boolean;
  /** Content between the heading and the grid, such as a year picker. */
  toolbar?: React.ReactNode;
  defaultOpen?: boolean;
};

export function ActivityCalendar({
  className, days, ranked = [], labels, accent = "var(--primary)", cellSize = DEFAULT_CELL_SIZE, months = DEFAULT_MONTHS,
  showMonths = true, toolbar, defaultOpen = false, style, ...props
}: ActivityCalendarProps) {
  const reduceMotion = useReducedMotion();
  const uid = React.useId();
  const [open, setOpen] = React.useState(defaultOpen);
  const transition = reduceMotion ? { duration: 0 } : SPRING;
  const headerTransition = reduceMotion ? { duration: 0 } : HEADER_SPRING;
  const rowTransition = reduceMotion ? { duration: 0 } : ROW_SPRING;
  const kick = reduceMotion ? {} : { x: ROW_OFFSET, y: ROW_OFFSET };
  const gap = gapFor(cellSize);
  const columns = Math.min(Math.ceil(days.length / 7), weeksFor(months));
  const width = Math.max(MIN_CARD_WIDTH, columns * (cellSize + gap) - gap + CARD_PADDING);

  return (
    <div
      data-slot="activity-calendar"
      className={cn("relative max-w-full overflow-hidden rounded-[20px] border bg-card p-4 text-card-foreground", ranked.length > 0 && "pb-[76px]", className)}
      style={{ width, ...style }}
      {...props}
    >
      <div className="mb-4 flex items-center justify-between gap-3 px-1.5">
        <p className="m-0 text-sm font-medium text-foreground">{labels.heading}</p>
        {toolbar}
      </div>
      <ActivityGrid days={days} accent={accent} cellSize={cellSize} months={months} showMonths={showMonths} labels={labels} reduceMotion={reduceMotion} />
      {ranked.length > 0 && (
        <motion.div
          layout
          id={`${uid}-panel`}
          data-slot="activity-calendar-panel"
          data-state={open ? "open" : "closed"}
          className={cn("absolute inset-x-3 bottom-3 overflow-hidden border bg-popover/95 backdrop-blur-xl", open && "top-3")}
          style={{ borderRadius: 14 }}
          transition={transition}
        >
          <motion.div layout="position" transition={headerTransition} className="flex items-center justify-between gap-3 px-4 py-3">
            <span className="truncate text-sm text-foreground">{labels.ranked}</span>
            <div className="flex items-center gap-3">
              {!open && (
                <div className="flex items-center">
                  {ranked.slice(0, STACK_LIMIT).map((item, index) => (
                    <Badge key={index} item={item} layoutId={`${uid}-${index}`} transition={transition} className="-ml-2 first:ml-0" />
                  ))}
                </div>
              )}
              <button
                type="button"
                onClick={() => setOpen(!open)}
                aria-expanded={open}
                aria-controls={`${uid}-panel`}
                aria-label={open ? labels.hideRanked : labels.showRanked}
                className="grid size-7 shrink-0 place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Chevron open={open} transition={transition} />
              </button>
            </div>
          </motion.div>
          <AnimatePresence initial={false} mode="popLayout">
            {open && (
              <motion.ul
                key="list"
                layout="position"
                initial={{ opacity: 0, ...kick }}
                animate={{ opacity: 1, x: 0, y: 0 }}
                exit={{ opacity: 0, ...kick }}
                transition={rowTransition}
                className="m-0 list-none px-0.5 pb-1"
              >
                {ranked.map((item, index) => (
                  <li key={index} className="mx-2 flex items-center gap-3 rounded-xl px-2 py-2">
                    <Badge item={item} layoutId={`${uid}-${index}`} transition={transition} />
                    <span className="flex-1 truncate text-sm text-foreground">{item.name}</span>
                    <span className="text-sm tabular-nums text-muted-foreground">{item.count.toLocaleString()}</span>
                  </li>
                ))}
              </motion.ul>
            )}
          </AnimatePresence>
        </motion.div>
      )}
    </div>
  );
}

export default ActivityCalendar;
