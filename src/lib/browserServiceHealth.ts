import type { ServiceStatus } from "../controllers/serviceHealthController";

type BrowserServiceVersion = {
  name?: string;
  version?: string;
  buildId?: string;
  startedAtMillis?: number;
  features?: string[];
  areaMetadata?: {
    concurrency?: number;
    fetchTimeoutMs?: number;
    strategies?: string[];
  };
  distributed?: unknown;
};

export async function requestBrowserServiceStatus(serverUrl: string): Promise<ServiceStatus> {
  const baseUrl = serverUrl.trim().replace(/\/+$/, "");
  const started = performance.now();
  const [healthResponse, versionResponse] = await Promise.all([
    fetch(`${baseUrl}/health`, { cache: "no-store" }),
    fetch(`${baseUrl}/version`, { cache: "no-store" }),
  ]).catch((error) => {
    throw new Error(`Service unavailable: ${String(error)}`);
  });
  if (!healthResponse.ok) throw new Error("Service health check failed.");
  if (!versionResponse.ok) throw new Error(`Service version response could not be read: ${versionResponse.status}`);
  const health = await healthResponse.json().catch(() => null) as { ok?: boolean } | null;
  const version = await versionResponse.json().catch(() => null) as BrowserServiceVersion | null;
  if (!version) throw new Error("Service version response could not be read: empty response");
  const features = version.features ?? [];
  const healthOk = health?.ok === true;
  return {
    ok: healthOk,
    healthOk,
    versionOk: true,
    latencyMs: Math.max(0, Math.round(performance.now() - started)),
    name: version.name ?? "panoon-service",
    version: version.version ?? "",
    buildId: version.buildId ?? "",
    startedAtMillis: version.startedAtMillis ?? null,
    features,
    areaMetadataSupported: features.includes("area-metadata"),
    areaJobsSupported: features.includes("area-jobs"),
    distributedWorkersSupported: Boolean(version.distributed) || features.includes("distributed-worker-protocol"),
    areaMetadataConcurrency: version.areaMetadata?.concurrency ?? null,
    areaMetadataFetchTimeoutMs: version.areaMetadata?.fetchTimeoutMs ?? null,
    areaMetadataStrategies: version.areaMetadata?.strategies ?? [],
    message: healthOk ? `${version.name ?? "PanoOn"} ${version.version ?? ""}`.trim() : "Service health check failed.",
    warnings: healthOk ? [] : ["Service health check failed."],
  };
}
