export type WebRuntimeDialogOptions = {
  title: string;
  label: string;
  description?: string;
  type?: "text" | "password";
  defaultValue?: string;
  confirmLabel: string;
  cancelLabel: string;
  canCancel?: boolean;
  onSubmit?: (value: string) => Promise<string | null>;
};

export type WebRuntimeDialogRequest = WebRuntimeDialogOptions & {
  id: number;
  error: string;
  busy: boolean;
  resolve: (value: string | null) => void;
};

let nextDialogId = 1;
let activeDialog: WebRuntimeDialogRequest | null = null;
const queuedDialogs: WebRuntimeDialogRequest[] = [];
const listeners = new Set<() => void>();

function publish(request: WebRuntimeDialogRequest | null) {
  activeDialog = request;
  for (const listener of listeners) listener();
}

export function subscribeWebRuntimeDialog(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getWebRuntimeDialogSnapshot() {
  return activeDialog;
}

export function requestWebRuntimeDialog(options: WebRuntimeDialogOptions): Promise<string | null> {
  return new Promise((resolve) => {
    const request: WebRuntimeDialogRequest = {
      ...options,
      id: nextDialogId++,
      error: "",
      busy: false,
      resolve,
    };
    if (activeDialog) queuedDialogs.push(request);
    else publish(request);
  });
}

function advanceDialogQueue() {
  publish(queuedDialogs.shift() ?? null);
}

export function closeWebRuntimeDialog() {
  const request = activeDialog;
  if (!request || request.busy || request.canCancel === false) return;
  advanceDialogQueue();
  request.resolve(null);
}

export async function submitWebRuntimeDialog(value: string) {
  const request = activeDialog;
  if (!request || request.busy) return;
  publish({ ...request, busy: true, error: "" });
  try {
    const error = await request.onSubmit?.(value);
    if (activeDialog?.id !== request.id) return;
    if (error) {
      publish({ ...activeDialog, busy: false, error });
      return;
    }
    advanceDialogQueue();
    request.resolve(value);
  } catch (reason) {
    if (activeDialog?.id !== request.id) return;
    publish({
      ...activeDialog,
      busy: false,
      error: reason instanceof Error ? reason.message : String(reason),
    });
  }
}
