import { invoke } from "../lib/invoke";
import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { createPreviewQueue, type PreviewQueue } from "../lib/previewQueue";
import { sessionErrorMessage } from "./SessionErrorNotice";
import {
  keyvalueConditionsReady,
  parseKeyvalueConditions,
} from "../lib/keyvalueFilter";
import {
  lastPreviewPosition,
  lastShapePosition,
  shapeStepReady,
  type GeoJsonGeometry,
  type ShapeLoadResult,
} from "../lib/shapeFilter";
import { type SessionPreviewResult } from "../lib/keyvalueFilter";
import {
  prepareMetadataSteps,
  type MetadataOperation,
  type MetadataStep,
  type MetadataWorkspaceData,
} from "../models/metadataSession";

export type SessionPreviewState = (Omit<SessionPreviewResult, "report"> & { position: number; bufferGeometry: GeoJsonGeometry | null }) | null;
export type SessionPreviewPending = { position: number; generation: number } | null;
export type SessionPreviewError = { position: number; message: string } | null;
type PreviewRequest = { position: number; steps: MetadataStep[]; generation: number };

// Feature 140: preview queue scheduling and shape loading move together with their
// effect dependencies so the session root keeps only render/command state.
export type SessionPreviewPipelineOptions = {
    desktop: boolean;
    language: string;
    workspace: MetadataWorkspaceData | null;
    steps: MetadataStep[];
    operations: MetadataOperation[];
    metadataPending: boolean;
    busy: boolean;
    shapeCache: Record<string, ShapeLoadResult>;
    workspaceRef: MutableRefObject<MetadataWorkspaceData | null>;
    busyRef: MutableRefObject<boolean>;
    metadataPendingRef: MutableRefObject<boolean>;
    operationModulesRef: MutableRefObject<string[]>;
    previewBusy: MutableRefObject<Promise<void> | null>;
    execute: (operation: () => Promise<void>) => Promise<boolean>;
    setPreview: Dispatch<SetStateAction<SessionPreviewState>>;
    setPreviewPending: Dispatch<SetStateAction<SessionPreviewPending>>;
    setPreviewError: Dispatch<SetStateAction<SessionPreviewError>>;
    setShapeCache: Dispatch<SetStateAction<Record<string, ShapeLoadResult>>>;
};

