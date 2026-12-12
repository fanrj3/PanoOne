import type { RuntimeLogEvent } from "../../src/lib/runtimeLogTypes";
export const SUMMARY_MILLIS: number;
export const RECENT_BYTES: number;
export const RECENT_EVENTS: number;
export type PolicyEvent = Partial<RuntimeLogEvent> & Pick<RuntimeLogEvent, "level" | "event" | "message" | "data" | "context" | "error"> & { generated?: boolean };
export class LogPolicy {
  observe(item: RuntimeLogEvent, debug: boolean): PolicyEvent[];
  drain(force: boolean): PolicyEvent[];
  confirmed(item: RuntimeLogEvent): void;
  receipt(item: RuntimeLogEvent): RuntimeLogEvent;
}
