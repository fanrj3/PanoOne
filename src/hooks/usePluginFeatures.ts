import { useCallback, useEffect, useRef, useState } from "react";
import type { ActiveView } from "../views/AppChrome";
import { isTauri } from "../lib/invoke";
import { kernelApi, type InstalledPlugin } from "../lib/kernelApi";
import { hasPluginSettings, readSourcePlugins, type SourcePlugins } from "../lib/sourcePlugins";

export function usePluginFeatures(activeView: ActiveView, port: number, ensureController: () => Promise<void>) {
  const ensureControllerRef = useRef(ensureController);
  ensureControllerRef.current = ensureController;
  const ensurePluginController = useCallback(() => ensureControllerRef.current(), []);
  const [sources, setSources] = useState<{ port: number; value: SourcePlugins | "error" } | null>(null);
  const [operations, setOperations] = useState<{ port: number; enabled: boolean } | null>(null);
  const [settingsPlugins, setSettingsPlugins] = useState<{ port: number; value: InstalledPlugin[] | "error" } | null>(null);
  const [revision, setRevision] = useState(0);
  const desktop = isTauri();

  useEffect(() => {
    if (!desktop || !["area", "metadata", "download", "preferences"].includes(activeView)) return;
    let current = true;
    async function refresh() {
      try {
        await ensurePluginController();
        if (activeView === "metadata") {
          const { plugins } = await kernelApi.installedPlugins(port);
          const enabled = plugins.some(({ id, state, disabled }) => id === "panoone.ops-core" && !disabled
            && (state === "active" || state === "resolved" || state === "stopped"));
          if (current) setOperations({ port, enabled });
        } else {
          const value = await readSourcePlugins(port);
          if (current) setSources({ port, value });
        }
      } catch {
        if (!current) return;
        if (activeView === "metadata") setOperations({ port, enabled: false });
        else setSources({ port, value: "error" });
      }
    }
    void refresh();
    return () => { current = false; };
  }, [activeView, desktop, ensurePluginController, port, revision]);

  useEffect(() => {
    if (!desktop || activeView !== "preferences") return;
    let current = true;
    void ensurePluginController().then(() => kernelApi.installedPlugins(port))
      .then(({ plugins }) => {
        if (current) setSettingsPlugins({ port, value: plugins.filter(({ id, hasSettings }) => hasSettings && !hasPluginSettings(id)) });
      }, () => {
        if (current) setSettingsPlugins({ port, value: "error" });
      });
    return () => { current = false; };
  }, [activeView, desktop, ensurePluginController, port, revision]);

  function invalidatePlugins() {
    setSources(null);
    setOperations(null);
    setSettingsPlugins(null);
    setRevision((current) => current + 1);
  }

  return {
    sourcePlugins: !desktop ? null : sources?.port === port ? sources.value : undefined,
    settingsPlugins: !desktop ? null : { port, plugins: settingsPlugins?.port === port ? settingsPlugins.value : undefined },
    coreOperationsAvailable: !desktop || (operations?.port === port && operations.enabled),
    ensurePluginController,
    invalidatePlugins,
  };
}
