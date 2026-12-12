import { parentPort, workerData } from "node:worker_threads";
import { createRuntimeLogger } from "./logger.js";
import { redactText } from "./redaction.js";

const logger = createRuntimeLogger({ ...workerData, inProcess: true });
await logger.ready;
parentPort.postMessage({ type: "ready" });
let serial = Promise.resolve();
const serializedMethods = new Set(["recordEvent", "flushLogs", "close", "noteUnconfirmedRange"]);
parentPort.on("message", ({ id, method, args, acknowledgment }) => {
  const reply = (error, value) => {
    Atomics.store(new Int32Array(acknowledgment), 0, 1);
    parentPort.postMessage({ id, ...(error ? { error: { message: redactText(error.message), code: error.code, stack: redactText(error.stack ?? "") } } : { value }) });
    if (method === "close") parentPort.close();
  };
  const execute = async () => {
    Atomics.store(new Int32Array(acknowledgment), 0, 2);
    if (method === "recordEvent") return logger.recordEvent(...args);
    if (!Object.hasOwn(logger, method) || typeof logger[method] !== "function") throw new Error("日志 Worker 方法未登记");
    return logger[method](...args);
  };
  const task = serial.then(execute);
  if (serializedMethods.has(method)) serial = task.catch(() => {});
  void task.then((value) => reply(null, value), (error) => reply(error));
});
