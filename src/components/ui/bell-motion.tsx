/*
 * Bell motion adapted from "Notification Bell" in Rare UI (https://rareui.com), by Swami Malode.
 * Source: https://github.com/swamimalode07/rare-ui (registry item "notification-bell"), retrieved 2026-11-25.
 * Copyright (c) 2026 Swami Malode. MIT + Commons Clause License Condition v1.0 + Attribution;
 * see public/licenses/rare-ui.txt. Keep this notice.
 *
 * PanoOne changes: only the motion is kept (the swing with a lagging clapper,
 * and the rolling count digits) so the app's own bell button, outline icon
 * and badge styles stay; the glyph is drawn with the lucide Bell paths.
 */
import { useEffect, useRef } from "react";
import {
  animate,
  motion,
  useMotionValue,
  useReducedMotion,
  useSpring,
  useTransform,
  useVelocity,
  type AnimationPlaybackControls,
} from "motion/react";
import { cn } from "@/lib/utils";

// low damping so it keeps swinging for a bit
const SWING_SPRING = { type: "spring", stiffness: 220, damping: 10, mass: 1, restDelta: 0.01 } as const;
const CLAPPER_SPRING = { stiffness: 300, damping: 14, mass: 1 };
const COLUMN_SPRING = { stiffness: 400, damping: 30, mass: 0.9 };

// degrees per second
const IMPULSE = 500;
const MAX_VELOCITY = 900;
const BURST = 5;
const CLAPPER_SWEEP = 13;
const CLAPPER_VELOCITY = 450;

// how many digits to keep above and below, and how far behind the spring can get
const WINDOW = 3;
const LAG = 2;
// a taller window would show the next digit at rest, so the fade rides velocity instead
const ROLL_FADE = 34;
const ROLL_VELOCITY = 9;

const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value));
const digitOf = (value: number) => ((value % 10) + 10) % 10;

/** Swings the bell when `total` goes up; harder for a bigger jump. */
function useBellRing(total: number, reduced: boolean) {
  const swing = useMotionValue(0);
  const swingVelocity = useVelocity(swing);
  // the clapper follows the bell's speed, so it lags behind on its own
  const clapperLag = useTransform(swingVelocity, [-CLAPPER_VELOCITY, 0, CLAPPER_VELOCITY], [CLAPPER_SWEEP, 0, -CLAPPER_SWEEP], { clamp: true });
  const clapper = useSpring(clapperLag, CLAPPER_SPRING);
  const previous = useRef(total);
  const ringing = useRef<AnimationPlaybackControls | null>(null);

  useEffect(() => {
    const delta = total - previous.current;
    previous.current = total;
    if (delta <= 0 || reduced) return;
    const weight = 0.7 + (0.6 * Math.min(delta, BURST)) / BURST;
    const moving = swing.getVelocity();
    // push it the way it is already moving so it swings harder
    const along = moving > 1 ? 1 : -1;
    ringing.current = animate(swing, 0, { ...SWING_SPRING, velocity: clamp(moving + along * IMPULSE * weight, MAX_VELOCITY) });
  }, [total, reduced, swing]);

  useEffect(() => () => ringing.current?.stop(), []);
  return { swing, clapper };
}

/** The lucide Bell outline that swings from its top when `count` rises. */
export function RingingBell({ count, className }: { count: number; className?: string }) {
  const reduced = useReducedMotion() ?? false;
  const { swing, clapper } = useBellRing(count, reduced);
  return (
    <motion.svg
      xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"
      aria-hidden="true" data-slot="ringing-bell" className={cn("lucide lucide-bell", className)}
      // the bell hangs from the top, spinning from the middle looks wrong
      style={{ rotate: swing, transformOrigin: "50% 8%" }}
    >
      <path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326" />
      <motion.path d="M10.268 21a2 2 0 0 0 3.464 0" style={{ rotate: clapper, transformBox: "fill-box", transformOrigin: "50% -150%" }} />
    </motion.svg>
  );
}

// this only moves the way the count moved, so the digits roll the right way
function DigitColumn({ value, reduced }: { value: number; reduced: boolean }) {
  const position = useSpring(value, COLUMN_SPRING);
  const y = useTransform(position, (p) => `${-p * 100}%`);
  const velocity = useVelocity(position);
  const mask = useTransform(velocity, (v) => {
    const fade = Math.min(ROLL_FADE, (Math.abs(v) / ROLL_VELOCITY) * ROLL_FADE);
    return `linear-gradient(to bottom, transparent 0%, #000 ${fade}%, #000 ${100 - fade}%, transparent 100%)`;
  });

  useEffect(() => {
    const gap = value - position.get();
    // on a big jump, move it closer first so there are still digits to show
    if (Math.abs(gap) > LAG) position.jump(value - Math.sign(gap) * LAG);
    if (reduced) position.jump(value);
    else position.set(value);
  }, [value, reduced, position]);

  return (
    <motion.span
      className="relative inline-block h-[1em] overflow-hidden"
      style={{ width: "1ch", maskImage: reduced ? undefined : mask, WebkitMaskImage: reduced ? undefined : mask }}
    >
      <motion.span className="absolute inset-0" style={{ y }}>
        {Array.from({ length: WINDOW * 2 + 1 }, (_, i) => {
          const tile = value - WINDOW + i;
          return <span key={tile} className="absolute inset-x-0 flex justify-center" style={{ top: `${tile * 100}%` }}>{digitOf(tile)}</span>;
        })}
      </motion.span>
    </motion.span>
  );
}

/** Badge digits that roll to the new count, one column per place; `max+` past the cap. */
export function RollingCount({ value, max = 99 }: { value: number; max?: number }) {
  const reduced = useReducedMotion() ?? false;
  const total = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  if (total > max) return <>{max}+</>;
  const places = String(total).length;
  return (
    <span className="inline-flex leading-none" style={{ fontVariantNumeric: "tabular-nums" }}>
      {Array.from({ length: places }, (_, i) => {
        const place = places - 1 - i;
        return <DigitColumn key={place} value={Math.floor(total / 10 ** place)} reduced={reduced} />;
      })}
    </span>
  );
}
