import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AgentLiveStatus } from '@/components/agent/AgentLiveStatus';
import { Blend, Bot, Box, ChevronDown, ChevronRight, Circle, Copy, CornerDownLeft, Droplets, File, FolderOpen, Grid2X2, Layers3, MessageSquarePlus, MoreHorizontal, Paperclip, PanelLeft, RefreshCw, Settings2, ShieldCheck, Sparkles, Square, Trash2, Wrench, X } from 'lucide-react';
import { open } from '@tauri-apps/plugin-dialog';
import { listen } from '@tauri-apps/api/event';
import { setAgentDraftReasoning, setAgentSessionReasoning, sendQueuedAgentMessage } from '../lib/agentChat';
import type { Locale } from '../i18n';
import { invoke, isTauri } from '../lib/invoke';
import { setAgentDraftModel, setAgentSessionModel, addAgentDraftAttachment, moveAgentDraft, removeAgentDraftAttachment, agentErrorMessage, changeSession, deleteAgentSession, initializeAgentChat, loadAgentSession, scanAgents, sendAgentMessage, setBubbleMaterial, updateAgentDraft, useAgentChat, useAgentChatSelector, type AgentCandidate, type AgentWorkspaceContext } from '../lib/agentChat';
import { attachmentSize, importAgentAttachment, MAX_AGENT_ATTACHMENTS, type AgentAttachment } from '../lib/agentAttachments';
import { AgentReadiness } from '@/components/agent/AgentReadiness';
import { AgentTraceView } from '@/components/agent/AgentTraceView';
import { AgentConversationHome } from '@/components/agent/AgentConversationHome';
import { playAgentShockwave } from '@/components/agent/agent-shockwave';
import { AgentContextPanel } from '@/components/agent/AgentContextPanel';
import { AgentModelSelect } from '@/components/agent/AgentModelSelect';
import { AgentProcess } from '@/components/agent/AgentProcess';
import { AgentPermissionNotices } from '@/components/agent/AgentPermissionNotices';
import { writeClipboardText } from '../lib/clipboard';
import { AgentThread, type BubbleMaterial } from '@/components/agent/AgentThread';
import { SidebarMenu, SidebarMenuItem, SidebarMenuAction } from '@/components/ui/sidebar';
import { AgentBrandIcon } from '@/components/agent/AgentBrandIcon';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from '@/components/ui/input-group';
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemSeparator, ItemTitle } from '@/components/ui/item';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { BusyIcon, TurningIcon } from '../components/feedback/LoadingStates';
import { AgentThreadSkeleton } from '../components/agent/AgentThreadSkeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import '@/components/agent/agent-chat.css';

const materials: { value: BubbleMaterial; name: string; zh: string; es: string; ja: string }[] = [
  { value: 'solid', name: 'Solid', zh: '纯色', es: 'Sólido', ja: 'ソリッド' }, { value: 'cirrus', name: 'Cirrus', zh: '磨砂', es: 'Esmerilado', ja: 'すりガラス' },
  { value: 'pixel', name: 'Pixel', zh: '像素', es: 'Píxel', ja: 'ピクセル' }, { value: 'aqua', name: 'Aqua', zh: '果冻', es: 'Gel', ja: 'ゼリー' },
  { value: 'gradient', name: 'Gradient', zh: '渐变', es: 'Degradado', ja: 'グラデーション' }, { value: 'skeuomorphic', name: 'Skeuomorphic', zh: '拟物', es: 'Esqueumórfico', ja: 'スキューモーフィック' },
];
function copy(language: Locale) { return (zh: string, en: string, es: string, ja: string) => ({ zh, en, es, ja }[language]); }
function MaterialGlyph({ value }: { value: BubbleMaterial }) {
  const Icon = value === 'solid' ? Circle : value === 'cirrus' ? Layers3 : value === 'pixel' ? Grid2X2 : value === 'aqua' ? Droplets : value === 'gradient' ? Blend : Box;
  return <Icon aria-hidden="true" data-agent-material-icon={value} className="size-4 shrink-0" />;
}
function shortAgentVersion(version?: string) { return version?.match(/\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.-]+)?/)?.[0] || version; }
function MaterialSelect({ language }: { language: Locale }) {
  const material = useAgentChatSelector(state => state.material); const ready = useAgentChatSelector(state => state.ready);
  const t = copy(language); const [error, setError] = useState(''); const controlId = useId();
  return <Field className="w-full max-w-sm"><FieldLabel htmlFor={controlId}>{t('气泡材质', 'Bubble material', 'Material de burbuja', '吹き出しの素材')}</FieldLabel>
    <Select value={material} disabled={!ready} onValueChange={value => { setError(''); void setBubbleMaterial(value as BubbleMaterial).catch(reason => setError(String(reason))); }}><SelectTrigger id={controlId}><SelectValue /></SelectTrigger><SelectContent>{materials.map(item => <SelectItem key={item.value} value={item.value}><span className="flex items-center gap-2"><MaterialGlyph value={item.value} />{language === 'en' ? item.name : `${item.name} · ${language === 'zh' ? item.zh : language === 'ja' ? item.ja : item.es}`}</span></SelectItem>)}</SelectContent></Select>
    {error ? <FieldDescription role="alert">{agentErrorMessage(error, language)}</FieldDescription> : null}</Field>;
}
export function AgentSettingsView({ language, onOpenChat }: { language: Locale; onOpenChat?: () => void }) {
  const candidates = useAgentChatSelector(state => state.candidates); const scanning = useAgentChatSelector(state => state.scanning);
  const loading = useAgentChatSelector(state => state.loading); const error = useAgentChatSelector(state => state.error); const t = copy(language);
  useEffect(() => { void initializeAgentChat(); }, []);
  return <div className="agent-subpage grid min-w-0 max-w-4xl gap-8 py-2" data-agent-settings>
    {onOpenChat ? <div><Button variant="ghost" size="sm" onClick={onOpenChat}><MessageSquarePlus />{t('返回对话', 'Return to chat', 'Volver al chat', '会話に戻る')}</Button></div> : null}
    <section className="grid gap-3"><div><h2 className="text-lg font-semibold">{t('对话外观', 'Conversation appearance', 'Aspecto de conversación', '会話の外観')}</h2><p className="text-sm text-muted-foreground">{t('应用于所有对话，自动保存在本机。', 'Saved on this device for all conversations.', 'Se guarda en este dispositivo para todos los chats.', '端末に保存され、すべての会話に適用されます。')}</p></div><MaterialSelect language={language} /></section>
    <section className="grid gap-3"><div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-lg font-semibold">{t('本机 Agent', 'Local agents', 'Agentes locales', 'ローカルエージェント')}</h2><p className="text-sm text-muted-foreground">{t('复用已有登录和默认模型。', 'Uses each client’s existing login and default model.', 'Usa el acceso y el modelo predeterminado del cliente.', '既存のログインと既定モデルを使用します。')}</p></div><Button variant="outline" size="sm" disabled={scanning || loading} onClick={() => void scanAgents()}><TurningIcon turning={scanning}><RefreshCw /></TurningIcon>{t('重新扫描', 'Scan again', 'Buscar de nuevo', '再検索')}</Button></div>
      <ItemGroup>{candidates.map((candidate, index) => <Fragment key={candidate.id}>{index ? <ItemSeparator /> : null}<Item size="sm" className="px-0 py-3" data-agent-setting-row={candidate.id}><ItemMedia variant="icon"><AgentBrandIcon agentId={candidate.id} /></ItemMedia><ItemContent className="min-w-0"><ItemTitle className="flex-wrap">{candidate.name}<Badge variant={candidate.available ? 'secondary' : 'outline'}>{candidate.available ? t('已发现', 'Discovered', 'Detectado', '検出済み') : candidate.installed ? t('无法启动', 'Cannot start', 'No se inicia', '起動できません') : t('未安装', 'Not installed', 'No instalado', '未インストール')}</Badge></ItemTitle>{candidate.version ? <ItemDescription>{shortAgentVersion(candidate.version)}</ItemDescription> : null}</ItemContent><ItemActions><AgentRecovery candidate={candidate} language={language} compact /></ItemActions></Item></Fragment>)}</ItemGroup>
    </section>
    <section className="grid gap-2"><h2 className="text-lg font-semibold">{t('数据与权限', 'Data and permissions', 'Datos y permisos', 'データと権限')}</h2><p className="text-sm text-muted-foreground">{t('对话和工具轨迹保存在本机；MCP 仅用于当前会话。', 'Conversations and tool traces stay on this device; MCP is scoped to the current session.', 'Las conversaciones y trazas quedan en el dispositivo; MCP se añade solo a la sesión.', '会話とツール履歴は端末に保存し、MCP は現在の会話だけに追加されます。')}</p><Collapsible><CollapsibleTrigger asChild><Button size="sm" variant="ghost" className="px-0"><ShieldCheck />{t('了解数据与权限', 'About data and permissions', 'Sobre datos y permisos', 'データと権限について')}<ChevronDown /></Button></CollapsibleTrigger><CollapsibleContent><p className="max-w-prose pt-2 text-sm text-muted-foreground">{t('对话和工具轨迹保存在此设备的应用数据目录，普通诊断日志不记录消息正文。内置 MCP 不改写 Agent 的全局配置。模型服务由所选客户端提供，发送内容遵循该客户端的账户与服务设置。减少动态效果时保留静态材质。', 'Conversations and tool traces stay in this device’s app data directory; ordinary diagnostic logs exclude message text. Bundled MCP does not change global agent configuration. The selected client provides the model service under its account and service settings. Reduced motion keeps the static material.', 'Las conversaciones y trazas se guardan en los datos locales de la app, fuera del registro de diagnóstico. MCP no cambia la configuración global. El servicio del modelo depende de la cuenta y configuración del cliente. El movimiento reducido conserva el material estático.', '会話とツール履歴は端末のアプリデータに保存され、通常の診断ログに本文は含まれません。MCP は Agent の全体設定を変更しません。モデルは選択したクライアントの設定とアカウントを使用します。動きを減らしても素材は保持されます。')}</p></CollapsibleContent></Collapsible></section>
    {error ? <AgentErrorNotice error={error} language={language} onReconnect={() => void initializeAgentChat()} /> : null}
  </div>;
}
function DesktopRequired({ language }: { language: Locale }) { const t = copy(language); return <Empty><EmptyHeader><EmptyMedia variant="icon"><Bot /></EmptyMedia><EmptyTitle>{t('在桌面应用中与 Agent 对话', 'Chat with an agent in the desktop app', 'Conversa en la aplicación de escritorio', 'デスクトップでエージェントと会話')}</EmptyTitle><EmptyDescription>{t('浏览器无法扫描或运行本机客户端。请在 PanoOne 桌面端打开此页。', 'The browser cannot discover or run local clients. Open this page in PanoOne desktop.', 'El navegador no puede ejecutar clientes locales. Abre esta página en PanoOne de escritorio.', 'ブラウザーではローカルクライアントを実行できません。PanoOne デスクトップで開いてください。')}</EmptyDescription></EmptyHeader></Empty>; }

