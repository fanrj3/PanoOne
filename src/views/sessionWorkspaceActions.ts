import { invoke, isTauri } from "../lib/invoke";
import { kernelApi } from "../lib/kernelApi";
import { requireSourcePlugin, sourcePluginText } from "../lib/sourcePlugins";
import { open, save } from "@tauri-apps/plugin-dialog";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { JobConfig } from "../lib/appStorage";
import { autoImportMap } from "../lib/importMapping";
import { createFlowDocument, flowFileName, parseFlowDocument, type PanoOneFlowDocument } from "../lib/flowFiles";
import { resolveNetworkProxy } from "../lib/networkProxy";
import type { Locale } from "../i18n";
import type { ActiveView } from "./AppChrome";
import { relocateSessionPath } from "../lib/sessionPaths";
import { metadataFieldVisible, prepareMetadataSteps, type MetadataOperation, type MetadataProvider, type MetadataStep, type MetadataWorkspaceData, type SessionDownload } from "../models/metadataSession";
import type { ShapeLoadResult } from "../lib/shapeFilter";
import {
  parseRegionGeometry, regionBounds, sourceRegionGeometry, type RegionGeometry,
} from "../lib/regionGeometry";
import type { KeyvalueCondition } from "../lib/keyvalueFilter";
import type { ImportPanelState, SessionRangeMode } from "./sessionWorkspaceTypes";
import type { Text } from "./sessionWorkspaceText";
import { gsvCollectionRequest, type GsvCollectionSettings } from "../models/metadataSession";


export type SessionWorkspaceActionsDeps = {
  text: Text;
  language: Locale;
  config: JobConfig;
  workspace: MetadataWorkspaceData | null;
  workspaceRef: MutableRefObject<MetadataWorkspaceData | null>;
  workerLockedRef: MutableRefObject<boolean>;
  request: (action: string, extra?: Record<string, unknown>, options?: { stage?: string; silent?: boolean }) => Promise<MetadataWorkspaceData>;
  adoptWorkspace: (value: MetadataWorkspaceData) => void;
  openProject: (pathValue: string) => Promise<boolean>;
  onBeforeFetch: () => Promise<void>;
  controllerPort: number;
  onNavigate: (view: ActiveView) => void;
  operations: MetadataOperation[];
  setOperations: Dispatch<SetStateAction<MetadataOperation[]>>;
  operationModules: string[];
  setOperationModules: Dispatch<SetStateAction<string[]>>;
  setOperation: Dispatch<SetStateAction<string>>;
  steps: MetadataStep[];
  setSteps: Dispatch<SetStateAction<MetadataStep[]>>;
  setShapeCache: Dispatch<SetStateAction<Record<string, ShapeLoadResult>>>;
  importPanel: ImportPanelState | null;
  setImportPanel: Dispatch<SetStateAction<ImportPanelState | null>>;
  provider: MetadataProvider;
  source: MetadataProvider;
  batchName: string;
  setBatchName: Dispatch<SetStateAction<string>>;
  sessionName: string;
  parentDir: string;
  setParentDir: Dispatch<SetStateAction<string>>;
  regionGeometry: RegionGeometry | null;
  setRegionGeometry: Dispatch<SetStateAction<RegionGeometry | null>>;
  regionInputError: string;
  setRegionInputError: Dispatch<SetStateAction<string>>;
  setCoordinateText: Dispatch<SetStateAction<string>>;
  setBounds: Dispatch<SetStateAction<string[]>>;
  distance: number;
  gsvCollection: GsvCollectionSettings;
  rangeMode: SessionRangeMode;
  setRangeMode: Dispatch<SetStateAction<SessionRangeMode>>;
  rangeSourceBatchId: string;
  setRangeSourceBatchId: Dispatch<SetStateAction<string>>;
  reusedRangeMapMode: "rectangle" | "polygon";
  captureBatchId: string;
  setCaptureBatchId: Dispatch<SetStateAction<string>>;
  flowName: string;
  setFlowName: Dispatch<SetStateAction<string>>;
  flowDescription: string;
  setFlowDescription: Dispatch<SetStateAction<string>>;
  flowScope: Pick<PanoOneFlowDocument, "sources" | "requires">;
  setFlowScope: Dispatch<SetStateAction<Pick<PanoOneFlowDocument, "sources" | "requires">>>;
  onFlowSaved?: (flow: PanoOneFlowDocument, workspaceDir: string) => void;
  outdoorOnly: boolean;
  includeHistory: boolean;
  serviceUrl: string;
  /** Asks in the app's own dialog (not window.confirm, whose buttons follow the system language) whether to re-collect `batchName`. */
  confirmRecollect: (batchName: string) => Promise<boolean>;
};

