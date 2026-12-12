import { invoke, isTauri } from "./invoke";
import { normalizeControllerUrl, pairedControllerUrlValid, validPairingCode } from "./workersSetup";

export type PairingDiagnostic = { stage: string; status: string; message: string };
export type LanPairingReport = {
  ok: boolean;
  serverUrl: string;
  controllerId: string;
  controllerName: string;
  protocolVersion: string;
  latencyMs: number;
  discoveryMethod: string;
  diagnostics: PairingDiagnostic[];
  message: string;
};

/** Resolve by code, then verify controller identity and protocol before starting a Worker. */
export async function pairLanController(pairingCode: string, serverUrl = "", expectedControllerId?: string, controllerPort = 8787) {
  if (!isTauri()) throw new Error("LAN pairing requires the desktop app.");
  if (!validPairingCode(pairingCode)) throw new Error("Enter a 4–64 character pairing code (letters, digits, - or _).");
  const url = normalizeControllerUrl(serverUrl);
  if (url && !pairedControllerUrlValid(url)) throw new Error("Enter an http:// or https:// controller address, or leave it empty for LAN discovery.");
  return invoke<LanPairingReport>("pair_lan_controller", {
    pairingCode: pairingCode.trim(),
    controllerPort,
    ...(url ? { serverUrl: url } : {}),
    ...(expectedControllerId ? { expectedControllerId } : {}),
  });
}
