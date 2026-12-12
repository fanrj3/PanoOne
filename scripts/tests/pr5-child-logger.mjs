import { createRuntimeLogger } from "../../service-runtime/observability/logger.js";
import { reserveEvents } from "../../service-runtime/observability/capacity.js";

const logger = createRuntimeLogger({ component: "area-execution" });
await logger.ready;
const reservations = [];
if (process.argv[2] === "capacity") {
  for (let index = 0; index < 3; index += 1) reservations.push(await reserveEvents(logger.root, logger.directory, 128));
}
process.stdout.write(JSON.stringify({ identity: logger.identity, reservations }) + "\n");
await new Promise(resolve => process.stdin.once("data", resolve));
await logger.close();
process.stdin.pause();
