import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "../lib/invoke";
import { parseFlowDocument, type PanoOneFlowDocument } from "../lib/flowFiles";
import { prepareMetadataSteps, type MetadataOperation } from "../models/metadataSession";
import type { Locale } from "../i18n";

type Draft = {
  workspaceDir: string;
  revision: string;
  flow: PanoOneFlowDocument;
  busy: boolean;
};
type Request = {
  transportId: string;
  action: "get" | "apply";
  expiresAt: number;
  instanceId?: string;
  windowId?: string;
  workspaceDir?: string;
  revision?: string;
  draftRevision?: string;
  replaceExisting?: boolean;
  flow?: unknown;
  flowPath?: string;
};
type Identity = { instanceId: string; windowId: string; serverUrl: string };
type Options = {
  enabled: boolean;
  draft: Draft;
  language: Locale;
  apply: (flow: PanoOneFlowDocument, operations: MetadataOperation[]) => void;
};

export function useDesktopFlowBridge(options: Options) {
  const current = useRef(options);
  current.current = options;
  const identity = useRef<Identity | null>(null);
  const version = useRef({ prefix: crypto.randomUUID(), value: 0, signature: "" });
  const baseline = useRef({ workspaceDir: "", signature: "" });
  const applying = useRef(false);
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const [error, setError] = useState("");
  const flowSignature = JSON.stringify(options.draft.flow);
  if (baseline.current.workspaceDir !== options.draft.workspaceDir) {
    baseline.current = { workspaceDir: options.draft.workspaceDir, signature: flowSignature };
  }
  const signature = JSON.stringify([options.draft.workspaceDir, options.draft.revision, options.draft.flow]);
  if (version.current.signature !== signature) {
    version.current.signature = signature;
    version.current.value += 1;
  }
  const snapshot = () => ({
    ...identity.current, ...current.current.draft,
    busy: current.current.draft.busy || applying.current,
    draftRevision: version.current.prefix + ":" + version.current.value,
    dirty: JSON.stringify(current.current.draft.flow) !== baseline.current.signature,
  });

  useEffect(() => {
    if (!options.enabled) return;
    let disposed = false;
    const connectionId = crypto.randomUUID();
    const removers: (() => void)[] = [];
    const assertCurrent = (request: Request) => {
      const state = snapshot();
      if (disposed || request.expiresAt <= Date.now()) throw new Error("桌面请求已经过期。");
      if (request.instanceId !== state.instanceId || request.windowId !== state.windowId) throw new Error("桌面目标窗口发生变化。");
      if (!state.workspaceDir || request.workspaceDir !== state.workspaceDir || request.revision !== state.revision) {
        throw new Error("桌面项目或输入版本发生变化，请重新读取当前方案。");
      }
      if (request.draftRevision !== state.draftRevision) throw new Error("处理方案已被修改，请重新读取当前方案。");
      if (current.current.draft.busy) throw new Error("桌面正在处理其他任务，请等待任务结束。");
      if (state.dirty && !request.replaceExisting) throw new Error("当前方案包含未保存的编辑，需要明确设置 replaceExisting=true。");
      return state;
    };
    const execute = async (request: Request) => {
      if (disposed || request.expiresAt <= Date.now()) throw new Error("桌面请求已经过期。");
      if (request.action === "get") return snapshot();
      if (applying.current) throw new Error("另一个方案正在验证，请等待完成。");
      const before = assertCurrent(request);
      applying.current = true;
      try {
        let flow: PanoOneFlowDocument;
        let operations: MetadataOperation[];
        if (request.flowPath) {
          const imported = await invoke<{ flow: unknown; operations: MetadataOperation[] }>("metadata_request", {
            request: { action: "flow_import", path: request.flowPath,
              provider: before.flow.provider,
              extensionsDir: before.flow.extensionsDir || before.workspaceDir + "/extensions",
              extensionPython: before.flow.extensionPython },
          });
          flow = parseFlowDocument(imported.flow, before.flow.provider);
          operations = imported.operations;
        } else {
          const inline = request.flow as Record<string, unknown> | undefined;
          if (inline && (Array.isArray(inline.dependencies) && inline.dependencies.length
            || inline.assets && typeof inline.assets === "object" && Object.keys(inline.assets).length)) {
            throw new Error("包含便携资源校验信息的方案需要通过 flowPath 加载。");
          }
          flow = parseFlowDocument(request.flow, before.flow.provider);
          const catalog = await invoke<{ operations: MetadataOperation[] }>("metadata_request", {
            request: { action: "operations", provider: flow.provider, operationModules: flow.operationModules,
              extensions: flow.extensions, extensionsDir: flow.extensionsDir, extensionPython: flow.extensionPython },
          });
          operations = catalog.operations;
        }
        assertCurrent(request);
        flow.steps = prepareMetadataSteps(flow.steps, operations, current.current.language);
        const validation = await invoke<{ valid: boolean }>("metadata_request", {
          request: { action: "session_validate", workspaceDir: before.workspaceDir, revision: before.revision,
            provider: flow.provider, steps: flow.steps, operationModules: flow.operationModules, flowRequirements: flow.requires,
            extensions: flow.extensions, extensionsDir: flow.extensionsDir, extensionPython: flow.extensionPython },
        });
        if (!validation.valid) throw new Error("处理方案未通过参数和输入字段检查。");
        assertCurrent(request);
        flushSync(() => current.current.apply(flow, operations));
        if (request.flowPath) baseline.current = { workspaceDir: before.workspaceDir, signature: JSON.stringify(flow) };
        applying.current = false;
        return snapshot();
      } finally {
        applying.current = false;
      }
    };
    const start = async () => {
      removers.push(await listen<Request>("metadata-desktop-request", event => {
        void execute(event.payload).then(
          result => ({ result }),
          reason => ({ error: { status: 409, message: reason instanceof Error ? reason.message : String(reason) } }),
        ).then(response => invoke("desktop_flow_reply", { transportId: event.payload.transportId, response }))
          .catch(reason => { if (!disposed) setError(String(reason)); });
      }));
      removers.push(await listen<string>("metadata-desktop-error", event => { if (!disposed) setError(event.payload); }));
      if (disposed) { removers.forEach(remove => remove()); return; }
      const connected = await invoke<Identity>("desktop_flow_connect", { connectionId });
      if (disposed) await invoke("desktop_flow_disconnect", { connectionId });
      else { identity.current = connected; setError(""); }
    };
    void start().catch(reason => { if (!disposed) setError(String(reason)); });
    return () => {
      disposed = true;
      removers.forEach(remove => remove());
      identity.current = null;
      void invoke("desktop_flow_disconnect", { connectionId }).catch(reason => console.error(reason));
    };
  }, [options.enabled, connectionAttempt]);

  return {
    error,
    reconnect: () => setConnectionAttempt(value => value + 1),
    markSaved: (flow: PanoOneFlowDocument, workspaceDir: string) => {
      if (current.current.draft.workspaceDir === workspaceDir) {
        baseline.current = { workspaceDir, signature: JSON.stringify(flow) };
      }
    },
  };
}
