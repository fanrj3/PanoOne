export type UpdateRuntimeState = "idle" | "checking" | "available" | "installing" | "current" | "unpublished" | "error";

export type UpdatePhase = "" | "downloading" | "installing";
export type UpdateErrorStage = "" | "checking" | "downloading" | "installing";

export type UpdateRuntimeSnapshot = Readonly<{
  state: UpdateRuntimeState;
  version: string;
  error: string;
  errorStage: UpdateErrorStage;
  checkedAtMillis: number;
  noticeDismissed: boolean;
  phase: UpdatePhase;
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  revision: number;
}>;

export type UpdateRuntimeStore = ReturnType<typeof createUpdateRuntimeStore>;

const initialSnapshot: UpdateRuntimeSnapshot = {
  state: "idle",
  version: "",
  error: "",
  errorStage: "",
  checkedAtMillis: 0,
  noticeDismissed: false,
  phase: "",
  percent: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  revision: 0,
};

export function createUpdateRuntimeStore(initial: Partial<UpdateRuntimeSnapshot> = {}) {
  let snapshot: UpdateRuntimeSnapshot = { ...initialSnapshot, ...initial };
  const listeners = new Set<() => void>();

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish(next: Partial<Omit<UpdateRuntimeSnapshot, "revision">>) {
      snapshot = { ...snapshot, ...next, revision: snapshot.revision + 1 };
      listeners.forEach((listener) => listener());
      return snapshot;
    },
  };
}
