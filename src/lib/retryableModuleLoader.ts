export function createRetryableModuleLoader<T>(load: () => Promise<T>) {
  let modulePromise: Promise<T> | null = null;

  return function loadRetryableModule() {
    if (!modulePromise) {
      modulePromise = load().catch((error: unknown) => {
        modulePromise = null;
        throw error;
      });
    }
    return modulePromise;
  };
}
