import { useSyncExternalStore } from 'react';
import { listen } from '@tauri-apps/api/event';
import { invoke, isTauri } from './invoke';
import type { BubbleMaterial, ThreadMessage } from '@/components/agent/AgentThread';
import { MAX_AGENT_ATTACHMENTS, MAX_AGENT_MESSAGE_BYTES, type AgentAttachment } from './agentAttachments';
import { syncAgentFollowedTasks } from './agentFollowedTask';
import { isAppClosing, registerAppCloseSave } from './desktopClose';
import { loadAgentDrafts, saveAgentDrafts } from './agentDraftStorage';

export type AgentCandidate = { id: string; name: string; installed: boolean; available: boolean; version?: string; path?: string; loginCommand: string; error?: string };
export type AgentWorkspaceContext = { projectPath?: string; projectName?: string; workspaceRoot?: string };
export type AgentTool = { id: string; name: string; input?: unknown; output?: unknown; status?: string; createdAt: number; startedAt?: number; completedAt?: number; userMessageId?: string; turnId?: string };
export type AgentProcessEvent = { id: string; userMessageId?: string; turnId?: string; kind: 'thinking' | 'status' | 'tool'; text?: string; toolId?: string; activityId?: string; createdAt: number; updatedAt?: number; status?: string; source?: string; truncated?: boolean };
export type AgentPermission = { requestId: string; title?: string; reason?: string; description?: string; name?: string; input?: unknown; details?: unknown; kind?: string; questions?: { id: string; header?: string; question?: string; isSecret?: boolean; options?: { label: string; description?: string }[] }[]; createdAt: number };
export type AgentCompletionReport = { id: string; jobId: string; serviceUrl: string; state: 'watching' | 'ready' | 'reporting' | 'reported' | 'failed'; jobState: string; snapshot?: {total: number; completed: number; failed: number; cancelled: number; skippedExisting: number; percent: number; outputDir: string; name?: string}; updatedAt: number; error?: string };
export type AgentQueuedMessage = { id: string; text: string; createdAt: number; attachments?: AgentAttachment[] };
export type AgentSession = { id: string; agentId: string; title: string; cwd: string; model?: string | null; reasoningEffort?: string | null; nativeSessionId?: string; messages: ThreadMessage[]; tools: AgentTool[]; processEvents?: AgentProcessEvent[]; completionReports?: AgentCompletionReport[]; queuedMessages?: AgentQueuedMessage[]; queuePaused?: boolean; queueError?: string; permissions: AgentPermission[]; busy: boolean; loaded?: boolean; error?: string; status?: string; createdAt: number; updatedAt: number };
type AgentState = { candidates: AgentCandidate[]; sessions: AgentSession[]; drafts: Record<string, string>; draftAttachments: Record<string, AgentAttachment[]>; draftModels: Record<string, string | null>; draftReasoning: Record<string, string | null>; material: BubbleMaterial; loading: boolean; scanning: boolean; error: string; ready: boolean };
let state: AgentState = { candidates: [], sessions: [], ...loadAgentDrafts(), material: 'pixel', loading: false, scanning: false, error: '', ready: false };
const subscribers = new Set<() => void>();
let initialization: Promise<void> | undefined;
let listenersInstalled = false;
let draftSaveTimer: ReturnType<typeof setTimeout> | undefined;
function persistDrafts() { clearTimeout(draftSaveTimer); draftSaveTimer = undefined; saveAgentDrafts(state); }
registerAppCloseSave(persistDrafts);
if (typeof window !== 'undefined') {
  const saveWhenHidden = () => { try { persistDrafts(); } catch { /* Explicit close retries and reports the failed save. */ } };
  window.addEventListener('pagehide', saveWhenHidden);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveWhenHidden(); });
}
function update(value: Partial<AgentState>) {
  state = { ...state, ...value };
  if ('drafts' in value || 'draftAttachments' in value || 'draftModels' in value || 'draftReasoning' in value) {
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => { draftSaveTimer = undefined; try { saveAgentDrafts(state); } catch { /* Close confirmation retries and surfaces persistence failures. */ } }, 800);
  }
  for (const listener of subscribers) listener();
}
export function updateAgentDraft(key: string, text: string) {
  if ((state.drafts[key] || '') === text) return;
  update({ drafts: { ...state.drafts, [key]: text } });
}
export function setAgentDraftModel(agentId: string, model: string | null) {
  update({ draftModels: { ...state.draftModels, [agentId]: model }, draftReasoning: { ...state.draftReasoning, [agentId]: null } });
}
export async function setAgentSessionModel(sessionId: string, model: string | null) {
  upsert(await agentRequest<AgentSession>({ action: 'setModel', sessionId, model }));
}
export function setAgentDraftReasoning(agentId: string, reasoningEffort: string | null) {
  update({ draftReasoning: { ...state.draftReasoning, [agentId]: reasoningEffort } });
}
export async function setAgentSessionReasoning(sessionId: string, reasoningEffort: string | null) {
  upsert(await agentRequest<AgentSession>({ action: 'setReasoning', sessionId, reasoningEffort }));
}
function upsert(session: AgentSession) {
  const existing = state.sessions.find(item => item.id === session.id);
  if (existing && existing.updatedAt > session.updatedAt) return;
  if (existing?.messages.length && session.messages.length) {
    const previous = new Map(existing.messages.map(message => [message.id, message]));
    session = { ...session, messages: session.messages.map(message => {
      const old = previous.get(message.id);
      if (!old || message.role !== 'assistant' || old.role !== 'assistant') return message;
      // Read-only native projections do not ride live backend snapshots. Keep
      // only that verified metadata for the exact same message; never restore
      // cleared billing usage or copy another reply's current context.
      return { ...message,
        ...(!message.model && !message.clientModel && ['codex.rollout', 'dsh.session'].includes(old.clientModelSource || '') ? { clientModel: old.clientModel, clientModelSource: old.clientModelSource } : {}),
        ...(!message.context && ['codex.rollout', 'dsh.session'].includes(old.context?.source || '') ? { context: old.context } : {}) };
    }) };
  }
  syncAgentFollowedTasks(session);
  update({ sessions: [{ ...session, loaded: true }, ...state.sessions.filter(item => item.id !== session.id)].sort((a, b) => b.updatedAt - a.updatedAt) });
}
export function addAgentDraftAttachment(key: string, attachment: AgentAttachment) {
  const current = state.draftAttachments[key] || [];
  if (current.some(item => item.id === attachment.id)) return;
  if (current.length >= MAX_AGENT_ATTACHMENTS) throw new Error('attachment_count_exceeded');
  if (current.reduce((total, item) => total + item.size, attachment.size) > MAX_AGENT_MESSAGE_BYTES) throw new Error('attachment_total_too_large');
  update({ draftAttachments: { ...state.draftAttachments, [key]: [...current, attachment] } });
}
export function removeAgentDraftAttachment(key: string, id?: string) {
  update({ draftAttachments: { ...state.draftAttachments, [key]: id ? (state.draftAttachments[key] || []).filter(item => item.id !== id) : [] } });
}
export function moveAgentDraft(from: string, to: string) {
  if (from === to) return;
  const drafts = { ...state.drafts, [to]: state.drafts[from] || '' }; delete drafts[from];
  const draftAttachments = { ...state.draftAttachments, [to]: state.draftAttachments[from] || [] }; delete draftAttachments[from];
  update({drafts, draftAttachments});
}
const loadingSessions = new Map<string, Promise<void>>();
export function loadAgentSession(sessionId: string): Promise<void> {
  const existing = loadingSessions.get(sessionId); if (existing) return existing;
  const request = agentRequest<AgentSession>({ action: 'get', sessionId }).then(upsert).finally(() => { loadingSessions.delete(sessionId); });
  loadingSessions.set(sessionId, request); return request;
}
export async function agentRequest<T>(request: Record<string, unknown>): Promise<T> {
  return invoke<T>('agent_request', { request });
}
export async function scanAgents() {
  if (state.scanning) return;
  update({ scanning: true });
  try { update({ candidates: await agentRequest<AgentCandidate[]>({ action: 'discover' }), error: '' }); }
  catch (error) { if (!isAppClosing()) update({ error: String(error instanceof Error ? error.message : error) }); }
  finally { update({ scanning: false }); }
}
export async function initializeAgentChat() {
  if (!isTauri()) return;
  if (initialization) return initialization;
  initialization = (async () => {
    update({ loading: true });
    try {
      if (!listenersInstalled) {
        await listen<{ session: AgentSession }>('agent-chat-update', event => upsert(event.payload.session));
        await listen('agent-chat-disconnected', () => {
          if (isAppClosing()) return;
          initialization = undefined;
          update({ ready: false, error: 'agent_runtime_disconnected', sessions: state.sessions.map(session => ({ ...session, busy: false, permissions: [] })) });
        });
        listenersInstalled = true;
      }
      const data = await agentRequest<{ sessions: AgentSession[]; settings: { material: BubbleMaterial } }>({ action: 'list' });
      syncAgentFollowedTasks(data.sessions);
      update({ sessions: data.sessions, material: data.settings.material, ready: true, error: '' });
      await scanAgents();
    } catch (error) { initialization = undefined; if (!isAppClosing()) update({ error: String(error instanceof Error ? error.message : error) }); }
    finally { update({ loading: false }); }
  })();
  return initialization;
}
export async function sendAgentMessage({ sessionId, agentId, cwd, text, model, reasoningEffort, attachments = [], onCreated }: { sessionId?: string; agentId: string; cwd: string; text: string; model?: string | null; reasoningEffort?: string | null; attachments?: AgentAttachment[]; onCreated?(id: string): void }) {
  let id = sessionId;
  if (!id) { const session = await agentRequest<AgentSession>({ action: 'create', agentId, cwd, model, reasoningEffort }); upsert(session); id = session.id; onCreated?.(id); }
  const session = await agentRequest<AgentSession>({ action: 'send', sessionId: id, text, queueIfBusy: true, ...(attachments.length ? { attachments: attachments.map(({id}) => ({id})) } : {}) }); upsert(session); return id;
}
export async function sendQueuedAgentMessage(sessionId: string, queuedMessageId: string) {
  upsert(await agentRequest<AgentSession>({ action: 'send', sessionId, queuedMessageId }));
}
export async function changeSession(action: 'cancel' | 'respond' | 'deleteMessage' | 'removeQueuedMessage' | 'retryCompletionReport', sessionId: string, args: Record<string, unknown> = {}) {
  upsert(await agentRequest<AgentSession>({ action, sessionId, ...args }));
}
export async function deleteAgentSession(sessionId: string) {
  await agentRequest({ action: 'deleteSession', sessionId });
  const drafts = { ...state.drafts }; delete drafts[sessionId];
  const draftAttachments = { ...state.draftAttachments }; delete draftAttachments[sessionId];
  update({ sessions: state.sessions.filter(session => session.id !== sessionId), drafts, draftAttachments });
}
export async function setBubbleMaterial(material: BubbleMaterial) {
  await agentRequest({ action: 'settings', material }); update({ material });
}
const subscribeAgentChat = (callback: () => void) => { subscribers.add(callback); return () => { subscribers.delete(callback); }; };
export function useAgentChatSelector<T>(selector: (state: AgentState) => T): T {
  return useSyncExternalStore(subscribeAgentChat, () => selector(state));
}
export function useAgentChat() { return useAgentChatSelector(value => value); }