function AgentRecovery({ candidate, language, compact = false }: { candidate: AgentCandidate; language: Locale; compact?: boolean }) {
  const t = copy(language); const [copied, setCopied] = useState(false); const [error, setError] = useState('');
  return <Dialog><DialogTrigger asChild><Button variant="ghost" size="sm" className="h-8 whitespace-nowrap px-2" aria-label={compact ? `${t('详情', 'Details', 'Detalles', '詳細')} ${candidate.name}` : undefined}>{compact ? <>{t('详情', 'Details', 'Detalles', '詳細')}<ChevronRight /></> : <><ShieldCheck />{t('登录与恢复', 'Sign in & recover', 'Acceso y recuperación', 'ログインと復旧')}<ChevronRight /></>}</Button></DialogTrigger>
    <DialogContent className="max-h-[min(620px,calc(100vh-2rem))] overflow-y-auto sm:max-w-lg"><DialogHeader><DialogTitle>{candidate.name}</DialogTitle><DialogDescription>{candidate.installed ? t('在对应客户端完成登录或修复启动问题，再返回此处重新扫描。', 'Sign in or fix startup in this client, then return and scan again.', 'Inicia sesión o corrige el inicio del cliente y vuelve a buscar.', 'クライアントでログイン・起動の問題を解決してから再検索してください。') : t('请先安装该客户端并完成登录，再返回此处重新扫描。', 'Install this client and sign in, then return and scan again.', 'Instala el cliente e inicia sesión antes de volver a buscar.', 'クライアントをインストールしてログイン後、再検索してください。')}</DialogDescription></DialogHeader>
      <div className="grid min-w-0 gap-3">{candidate.version ? <Item size="sm"><ItemContent><ItemTitle>{t('版本', 'Version', 'Versión', 'バージョン')}</ItemTitle><ItemDescription>{candidate.version}</ItemDescription></ItemContent></Item> : null}
        {candidate.path ? <Item size="sm"><ItemContent><ItemTitle>{t('可执行文件', 'Executable', 'Ejecutable', '実行ファイル')}</ItemTitle><ItemDescription className="line-clamp-none select-text break-all font-mono text-xs">{candidate.path}</ItemDescription></ItemContent></Item> : null}
        {candidate.loginCommand ? <div className="flex min-w-0 flex-wrap items-start gap-2"><code className="min-w-0 flex-1 select-text break-all rounded-md bg-muted p-2 text-xs">{candidate.loginCommand}</code><Button size="sm" variant="outline" onClick={() => { setError(''); void writeClipboardText(candidate.loginCommand).then(() => setCopied(true)).catch(() => setError(t('复制失败，请选中命令后复制。', 'Copy failed. Select and copy the command.', 'No se pudo copiar. Selecciona y copia el comando.', 'コピーできません。コマンドを選択してコピーしてください。'))); }}><Copy />{t('复制命令', 'Copy command', 'Copiar comando', 'コマンドをコピー')}</Button></div> : null}
        <p role="status" className="text-xs text-muted-foreground empty:sr-only">{copied || error ? (error || t('命令已复制；请在对应客户端或终端中运行。', 'Command copied. Run it in the client or terminal.', 'Comando copiado. Ejecútalo en el cliente o terminal.', 'コピーしました。クライアントまたはターミナルで実行してください。')) : null}</p>
        {candidate.id === 'dsh' ? <p className="text-sm text-muted-foreground">{t('DSH 无界面模式受工作区权限限制；需要额外授权的操作请在 DSH 客户端处理。', 'DSH headless is restricted to workspace permissions. Handle additional approvals in the DSH client.', 'DSH sin interfaz limita permisos al espacio de trabajo. Autoriza otras acciones en DSH.', 'DSH のヘッドレスモードは作業領域の権限内で動きます。追加の承認は DSH で行ってください。')}</p> : null}
        {candidate.error ? <pre tabIndex={0} role="region" data-scroll-region aria-label={t('错误详情', 'Error details', 'Detalles del error', 'エラーの詳細')} className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-2 text-xs">{candidate.error}</pre> : null}
      </div><DialogFooter><DialogClose asChild><Button variant="outline">{t('完成', 'Done', 'Listo', '完了')}</Button></DialogClose></DialogFooter>
    </DialogContent>
  </Dialog>;
}

export function AgentChatView({ language, active = true, workspaceContext, navigation, onOpenSettings, onOpenConnection, onOpenActivity }: {
  language: Locale; active?: boolean; workspaceContext?: AgentWorkspaceContext; navigation?: ReactNode; onOpenSettings?: () => void; onOpenConnection?: () => void; onOpenActivity?: () => void;
}) {
  const state = useAgentChat(); const t = useMemo(() => copy(language), [language]);
  const [deleteTarget, setDeleteTarget] = useState(''); const [deleting, setDeleting] = useState(false);
  const deleteTrigger = useRef<HTMLElement | null>(null);
  const [selected, setSelected] = useState(() => { try { return sessionStorage.getItem('panoone.agent.selected') || ''; } catch { return ''; } });
  const [agentId, setAgentId] = useState(() => { try { return sessionStorage.getItem('panoone.agent.client') || ''; } catch { return ''; } });
  const initialDirectory = workspaceContext?.projectPath || workspaceContext?.workspaceRoot || '';
  const [cwd, setCwd] = useState(initialDirectory); const directoryEdited = useRef(false);
  const [modelPending, setModelPending] = useState(false);
  const [pending, setPending] = useState(false); const [error, setError] = useState('');
  const [preparation, setPreparation] = useState<'session' | 'service' | 'client'>('session');
  const [preparationSlow, setPreparationSlow] = useState(false);
  const draftKey = selected || `new-${agentId}`; const draft = state.drafts[draftKey] || '';
  const attachments = state.draftAttachments[draftKey] || [];
  const [attaching, setAttaching] = useState(false); const attachmentImport = useRef(false);
  const setDraft = useCallback((value: string) => updateAgentDraft(draftKey, value), [draftKey]);
  const composer = useRef<HTMLFormElement>(null); const composing = useRef(false);
  const composerPointerFocus = useRef(false);
  const conversationSurface = useRef<HTMLDivElement>(null);
  const introConsumed = useRef(false);
  const [composerOpened, setComposerOpened] = useState(false);
  const [composerOpening, setComposerOpening] = useState(false);
  const glowAbort = useRef<AbortController>();
  const openingTimer = useRef<ReturnType<typeof setTimeout>>();
  const glowTimer = useRef<ReturnType<typeof setTimeout>>();
  const [panel, setPanel] = useState('conversation');
  const collapsedComposer = !selected && !composerOpened && !draft && !attachments.length;
  const suggestions = [
    [t('检查数据', 'Check data', 'Revisar datos', 'データ確認'), t('检查当前项目的重复影像、缺失坐标和日期，先给出汇总。', 'Check this project for duplicate images, missing coordinates and dates. Summarize the findings.', 'Resume los duplicados y las coordenadas y fechas faltantes de este proyecto.', 'このプロジェクトの重複画像と座標・日付の欠損をまとめてください。')],
    [t('按距离抽样', 'Sample by distance', 'Muestrear por distancia', '距離で抽出'), t('为当前项目拟一份按 20 米间隔抽样的方案，先让我确认参数。', 'Plan a 20 m sampling interval for this project. Show me the settings for review first.', 'Propón un muestreo cada 20 m en este proyecto. Muéstrame los ajustes antes de ejecutarlo.', 'このプロジェクトで 20 m 間隔の抽出を計画し、実行前に設定を確認させてください。')],
    [t('排查失败项', 'Review failures', 'Revisar fallos', '失敗を確認'), t('找出最近一次下载的失败项，按原因分组并建议如何重试。', 'Group failures from the last download by cause and suggest how to retry them.', 'Agrupa los fallos de la última descarga por causa y sugiere cómo reintentarlos.', '直近のダウンロードの失敗を原因別に整理し、再試行方法を提案してください。')],
  ];
  const activateComposer = useCallback(() => {
    if (selected || introConsumed.current || composerOpened || draft || attachments.length) return;
    introConsumed.current = true;
    setComposerOpened(true); setComposerOpening(true);
    clearTimeout(openingTimer.current); clearTimeout(glowTimer.current);
    glowAbort.current?.abort();
    openingTimer.current = setTimeout(() => setComposerOpening(false), 960);
    if (!active || panel !== 'conversation') return;
    const controller = new AbortController(); glowAbort.current = controller;
    // Let the real textarea keep focus. Capture only after the expanded layout
    // has settled; the content area keeps the same height during this reveal.
    glowTimer.current = setTimeout(() => {
      if (controller.signal.aborted || !conversationSurface.current || !composer.current) return;
      void playAgentShockwave({ area: conversationSurface.current, origin: composer.current, signal: controller.signal }).catch(() => {});
    }, 40);
  }, [selected, composerOpened, draft, attachments.length, active, panel]);
  useEffect(() => {
    if (!active || panel !== 'conversation' || selected) {
      glowAbort.current?.abort(); clearTimeout(glowTimer.current);
    }
  }, [active, panel, selected]);
  useEffect(() => () => {
    glowAbort.current?.abort(); clearTimeout(openingTimer.current); clearTimeout(glowTimer.current);
  }, []);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const chatRoot = useRef<HTMLDivElement>(null);
  const updateSessionBounds = useCallback(() => {
    const workspace = chatRoot.current?.closest<HTMLElement>('[data-agent-workspace]') || document.querySelector<HTMLElement>('[data-agent-workspace]');
    const bounds = workspace?.getBoundingClientRect();
    const root = document.documentElement;
    root.style.setProperty('--agent-sessions-left', `${Math.max(0, bounds?.left || 0)}px`);
    root.style.setProperty('--agent-sessions-top', `${Math.max(0, bounds?.top || 0)}px`);
    root.style.setProperty('--agent-sessions-width', `${bounds?.width || innerWidth}px`);
    root.style.setProperty('--agent-sessions-height', `${bounds?.height || innerHeight}px`);
  }, []);
  const changeSessionsOpen = useCallback((open: boolean) => {
    // Resolve the real content edge before the portal mounts, including an
    // already-collapsed navigation rail. Keep these values through Sheet exit.
    if (open) updateSessionBounds();
    setSessionsOpen(open);
  }, [updateSessionBounds]);
  useLayoutEffect(() => {
    if (!sessionsOpen) return;
    updateSessionBounds();
    const workspace = chatRoot.current?.closest<HTMLElement>('[data-agent-workspace]') || document.querySelector<HTMLElement>('[data-agent-workspace]');
    let timer: ReturnType<typeof setTimeout>;
    // Event-driven trailing updates avoid reading layout on every animation
    // frame while the main navigation or native window is being resized.
    const schedule = () => { clearTimeout(timer); timer = setTimeout(updateSessionBounds, 32); };
    const observer = new ResizeObserver(schedule);
    if (workspace) observer.observe(workspace);
    window.addEventListener('resize', schedule);
    document.addEventListener('transitionend', schedule);
    return () => { clearTimeout(timer); observer.disconnect(); window.removeEventListener('resize', schedule); document.removeEventListener('transitionend', schedule); };
  }, [sessionsOpen, updateSessionBounds]);
  useEffect(() => { if (!active) setSessionsOpen(false); }, [active]);
  const [actionsOpen, setActionsOpen] = useState(false);
  const afterActionsClose = useRef<(() => void) | null>(null);
  function closeActionsThen(action: () => void) { afterActionsClose.current = action; setActionsOpen(false); }
  const session = state.sessions.find(session => session.id === selected);
  const candidate = state.candidates.find(candidate => candidate.id === (session?.agentId || agentId));
  const selectedModel = session ? session.model || null : state.draftModels[agentId] || null;
  const selectedReasoning = session ? session.reasoningEffort || null : state.draftReasoning?.[agentId] || null;
  const preparing = pending || !!session?.busy && session.status === 'connecting_client';
  useEffect(() => {
    if (!preparing) { setPreparationSlow(false); return; }
    const timer = setTimeout(() => setPreparationSlow(true), 8000);
    return () => clearTimeout(timer);
  }, [preparing]);
  useEffect(() => {
    if (!pending || !isTauri()) return;
    let disposed = false; let unlisten: (() => void) | undefined;
    void listen<{stage: string; sessionId?: string}>('agent-send-preparation', event => {
      if (event.payload.sessionId && selected && event.payload.sessionId !== selected) return;
      setPreparation(event.payload.stage === 'ready' ? 'client' : 'service');
    }).then(stop => { if (disposed) stop(); else unlisten = stop; }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, [pending, selected]);
  useEffect(() => {
    void initializeAgentChat(); let cancelled = false;
    if (!initialDirectory && isTauri()) void invoke<string>('default_workspace_root').then(value => { if (!cancelled && !directoryEdited.current) setCwd(value); }).catch(reason => { if (!cancelled) setError(String(reason)); });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => { if (!selected && !directoryEdited.current && initialDirectory) setCwd(initialDirectory); }, [initialDirectory, selected]);
  useEffect(() => { if (!agentId) setAgentId(state.candidates.find(candidate => candidate.available)?.id || ''); }, [state.candidates, agentId]);
  useEffect(() => { try { sessionStorage.setItem('panoone.agent.selected', selected); } catch {} }, [selected]);
  useEffect(() => { try { sessionStorage.setItem('panoone.agent.client', agentId); } catch {} }, [agentId]);
  useEffect(() => { if (session?.loaded === false) void loadAgentSession(session.id).catch(reason => setError(String(reason))); }, [session?.id, session?.loaded]);
  useLayoutEffect(() => {
    // Modern WebView2 sizes the official Textarea in CSS. Only older engines
    // need a single local measurement when the draft or conversation changes.
    if (typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content')) return;
    const input = composer.current?.querySelector('textarea');
    if (!input) return;
    if (!draft) { input.style.height = '38px'; return; }
    input.style.height = 'auto';
    const limit = Number.parseFloat(getComputedStyle(input).maxHeight) || 220;
    input.style.height = `${Math.min(Math.max(input.scrollHeight, 38), limit)}px`;
  }, [draft, draftKey]);
  const perform = useCallback(async (action: () => Promise<unknown>) => { setError(''); try { await action(); } catch (reason) { setError(String(reason instanceof Error ? reason.message : reason)); } }, []);
  const addAttachments = useCallback(async (sources: (string | globalThis.File)[]) => {
    if (attachmentImport.current || pending) return;
    attachmentImport.current = true; setAttaching(true); setError('');
    // Capture the destination before native I/O, so switching conversations
    // cannot move the selected files into another draft.
    const key = draftKey;
    try {
      if (sources.length + attachments.length > MAX_AGENT_ATTACHMENTS) throw new Error('attachment_count_exceeded');
      for (const source of sources) addAgentDraftAttachment(key, await importAgentAttachment(source));
    } catch (reason) { setError(String(reason instanceof Error ? reason.message : reason)); }
    finally { attachmentImport.current = false; setAttaching(false); }
  }, [draftKey, attachments.length, pending]);
  useEffect(() => {
    if (!active || !isTauri()) return;
    let disposed = false; let unlisten: (() => void) | undefined;
    void import('@tauri-apps/api/webview').then(({getCurrentWebview}) => getCurrentWebview().onDragDropEvent(event => {
      if (event.payload.type !== 'drop') return;
      const bounds = chatRoot.current?.getBoundingClientRect();
      const {x,y} = event.payload.position; const scale = window.devicePixelRatio || 1;
      if (bounds && x / scale >= bounds.left && x / scale <= bounds.right && y / scale >= bounds.top && y / scale <= bounds.bottom) void addAttachments(event.payload.paths);
    })).then(stop => {if (disposed) stop(); else unlisten = stop;}).catch(() => {});
    return () => {disposed = true; unlisten?.();};
  }, [active, addAttachments]);
  const send = useCallback(async (text: string, files: AgentAttachment[] = attachments, consumeDraft = true) => {
    if (pending || modelPending || attaching || session?.loaded === false || !state.ready || !candidate?.available || (!session && !cwd.trim()) || (!text.trim() && !files.length)) return;
    setPending(true); setPreparation(session ? 'service' : 'session'); setError('');
    try { const id = await sendAgentMessage({ sessionId: session?.id, agentId, cwd, text, model: selectedModel, reasoningEffort: selectedReasoning, attachments: files, onCreated: id => { moveAgentDraft(draftKey, id); setSelected(id); setPreparation('service'); } }); setSelected(id); if(consumeDraft) { updateAgentDraft(id, ''); removeAgentDraftAttachment(id); } }
    catch (reason) { setError(String(reason instanceof Error ? reason.message : reason)); }
    finally { setPending(false); }
  }, [pending, modelPending, selectedModel, selectedReasoning, attaching, attachments, draftKey, session?.id, session?.loaded, state.ready, candidate?.available, cwd, agentId, setDraft]);
  function startNew(agent = session?.agentId || agentId) {
    glowAbort.current?.abort(); clearTimeout(openingTimer.current); clearTimeout(glowTimer.current);
    introConsumed.current = false; setComposerOpened(false); setComposerOpening(false);
    setAgentId(agent); setSelected(''); setError(''); setPanel('conversation'); setSessionsOpen(false);
  }
  const regenerate = useCallback((id: string) => {
    if (!session || session.busy) return;
    const index = session.messages.findIndex(message => message.id === id);
    const user = session.messages.slice(0, index + 1).reverse().find(message => message.role === 'user');
    if (user) void send(copy(language)('请重新回答这条请求，先检查已执行的工具与任务状态，避免重复创建或下载：\n', 'Please answer this request again. First inspect existing tool and job state to avoid duplicate creation or downloads:\n', 'Responde de nuevo; comprueba antes el estado para evitar tareas duplicadas:\n', '次の依頼に再回答してください。重複実行を避けるため、最初にツールとジョブの状態を確認してください：\n') + user.text, user.attachments || [], false);
  }, [session, send, language]);
  const renderProcess = useCallback((message: { role: string; id: string }) => message.role === 'user' ? <AgentProcess session={session} userMessageId={message.id} language={language} onOpenActivity={onOpenActivity} /> : null, [session, language, onOpenActivity]);
  const deleteMessage = useCallback((id: string) => { if (session) void perform(() => changeSession('deleteMessage', session.id, { messageId: id })); }, [session?.id, perform]);
  const busy = pending || modelPending || !!session?.busy || session?.loaded === false;
  const retryMessage = session?.error && !session.tools.length && !busy ? [...session.messages].reverse().find(message => message.role === 'user') : undefined;
  const unavailableTitle = state.loading || state.scanning ? t('正在查找本机 Agent', 'Finding local agents', 'Buscando agentes locales', 'エージェントを検索中') : candidate?.installed ? t('此 Agent 暂时无法启动', 'This agent cannot start yet', 'Este agente no puede iniciar', 'このエージェントを起動できません') : t('先准备一个本机 Agent', 'Set up a local agent', 'Prepara un agente local', 'ローカルエージェントを準備');
  const requestDelete = useCallback((id: string, trigger: HTMLElement) => { deleteTrigger.current = trigger; setDeleteTarget(id); }, []);
  async function confirmDelete() {
    if (deleting || !deleteTarget || state.sessions.find(item => item.id === deleteTarget)?.busy) return;
    setDeleting(true); setError('');
    try { await deleteAgentSession(deleteTarget); if (selected === deleteTarget) { setSelected(''); setPanel('conversation'); } setDeleteTarget(''); setActionsOpen(false); }
    catch (reason) { setError(String(reason instanceof Error ? reason.message : reason)); }
    finally { setDeleting(false); }
  }
  const sessionList = useMemo(() => <SidebarMenu className="agent-session-list" aria-label={t('历史会话', 'Conversation history', 'Historial de conversaciones', '会話履歴')}>
    {state.sessions.length ? state.sessions.map(item => {
      const name = item.title || t('未命名对话', 'Untitled conversation', 'Conversación sin título', '無題の会話');
      const contents = <><AgentBrandIcon agentId={item.agentId} className="size-4 shrink-0" /><span className="min-w-0 flex-1"><span className="block truncate">{name}</span><span className="block truncate text-xs font-normal text-muted-foreground">{state.candidates.find(agent => agent.id === item.agentId)?.name || item.agentId}{item.busy ? t(' · 进行中', ' · Running', ' · En curso', ' · 実行中') : ''}</span></span>{item.busy ? <Spinner className="size-3" /> : null}</>;
      const props = { className: 'agent-session-item', disabled: pending, title: name, 'aria-current': selected === item.id ? 'page' as const : undefined, 'data-agent-session-id': item.id, onClick: () => { setSelected(item.id); setError(''); setPanel('conversation'); setSessionsOpen(false); } };
      return <SidebarMenuItem key={item.id} className="agent-session-row"><Button variant={selected === item.id ? 'secondary' : 'ghost'} {...props}>{contents}</Button><SidebarMenuAction className="agent-session-delete" disabled={pending || deleting} aria-disabled={item.busy || undefined} aria-label={`${t('删除对话', 'Delete conversation', 'Eliminar conversación', '会話を削除')}: ${name}`} title={item.busy ? t('请先停止回复再删除', 'Stop the response before deleting', 'Detén la respuesta antes de eliminar', '応答を停止してから削除してください') : t('删除对话', 'Delete conversation', 'Eliminar conversación', '会話を削除')} onClick={event => { if (!item.busy) requestDelete(item.id, event.currentTarget); }}><Trash2 /></SidebarMenuAction></SidebarMenuItem>;
    }) : <li className="px-2 py-6 text-sm text-muted-foreground">{t('还没有对话', 'No conversations yet', 'Aún no hay conversaciones', '会話はまだありません')}</li>}
  </SidebarMenu>, [state.sessions, state.candidates, selected, pending, deleting, t, requestDelete]);
  if (!isTauri()) return <DesktopRequired language={language} />;
  const clientSelect = <Select value={session?.agentId || agentId || undefined} disabled={busy} onValueChange={startNew}><SelectTrigger id="agent-client" aria-label={t('选择本机 Agent', 'Choose a local agent', 'Elige un agente', 'エージェントを選択')} className="w-full min-w-0"><SelectValue placeholder={t('选择 Agent', 'Choose an agent', 'Elige un agente', 'エージェントを選択')} /></SelectTrigger><SelectContent>{state.candidates.map(item => <SelectItem key={item.id} value={item.id} disabled={!item.available}><span className="flex items-center gap-2"><AgentBrandIcon agentId={item.id} className="size-4" />{item.name}{!item.available ? t(' · 不可用', ' · unavailable', ' · no disponible', ' · 利用不可') : ''}</span></SelectItem>)}</SelectContent></Select>;
  const errorText = error || state.error || session?.error || '';
  // Status lines sit in live regions that stay mounted (visually hidden while empty): a status region that mounts with
  // its text is often not announced.
  const completionNotices = (session?.completionReports ?? []).filter(report => report.state === 'failed' || report.state === 'ready')
    .map(report => ({ report, text: report.state === 'ready' ? t('任务已结束，当前回复结束后自动汇报。', 'Task ended. The agent will report after its current reply.', 'La tarea terminó. El agente informará al acabar la respuesta actual.', 'タスクが終了しました。現在の応答後にエージェントが報告します。') : t('任务已结束，Agent 汇报未完成。', 'Task ended, but the agent report did not complete.', 'La tarea terminó, pero el informe del agente no se completó.', 'タスクは終了しましたが、エージェントのレポートは完了していません。') }));
  const queueCount = session?.queuedMessages?.length ?? 0;
  const conversationsLabel = t('会话列表', 'Conversations', 'Conversaciones', '会話一覧');
  const closeConversationsLabel = t('关闭会话列表', 'Close conversations', 'Cerrar conversaciones', '会話一覧を閉じる');
  const newChatLabel = t('新建对话', 'New chat', 'Nueva conversación', '新しい会話');
  const optionsLabel = t('会话选项', 'Conversation options', 'Opciones de conversación', '会話のオプション');
  const attachLabel = t('添加图片或文件', 'Attach images or files', 'Adjuntar imágenes o archivos', '画像やファイルを添付');
  const stopLabel = t('停止回复', 'Stop response', 'Detener respuesta', '応答を停止');
  const sendLabel = session?.busy ? t('排队补充消息', 'Queue follow-up message', 'Poner mensaje en cola', '追加メッセージを待機') : t('发送消息', 'Send message', 'Enviar mensaje', 'メッセージを送信');
  const queueNotice = !session || !queueCount ? '' : session.queuePaused ? t(`已保留 ${queueCount} 条补充，确认后继续发送。`, queueCount === 1 ? '1 follow-up kept. Resume when ready.' : `${queueCount} follow-ups kept. Resume when ready.`, queueCount === 1 ? '1 mensaje guardado. Reanuda cuando quieras.' : `${queueCount} mensajes guardados. Reanuda cuando quieras.`, `追加${queueCount}件を保存しました。準備ができたら再開します。`) : t(`补充已排队（${queueCount}），当前回复结束后发送。`, queueCount === 1 ? 'Follow-up queued; it will send after the current reply.' : `${queueCount} follow-ups queued; they will send after the current reply.`, queueCount === 1 ? 'Mensaje en cola; se enviará al terminar la respuesta.' : `${queueCount} mensajes en cola; se enviarán al terminar la respuesta.`, `追加${queueCount}件は、現在の応答後に送信します。`);
  const preparationNotice = !preparing ? '' : pending && preparation === 'session' ? t('正在准备会话…', 'Preparing conversation…', 'Preparando conversación…', '会話を準備中…') : pending && preparation === 'service' ? t('正在准备本地服务…', 'Preparing local service…', 'Preparando servicio local…', 'ローカルサービスを準備中…') : t('正在连接客户端…', 'Connecting to the client…', 'Conectando con el cliente…', 'クライアントに接続中…');
  const preparationSlowNotice = !preparing || !preparationSlow ? '' : pending ? t('首次准备耗时较长，请稍候。', 'The first preparation is taking longer; please wait.', 'La primera preparación tarda más; espera un momento.', '初回の準備に時間がかかっています。しばらくお待ちください。') : t('首次连接耗时较长，可停止后重试。', 'The first connection is taking longer; you can stop and retry.', 'La primera conexión tarda más; puedes detenerla y reintentar.', '初回接続に時間がかかっています。停止して再試行できます。');
  return <div ref={chatRoot} className="agent-chat @container/agent" data-agent-chat>
    <Tabs value={panel} onValueChange={setPanel} className="agent-chat-tabs">
      <header className="agent-chat-toolbar" data-agent-toolbar>
        {navigation}
        <Sheet open={sessionsOpen} onOpenChange={changeSessionsOpen}>
          <SheetTrigger asChild><Button data-agent-sessions-trigger variant="ghost" size="icon" aria-label={conversationsLabel} title={conversationsLabel}><PanelLeft /></Button></SheetTrigger>
          <SheetContent side="left" showCloseButton={false} className="agent-session-drawer gap-0" aria-describedby="agent-sessions-description" data-agent-sessions>
            <SheetHeader className="pe-12"><SheetTitle>{t('会话', 'Conversations', 'Conversaciones', '会話')}</SheetTitle><SheetDescription id="agent-sessions-description" className="sr-only">{t('选择已有对话或开始新对话。', 'Choose a conversation or start a new one.', 'Elige una conversación o inicia otra.', '既存の会話を選ぶか、新しい会話を始めます。')}</SheetDescription></SheetHeader>
            <SheetClose asChild><Button className="absolute end-3 top-3" variant="ghost" size="icon-sm" aria-label={closeConversationsLabel} title={closeConversationsLabel}><X /></Button></SheetClose>
            <div className="grid gap-3 px-4 pb-4"><Field><FieldLabel htmlFor="agent-client">{t('本机 Agent', 'Local agent', 'Agente local', 'ローカルエージェント')}</FieldLabel>{clientSelect}</Field><Button disabled={pending} onClick={() => startNew()}><MessageSquarePlus />{t('新建对话', 'New chat', 'Nueva conversación', '新しい会話')}</Button></div>
            {sessionList}
            <div className="mt-auto flex items-center gap-2 border-t px-4 py-2"><Button size="sm" variant="ghost" disabled={state.scanning || state.loading} onClick={() => void scanAgents()}><TurningIcon turning={state.scanning || state.loading}><RefreshCw /></TurningIcon>{t('重新扫描 Agent', 'Scan agents again', 'Buscar agentes', 'エージェントを再検索')}</Button></div>
          </SheetContent>
        </Sheet>
        <div className="agent-chat-identity"><h1 className="truncate text-sm font-medium" title={session?.title || undefined}>{session?.title || t('新对话', 'New conversation', 'Nueva conversación', '新しい会話')}</h1>{candidate ? <span className="agent-chat-client truncate text-xs text-muted-foreground" title={candidate.name}>{candidate.name}</span> : null}</div>
        <TabsList aria-label={t('会话内容', 'Conversation content', 'Contenido de la conversación', '会話の内容')} className="agent-chat-panel-tabs"><TabsTrigger value="conversation">{t('消息', 'Messages', 'Mensajes', 'メッセージ')}</TabsTrigger><TabsTrigger value="trace">{t('轨迹', 'Trajectory', 'Trayectoria', '軌跡')}{session?.tools.length ? <span className="text-xs tabular-nums">{session.tools.length}</span> : null}</TabsTrigger><TabsTrigger data-agent-context-trigger value="context">{t('上下文', 'Context', 'Contexto', 'コンテキスト')}</TabsTrigger></TabsList>
        <div className="agent-chat-toolbar-actions"><Button variant="ghost" size="icon" disabled={pending} aria-label={newChatLabel} title={newChatLabel} onClick={() => startNew()}><MessageSquarePlus /></Button>
          <Popover open={actionsOpen} onOpenChange={open => { if (open) afterActionsClose.current = null; setActionsOpen(open); }}><PopoverTrigger asChild><Button variant="ghost" size="icon" aria-label={optionsLabel} title={optionsLabel}><MoreHorizontal /></Button></PopoverTrigger><PopoverContent align="end" className="grid w-60 max-w-[calc(100vw-2rem)] gap-1 p-1" data-agent-actions onCloseAutoFocus={event => {
            // Keep the trigger mounted throughout the official exit animation.
            // Hiding the chat panel earlier detaches Popper's anchor and flashes
            // the closing portal at the viewport origin.
            const next = afterActionsClose.current;
            if (next) { event.preventDefault(); afterActionsClose.current = null; next(); }
          }}>
            <AgentReadiness language={language} compact />
            {onOpenConnection ? <Button variant="ghost" className="justify-start" onClick={() => closeActionsThen(onOpenConnection)}><Wrench data-icon="inline-start" />{t('MCP 接入', 'MCP connection', 'Conexión MCP', 'MCP 接続')}</Button> : null}
            {onOpenSettings ? <Button variant="ghost" className="justify-start" onClick={() => closeActionsThen(onOpenSettings)}><Settings2 data-icon="inline-start" />{t('设置', 'Settings', 'Ajustes', '設定')}</Button> : null}
            <Button variant="ghost" className="justify-start" onClick={() => closeActionsThen(() => { setPanel('context'); document.querySelector<HTMLElement>('[data-agent-context-trigger]')?.focus(); })}><FolderOpen data-icon="inline-start" />{t('工作目录与上下文', 'Directory and context', 'Directorio y contexto', '作業先とコンテキスト')}</Button>
            {session ? <Button variant="ghost" className="justify-start text-destructive" disabled={busy || deleting} aria-describedby={session.busy ? 'agent-delete-reason' : undefined} onClick={event => requestDelete(session.id, event.currentTarget)}><Trash2 data-icon="inline-start" />{t('删除对话', 'Delete conversation', 'Eliminar conversación', '会話を削除')}</Button> : null}
            {/* Lined up with the Delete label (the button's 0.5rem start padding, 1rem icon and 0.375rem gap); Japanese breaks between phrases. */}
            {session?.busy ? <p id="agent-delete-reason" className="m-0 pr-2.5 pb-1 pl-7.5 text-xs text-balance text-muted-foreground [word-break:auto-phrase]">{t('请先停止回复再删除', 'Stop the response before deleting', 'Detén la respuesta antes de eliminar', '応答を停止してから削除してください')}</p> : null}
          </PopoverContent></Popover>
        </div>
      </header>
      <div ref={conversationSurface} className="agent-chat-surface" data-agent-conversation-surface>
      <TabsContent value="conversation" forceMount className="agent-chat-conversation min-h-0 min-w-0 flex-1 data-[state=inactive]:hidden">
        {session?.loaded === false ? error ? <div className="flex min-h-40 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">{t('无法载入对话。', 'Couldn’t load the conversation.', 'No se pudo cargar la conversación.', '会話を読み込めませんでした。')}<Button variant="outline" size="sm" onClick={() => void perform(() => loadAgentSession(session.id))}>{t('重试载入', 'Retry loading', 'Reintentar carga', '読込みを再試行')}</Button></div> : <AgentThreadSkeleton label={t('正在载入对话…', 'Loading conversation…', 'Cargando conversación…', '会話を読み込み中…')} /> : !session?.messages.length ? candidate?.available || !state.ready || state.loading || state.scanning ? <AgentConversationHome language={language} active={active && panel === 'conversation' && state.ready} workspaceDirs={[workspaceContext?.workspaceRoot || cwd, workspaceContext?.projectPath || '']} onOpenOutput={async path => { await invoke('open_path', { path }); }} onOpenActivity={onOpenActivity}/> : <Empty className="min-h-40 py-4"><EmptyHeader><EmptyTitle>{candidate?.available ? t('从研究区域开始', 'Start with your study area', 'Empieza por tu área de estudio', '研究エリアから始める') : unavailableTitle}</EmptyTitle><EmptyDescription>{candidate?.available ? t(`通过 ${candidate.name} 使用 PanoOne 工具。`, `Use PanoOne tools with ${candidate.name}.`, `Usa herramientas de PanoOne con ${candidate.name}.`, `${candidate.name} で PanoOne のツールを使います。`) : t('安装或恢复客户端后重新扫描。已有对话和草稿会保留。', 'Install or recover the client, then scan again. Existing conversations and drafts are kept.', 'Instala o recupera el cliente y vuelve a buscar. Se conservan los chats y borradores.', 'クライアントを準備して再検索してください。会話と下書きは保持されます。')}</EmptyDescription></EmptyHeader><EmptyContent>{candidate?.available ? <AgentReadiness language={language} /> : <div className="flex flex-wrap justify-center gap-2">{onOpenSettings ? <Button variant="outline" onClick={onOpenSettings}>{t('查看 Agent 设置', 'Open agent settings', 'Abrir ajustes del agente', 'エージェント設定を開く')}</Button> : null}<Button variant="outline" disabled={state.scanning || state.loading} onClick={() => void scanAgents()}><RefreshCw />{t('重新扫描', 'Scan again', 'Buscar de nuevo', '再検索')}</Button></div>}</EmptyContent>{!candidate?.available && candidate ? <div className="w-full min-w-0 text-start"><AgentRecovery key={candidate.id} candidate={candidate} language={language} /></div> : null}</Empty> : <div className="h-full min-h-0"><AgentThread key={session.id} messages={session.messages} material={state.material} busy={session.busy} language={language} renderProcess={renderProcess} status={session.busy ? <AgentLiveStatus session={session} language={language} /> : null} onDelete={deleteMessage} onRegenerate={regenerate} /></div>}
      </TabsContent>
      <TabsContent value="trace" className="agent-chat-trajectory min-h-0 min-w-0 flex-1 overflow-hidden"><AgentTraceView session={session} language={language} onOpenActivity={onOpenActivity} /></TabsContent>
      <TabsContent value="context" className="agent-chat-detail min-h-0 min-w-0 flex-1 overflow-auto"><div className="grid gap-6 py-4" data-agent-scope>
        <AgentContextPanel session={session} language={language} />
        <Field><FieldLabel htmlFor={session ? undefined : 'agent-workdir'}>{t('工作目录', 'Working directory', 'Directorio de trabajo', '作業ディレクトリ')}</FieldLabel>
          {session ? <p className="select-text break-all text-sm">{session.cwd}</p> : <div className="flex min-w-0 gap-2"><Input id="agent-workdir" value={cwd} onChange={event => { directoryEdited.current = true; setCwd(event.target.value); }} placeholder={t('选择项目或工作区目录', 'Choose a project or workspace folder', 'Elige una carpeta de proyecto', 'プロジェクトのフォルダーを選択')} /><Button variant="outline" aria-label={t('选择工作目录', 'Choose working directory', 'Elegir directorio', '作業ディレクトリを選択')} onClick={() => void perform(async () => { const folder = await open({ directory: true, multiple: false, defaultPath: cwd || undefined }); if (typeof folder === 'string') { directoryEdited.current = true; setCwd(folder); } })}><FolderOpen /></Button></div>}
          <FieldDescription>{session ? t('更换工作目录或 Agent，请新建对话。', 'Start a new conversation to change the directory or agent.', 'Inicia otra conversación para cambiar el directorio o agente.', '作業先・エージェントの変更には新しい会話を作成します。') : t('用于 Agent 文件访问。请在消息中指定项目和研究区域。', 'Used for agent file access. Specify the project and study area in your message.', 'Se usa para acceder a archivos. Indica el proyecto y el área en el mensaje.', 'ファイルのアクセス先です。プロジェクトと研究エリアはメッセージで指定します。')}</FieldDescription>
        </Field>
        {workspaceContext?.projectPath ? <Field><FieldLabel>{t('当前工作台项目', 'Current workbench project', 'Proyecto del área de trabajo', '現在のプロジェクト')}</FieldLabel><p className="select-text break-all text-sm">{workspaceContext.projectPath}</p><div><Button size="sm" variant="outline" disabled={busy} onClick={() => { const context = t(`当前工作台项目目录：${workspaceContext.projectPath}。请先检查该项目，再在此项目中处理请求。`, `Current workbench project directory: ${workspaceContext.projectPath}. Inspect that project before handling this request in it.`, `Directorio del proyecto actual: ${workspaceContext.projectPath}. Comprueba ese proyecto antes de continuar.`, `現在のプロジェクト：${workspaceContext.projectPath}。このプロジェクトを確認してから処理してください。`); setDraft(draft ? `${draft}\n\n${context}` : context); setPanel('conversation'); document.getElementById('agent-draft')?.focus(); }}><FolderOpen data-icon="inline-start" />{t('附加当前项目路径', 'Add project path', 'Añadir ruta del proyecto', 'プロジェクトパスを追加')}</Button></div></Field> : null}
        {session?.nativeSessionId ? <Field><FieldLabel>{t('客户端会话 ID', 'Client session ID', 'ID de sesión del cliente', 'クライアント会話 ID')}</FieldLabel><code className="select-text break-all text-xs">{session.nativeSessionId}</code></Field> : null}
      </div></TabsContent>
    <AgentPermissionNotices key={session?.id || 'new'} permissions={session?.permissions || []} language={language} onRespond={async (requestId, approved, answers) => { if (session) await changeSession('respond', session.id, { requestId, approved, answers }); }}>
      {errorText ? <AgentErrorNotice error={errorText} language={language} onReconnect={state.error ? () => void initializeAgentChat() : undefined} onRetry={retryMessage ? () => void send(retryMessage.text, retryMessage.attachments || [], false) : undefined} /> : null}
    </AgentPermissionNotices>
    <form ref={composer} className="agent-composer shrink-0" data-composer-intro={selected ? undefined : collapsedComposer ? 'collapsed' : 'expanded'} data-composer-opening={composerOpening || undefined} data-shockwave-exclude=""
      onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
      onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); void addAttachments(Array.from(event.dataTransfer.files)); } }} onSubmit={event => { event.preventDefault(); if (!composing.current) void send(draft); }}>
      {collapsedComposer && panel === 'conversation' && !pending && <div className="agent-prompt-examples">
        {suggestions.map(([label, prompt]) => <Button key={label} type="button" variant="ghost" size="sm" title={prompt} onClick={() => {
          activateComposer();
          setDraft(prompt);
          requestAnimationFrame(() => composer.current?.querySelector('textarea')?.focus());
        }}>{label}</Button>)}
      </div>}
      <div role="status" className="grid gap-[4px] empty:sr-only">{completionNotices.map(({ report, text }) => <div key={report.id} data-agent-completion-report className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"><span>{text}</span>{report.state === 'failed' ? <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { if (session) void perform(() => changeSession('retryCompletionReport', session.id, {reportId: report.id})); }}><RefreshCw />{t('重试汇报', 'Retry report', 'Reintentar informe', 'レポートを再試行')}</Button> : null}</div>)}</div>
      <div role="status" className="empty:sr-only">{session && queueCount ? <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground"><span>{queueNotice}</span>{session.queuePaused && !session.busy ? <Button type="button" size="sm" variant="ghost" disabled={pending || modelPending || !state.ready || !candidate?.available} onClick={() => { setPending(true); void perform(() => sendQueuedAgentMessage(session.id, session.queuedMessages![0].id)).finally(() => setPending(false)); }}><CornerDownLeft />{t('继续发送', 'Resume queue', 'Reanudar cola', '送信を再開')}</Button> : null}</div> : null}</div>
      {session?.queuedMessages?.length ? <div data-agent-queued className="grid min-w-0 gap-1">
        <ItemGroup data-pano-scroll className="max-h-32 gap-1 overflow-y-auto">{session.queuedMessages.map((item, index) => <Item key={item.id} size="sm" className="min-w-0 py-1" data-agent-queued-message={item.id}><ItemContent className="min-w-0"><ItemDescription className="line-clamp-1" title={item.text}>{item.text || t('附件消息', 'Attachment message', 'Mensaje con adjuntos', '添付メッセージ')}{item.attachments?.length ? t(` · ${item.attachments.length} 个附件`, item.attachments.length === 1 ? ' · 1 attachment' : ` · ${item.attachments.length} attachments`, item.attachments.length === 1 ? ' · 1 adjunto' : ` · ${item.attachments.length} adjuntos`, `・添付${item.attachments.length}件`) : ''}</ItemDescription></ItemContent><ItemActions><Button type="button" size="icon-sm" variant="ghost" disabled={pending} aria-label={t(`移除第 ${index + 1} 条补充`, `Remove follow-up ${index + 1}`, `Quitar mensaje ${index + 1}`, `追加${index + 1}を削除`)} onClick={() => void perform(() => changeSession('removeQueuedMessage', session.id, { messageId: item.id }))}><X /></Button></ItemActions></Item>)}</ItemGroup>
        {session.queueError ? <p role="alert" className="m-0 text-xs text-destructive">{agentErrorMessage(session.queueError, language)}</p> : null}
      </div> : null}
      {attachments.length ? <div className="agent-draft-attachments" aria-label={t('待发送附件', 'Attachments to send', 'Adjuntos para enviar', '送信する添付')}>
        {attachments.map(attachment => <Item key={attachment.id} variant="muted" size="sm" className="agent-draft-attachment" data-agent-attachment={attachment.id}><ItemMedia>{attachment.previewDataUrl?.startsWith('data:image/png;base64,') ? <img src={attachment.previewDataUrl} alt="" className="size-8 rounded object-cover" /> : <File className="size-4" />}</ItemMedia><ItemContent className="min-w-0"><ItemTitle className="block truncate" title={attachment.name}>{attachment.name}</ItemTitle><ItemDescription>{attachmentSize(attachment.size)}</ItemDescription></ItemContent><ItemActions><Button type="button" size="icon-sm" variant="ghost" disabled={pending} aria-label={`${t('移除附件', 'Remove attachment', 'Quitar adjunto', '添付を削除')}: ${attachment.name}`} onClick={() => removeAgentDraftAttachment(draftKey, attachment.id)}><X /></Button></ItemActions></Item>)}
      </div> : null}
      {attachments.some(file => file.kind === 'image') && (session?.agentId || agentId) === 'dsh' ? <p className="text-xs text-muted-foreground">{t('DSH 当前以本地文件路径接收图片，能否读取取决于客户端能力。', 'DSH receives image file paths; reading them depends on the client.', 'DSH recibe rutas de imagen; su lectura depende del cliente.', 'DSH は画像のパスを受け取り、読み取りはクライアントの機能によります。')}</p> : null}
      <InputGroup className="agent-composer-group"
        onPointerDownCapture={event => { composerPointerFocus.current = true; event.currentTarget.removeAttribute('data-composer-keyboard-focus'); activateComposer(); }}
        onPointerUpCapture={() => { composerPointerFocus.current = false; }} onPointerCancelCapture={() => { composerPointerFocus.current = false; }}
        onFocusCapture={event => { if (!composerPointerFocus.current) event.currentTarget.setAttribute('data-composer-keyboard-focus', ''); composerPointerFocus.current = false; activateComposer(); }}
        onKeyDownCapture={event => { if (event.key === 'Tab') { composerPointerFocus.current = false; event.currentTarget.setAttribute('data-composer-keyboard-focus', ''); } }}
        onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) { composerPointerFocus.current = false; event.currentTarget.removeAttribute('data-composer-keyboard-focus'); } }}>
        <InputGroupTextarea id="agent-draft" rows={1} aria-describedby="agent-composer-hint" aria-label={t('发给 Agent 的消息', 'Message to agent', 'Mensaje al agente', 'エージェントへのメッセージ')} placeholder={collapsedComposer ? t('描述你想下载的街景…', 'Describe the street views you need…', 'Describe las vistas que necesitas…', 'ダウンロードする街景を入力…') : t('描述研究区域、数据来源和需要的结果…', 'Describe your study area, data source, and desired output…', 'Describe el área, la fuente y el resultado…', '研究エリア、データ元、必要な結果を入力…')} value={draft} maxLength={65536} disabled={pending}
          onPaste={event => { const files = Array.from(event.clipboardData.files); if (files.length) { event.preventDefault(); const text = event.clipboardData.getData('text/plain'); if (text) { const input = event.currentTarget; setDraft(draft.slice(0, input.selectionStart) + text + draft.slice(input.selectionEnd)); } void addAttachments(files); } }}
          onChange={event => setDraft(event.target.value)} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
          onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !composing.current && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} className="agent-composer-input" />
        {collapsedComposer ? <InputGroupAddon align="inline-start" className="agent-composer-spark" aria-hidden="true"><Sparkles className="size-4" /></InputGroupAddon> : null}
        <InputGroupAddon align="inline-start" className="agent-composer-attach"><InputGroupButton type="button" size="icon-sm" aria-label={attachLabel} title={attachLabel} disabled={pending || attaching || attachments.length >= MAX_AGENT_ATTACHMENTS} onClick={() => void perform(async () => { const paths = await open({multiple: true, directory: false}); if (paths) await addAttachments(Array.isArray(paths) ? paths : [paths]); })}><BusyIcon busy={attaching}><Paperclip /></BusyIcon></InputGroupButton></InputGroupAddon>
        <InputGroupAddon align="inline-end" className="agent-composer-actions">
          {session?.busy ? <InputGroupButton key="stop" type="button" className="rounded-md" size="icon-sm" aria-label={stopLabel} title={stopLabel} onClick={event => { event.preventDefault(); void perform(() => changeSession('cancel', session.id)); }}><Square /></InputGroupButton> : null}
          <InputGroupButton key="send" type="submit" className="rounded-md" size="icon-sm" variant="ghost" aria-label={sendLabel} title={sendLabel} disabled={pending || modelPending || session?.loaded === false || attaching || (!draft.trim() && !attachments.length) || !candidate?.available || !state.ready || (!session && !cwd.trim())}><BusyIcon busy={pending}><CornerDownLeft /></BusyIcon></InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      <div className="agent-composer-footer">
        <AgentModelSelect key={session?.id || agentId} agentId={session?.agentId || agentId} sessionId={session?.id} cwd={session?.cwd || cwd} model={selectedModel} reasoningEffort={selectedReasoning} disabled={busy || !state.ready || !candidate?.available} language={language} onPendingChange={setModelPending} onChange={async model => { if(session) await setAgentSessionModel(session.id,model); else setAgentDraftModel(agentId,model); }} onReasoningChange={async value => { if(session) await setAgentSessionReasoning(session.id,value); else setAgentDraftReasoning(agentId,value); }}/>
      </div>
      <div role="status" className="empty:sr-only">{preparing ? <p className="m-0 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground" data-agent-preparation><Spinner className="size-3.5"/>{preparationNotice}{preparationSlowNotice ? <span>{preparationSlowNotice}</span> : null}</p> : null}</div>
      <p id="agent-composer-hint" className="sr-only" role="status">{session?.busy ? t('Enter 排队补充 · 当前回复结束后发送 · Shift+Enter 换行', 'Enter queues a follow-up after this reply · Shift+Enter for a new line', 'Enter pone el mensaje en cola · Shift+Enter crea una línea', 'Enterで現在の応答後に追加を送信・Shift+Enterで改行') : t('Enter 发送 · Shift+Enter 换行', 'Enter to send · Shift+Enter for a new line', 'Enter envía · Shift+Enter crea una línea', 'Enter 送信 · Shift+Enter 改行')}</p>
    </form>
      </div>
    </Tabs>

    <AlertDialog open={!!deleteTarget} onOpenChange={open => { if (!open && !deleting) setDeleteTarget(''); }}><AlertDialogContent data-agent-delete-confirm onCloseAutoFocus={event => { event.preventDefault(); const trigger = deleteTrigger.current; if (trigger?.isConnected) trigger.focus(); else document.querySelector<HTMLElement>('[data-agent-sessions-trigger], [data-agent-toolbar] button:not(.md\\:hidden)')?.focus(); }}><AlertDialogHeader><AlertDialogTitle>{t('删除本机对话记录？', 'Delete this local conversation?', '¿Eliminar esta conversación local?', '端末の会話履歴を削除しますか？')}</AlertDialogTitle><AlertDialogDescription>{t('这会删除此处的消息与工具轨迹。已创建的项目和下载任务会保留，Agent 客户端可能仍保留原生会话。', 'This removes local messages and tool traces. Created projects and tasks remain; the client may keep its native session.', 'Se eliminan mensajes y trazas locales. Los proyectos, tareas y la sesión nativa pueden permanecer.', 'ローカルの履歴を削除します。プロジェクト・タスクとクライアントの会話は保持されます。')}</AlertDialogDescription></AlertDialogHeader><p className="text-sm [overflow-wrap:anywhere]">{state.sessions.find(item => item.id === deleteTarget)?.title}</p>{error ? <p role="alert" className="text-sm text-destructive">{agentErrorMessage(error, language)}</p> : null}<AlertDialogFooter><AlertDialogCancel disabled={deleting}>{t('保留', 'Keep', 'Conservar', '保持')}</AlertDialogCancel><AlertDialogAction variant="destructive" disabled={deleting || !!state.sessions.find(item => item.id === deleteTarget)?.busy} onClick={event => { event.preventDefault(); void confirmDelete(); }}><BusyIcon busy={deleting}><Trash2 /></BusyIcon>{t('删除对话', 'Delete conversation', 'Eliminar conversación', '会話を削除')}</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
  </div>;
}
function AgentErrorNotice({ error, language, onReconnect, onRetry }: { error: string; language: Locale; onReconnect?: () => void; onRetry?: () => void }) {
  const t = copy(language);
  return <Alert variant="destructive"><AlertTitle>{t('需要处理后继续', 'Action needed to continue', 'Se requiere una acción', '続行するには対応が必要です')}</AlertTitle><AlertDescription className="min-w-0">
    <p>{agentErrorMessage(error, language)}</p>
    <Collapsible key={error} className="min-w-0"><CollapsibleTrigger asChild><Button variant="ghost" size="sm" className="px-0"><ChevronDown />{t('错误详情', 'Error details', 'Detalles del error', 'エラーの詳細')}</Button></CollapsibleTrigger><CollapsibleContent><pre tabIndex={0} role="region" data-scroll-region aria-label={t('错误详情', 'Error details', 'Detalles del error', 'エラーの詳細')} className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-xs text-foreground">{error.slice(0, 2000)}</pre></CollapsibleContent></Collapsible>
    {onReconnect ? <Button variant="outline" size="sm" onClick={onReconnect}>{t('重新连接', 'Reconnect', 'Reconectar', '再接続')}</Button> : null}
    {onRetry ? <Button variant="outline" size="sm" onClick={onRetry}>{t('重试回复', 'Retry reply', 'Reintentar respuesta', '応答を再試行')}</Button> : null}
  </AlertDescription></Alert>;
}
