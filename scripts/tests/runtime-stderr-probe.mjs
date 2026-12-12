import { setTimeout as delay } from "node:timers/promises";

const secret = process.env.PANOON_TEST_STDERR_SECRET;
if (!secret) throw new Error("需要 stderr 验证凭据");
const text = Buffer.from(`读取错误：${secret}\n`);
const boundary = Buffer.byteLength("读取错误：") + Math.floor(Buffer.byteLength(secret) / 2);
process.stderr.write(text.subarray(0, boundary));
await delay(50);
process.stderr.write(text.subarray(boundary));
process.stderr.write("x".repeat(32768) + "\n");
process.stderr.write("末条输出");
