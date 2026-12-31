import { CircleHelp } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";

export function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [since]);
  return <span className="session-elapsed">{elapsedText(Math.max(0, Math.round((now - since) / 1000)))}</span>;
}

/** "65s" read as "65 s" in every language; this gives "1m 5s", "1分钟 5秒", "1min 5s", "1 分 5 秒" in the document language. */
function elapsedText(seconds: number) {
  const lang = typeof document === "undefined" ? undefined : document.documentElement.lang || undefined;
  const display = lang?.startsWith("ja") ? "short" : "narrow";
  const unit = (value: number, name: "minute" | "second") => new Intl.NumberFormat(lang, { style: "unit", unit: name, unitDisplay: display }).format(value);
  return seconds < 60 ? unit(seconds, "second") : `${unit(Math.floor(seconds / 60), "minute")} ${unit(seconds % 60, "second")}`;
}

/** Renders its children only once `afterMs` has passed since `since`: for "taking longer than usual" notes. */
export function ShowAfter({ since, afterMs, children }: { since: number; afterMs: number; children: ReactNode }) {
  const [due, setDue] = useState(() => Date.now() - since >= afterMs);
  useEffect(() => {
    const remaining = afterMs - (Date.now() - since);
    if (remaining <= 0) { setDue(true); return; }
    setDue(false);
    const timer = window.setTimeout(() => setDue(true), remaining);
    return () => window.clearTimeout(timer);
  }, [since, afterMs]);
  return due ? <>{children}</> : null;
}

/** The help button's own name; the tooltip text describes it. Follows the document language set by i18n. */
function helpName(name?: string) {
  const lang = typeof document === "undefined" ? "" : document.documentElement.lang;
  const [help, separator] = lang.startsWith("zh") ? ["说明", "："] : lang.startsWith("ja") ? ["ヘルプ", "："] : lang.startsWith("es") ? ["Ayuda", ": "] : ["Help", ": "];
  return name ? `${help}${separator}${name}` : help;
}

/** A "?" with a tooltip. `name` is the field it explains, so a screen reader can tell the buttons apart. */
export function HelpTip({ label, name }: { label: string; name?: string }) {
  return <TooltipProvider delayDuration={300}><Tooltip>
    <TooltipTrigger asChild>
      {/* 24px hit target: the 14px root would make icon-xs 21px. */}
      <Button type="button" variant="ghost" size="icon-xs" className="size-[24px]" aria-label={helpName(name)}>
        <CircleHelp size={14} aria-hidden="true" />
      </Button>
    </TooltipTrigger>
    <TooltipContent className="whitespace-pre-line [overflow-wrap:anywhere]">{label}</TooltipContent>
  </Tooltip></TooltipProvider>;
}