export function useSessionPreviewPipeline(options: SessionPreviewPipelineOptions) {
  const {
    desktop,
    language,
    workspace,
    steps,
    operations,
    metadataPending,
    busy,
    shapeCache,
    workspaceRef,
    busyRef,
    metadataPendingRef,
    operationModulesRef,
    previewBusy,
    execute,
    setPreview,
    setPreviewPending,
    setPreviewError,
    setShapeCache,
  } = options;
  const previewQueue = useRef<PreviewQueue<PreviewRequest> | null>(null);
  const previewGeneration = useRef(0);
  const previewSignature = useRef("");
  const shapeLoadAttempts = useRef(new Set<string>());

  useEffect(() => {
    const queue = createPreviewQueue<PreviewRequest>({
      delayMs: 320,
      run: async (value) => {
        const current = workspaceRef.current;
        const skipped = !current || value.generation !== previewGeneration.current || busyRef.current || metadataPendingRef.current;
        if (skipped) {
          // 因真实处理/忙碌而跳过时撤销签名，空闲后由 effect 重新调度。
          if (value.generation === previewGeneration.current) previewSignature.current = "";
          setPreviewPending((pending) => pending && pending.generation === value.generation ? null : pending);
          return;
        }
        const promise = invoke<SessionPreviewResult>("metadata_request", { request: {
          action: "session_preview", workspaceDir: current.workspaceDir, revision: current.revision,
          operationModules: operationModulesRef.current, steps: value.steps,
          extensions: current.extensions, extensionsDir: current.extensionsDir, extensionPython: current.extensionPython,
        } }).then((result) => {
          if (value.generation !== previewGeneration.current || workspaceRef.current?.revision !== current.revision || workspaceRef.current?.workspaceDir !== current.workspaceDir) return;
          setPreview({ position: value.position, after: result.after, hitPoints: Array.isArray(result.hitPoints) ? result.hitPoints : [],
            bufferGeometry: result.bufferGeometry ?? null, elapsedMs: result.elapsedMs ?? 0,
            groupSummary: result.groupSummary, groups: result.groups, groupsTruncated: result.groupsTruncated });
          setPreviewError(null);
        }).catch((reason) => {
          if (value.generation !== previewGeneration.current || workspaceRef.current?.revision !== current.revision || workspaceRef.current?.workspaceDir !== current.workspaceDir) return;
          setPreview(null);
          setPreviewError({ position: value.position, message: sessionErrorMessage(reason instanceof Error ? reason.message : String(reason)) });
        }).finally(() => {
          if (previewBusy.current === promise) previewBusy.current = null;
          setPreviewPending((pending) => pending && pending.generation === value.generation ? null : pending);
        });
        previewBusy.current = promise;
        await promise;
      },
    });
    previewQueue.current = queue;
    return () => { queue.dispose(); previewQueue.current = null; };
  }, []);
  useEffect(() => {
    if (!desktop || !workspace) return;
    if (metadataPending || busy) return;
    const signature = JSON.stringify([workspace.workspaceDir, workspace.revision, workspace.summary.count, steps, operations,
        operationModulesRef.current, workspace.extensions, workspace.extensionsDir, workspace.extensionPython, language]);
    if (previewSignature.current === signature) return;
    previewSignature.current = signature;
    setPreview(null);
    const position = lastPreviewPosition(steps);
    if (position === null) { previewGeneration.current += 1; setPreview(null); setPreviewPending(null); setPreviewError(null); return; }
    const step = steps[position];
    if (step.name === "filter_by_keyvalue") {
      const conditions = parseKeyvalueConditions(step.conditions);
      if (!keyvalueConditionsReady(conditions)) {
        previewGeneration.current += 1;
        setPreview(null); setPreviewPending(null); setPreviewError(null);
        return;
      }
    } else if (step.name === "filter_by_shape" && !shapeStepReady(step)) {
      previewGeneration.current += 1;
      setPreview(null); setPreviewPending(null); setPreviewError(null);
      return;
    }
    let prepared: MetadataStep[];
    try { prepared = prepareMetadataSteps(steps.slice(0, position + 1), operations, language); }
    catch (reason) {
      previewGeneration.current += 1;
      setPreview(null); setPreviewPending(null);
      setPreviewError({ position, message: reason instanceof Error ? reason.message : String(reason) });
      return;
    }
    previewGeneration.current += 1;
    const generation = previewGeneration.current;
    setPreview(null);
    setPreviewPending({ position, generation });
    setPreviewError(null);
    previewQueue.current?.schedule({ position, steps: prepared, generation });
  }, [steps, operations, desktop, workspace?.workspaceDir, workspace?.revision, workspace?.summary.count,
      workspace?.extensions, workspace?.extensionsDir, workspace?.extensionPython, metadataPending, busy, language]);
  useEffect(() => {
    if (!desktop || !workspace || metadataPending || busy) return;
    const position = lastShapePosition(steps);
    if (position === null) return;
    const step = steps[position];
    const path = typeof step.shape_path === "string" ? step.shape_path.trim() : "";
    if (!path || shapeCache[path] || shapeLoadAttempts.current.has(path)) return;
    void execute(async () => {
      if (shapeLoadAttempts.current.has(path)) return;
      shapeLoadAttempts.current.add(path);
      const result = await invoke<ShapeLoadResult>("metadata_request", { request: { action: "session_shape_load", workspaceDir: workspace.workspaceDir, path } });
      setShapeCache((cache) => (cache[path] ? cache : { ...cache, [path]: result, [result.shapePath]: result }));
    });
  }, [steps, desktop, workspace?.workspaceDir, shapeCache, metadataPending, busy]);
}
