import { createContext, useContext } from "react";
import type { ToastController } from "./toastController";

/**
 * The app shell provides its one toast controller here, so a view can offer Undo or show progress
 * without every view taking more callback props. Views rendered on their own (tests, previews)
 * get a quiet fallback that still runs the work.
 */
export const ToastContext = createContext<ToastController | null>(null);

const quietToastController: ToastController = {
  toast: null,
  showToast: () => undefined,
  showActionToast: () => undefined,
  showProgressToast: (_title, task) => task(),
  showErrorToast: () => undefined,
  holdToast: () => undefined,
  clearToast: () => undefined,
};

export function useToast(): ToastController {
  return useContext(ToastContext) ?? quietToastController;
}
