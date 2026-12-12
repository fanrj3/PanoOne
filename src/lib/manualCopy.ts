import { writeClipboardText } from "./clipboard";

/**
 * When the clipboard cannot be written, the text is shown in place, selected, so the person can
 * copy it themselves; a toast that disappears with the text in it is not enough.
 */
export type ManualCopyRequest = { title: string; value: string };

type Listener = () => void;
let request: ManualCopyRequest | null = null;
const listeners = new Set<Listener>();

function publish(next: ManualCopyRequest | null) {
  request = next;
  for (const listener of [...listeners]) listener();
}

export const manualCopyStore = {
  subscribe(listener: Listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  getSnapshot() {
    return request;
  },
  show(next: ManualCopyRequest) {
    publish(next);
  },
  close() {
    if (request) publish(null);
  },
};

/**
 * Copies the text, or opens it for manual copying. Resolves true when the clipboard took it.
 * `title` heads the manual-copy dialog, so it names what is being copied ("Copy panoid"),
 * never the success message.
 */
export async function copyOrShowText(value: string, title: string) {
  try {
    await writeClipboardText(value);
    return true;
  } catch {
    manualCopyStore.show({ title, value });
    return false;
  }
}
