import { useState } from 'react';
import { Check, CircleAlert, Network, RefreshCw, Server, ShieldCheck, Wrench } from 'lucide-react';
import { documentLanguage, type Locale } from '@/i18n';
import { invoke } from '@/lib/invoke';
import type { McpIntegrationStatus } from '@/lib/mcpIntegration';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Item, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from '@/components/ui/item';
import { TurningIcon } from '../feedback/LoadingStates';

type CheckRow = { name: string; ok: boolean; detail: string; icon: typeof Server };
/** `compact` is the full-width ghost item in the chat's action menu; `size` overrides its height elsewhere. */
export function AgentReadiness({ language, compact = false, size }: { language: Locale; compact?: boolean; size?: 'sm' | 'default' }) {
  const text = (zh: string, en: string, es: string, ja: string) => ({zh,en,es,ja}[language]);
  const [busy, setBusy] = useState(false); const [rows, setRows] = useState<CheckRow[]>([]); const [checkedAt, setCheckedAt] = useState(0);
  async function check() {
    if (busy) return;
    setBusy(true);
    try {
      const [mcp, network] = await Promise.allSettled([
        invoke<McpIntegrationStatus>('get_mcp_integration_status'),
        invoke<{proxyUrl: string | null; results: {provider: string; ok: boolean}[]}>('check_network_connections', {config: {mode: 'auto', url: ''}}),
      ]);
      const next: CheckRow[] = [];
      if (mcp.status === 'fulfilled') {
        next.push({name: text('内置工具', 'Bundled tools', 'Herramientas incluidas', '内蔵ツール'), ok: mcp.value.ready, detail: mcp.value.ready ? text(`${mcp.value.tools.length} 项可用`, `${mcp.value.tools.length} available`, `${mcp.value.tools.length} ${mcp.value.tools.length === 1 ? 'disponible' : 'disponibles'}`, `${mcp.value.tools.length} 個が利用可能`) : text('资源缺失，请修复安装后重试。', 'Resources are missing. Repair the installation and retry.', 'Faltan recursos. Repara la instalación y reintenta.', 'リソースが見つかりません。インストールを修復して再試行してください。'), icon: Wrench});
        const service = await invoke<{ok: boolean}>('check_service_status', {serverUrl: mcp.value.serviceUrl}).catch(() => null);
        next.push({name: text('本地服务', 'Local service', 'Servicio local', 'ローカルサービス'), ok: !!service?.ok, detail: service?.ok ? mcp.value.serviceUrl : text('尚未连接。发送任务时会自动启动；也可前往节点页连接主控。', 'Not connected yet. Sending a task starts the service; you can also connect through Nodes.', 'Aún no conectado. Se inicia al enviar una tarea o desde Nodos.', '未接続です。タスク送信時に起動するか、ノードで接続してください。'), icon: Server});
      } else next.push({name: text('内置工具与服务', 'Tools and service', 'Herramientas y servicio', 'ツールとサービス'), ok: false, detail: text('无法读取状态，请重试或修复安装。', 'Could not read status. Retry or repair the installation.', 'No se pudo leer el estado. Reintenta o repara la instalación.', '状態を取得できません。再試行するか、インストールを修復してください。'), icon: Server});
      if (network.status === 'fulfilled') {
        next.push({name: text('系统网络', 'System network', 'Red del sistema', 'システムネットワーク'), ok: network.value.results.length > 0 && network.value.results.every(row => row.ok), detail: network.value.results.map(row => `${row.provider} · ${row.ok ? text('可连接', 'reachable', 'accesible', '接続可能') : text('连接失败', 'unreachable', 'sin conexión', '接続失敗')}`).join(' / '), icon: Network});
        let route = text('直接连接', 'Direct connection', 'Conexión directa', '直接接続');
        if (network.value.proxyUrl) { try { const url = new URL(network.value.proxyUrl); route = `${url.protocol}//${url.host}`; } catch { route = text('已配置代理', 'Proxy configured', 'Proxy configurado', 'プロキシ設定済み'); } }
        next.push({name: text('系统代理', 'System proxy', 'Proxy del sistema', 'システムプロキシ'), ok: true, detail: route, icon: ShieldCheck});
      } else next.push({name: text('系统网络', 'System network', 'Red del sistema', 'システムネットワーク'), ok: false, detail: text('网络检查未完成，请重试或在偏好设置检查代理。', 'Network check did not complete. Retry or check the proxy in Preferences.', 'La comprobación de red no terminó. Reintenta o revisa el proxy en Preferencias.', 'ネットワーク確認が完了しませんでした。再試行するか、設定でプロキシを確認してください。'), icon: Network});
      setRows(next); setCheckedAt(Date.now());
    } finally { setBusy(false); }
  }
  return <Dialog onOpenChange={open => {if (open && !rows.length) void check();}}><DialogTrigger asChild><Button variant={compact ? 'ghost' : 'outline'} size={size ?? (compact ? 'default' : 'sm')} className={compact ? 'justify-start' : undefined}><ShieldCheck data-icon="inline-start" />{text('运行检查', 'Readiness check', 'Comprobar estado', '動作確認')}</Button></DialogTrigger>
    <DialogContent data-agent-readiness><DialogHeader><DialogTitle>{text('运行检查', 'Readiness check', 'Comprobar estado', '動作確認')}</DialogTitle><DialogDescription>{text('直接查询本机状态，不调用模型。网络结果使用系统代理；具体任务以实际网络配置为准。', 'Queries this device directly without a model call. Network results use the system proxy; individual tasks use their actual network settings.', 'Consulta este equipo sin usar el modelo. La red usa el proxy del sistema; las tareas usan su propia configuración.', 'モデルを呼ばず端末の状態を確認します。ネットワーク確認はシステムプロキシを使い、タスクでは実際の設定を使います。')}</DialogDescription></DialogHeader>
      <ItemGroup aria-busy={busy}>{rows.map(row => <Item key={row.name} size="sm" className="px-0"><ItemMedia><row.icon className="size-4" /></ItemMedia><ItemContent className="min-w-0"><ItemTitle>{row.name}{row.ok ? <Check className="size-3.5" aria-hidden="true" /> : <CircleAlert className="size-3.5 text-destructive" aria-hidden="true" />}<span className="sr-only">{row.ok ? text('正常', 'OK', 'Correcto', '正常') : text('需要处理', 'Needs attention', 'Requiere atención', '要対応')}</span></ItemTitle><ItemDescription className="line-clamp-none break-words">{row.detail}</ItemDescription></ItemContent></Item>)}</ItemGroup>
      <div className="flex flex-wrap items-center justify-between gap-3"><span role="status" className="text-xs text-muted-foreground">{busy ? text('正在检查…', 'Checking…', 'Comprobando…', '確認中…') : checkedAt ? new Date(checkedAt).toLocaleTimeString(documentLanguage(language)) : ''}</span><Button variant="outline" size="sm" disabled={busy} onClick={() => void check()}><TurningIcon turning={busy}><RefreshCw /></TurningIcon>{text('重新检查', 'Check again', 'Comprobar de nuevo', '再確認')}</Button></div>
    </DialogContent></Dialog>;
}
