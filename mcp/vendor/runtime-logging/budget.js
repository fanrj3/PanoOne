import { openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import native from "fs-native-extensions";

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_EVENTS = 4096;
const SLOTS = 4096;
export const WRITE_ACK_TIMEOUT_MS = 120_000;

export function openLoggingBudget(configuration) {
  const data = new Int32Array(configuration.buffer);
  const offset = 2 + configuration.slot * 2;
  const descriptor = openSync(configuration.path, "a+", 0o600);
  async function locked(execute) {
    const deadline = performance.now() + 5000;
    while (!native.tryLock(descriptor)) {
      if (performance.now() >= deadline) throw Object.assign(new Error("日志队列锁等待超过五秒"), { code: "LOG_BACKPRESSURE_TIMEOUT" });
      await delay(1);
    }
    try { return execute(); } finally { native.unlock(descriptor); }
  }
  const status = () => {
    let bytes = 0, events = 0;
    for (let slot = 0; slot <= Atomics.load(data, 0); slot += 1) {
      bytes += Atomics.load(data, 2 + slot * 2); events += Atomics.load(data, 3 + slot * 2);
    }
    return { bytes, events };
  };
  return {
    configuration, status,
    async reserve(bytes) {
      if (bytes > MAX_BYTES) throw Object.assign(new Error("日志消息超过队列容量"), { code: "LOG_EVENT_TOO_LARGE" });
      const deadline = performance.now() + 5000;
      while (true) {
        const accepted = await locked(() => {
          const used = status();
          if (used.bytes + bytes > MAX_BYTES || used.events >= MAX_EVENTS) return false;
          Atomics.add(data, offset, bytes); Atomics.add(data, offset + 1, 1); return true;
        });
        if (accepted) return;
        if (performance.now() >= deadline) throw Object.assign(new Error("日志队列等待超过五秒"), { code: "LOG_BACKPRESSURE_TIMEOUT" });
        await delay(10);
      }
    },
    async release(bytes) {
      await locked(() => {
        if (Atomics.load(data, offset) < bytes || Atomics.load(data, offset + 1) < 1) throw new Error("日志队列确认计数无效");
        Atomics.sub(data, offset, bytes); Atomics.sub(data, offset + 1, 1);
      });
    },
    adopt: (slot, bytes) => locked(() => {
      const source = 2 + slot * 2;
      if (Atomics.load(data, source) < bytes || Atomics.load(data, source + 1) < 1) throw new Error("Worker 日志转交计数无效");
      Atomics.sub(data, source, bytes); Atomics.sub(data, source + 1, 1);
      Atomics.add(data, offset, bytes); Atomics.add(data, offset + 1, 1);
    }),
    clearSlot: (slot) => locked(() => { Atomics.store(data, 2 + slot * 2, 0); Atomics.store(data, 3 + slot * 2, 0); }),
    close: () => closeSync(descriptor),
  };
}

export function createLoggingBudget(directory) {
  const configuration = { buffer: new SharedArrayBuffer((2 + SLOTS * 2) * 4), path: join(directory, "queue-budget.lock"), slot: 0 };
  const budget = openLoggingBudget(configuration);
  const active = new Map(), free = [];
  let next = 1;
  return Object.assign(budget, {
    allocateThread() {
      const slot = free.length ? free.pop() : next++;
      if (slot >= SLOTS) throw Object.assign(new Error("日志来源达到容量限制"), { code: "LOG_BACKPRESSURE_TIMEOUT" });
      const data = new Int32Array(configuration.buffer); Atomics.store(data, 0, Math.max(slot, Atomics.load(data, 0)));
      let completed; const done = new Promise((resolve) => { completed = resolve; });
      active.set(slot, done);
      let reclaimed;
      return { configuration: { ...configuration, slot },
        reclaim: () => reclaimed ??= budget.clearSlot(slot),
        finish: () => { if (active.delete(slot)) { free.push(slot); completed(); } },
      };
    },
    async waitForThreads() {
      const deadline = performance.now() + WRITE_ACK_TIMEOUT_MS;
      while (active.size) {
        if (performance.now() >= deadline) throw new Error("Worker threads 的日志尚未完成关闭");
        await delay(10);
      }
    },
  });
}
