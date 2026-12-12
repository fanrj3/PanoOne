import { setTimeout as delay } from "node:timers/promises";

export function parsePositiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

export function wait(ms, signal) {
  return delay(ms, undefined, { signal });
}
