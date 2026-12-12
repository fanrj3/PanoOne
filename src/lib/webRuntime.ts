/**
 * Web runtime bridge: lets the desktop UI run inside a plain browser served by
 * the headless Rust web server. The server injects `window.__PANOON_WEB__ = true`
 * into index.html; this module installs a minimal `__TAURI_INTERNALS__` shim so
 * `@tauri-apps/api` calls are routed to the server's `/api/invoke` endpoint.
 */

import { requestWebRuntimeDialog } from "./webRuntimeDialogStore";

type WebDialogOptions = {
  directory?: boolean;
  multiple?: boolean;
  defaultPath?: string;
  filters?: Array<{ name?: string; extensions?: string[] }>;
  title?: string;
};

let authenticated = false;
export const webRuntimeAuthenticated = () => authenticated;

export async function ensureWebRuntimeSession(labels: { accessToken: string; authenticate: string; authenticationHint: string }): Promise<void> {
  if (!isWebRuntime()) return;
  const status = await fetch("/api/diagnostics/status", { credentials: "same-origin", cache: "no-store" });
  if (status.ok) { authenticated = true; return; }
  if (status.status !== 401) throw new Error(`Web session: HTTP ${status.status}`);
  await requestWebRuntimeDialog({
    title: labels.accessToken,
    label: labels.accessToken,
    description: labels.authenticationHint,
    type: "password",
    confirmLabel: labels.authenticate,
    cancelLabel: "",
    canCancel: false,
    onSubmit: async (accessToken) => {
      const response = await fetch("/api/diagnostics/session", {
        method: "POST",
        credentials: "same-origin",
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!response.ok) return `HTTP ${response.status}`;
      authenticated = true;
      return null;
    },
  });
}

type TauriInternals = {
  invoke: (cmd: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown>;
  transformCallback: (callback?: (response: unknown) => void, once?: boolean) => number;
  convertFileSrc: (filePath: string, protocol?: string) => string;
  metadata: {
    currentWindow: { label: string };
    currentWebview: { label: string; windowLabel: string };
  };
};

export function isWebRuntime(): boolean {
  return typeof window !== "undefined" && (window as unknown as { __PANOON_WEB__?: unknown }).__PANOON_WEB__ === true;
}

export function resolveWebAssetSrc(path: string): string {
  return isWebRuntime() ? fileUrl(path) : "";
}

function fileUrl(filePath: string): string {
  return "/api/file?path=" + encodeURIComponent(filePath);
}

const callbackRegistry = new Map<number, (response: unknown) => void>();
let nextCallbackId = 1;

function transformCallback(callback?: (response: unknown) => void, once = false): number {
  const id = nextCallbackId++;
  if (callback) {
    callbackRegistry.set(
      id,
      once ? (response) => { callbackRegistry.delete(id); callback(response); } : callback,
    );
  }
  return id;
}

/**
 * Server-side path picker for browser mode. The native desktop uses Tauri's
 * operating-system dialog; the browser asks for an absolute server path.
 */
async function showPathPicker(mode: "open" | "save", options: WebDialogOptions): Promise<string | null> {
  const title = options.title || (mode === "save" ? "保存到" : options.directory ? "选择目录" : "选择文件");
  const path = await requestWebRuntimeDialog({
    title,
    label: title,
    description: "输入服务器上的绝对路径",
    type: "text",
    defaultValue: typeof options.defaultPath === "string" ? options.defaultPath : "",
    confirmLabel: "确定",
    cancelLabel: "取消",
  });
  return path?.trim() || null;
}

async function webInvoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
  if (cmd === "plugin:dialog|open") {
    const options = (args?.options ?? {}) as WebDialogOptions;
    const path = await showPathPicker("open", options);
    if (options.multiple === true) return path ? [path] : [];
    return path;
  }
  if (cmd === "plugin:dialog|save") {
    const options = (args?.options ?? {}) as WebDialogOptions;
    return showPathPicker("save", options);
  }
  if (cmd === "plugin:event|unlisten") {
    const id = typeof args?.eventId === "number" ? args.eventId : typeof args?.id === "number" ? args.id : undefined;
    if (id !== undefined) callbackRegistry.delete(id);
    return null;
  }
  if (
    cmd === "plugin:event|listen"
    || cmd.startsWith("plugin:window|")
    || cmd.startsWith("plugin:webview|")
  ) {
    return null;
  }

  const response = await fetch("/api/invoke", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cmd, args: args ?? {} }),
  });
  if (!response.ok) {
    let message = `Invoke failed: ${cmd}`;
    try {
      const body = await response.json() as { error?: unknown };
      if (body && typeof body.error === "string") message = body.error;
    } catch {
      // Non-JSON error bodies fall back to the generic message.
    }
    throw new Error(message);
  }
  const body = await response.json() as { value?: unknown };
  return body.value;
}

export function installWebRuntimeBridge(): void {
  if (!isWebRuntime()) return;
  if ("__TAURI_INTERNALS__" in window) return;
  (window as unknown as { __TAURI_INTERNALS__: TauriInternals }).__TAURI_INTERNALS__ = {
    invoke: webInvoke,
    transformCallback,
    convertFileSrc: (filePath: string) => fileUrl(filePath),
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { label: "main", windowLabel: "main" },
    },
  };
  (globalThis as unknown as { isTauri: boolean }).isTauri = true;
}
