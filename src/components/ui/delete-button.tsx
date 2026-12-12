/*
 * Delete Button from Rare UI (https://rareui.com), by Swami Malode.
 * Source: https://github.com/swamimalode07/rare-ui (registry item "delete-button"), retrieved 2026-11-25.
 * Copyright (c) 2026 Swami Malode. MIT + Commons Clause License Condition v1.0 + Attribution;
 * see public/licenses/rare-ui.txt. Keep this notice.
 *
 * PanoOne changes: a compact size for list rows, localized labels, a disabled
 * state and title, and semantic theme tokens (ghost surface, destructive accent)
 * instead of fixed colors.
 */
import { useEffect, useRef, useState } from "react";
import type { ComponentProps, ReactNode } from "react";
import {
  animate,
  AnimatePresence,
  motion,
  useMotionTemplate,
  useMotionValue,
  useReducedMotion,
  useTransform,
  type Transition,
} from "motion/react";
import { cn } from "@/lib/utils";

const HINGE = "3px 6px";
const LID_OPEN = -35;
const WALL_TOP = 6;
const WALL_TOP_OPEN = 13.5;
const WALL_BASE = 20;

const SIZES = {
  // tile = closed width and height, panel = width the confirm panel adds, circle and icon in px
  default: { tile: 48, panel: 84, circle: "h-7 w-7", mark: 14, icon: 20, radius: "rounded-2xl" },
  sm: { tile: 32, panel: 64, circle: "h-6 w-6", mark: 12, icon: 16, radius: "rounded-lg" },
} as const;
const HOLD = { deleted: 1400, kept: 600 };

const EASE = [0.32, 0.72, 0, 1] as const;
const EASE_LID = [0.34, 1.1, 0.64, 1] as const;

const WIDTH = { duration: 0.62, ease: EASE } as const;
const LID = { duration: 0.6, ease: EASE_LID } as const;
const WALL = { duration: 0.56, ease: EASE } as const;
const IN = { duration: 0.44, ease: EASE, delay: 0.14 } as const;
const OUT = { duration: 0.3, ease: EASE } as const;
const TAP = { duration: 0.2, ease: EASE } as const;
const SWAP = { duration: 0.22, ease: EASE } as const;
const SETTLE = { duration: 0.45, ease: EASE } as const;
const PRESS = { type: "spring", stiffness: 520, damping: 18, mass: 0.5 } as const;
const INSTANT = { duration: 0 } as const;

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring";
const ACCENT = "var(--destructive)";