export function createSessionWorkspaceActions(deps: SessionWorkspaceActionsDeps) {
  const {
    text,
    language,
    config,
    workspace,
    workspaceRef,
    workerLockedRef,
    request,
    adoptWorkspace,
    openProject,
    onBeforeFetch,
    onNavigate,
    operations,
    setOperations,
    operationModules,
    setOperationModules,
    setOperation,
    steps,
    setSteps,
    setShapeCache,
    importPanel,
    setImportPanel,
    provider,
    source,
    batchName,
    setBatchName,
    sessionName,
    parentDir,
    setParentDir,
    regionGeometry,
    setRegionGeometry,
    regionInputError,
    setRegionInputError,
    setCoordinateText,
    setBounds,
    distance,
    gsvCollection,
    rangeMode,
    setRangeMode,
    rangeSourceBatchId,
    setRangeSourceBatchId,
    reusedRangeMapMode,
    captureBatchId,
    setCaptureBatchId,
    flowName,
    setFlowName,
    flowDescription,
    setFlowDescription,
    flowScope,
    setFlowScope,
    outdoorOnly,
    includeHistory,
    serviceUrl,
  } = deps;

  function updateCoordinates(value: RegionGeometry | null) {
    const geometry = value ? parseRegionGeometry(value) : null;
    setRegionGeometry(geometry);
    setRegionInputError("");
    setCoordinateText(geometry ? JSON.stringify(geometry, null, 2) : "");
    setBounds(geometry ? regionBounds(geometry).map(String) : ["", "", "", ""]);
  }
  function changeRangeMode(value: SessionRangeMode) {
    // 范围输入控件更新后保持页面滚动位置。
    const container = document.querySelector<HTMLElement>(".workspace");
    const scrollTop = container?.scrollTop ?? window.scrollY;
    setRangeMode(value);
    setRangeSourceBatchId("");
    updateCoordinates(regionGeometry);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (container) container.scrollTop = scrollTop;
      else window.scrollTo(0, scrollTop);
    }));
  }
  function updateMapCoordinates(value: RegionGeometry | null) {
    if (rangeMode === "batch" && !value) {
      changeRangeMode(reusedRangeMapMode === "rectangle" ? "map-rectangle" : "map-polygon");
    }
    updateCoordinates(value);
  }
  function assertMetadataUnlocked() {
    if (workerLockedRef.current) throw new Error(text("本机作为工作节点连接了远端主控：为保持任务归属一致，元信息采集与处理已锁定（下载页仍可用）。", "This device runs a Worker for a remote controller, so metadata collection and processing are locked (the download page stays available).", "Este dispositivo ejecuta un Worker para un controlador remoto, así que la recopilación y el procesamiento de metadatos están bloqueados (la página de descarga sigue disponible).", "この端末はリモートのコントローラーの Worker として動作しているため、メタデータの取得と処理はロックされています（ダウンロードページは使えます）。"));
  }
  async function chooseDirectory(target: "parent" | "session") {
    if (target === "session") assertMetadataUnlocked();
    const path = await open({ directory: true, multiple: false });
    if (typeof path !== "string") return;
    if (target === "parent") setParentDir(path);
    else await openProject(path);
  }
  async function createSession() {
    assertMetadataUnlocked();
    adoptWorkspace(await request("session_create", { parentDir, name: sessionName.trim() }));
  }
  async function checkCollectionSource(provider: MetadataProvider) {
    if (!isTauri()) return;
    await requireSourcePlugin(provider, async () => {
      await onBeforeFetch();
      return { sources: await kernelApi.sources(deps.controllerPort), depth: false, depthDecoder: false };
    }, "region", sourcePluginText[language]);
  }
  async function fetchSession() {
    assertMetadataUnlocked();
    if (!captureBatchId && (!regionGeometry || regionInputError)) throw new Error(regionInputError || text("请提供有效的区域范围。", "Provide a valid area.", "Indica un área válida.", "有効な範囲を指定してください。"));
    const batch = workspaceRef.current?.manifest.batches.find((item) => item.id === captureBatchId);
    const captureProvider = batch?.provider || provider;
    await checkCollectionSource(captureProvider);
    if (!workspaceRef.current) {
      await createSession();
      updateCoordinates(regionGeometry);
    }
    const current = workspaceRef.current!;
    const region = !batch ? regionGeometry : null;
    if (!batch && !region) throw new Error(text("请提供有效的区域范围。", "Provide a valid area.", "Indica un área válida.", "有効な範囲を指定してください。"));
    let result: MetadataWorkspaceData | undefined;
    try {
      result = await request("session_fetch", {
        provider: captureProvider, batchId: batch?.id, batchName: batchName.trim(), resume: Boolean(batch),
        ...(region ? { regionGeometry: region } : {}),
        ...(!batch && rangeMode === "batch" && rangeSourceBatchId ? { rangeSourceBatchId } : {}),
        accessToken: config.mapillary.accessToken, proxyUrl: await resolveNetworkProxy(config.network),
        ...(!batch ? { workers: config.workers, timeoutSecs: config.requestTimeoutSecs, retries: config.metadataRetries,
          crawlingDistanceMeters: distance, outdoorOnly, includeHistory,
          ...(captureProvider === "google" ? gsvCollectionRequest(gsvCollection, distance, includeHistory) : {}) } : {}),
        serviceUrl,
      }, { stage: "fetching_metadata" });
    } finally {
      const inspected = result === undefined ? await request("session_inspect", { revision: "raw", batchId: batch?.id }) : result;
      adoptWorkspace(inspected);
      const recoveredBatch = inspected.manifest.batches.find((item) => item.id === (batch?.id ||
        (inspected.manifest.activeBatchId !== current.manifest.activeBatchId ? inspected.manifest.activeBatchId : null)));
      if (result || recoveredBatch) {
        const selectedBatchId = result?.batchId || recoveredBatch?.id || "";
        setCaptureBatchId(selectedBatchId);
        const selectedBatch = inspected.manifest.batches.find((item) => item.id === selectedBatchId);
        if (selectedBatch) updateCoordinates(sourceRegionGeometry(selectedBatch.source));
        setBatchName("");
      }
    }
  }
  async function refetchSession() {
    assertMetadataUnlocked();
    const current = workspaceRef.current;
    if (!current) return;
    const batch = current.manifest.batches.find((item) => item.id === captureBatchId);
    if (!batch) throw new Error(text("请选择需要重新采集的批次。", "Choose a batch to collect again.", "Elige un lote para volver a recopilar.", "再取得するバッチを選択してください。"));
    const region = sourceRegionGeometry(batch.source);
    if (!region) throw new Error(text("当前批次没有可用的区域范围。", "This batch has no saved area bounds.", "Este lote no tiene un área guardada.", "このバッチには保存された範囲がありません。"));
    if (!await deps.confirmRecollect(batch.name)) return;
    await checkCollectionSource(batch.provider);
    let result: MetadataWorkspaceData | undefined;
    try {
      result = await request("session_fetch", {
        provider: batch.provider, batchId: batch.id, regionGeometry: region,
        restart: true, replace: true,
        accessToken: config.mapillary.accessToken, proxyUrl: await resolveNetworkProxy(config.network),
        workers: config.workers, timeoutSecs: config.requestTimeoutSecs, retries: config.metadataRetries,
        serviceUrl, crawlingDistanceMeters: distance, outdoorOnly,
        ...gsvCollectionRequest({ ...gsvCollection, collectionPlannerVersion: "gsv-collection-units-v2" }, distance, includeHistory),
      }, { stage: "fetching_metadata" });
    } finally {
      adoptWorkspace(result ?? await request("session_inspect", { revision: "raw", batchId: batch.id }));
    }
  }
  async function importFiles() {
    assertMetadataUnlocked();
    const paths = await open({ multiple: true, filters: [{ name: "Metadata", extensions: ["json", "jsonl", "csv", "geojson"] }] });
    if (!paths) return;
    adoptWorkspace(await request("session_import", { workspaceDir: workspaceRef.current?.workspaceDir || "", parentDir, name: sessionName.trim(), batchName: batchName.trim(), provider: source, inputPaths: Array.isArray(paths) ? paths : [paths] }));
  }
  async function chooseInputFiles() {
    const paths = await open({ multiple: true, filters: [{ name: "Metadata", extensions: ["json", "jsonl", "csv", "geojson"] }] });
    if (!paths) return;
    const list = (Array.isArray(paths) ? paths : [paths]).filter((item): item is string => typeof item === "string");
    if (!list.length) return;
    const probe = await request("session_file_columns", { path: list[0] }) as { kind?: string; columns?: string[]; sample?: Record<string, string> };
    const columns = Array.isArray(probe?.columns) ? probe.columns : [];
    const stem = list[0].split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? "";
    const current = workspaceRef.current?.workspaceDir ?? "";
    setImportPanel({
      paths: list, kind: typeof probe?.kind === "string" ? probe.kind : "", columns,
      sample: probe?.sample && typeof probe.sample === "object" ? probe.sample : {},
      map: autoImportMap(columns), provider: source,
      parentDir: current ? current.replace(/[\\/][^\\/]+$/, "") : parentDir, name: stem,
    });
  }
  async function applyInputImport() {
    const panel = importPanel;
    if (!panel) return;
    const map: Record<string, string> = {};
    for (const [target, column] of Object.entries(panel.map)) if (column) map[target] = column;
    if (!map.id) throw new Error(text("请选择影像 ID 所在的列", "Choose the column that contains the image ID.", "Elige la columna con el ID de imagen.", "画像 ID の列を選択してください。"));
    if (!panel.parentDir.trim()) throw new Error(text("请选择保存目录", "Choose a save directory.", "Elige una carpeta de guardado.", "保存先フォルダーを選択してください。"));
    const imported = await request("session_import", {
      workspaceDir: workspaceRef.current?.workspaceDir || "", parentDir: panel.parentDir.trim(), name: panel.name.trim(), batchName: panel.name.trim(),
      provider: panel.provider, inputPaths: panel.paths, columnMap: map,
    });
    adoptWorkspace(imported);
    setImportPanel(null);
    onNavigate("download");
  }
  async function loadFlowFile() {
    const path = await open({ multiple: false, filters: [{ name: "PanoOne flow", extensions: ["panoon-flow.json", "json"] }] });
    if (typeof path !== "string") return;
    const imported = await invoke<{ flow: unknown; operations: MetadataOperation[] }>("metadata_request", {
      request: { action: "flow_import", path, provider: source, extensionsDir: workspace?.extensionsDir || `${workspace?.workspaceDir}/extensions`, extensionPython: workspace?.extensionPython },
    });
    const flow = parseFlowDocument(imported.flow, source);
    const nextOperations = imported.operations;
    setOperationModules(flow.operationModules);
    setOperations(nextOperations);
    setOperation(nextOperations[0]?.name || "");
    if (workspace) {
      const next = { ...workspace, operations: nextOperations, operationModules: flow.operationModules,
        extensions: flow.extensions, extensionsDir: flow.extensionsDir, extensionPython: flow.extensionPython };
      adoptWorkspace(next);
    }
    setFlowName(flow.name);
    setFlowDescription(flow.description);
    setFlowScope({ sources: flow.sources, requires: flow.requires });
    const prepared = { ...flow, steps: prepareMetadataSteps(flow.steps, nextOperations, language) };
    setSteps(prepared.steps);
    deps.onFlowSaved?.(prepared, workspace?.workspaceDir || "");
  }
  async function saveFlowFile() {
    const flow = createFlowDocument({
      name: flowName || workspace?.manifest.name || `${source} processing flow`,
      description: flowDescription,
      provider: source,
      ...flowScope,
      operationModules,
      extensions: workspace?.extensions,
      extensionsDir: workspace?.extensionsDir,
      extensionPython: workspace?.extensionPython,
      steps: prepareMetadataSteps(steps, operations, language),
    });
    const path = await save({ defaultPath: flowFileName(flow.name), filters: [{ name: "PanoOne flow", extensions: ["panoon-flow.json", "json"] }] });
    if (path) {
      await invoke("metadata_request", { request: { action: "flow_export", path, flow } });
      deps.onFlowSaved?.(flow, workspace?.workspaceDir || "");
    }
  }
  async function chooseOperationModules() {
    const paths = await open({ multiple: true, filters: [{ name: "Python", extensions: ["py"] }] });
    if (!paths) return;
    const selected = Array.from(new Set([...operationModules, ...(Array.isArray(paths) ? paths : [paths])]));
    const value = await invoke<{ operations: MetadataOperation[] }>("metadata_request", { request: { action: "operations", provider: source, operationModules: selected,
      extensions: workspace?.extensions, extensionsDir: workspace?.extensionsDir, extensionPython: workspace?.extensionPython } });
    setOperationModules(selected);
    setOperations(value.operations);
    setOperation(value.operations[0]?.name || "");
  }
  async function removeOperationModule(path: string) {
    const selected = operationModules.filter((item) => item !== path);
    const value = await invoke<{ operations: MetadataOperation[] }>("metadata_request", { request: { action: "operations", provider: source, operationModules: selected,
      extensions: workspace?.extensions, extensionsDir: workspace?.extensionsDir, extensionPython: workspace?.extensionPython } });
    const supported = new Set(value.operations.map((item) => item.name));
    setSteps((current) => current.filter((step) => supported.has(step.name)));
    setOperationModules(selected);
    setOperations(value.operations);
    setOperation(value.operations[0]?.name || "");
  }
  function updateStep(position: number, key: string, value: unknown) {
    setSteps((current) => current.map((step, index) => index === position
      ? { ...operations.find((item) => item.name === step.name)?.defaults, ...step, [key]: value } : step));
  }
  function updateKeyvalueStep(position: number, conditions: KeyvalueCondition[], logic: string) {
    setSteps((current) => current.map((step, index) => index === position ? { ...step, conditions, logic } : step));
  }
  async function chooseShapeFile(position: number) {
    const path = await open({ multiple: false, filters: [{ name: "Shape", extensions: ["shp", "zip", "geojson", "json"] }] });
    if (typeof path !== "string") return;
    const result = await invoke<ShapeLoadResult>("metadata_request", { request: { action: "session_shape_load", workspaceDir: workspaceRef.current!.workspaceDir, path } });
    setShapeCache((current) => ({ ...current, [path]: result, [result.shapePath]: result }));
    updateStep(position, "shape_path", result.shapePath);
  }
  function moveStep(position: number, offset: number) { setSteps((current) => { const next = [...current]; [next[position], next[position + offset]] = [next[position + offset], next[position]]; return next; }); }

  return { updateCoordinates, changeRangeMode, updateMapCoordinates, assertMetadataUnlocked, chooseDirectory, createSession, fetchSession, refetchSession, importFiles, chooseInputFiles, applyInputImport, loadFlowFile, saveFlowFile, chooseOperationModules, removeOperationModule, updateStep, updateKeyvalueStep, chooseShapeFile, moveStep };
}
