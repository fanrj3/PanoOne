import { readFileSync } from "node:fs";

export const SERVER_NAME = "panoon-service";
export const SERVER_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
