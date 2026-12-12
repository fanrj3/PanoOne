import { timingSafeEqual } from "node:crypto";

export function isLocalOrigin(request) {
  if (!request.headers.origin) return true;
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(request.headers.origin).hostname.toLowerCase());
  } catch { return false; }
}

export function authorizeContributionSummary(request, pairingCode) {
  const supplied = Buffer.from(String(request.headers["x-panoon-pairing-code"] ?? ""));
  const expected = Buffer.from(pairingCode);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function contributionJobSummary(snapshot) {
  if (!snapshot) return null;
  return {
    jobId: snapshot.jobId,
    state: snapshot.state,
    pauseRequested: snapshot.pauseRequested,
    progress: snapshot.progress,
    options: { name: snapshot.options?.name ?? "" },
    serverTimeMillis: snapshot.serverTimeMillis,
  };
}

export function contributionWorkerSummary(snapshot) {
  const { diagnostics, proxyRoute, current, currents, nodeToken, ...safe } = snapshot;
  const withoutImage = (item) => item ? { jobId: item.jobId, taskId: item.taskId } : null;
  return { ...safe, current: withoutImage(current), currents: (currents ?? []).map(withoutImage) };
}

export function sharingClosedResponse() {
  return { status: 403, body: { error: "lan_sharing_closed", message: "主控尚未开放局域网，或已关闭协作。请让主控重新开放后再连接。", reconnectRequired: true,
    diagnostics: { stage: "network", code: "lan_sharing_closed", message: "主控已关闭局域网协作。", retryable: true } } };
}

// A pairing code grants contribution access, never access to desktop files,
// task management, completed images, diagnostics exports or metadata APIs.
export function remoteRouteAllowed(path, method) {
  if (method === "GET" && ["/health", "/version"].includes(path)) return true;
  if (path === "/v1/distributed/connect" && method === "POST") return true;
  if (path === "/v1/distributed/workers/register" && method === "POST") return true;
  if (method === "GET" && ["/v1/distributed/workers", "/v1/distributed/jobs", "/v1/distributed/channel-probe"].includes(path)) return true;
  if (method === "GET" && /^\/v1\/distributed\/workers\/[^/]+\/groups\/[^/]+\/input\.json$/.test(path)) return true;
  if (method === "POST" && /^\/v1\/distributed\/workers\/[^/]+\/(heartbeat|leave|pause|resume|groups\/lease|tasks\/lease|tasks\/[^/]+\/(start|result|diagnostics))$/.test(path)) return true;
  return method === "PUT" && /^\/v1\/distributed\/workers\/[^/]+\/tasks\/[^/]+\/artifacts\/.+$/.test(path);
}
