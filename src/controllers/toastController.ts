import { useEffect, useRef, useState } from "react";
import { getI18nResource, type Locale } from "../i18n";
import { createRetryableModuleLoader } from "../lib/retryableModuleLoader";

export type ToastTone = "success" | "warning" | "error" | "info";
/** status: confirms a result · action: one follow-up step (Undo, Show in folder) · progress: work under way */
export type ToastKind = "status" | "action" | "progress";

export type ToastAction = {
  label: string;
  onAction: () => void | Promise<void>;
  /** Shown in place for a moment after the action, e.g. "Calibration restored". */
  doneTitle?: string;
};

export type ToastState = {
  id: number;
  tone: ToastTone;
  title: string;
  description?: string;
  kind?: ToastKind;
  action?: ToastAction;
  /** Overrides the timing policy, e.g. the short confirmation after Undo. */
  durationMs?: number;
  /** Shows the time left to use the action as an emptying ring. */
  countdown?: boolean;
};

export type ToastResult = {
  title: string;
  description?: string;
  action?: ToastAction;
};

export type ActionToastOptions = ToastResult & { tone?: ToastTone; action: ToastAction; durationMs?: number };

const loadErrorLocalizerModule = createRetryableModuleLoader(() => import("../i18n/errors"));

export async function localizeErrorDescriptionOnDemand(error: unknown, language: Locale) {
  try {
    const { localizeErrorDescription } = await loadErrorLocalizerModule();
    return localizeErrorDescription(error, language);
  } catch {
    return String(error);
  }
}

/** An error toast says what went wrong; the generic "Action needed" label is only a fallback. */
export async function localizeToastError(error: unknown, language: Locale, title?: string): Promise<ToastState> {
  const raw = String(error);
  const feedback = getI18nResource(language).feedback;
  const description = await localizeErrorDescriptionOnDemand(raw, language);
  return {
    id: Date.now(),
    kind: "status",
    tone: "error",
    title: title ?? (description || feedback.actionNeeded),
    description: title ? description : undefined,
  };
}

export function isCurrentToastRequest(
  requestId: number,
  currentRequestId: number,
  requestedLanguage: Locale,
  currentLanguage: Locale,
) {
  return requestId === currentRequestId && requestedLanguage === currentLanguage;
}

/**
 * Reviewed timing policy: a status toast stays 3 to 5 seconds by length (warnings up to 8), an error
 * until dismissed, an action toast at least 6 seconds so its button can be used, a progress toast while the work runs.
 */
export function toastDuration(toast: Pick<ToastState, "tone" | "title" | "description" | "kind" | "durationMs">) {
  if (toast.durationMs !== undefined) return toast.durationMs;
  if (toast.kind === "progress" || (toast.tone === "error" && toast.kind !== "action")) return Number.POSITIVE_INFINITY;
  const length = toast.title.length + (toast.description?.length ?? 0);
  if (toast.kind === "action") return Math.max(6_000, Math.min(10_000, 3_000 + length * 60));
  const ceiling = toast.tone === "error" || toast.tone === "warning" ? 8_000 : 5_000;
  return Math.max(3_000, Math.min(ceiling, 2_000 + length * 60));
}

export type ToastControllerOptions = {
  language: Locale;
};

export function useToastController({ language }: ToastControllerOptions) {
  const [toast, setToast] = useState<ToastState | null>(null);
  const requestRef = useRef({ id: 0, language, timer: 0, deadline: 0, remaining: 0, held: false });
  requestRef.current.language = language;

  useEffect(() => {
    if (!toast) return;
    const duration = toastDuration(toast);
    const timing = requestRef.current;
    if (!Number.isFinite(duration)) {
      window.clearTimeout(timing.timer);
      timing.deadline = 0;
      return;
    }
    window.clearTimeout(timing.timer);
    timing.remaining = duration;
    timing.deadline = Date.now() + duration;
    const timer = timing.held ? 0 : window.setTimeout(clearToast, duration);
    timing.timer = timer;
    return () => window.clearTimeout(timing.timer || timer);
  }, [toast]);

  function nextToastId() {
    requestRef.current.id += 1;
    return Date.now() * 1_000 + (requestRef.current.id % 1_000);
  }

  function showToast(tone: ToastTone, title: string, description?: string) {
    setToast({ id: nextToastId(), kind: "status", tone, title, description });
  }

  function showActionToast({ tone = "success", action, ...rest }: ActionToastOptions) {
    const id = nextToastId();
    const runAction = async () => {
      await action.onAction();
      if (action.doneTitle) setToast({ id, kind: "status", tone: "success", title: action.doneTitle, durationMs: 1_500 });
      else clearToast();
    };
    setToast({ id, kind: "action", tone, countdown: rest.durationMs !== Infinity, ...rest, action: { ...action, onAction: runAction } });
  }

  /** Shows the work under way, then turns the same toast into its result. Resolves with the task's own result. */
  async function showProgressToast<T extends ToastResult | null>(title: string, task: () => Promise<T>): Promise<T> {
    const id = nextToastId();
    const ownRequestId = requestRef.current.id;
    const requestedLanguage = language;
    const stillShown = () => isCurrentToastRequest(ownRequestId, requestRef.current.id, requestedLanguage, requestRef.current.language);
    setToast({ id, kind: "progress", tone: "info", title });
    try {
      const result = await task();
      if (stillShown()) {
        if (!result) clearToast();
        else if (result.action) {
          const action = result.action;
          setToast({
            id, kind: "action", tone: "success", title: result.title, description: result.description,
            action: { ...action, onAction: async () => { await action.onAction(); clearToast(); } },
          });
        } else setToast({ id, kind: "status", tone: "success", title: result.title, description: result.description });
      }
      return result;
    } catch (error) {
      if (stillShown()) {
        const failure = await localizeToastError(error, requestedLanguage);
        if (stillShown()) setToast({ ...failure, id });
      }
      throw error;
    }
  }

  function showErrorToast(error: unknown, title?: string) {
    const requestId = ++requestRef.current.id;
    const requestedLanguage = language;
    void localizeToastError(error, requestedLanguage, title).then((nextToast) => {
      if (isCurrentToastRequest(
        requestId,
        requestRef.current.id,
        requestedLanguage,
        requestRef.current.language,
      )) setToast(nextToast);
    });
  }

  /** Pauses dismissal while the pointer is over the toast or focus is inside it. */
  function holdToast(held: boolean) {
    const timing = requestRef.current;
    if (timing.held === held) return;
    timing.held = held;
    if (held) {
      window.clearTimeout(timing.timer);
      timing.timer = 0;
      if (timing.deadline) timing.remaining = Math.max(0, timing.deadline - Date.now());
    } else if (timing.deadline) {
      const remaining = Math.max(1_000, timing.remaining);
      timing.deadline = Date.now() + remaining;
      timing.timer = window.setTimeout(clearToast, remaining);
    }
  }

  function clearToast() {
    requestRef.current.id += 1;
    const timing = requestRef.current;
    window.clearTimeout(timing.timer);
    timing.timer = 0;
    timing.deadline = 0;
    setToast(null);
  }

  return { toast, showToast, showActionToast, showProgressToast, showErrorToast, holdToast, clearToast };
}

export type ToastController = ReturnType<typeof useToastController>;
