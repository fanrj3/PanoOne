import { BandSkeleton } from "../feedback/LoadingStates";
import { useDelayedFlag } from "../../hooks/useDelayedFlag";

// Alternating user and agent turns, bottom-aligned like the real thread.
const TURNS: { role: "user" | "assistant"; lines: string[] }[] = [
  { role: "user", lines: ["w-48"] },
  { role: "assistant", lines: ["w-[min(30rem,80%)]", "w-[min(26rem,72%)]", "w-[min(18rem,52%)]"] },
  { role: "user", lines: ["w-36"] },
  { role: "assistant", lines: ["w-[min(28rem,76%)]", "w-[min(14rem,44%)]"] },
];

/** Placeholder for a saved conversation that is still being read: nothing for 300ms, then its shape. */
export function AgentThreadSkeleton({ label }: { label: string }) {
  const shown = useDelayedFlag(true, 300, 0);
  return (
    <div className="flex h-full min-h-40 flex-col justify-end gap-4 px-8 pt-5 pb-6" role="status" aria-busy="true" aria-label={label} data-agent-thread-skeleton>
      {shown ? TURNS.map((turn, index) => (
        <div key={index} className={turn.role === "user" ? "flex justify-end" : "grid gap-2"}>
          {turn.role === "user"
            ? <BandSkeleton className={`${turn.lines[0]} h-10 rounded-2xl`} />
            : turn.lines.map((width, line) => <BandSkeleton key={line} className={`${width} h-3 rounded-md`} />)}
        </div>
      )) : null}
    </div>
  );
}
