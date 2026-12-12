import { Agent, request } from "undici";

const MAPILLARY = "/mapillary/accessToken";

export function mapillaryCredentialStore(desktopBroker, env = process.env) {
  const agent = desktopBroker ? new Agent({ connections: 2 }) : null;
  const call = (suffix, method, body) => request(`http://127.0.0.1:${desktopBroker.port}${MAPILLARY}${suffix}`, {
    dispatcher: agent,
    method,
    body,
    headers: {
      authorization: `Bearer ${desktopBroker.token}`,
      ...(body !== undefined ? { "content-length": String(Buffer.byteLength(body)) } : {}),
    },
    signal: AbortSignal.timeout(3000),
    maxRedirections: 0,
  });
  const envStatus = env.MAPILLARY_ACCESS_TOKEN?.trim() ? "present" : "absent";
  return {
    writable: Boolean(desktopBroker),
    async status() {
      if (!desktopBroker) return envStatus;
      const reply = await call("/status", "GET");
      const status = await reply.body.text();
      if (reply.statusCode !== 200 || !["present", "absent"].includes(status)) {
        throw new Error("credential broker status failed");
      }
      return status === "absent" ? envStatus : status;
    },
    async write(value) {
      const reply = await call("", "PUT", value ?? "");
      await reply.body.dump();
      if (reply.statusCode !== 204) throw new Error("credential broker write failed");
    },
    async close() {
      await agent?.destroy();
    },
  };
}