const ICON = {
  viewBox: "0 0 24 24",
  fill: "none",
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

const panelMotion = {
  hidden: { opacity: 0, x: -6, transition: OUT },
  shown: { opacity: 1, x: 0, transition: { ...IN, staggerChildren: 0.07 } },
};

const circleMotion = {
  hidden: { opacity: 0, scale: 0.9, transition: OUT },
  shown: { opacity: 1, scale: 1, transition: IN },
};

function Circle({ label, size, mark, onClick, children }: { label: string; size: string; mark: number; onClick: () => void; children: ReactNode }) {
  const reduced = useReducedMotion() ?? false;

  return (
    <motion.div className="flex" variants={reduced ? undefined : circleMotion}>
      <motion.button
        type="button"
        aria-label={label}
        title={label}
        onClick={onClick}
        whileHover={reduced ? undefined : { scale: 1.03 }}
        whileTap={reduced ? undefined : { scale: 0.84 }}
        transition={PRESS}
        className={cn("grid place-items-center rounded-full border bg-background shadow-xs transition-colors duration-200 hover:bg-accent", size, FOCUS)}
      >
        <svg {...ICON} width={mark} height={mark} stroke="currentColor" strokeWidth="3.5">
          {children}
        </svg>
      </motion.button>
    </motion.div>
  );
}

type Status = "idle" | "deleted" | "kept";

export type DeleteButtonLabels = {
  /** Accessible name of the trash button, e.g. "Remove step 2". */
  delete: string;
  confirm: string;
  cancel: string;
  deleted: string;
  kept: string;
};

const DEFAULT_LABELS: DeleteButtonLabels = { delete: "Delete", confirm: "Confirm delete", cancel: "Cancel", deleted: "Deleted", kept: "Kept" };

export type DeleteButtonProps = Omit<ComponentProps<"div">, "onAnimationStart" | "onDrag" | "onDragStart" | "onDragEnd"> & {
  onConfirm?: () => void;
  onCancel?: () => void;
  labels?: Partial<DeleteButtonLabels>;
  size?: keyof typeof SIZES;
  disabled?: boolean;
};

export function DeleteButton({ className, onConfirm, onCancel, labels: labelsProp, size = "default", disabled, title, ...props }: DeleteButtonProps) {
  const reduced = useReducedMotion() ?? false;
  const labels = { ...DEFAULT_LABELS, ...labelsProp };
  const metrics = SIZES[size];
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<Status>("idle");
  const trigger = useRef<HTMLButtonElement>(null);
  const timing = (transition: Transition) => (reduced ? INSTANT : transition);

  const top = useMotionValue(WALL_TOP);
  const wall = useTransform(top, (y) => WALL_BASE - y);
  const bin = useMotionTemplate`M19 ${top}v${wall}a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V${top}`;
  const settle = useMotionValue(1);

  useEffect(() => {
    const walls = animate(top, open ? WALL_TOP_OPEN : WALL_TOP, reduced ? INSTANT : WALL);
    return () => walls.stop();
  }, [open, reduced, top]);

  useEffect(() => {
    if (status === "idle") return;
    const nudge = status === "kept" && !reduced ? animate(settle, [1, 0.86, 1], SETTLE) : null;
    const done = setTimeout(() => setStatus("idle"), HOLD[status]);
    return () => {
      nudge?.stop();
      clearTimeout(done);
    };
  }, [status, reduced, settle]);

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  const resolve = (next: Exclude<Status, "idle">) => {
    setOpen(false);
    setStatus(next);
    trigger.current?.focus();
    (next === "deleted" ? onConfirm : onCancel)?.();
  };

  return (
    <motion.div
      data-slot="delete-button"
      data-state={open ? "open" : "closed"}
      data-status={status}
      className={cn(
        "relative shrink-0 text-muted-foreground transition-colors",
        metrics.radius,
        open && "bg-muted",
        disabled && "pointer-events-none opacity-50",
        className,
      )}
      style={{ height: metrics.tile }}
      initial={false}
      animate={{ width: open ? metrics.tile + metrics.panel : metrics.tile }}
      transition={timing(WIDTH)}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          resolve("kept");
        }
      }}
      {...props}
    >
      <motion.button
        ref={trigger}
        type="button"
        aria-label={labels.delete}
        title={title ?? labels.delete}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          if (open) return resolve("kept");
          setStatus("idle");
          setOpen(true);
        }}
        whileTap={reduced ? undefined : { scale: 0.94 }}
        transition={TAP}
        style={{ width: metrics.tile, height: metrics.tile }}
        className={cn("relative z-10 grid place-items-center hover:bg-accent hover:text-accent-foreground", metrics.radius, FOCUS)}
      >
        <AnimatePresence mode="wait" initial={false}>
          {status === "deleted" ? (
            <motion.svg
              key="done"
              {...ICON}
              width={metrics.icon}
              height={metrics.icon}
              stroke={ACCENT}
              strokeWidth="2.5"
              initial={{ opacity: 0, scale: 0.6 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.6 }}
              transition={timing(SWAP)}
            >
              <motion.path
                d="M4 12.5 9.5 18 20 7"
                initial={reduced ? undefined : { pathLength: 0 }}
                animate={reduced ? undefined : { pathLength: 1 }}
                transition={SETTLE}
              />
            </motion.svg>
          ) : (
            <motion.svg
              key="bin"
              {...ICON}
              width={metrics.icon}
              height={metrics.icon}
              stroke="currentColor"
              strokeWidth="2"
              className="overflow-visible"
              style={{ scale: settle }}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={timing(SWAP)}
            >
              <motion.path d={bin} />
              <motion.g
                style={{ transformBox: "view-box", transformOrigin: HINGE }}
                animate={{ rotate: open ? LID_OPEN : 0 }}
                transition={timing(LID)}
              >
                <path d="M3 6h18" />
                <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
              </motion.g>
            </motion.svg>
          )}
        </AnimatePresence>
      </motion.button>

      <span role="status" aria-live="polite" className="sr-only">
        {status === "deleted" ? labels.deleted : status === "kept" ? labels.kept : ""}
      </span>

      <AnimatePresence>
        {open && (
          <motion.div
            key="panel"
            style={{ width: metrics.panel }}
            className={cn("absolute inset-y-0 right-0 flex items-center justify-center gap-2 bg-secondary", metrics.radius)}
            variants={reduced ? undefined : panelMotion}
            initial="hidden"
            animate="shown"
            exit="hidden"
          >
            <span
              aria-hidden
              className="absolute -left-1.25 top-1/2 z-20 h-2.5 w-1.5 -translate-y-1/2 bg-secondary [clip-path:polygon(100%_0,0_50%,100%_100%)]"
            />
            <Circle label={labels.confirm} size={metrics.circle} mark={metrics.mark} onClick={() => resolve("deleted")}>
              <path d="M4 12.5 9.5 18 20 7" stroke={ACCENT} />
            </Circle>
            <Circle label={labels.cancel} size={metrics.circle} mark={metrics.mark} onClick={() => resolve("kept")}>
              <path d="M6 6 18 18M18 6 6 18" />
            </Circle>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

export default DeleteButton;
