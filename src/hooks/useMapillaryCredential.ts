import { invoke, isTauri } from "../lib/invoke";
import { useEffect, useSyncExternalStore } from "react";
import type { CredentialCheckStatus } from "../lib/kernelApi";

type CredentialState = {
  status: "present" | "absent" | null;
  busy: boolean;
  error: string;
  check: CredentialCheckStatus | "checking" | null;
};

let state: CredentialState = { status: null, busy: false, error: "", check: null };
const listeners = new Set<() => void>();
let revision = 0;

function publish(next: CredentialState) {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useMapillaryCredential() {
  useEffect(() => {
    if (!isTauri() || state.busy) return;
    const requested = revision;
    void invoke<"present" | "absent">("get_mapillary_credential_status").then((status) => {
      if (revision === requested) publish({ ...state, status, busy: false, error: "" });
    }).catch((error: unknown) => {
      if (revision === requested) publish({ ...state, status: null, busy: false, error: String(error) });
    });
  }, []);
}

export function useMapillaryCredentialStatus() {
  return useSyncExternalStore(subscribe, () => state);
}

export async function updateMapillaryCredential(token: string): Promise<boolean> {
  if (state.busy) return false;
  revision += 1;
  publish({ ...state, busy: true, error: "", check: null });
  try {
    await invoke("save_mapillary_token", { token });
    publish({ status: token.trim() ? "present" : "absent", busy: false, error: "", check: null });
    return true;
  } catch (error) {
    publish({ ...state, busy: false, error: String(error) });
    return false;
  }
}

export async function checkMapillaryCredential(check: () => Promise<CredentialCheckStatus>) {
  if (state.busy || state.status !== "present") return;
  revision += 1;
  publish({ ...state, busy: true, error: "", check: "checking" });
  try {
    const result = await check();
    publish({ ...state, busy: false, check: result });
  } catch {
    publish({ ...state, busy: false, check: "unknown" });
  }
}
