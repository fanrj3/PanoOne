import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createHash, randomUUID } from "node:crypto";
import { loadDshSessionPatches, dshConfigurationFailure, resolveDshHome } from "./dsh-config.mjs";
import { emitPathOnly, withAttachmentPaths } from './attachment-input.mjs';
import { decodeDshModelId, loadDshModels } from './dsh-models.mjs';
import { addUsage, dshUsage } from '../models.mjs';
import { readAcpCatalog } from './acp-catalog.mjs';
import { supplementDshReasoning } from './dsh-catalog.mjs';
import { stopChild } from './shared.mjs';

// DSH headless is a one-shot NDJSON driver. It has no approval-response
// channel, so it must never be started with implicit blanket approval.
export async function createAdapter({ candidate, cwd, mcp, emit, spawn, sessionId, sessionKey, mcpServerName }) {
  // Snapshot before starting a turn. Headless explicitly reapplies its configured
  // model even on --session-id, so rereading the GUI on each send would silently
  // change a live conversation's provider/model.
  // Discovery supplies a version. Test doubles and older launch shims may not;
  // in that case retain the official headless defaults rather than guessing a
  // profile schema from an unknown runtime.
  const { patches: sessionPatches } = typeof candidate.version === "string" && candidate.version.trim()
    ? await loadDshSessionPatches({ candidate, cwd })
    : { patches: [] };
  const directory = await mkdtemp(join(tmpdir(), "panoone-dsh-"));
  const patchPath = join(directory, "mcp.json");
  const basePatches = [{ insert: [{
    id: "panoone-chat-mcp", name: "@deepseek-ai/dsh-mcp-client", config: {
      // Users may already have a global server named panoone. DSH reserves
      // each namespace, so the per-conversation bridge needs a unique name.
      // Resumed sessions retain previous tool names; keep their namespace stable.
      serverName: /^panoone-chat-[A-Za-z0-9_-]{1,19}$/.test(mcpServerName || '') ? mcpServerName : `panoone-chat-${createHash('sha256').update(String(sessionKey || sessionId || randomUUID())).digest('hex').slice(0, 16)}`, transport: "stdio", command: mcp.command,
      args: mcp.args ?? [], env: mcp.env ?? {}, cwd,
      failOnStartupError: true,
      // The installed official plugin exposes tool-call/reconnect policies;
      // MCP initialization uses its SDK default after native service preflight.
      toolCallTimeoutMs: 120_000,
      reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 5000, maxAttempts: 3 },
    },
  }] }, ...sessionPatches];
  try { await writeFile(patchPath, JSON.stringify(basePatches), { encoding: "utf8", mode: 0o600 }); }
  catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  let currentSession = sessionId;
  let active;
  let closed = false;

  return {
    async models({model} = {}) {
      const saved=await loadDshModels({candidate,cwd});
      const catalogRoot=join(directory,'catalog');await mkdir(catalogRoot,{recursive:true});
      const catalogPatch=join(catalogRoot,'settings.json');
      const credentialPath=join(resolveDshHome({env:{...process.env,...candidate.env},cwd}),'.credentials.yaml');
      const catalogPatches=sessionPatches.map(patch=>patch.id==='credentials'?{...patch,config:{...patch.config,path:patch.config?.path||credentialPath}}:patch);
      await writeFile(catalogPatch,JSON.stringify(catalogPatches),{mode:0o600});
      try {
        const result=await readAcpCatalog({candidate,cwd,spawn,args:['--profile','acp','--patch',catalogPatch],env:{DSH_HOME:join(catalogRoot,'home'),DSH_TELEMETRY_DISABLED:'1'},model,defaultModel:saved.defaultModel,isolatedHome:true});
        // Keep configured routes visible when the isolated native catalog cannot
        // resolve their inherited provider. An unrelated built-in route's effort
        // must never be presented as capability of the saved selection.
        if(result.error || result.models.find(entry=>entry.id===(model||saved.defaultModel))?.reasoningStatus==='unknown') {
          const fallback={...saved,models:saved.models.map(entry=>({...entry,reasoningStatus:entry.reasoning?'supported':'unknown'}))};
          const supplemented=await supplementDshReasoning({candidate,cwd,spawn,patches:sessionPatches,catalog:fallback,model});
          if(supplemented)return supplemented;
          if(result.error)return {...fallback,error:result.error};
        }
        if(saved.defaultModel)result.defaultModel=saved.defaultModel;
        const selected=sessionPatches.find(p=>p.id==='agent-default-model')?.config;
        for(const entry of result.models){entry.default=entry.id===result.defaultModel;if(entry.id===saved.defaultModel&&entry.reasoning?.efforts.some(e=>e.id===selected?.reasoningEffort))entry.reasoning.defaultEffort=selected.reasoningEffort;}
        return result;
      } catch {
        const supplemented=await supplementDshReasoning({candidate,cwd,spawn,patches:sessionPatches,catalog:saved,model}).catch(()=>null);
        return supplemented||{...saved,error:'model_capability_unavailable'};
      }
    },
    async send({ text, sessionId: resumeId, attachments = [], model, reasoningEffort, resetReasoning = false }) {
      if (closed) throw new Error("DSH adapter is closed");
      if (active) throw new Error("A DSH turn is already running");
      const inherited = sessionPatches.find(patch => patch.id === 'agent-default-model')?.config;
      const explicitSelection = model == null ? undefined : decodeDshModelId(model);
      if (model != null && !explicitSelection) throw new Error('invalid_model');
      let effort = reasoningEffort;
      if (effort == null && resetReasoning) {
        // A different provider/model makes headless discard the previous
        // model's effort itself. Never apply the saved model's effort to it.
        const differentModel = explicitSelection && (explicitSelection.provider !== inherited?.provider || explicitSelection.model !== inherited?.model);
        if (!differentModel) {
          if (typeof inherited?.reasoningEffort !== 'string' || !inherited.reasoningEffort) throw new Error('reasoning_default_unavailable');
          effort = inherited.reasoningEffort;
        }
      }
      const selection = model == null ? (effort != null && inherited ? { ...inherited } : undefined) : explicitSelection;
      // This overlay belongs only to this adapter. No saved DSH selection or
      // provider configuration is changed, including for resumed sessions.
      if (effort != null && !selection) throw new Error('reasoning_effort_unavailable');
      const configured = selection ? { ...selection, ...(effort != null ? { reasoningEffort: effort } : {}) } : undefined;
      await writeFile(patchPath, JSON.stringify([...basePatches, ...(configured ? [{ id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model', disabled: false, config: configured }] : [])]), { encoding: 'utf8', mode: 0o600 });
      emitPathOnly(emit, attachments, '当前 DSH headless 通过本地路径接收附件，可调用文件工具读取；未作为原生图片输入发送。');
      const args = [...(candidate.args ?? []), "--patch", patchPath, "--profile", "headless", "--json",
        "--permission-mode", "workspace-write", "--approval-policy", "never"];
      const resume = resumeId ?? currentSession;
      if (resume) args.push("--session-id", resume);
      args.push("-");
      emit({ type: "status", status: "running", text: "DSH headless: approval requests are denied; this driver has no interactive approval channel." });
      await new Promise((resolve, reject) => {
        let child;
        try {
          child = spawn(candidate.executable, args, {
            cwd, env: { ...process.env, ...(candidate.env ?? {}) },
            stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false,
          });
        } catch (error) { reject(error); return; }
        const run = { child, cancelled: false };
        active = run;
        let buffer = "", stderr = "", final, completedTurn = false, finalTextEmitted = false, protocolErrors = [], finished = false;
        const decoder = new StringDecoder("utf8");
        const toolNames = new Map();
        let processSequence = 0;
        let turnUsage, usageIncomplete = false; const usageSteps = new Set();
        const onLine = (line) => {
          if (!line.trim()) return;
          let event;
          try { event = JSON.parse(line); } catch { return; }
          switch (event.type) {
            case "session":
              currentSession = event.sessionId;
              emit({ type: "session", sessionId: currentSession });
              break;
            case "text": emit({ type: "text_delta", text: event.text ?? "" }); break;
            // Official headless JSON projects committed readable reasoning as thinking.
            // Keep this distinct from a summary; do not forward arbitrary event fields.
            case "thinking":
              if (typeof event.text === "string") emit({ type: "process", kind: "thinking", id: `thinking-${++processSequence}`, text: event.text, source: "dsh.thinking", status: "completed" });
              break;
            case "tool_call":
              toolNames.set(event.callId, event.tool);
              emit({ type: "tool", id: event.callId, name: event.tool, input: event.input, status: "running" });
              break;
            case "tool_result":
              emit({ type: "tool", id: event.callId, name: toolNames.get(event.callId), output: event.result,
                status: event.status === "error" ? "error" : "complete" });
              break;
            case "status": {
              if (event.phase === "turn_end" && event.reason?.kind === "completed") completedTurn = true;
              if (event.phase === 'step_end') {
                const key = `${event.turn}:${event.step}`;
                const value = event.usage;
                if (!usageSteps.has(key)) {
                  usageSteps.add(key);
                  const usage = dshUsage(value);
                  if (usage) emit({ type: 'metadata', context: { source: 'dsh.step_end', observedAt: Date.now(), lastRequest: usage } });
                  if (!usage) { usageIncomplete = true; emit({ type: 'metadata', clearUsage: true }); }
                  else if (!usageIncomplete) { turnUsage = addUsage(turnUsage, usage); if (turnUsage) emit({ type: 'metadata', usage: turnUsage }); }
                }
              }
              emit({ type: "status", status: typeof event.phase === "string" ? event.phase : "running", text: event.phase }); break;
            }
            case "error":
              // DSH can report a recoverable attempt/transport error before
              // retrying the same turn successfully. Do not turn that
              // intermediate diagnostic into a terminal UI error; the final
              // record is the authority for whether the turn completed.
              if (event.message) protocolErrors.push(String(event.message).slice(0, 2000));
              break;
            case "final":
              final = event;
              if (event.reason?.kind === "completed") completedTurn = true;
              if (event.sessionId) currentSession = event.sessionId;
              // The final record is lossless; individual DSH text records may
              // be truncated by its built-in event byte limit.
              // A goal-driven follow-up can emit a second empty final record
              // after the requested turn. Keep the first complete response
              // intact, while still accepting text from a final record that
              // follows a completed turn boundary.
              const finalText = event.text ?? "";
              if (!finalTextEmitted || event.reason?.kind === "completed" || finalText) {
                if (!finalTextEmitted || event.reason?.kind === "completed") emit({ type: "text", text: finalText });
                if (finalText) finalTextEmitted = true;
              }
              break;
          }
        };
        const receive = (chunk) => {
          buffer += decoder.write(chunk);
          let position;
          while ((position = buffer.indexOf("\n")) !== -1) {
            onLine(buffer.slice(0, position));
            buffer = buffer.slice(position + 1);
          }
          if (Buffer.byteLength(buffer) > 16 * 1024 * 1024) {
            protocolErrors.push("DSH event exceeded the 16 MB message limit");
            child.kill();
          }
        };
        const finish = (error, code) => {
          if (finished) return;
          finished = true;
          buffer += decoder.end();
          if (buffer.trim()) onLine(buffer);
          if (active === run) active = undefined;
          // A DSH session may start a goal-driven follow-up turn while the
          // one-shot headless process is shutting down. That follow-up can
          // end as `aborted/disposed` and return a non-zero code after the
          // requested turn already completed. Keep the successful turn
          // boundary instead of replacing it with the shutdown turn.
          const completed = completedTurn || final?.reason?.kind === "completed";
          const status = run.cancelled ? "cancelled" : !error && completed ? "complete" : "error";
          if (status === "error") {
            const message = error?.message ?? final?.reason?.error?.message ?? protocolErrors.at(-1) ?? (stderr.trim() || "DSH exited before completing the turn");
            emit({ type: "error", text: dshConfigurationFailure(message) ?? message });
          }
          emit({ type: "done", status });
          resolve();
        };
        child.stdout.on("data", receive);
        child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
        child.once("error", (error) => finish(error));
        child.once("close", (code) => finish(undefined, code));
        child.stdin.on("error", () => {});
        child.stdin.end(withAttachmentPaths(text, attachments));
      });
    },
    async respond() {
      throw new Error("DSH headless does not support interactive permission replies. Use an ACP-capable agent for approval prompts.");
    },
    async cancel() {
      if (active) { active.cancelled = true; active.child.kill(); }
    },
    async close() {
      closed = true;
      if (active) { active.cancelled = true; await stopChild(active.child); }
      await rm(directory, { recursive: true, force: true });
    },
  };
}
