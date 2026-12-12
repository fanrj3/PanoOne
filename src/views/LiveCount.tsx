import type { ReactNode } from "react";
import { AnimatedCounter } from "@/components/ui/animated-counter";
import { cn } from "@/lib/utils";

// Same grouping as the plain toLocaleString() readouts these counters replace.
const GROUP_SEPARATOR = (() => {
  try {
    return new Intl.NumberFormat().formatToParts(1_000_000).find((part) => part.type === "group")?.value ?? ",";
  } catch {
    return ",";
  }
})();

/** A count that rolls to each new value, like an odometer. */
export function LiveCount({ value, suffix, className }: { value: number; suffix?: ReactNode; className?: string }) {
  return <AnimatedCounter className={cn("live-count", className)} value={value} separator={GROUP_SEPARATOR} duration={0.5} suffix={suffix} />;
}

/** "completed / total", both rolling. */
export function LiveCountPair({ completed, total, className }: { completed: number; total: number; className?: string }) {
  return (
    <span className={cn("live-count-pair", className)}>
      <LiveCount value={completed} />
      <span aria-hidden="true"> / </span>
      <span className="sr-only">/</span>
      <LiveCount value={total} />
    </span>
  );
}