export function agentErrorMessage(error: string, language: string) {
  const zh = language === 'zh'; const ja = language === 'ja'; const es = language === 'es';
  if (/(?:attachment_too_large|agent_attachment_size_limit|(?<!s_)attachment_size_limit)/.test(error)) return zh ? '附件不能为空，且单个文件不能超过 20 MB。请选择其他文件。' : ja ? '空でない20 MB以内のファイルを選択してください。' : es ? 'Selecciona un archivo no vacío de hasta 20 MB.' : 'Choose a nonempty file of 20 MB or less.';
  if (/(?:attachments_size_limit|attachment_total_too_large)/.test(error)) return zh ? '每条消息的附件总大小不能超过 40 MB。请移除部分附件后重试。' : ja ? '添付の合計は40 MB以内です。一部を削除してください。' : es ? 'Los adjuntos deben sumar hasta 40 MB. Quita algunos y reintenta.' : 'Attachments must total 40 MB or less. Remove some and retry.';
  if (/(?:agent_attachment_|invalid_attachment|attachment_metadata_unavailable|attachment_integrity_failed)/.test(error)) return zh ? '无法读取或保存附件。请确认文件可访问，移除后重新添加；如果仍失败，请检查应用数据目录权限和磁盘空间。' : ja ? '添付を読み取り・保存できません。ファイルを確認して再追加し、保存先の権限と空き容量を確認してください。' : es ? 'No se pudo leer o guardar el adjunto. Comprueba el archivo, añádelo otra vez y revisa permisos y espacio.' : 'Could not read or save the attachment. Check file access, add it again, and check app data permissions and disk space.';
  if (/(?:failed to initialize sqlite state runtime|failed to initialize state runtime|codex_local_state_unwritable)/i.test(error)) {
    return zh ? 'Codex 无法初始化本地数据目录。请确认该目录可写，再重试回复；受限的启动环境可能阻止目录访问。' : ja ? 'Codex のローカルデータを初期化できません。保存先への書き込み権限を確認して再試行してください。起動元の制限が影響する場合があります。' : es ? 'Codex no pudo inicializar sus datos locales. Comprueba que la carpeta permita escritura y reintenta; el entorno de inicio puede restringir el acceso.' : 'Codex could not initialize its local data. Check that its data folder is writable, then retry; a restricted launch environment can block access.';
  }
  if (/(?:not logged in|authentication required|authentication failed|invalid api.?key|401 Unauthorized|please log in)/i.test(error)) {
    return zh ? 'Agent 需要重新认证。请在对应客户端完成登录后重试回复。' : ja ? 'エージェントの認証が必要です。クライアントでログインしてから再試行してください。' : es ? 'El agente necesita autenticación. Inicia sesión en su cliente y reintenta.' : 'The agent needs authentication. Sign in through its client, then retry.';
  }
  const key = Object.keys(errorMessages).find(key => error.includes(key));
  if (key) return errorMessages[key][zh ? 0 : ja ? 3 : es ? 2 : 1];
  return zh ? 'Agent 未完成本次回复。展开错误详情查看原因，处理后可重试回复。' : ja ? '応答を完了できませんでした。エラーの詳細を確認してから再試行してください。' : es ? 'El agente no completó la respuesta. Consulta los detalles del error y vuelve a intentarlo.' : 'The agent did not finish this reply. Check the error details, resolve the cause, then retry.';
}
const errorMessages: Record<string, string[]> = {
  attachment_too_large: ['单个附件不能超过 20 MB。请选择更小的文件。', 'Each attachment must be 20 MB or smaller.', 'Cada adjunto debe ser de 20 MB o menos.', '添付は1ファイル20 MB以内にしてください。'],
  attachment_count_exceeded: ['每条消息最多添加 8 个附件。', 'Add up to 8 attachments per message.', 'Máximo 8 adjuntos por mensaje.', '添付は1メッセージ8個までです。'],
  attachment_total_too_large: ['每条消息的附件总大小不能超过 40 MB。', 'Attachments must total 40 MB or less per message.', 'Los adjuntos deben sumar 40 MB o menos.', '添付の合計は40 MB以内にしてください。'],
  attachment_read_failed: ['无法读取附件。请重新选择该文件。', 'Could not read the attachment. Select it again.', 'No se pudo leer el adjunto. Selecciónalo de nuevo.', '添付を読み取れません。再選択してください。'],
  attachment_not_found: ['附件已不存在，请移除后重新添加。', 'The attachment is missing. Remove it and add it again.', 'Falta el adjunto. Elimínalo y añádelo de nuevo.', '添付が見つかりません。削除して再追加してください。'],
  dsh_model_config_unsupported: ['无法安全读取 DSH 保存的模型配置。请在 DSH 的模型页面重新选择提供方和默认模型，保存后新建对话重试。', 'PanoOne could not safely read DSH’s saved model configuration. Select a provider and default model in DSH’s Models page, save, then start a new conversation.', 'No se pudo leer de forma segura la configuración de modelos de DSH. Selecciona y guarda un proveedor y modelo predeterminado en DSH; después crea una conversación.', 'DSH の保存済みモデル設定を安全に読み取れません。DSH のモデル画面でプロバイダーと既定モデルを選択・保存し、新しい会話で再試行してください。'],
  dsh_model_config_conflict: ['DSH 保存的提供方与默认模型配置不完整或互不匹配。请在 DSH 的模型页面确认可用的提供方和默认模型，保存后新建对话重试。', 'DSH’s saved provider and default model are incomplete or inconsistent. Choose an available provider and default model in DSH’s Models page, save, then start a new conversation.', 'El proveedor y modelo guardados en DSH están incompletos o no coinciden. Selecciona y guarda una combinación disponible en DSH y crea una conversación.', 'DSH のプロバイダーと既定モデルの設定が不完全、または一致していません。DSH のモデル画面で有効な組み合わせを保存し、新しい会話で再試行してください。'],
  dsh_model_config_unavailable: ['当前 DSH 安装缺少读取既有模型配置所需的插件。请更新或修复 DSH，再返回 PanoOne 重新扫描并新建对话。', 'This DSH installation is missing plugins needed for its saved model configuration. Update or repair DSH, then rescan in PanoOne and start a new conversation.', 'A esta instalación de DSH le faltan complementos para su configuración guardada. Actualiza o repara DSH; después vuelve a buscarlo y crea una conversación en PanoOne.', '保存済みモデル設定に必要な DSH プラグインが見つかりません。DSH を更新・修復し、PanoOne で再検索して新しい会話を作成してください。'],
  agent_low_integrity: ['PanoOne 当前以 Windows 低完整性权限运行，无法启动本机 Agent。请从独立预览包或正式安装目录打开应用后重试。', 'PanoOne is running at Windows Low integrity and cannot start a local agent. Open the standalone preview or installed application, then retry.', 'PanoOne se ejecuta con integridad baja de Windows. Abre la versión independiente o instalada y reintenta.', 'Windows の低整合性で実行中のためエージェントを開始できません。独立プレビューまたはインストール済みアプリから開き直してください。'],
  agent_integrity_unavailable: ['无法确认 PanoOne 的 Windows 运行权限。请重新启动应用后重试。', 'PanoOne could not check its Windows runtime permissions. Restart the application and retry.', 'No se pudieron comprobar los permisos de PanoOne. Reinicia la aplicación y reintenta.', 'Windows の実行権限を確認できませんでした。アプリを再起動してください。'],
  response_truncated: ['回复过长，此处已截断显示。完整内容可在 Agent 客户端原生会话中查看；后续请缩小问题范围。', 'This reply exceeded the display limit. Check the full native client session and narrow your next request.', 'La respuesta supera el límite. Consulta la sesión nativa y reduce la siguiente solicitud.', '表示上限を超えたため省略しました。クライアントの会話で全文を確認し、次の依頼の範囲を絞ってください。'],
  agent_unavailable: ['找不到可用的 Agent。请安装并登录客户端，再重新扫描。', 'No available agent. Install and sign in to a client, then scan again.', 'No hay agentes disponibles. Instala e inicia sesión y vuelve a buscar.', 'エージェントをインストールしてログインし、再検索してください。'],
  interrupted: ['上次会话被中断。你可以在这里继续发送消息。', 'The previous turn was interrupted. Send a message to continue.', 'El turno anterior se interrumpió. Envía un mensaje para continuar.', '前回の応答が中断されました。メッセージを送ると再開できます。'],
  agent_runtime_disconnected: ['对话进程已断开。重新连接后可继续已保存的会话。', 'The chat process disconnected. Reconnect to continue saved conversations.', 'Se desconectó el proceso. Reconecta para continuar las conversaciones guardadas.', '対話プロセスが切断されました。再接続して保存済みの会話を続けてください。'],
  history_write_failed: ['聊天记录保存失败。请检查磁盘空间和应用数据目录权限。', 'Chat history could not be saved. Check disk space and app data permissions.', 'No se pudo guardar el historial. Comprueba el espacio y los permisos.', '履歴を保存できません。空き容量とアプリデータの権限を確認してください。'],
  invalid_prompt_length: ['消息需为 1–65,536 个字符。请缩短后发送。', 'Messages must contain 1–65,536 characters. Shorten the message and retry.', 'El mensaje debe tener entre 1 y 65.536 caracteres.', 'メッセージは1～65,536文字にしてください。'],
  conversation_full: ['此会话已达到消息上限。请新建对话继续。', 'This conversation reached its message limit. Start a new conversation.', 'La conversación alcanzó su límite. Crea una nueva.', 'メッセージの上限です。新しい会話を作成してください。'],
  queued_messages_full: ['最多保留 8 条待发送补充。请等待发送或移除部分内容。', 'Keep up to 8 queued follow-ups. Wait for them to send or remove one.', 'Hay un máximo de 8 mensajes pendientes. Espera o elimina uno.', '送信待ちは8件までです。送信を待つか、一部を削除してください。'],
  queued_message_not_found: ['这条补充已发送或移除。', 'This follow-up was already sent or removed.', 'Este mensaje ya se envió o eliminó.', 'この追加メッセージは送信済み、または削除済みです。'],
};
