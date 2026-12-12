import { invoke, isTauri } from "../lib/invoke";
import { useRef, useState } from "react";
import type { I18nResource, Locale } from "../i18n";
import { requestBrowserServiceStatus } from "../lib/browserServiceHealth";
import { localizeErrorDescriptionOnDemand, type ToastController } from "./toastController";

export type ServiceStatus = {
  ok: boolean;
  healthOk: boolean;
  versionOk: boolean;
  latencyMs: number;
  name: string;
  version: string;
  buildId: string;
  startedAtMillis?: number | null;
  features: string[];
  areaMetadataSupported: boolean;
  areaJobsSupported: boolean;
  distributedWorkersSupported?: boolean;
  areaMetadataConcurrency?: number | null;
  areaMetadataFetchTimeoutMs?: number | null;
  areaMetadataStrategies: string[];
  message: string;
  warnings: string[];
};

export type ServiceHealthState = {
  status: ServiceStatus | null;
  error: string;
  busy: boolean;
  attempted: boolean;
};

export type ServiceHealthControllerOptions = {
  serverUrl: string;
  language: Locale;
  serviceLabels: I18nResource["service"];
  feedback: Pick<ToastController, "showToast" | "showErrorToast">;
};

export function useServiceHealthController({
  serverUrl,
  language,
  serviceLabels,
  feedback,
}: ServiceHealthControllerOptions) {
  const [serviceHealth, setServiceHealth] = useState<ServiceHealthState>({
    status: null,
    error: "",
    busy: false,
    attempted: false,
  });
  const requestRef = useRef<Promise<ServiceStatus> | null>(null);

  async function refreshServiceStatus(silent = false) {
    if (requestRef.current) {
      try {
        await requestRef.current;
      } catch {
        // The initiating request owns state and feedback.
      }
      return;
    }
    setServiceHealth((current) => ({ ...current, busy: true, error: "", attempted: true }));
    try {
      const request = isTauri()
        ? invoke<ServiceStatus>("check_service_status", { serverUrl })
        : requestBrowserServiceStatus(serverUrl);
      requestRef.current = request;
      const status = await request;
      setServiceHealth((current) => ({ ...current, status, error: "" }));
      // A problem stays on the service status (Diagnostics) until it is fixed; only success is confirmed here.
      if (!silent && status.ok) feedback.showToast("success", serviceLabels.connected, status.message || undefined);
    } catch (error) {
      const messageText = await localizeErrorDescriptionOnDemand(error, language);
      setServiceHealth((current) => ({ ...current, error: messageText }));
    } finally {
      requestRef.current = null;
      setServiceHealth((current) => ({ ...current, busy: false }));
    }
  }

  async function ensureServiceRunning(
    controllerPort: number,
    proxyPort: number | null,
    pairingCode: string | null,
  ) {
    if (!isTauri()) return;
    try {
      await invoke("ensure_local_service", {
        controllerPort,
        proxyPort: proxyPort ?? null,
        pairingCode: pairingCode && pairingCode.trim() ? pairingCode.trim() : null,
      });
    } finally {
      await refreshServiceStatus(true);
    }
  }

  async function stopService() {
    if (!isTauri()) return 0;
    const killed = await invoke<number>("stop_local_service");
    await refreshServiceStatus(true);
    return killed;
  }

  return { serviceHealth, refreshServiceStatus, ensureServiceRunning, stopService };
}

export type ServiceHealthController = ReturnType<typeof useServiceHealthController>;
