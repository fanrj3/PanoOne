import { useId, useMemo, useState } from 'react';
import { ChevronDown, FolderOpen, ListChecks, Wrench } from 'lucide-react';
import type { Locale } from '@/i18n';
import type { AgentSession, AgentTool } from '@/lib/agentChat';
import { invoke } from '@/lib/invoke';
import { summarizeAgentTool, type AgentToolFact, type AgentToolState } from '@/lib/agentToolResults';
import { createAgentFollowedTask } from '@/lib/agentFollowedTask';
import { followedTaskStore } from '@/lib/followedTasks';
import { AgentRunningText } from '@/components/agent/AgentRunningText';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Item, ItemActions, ItemContent, ItemDescription, ItemFooter, ItemGroup, ItemTitle } from '@/components/ui/item';

type Copy = readonly [string, string, string, string];
const label: Record<string, Copy> = {
  project: ['项目', 'Project', 'Proyecto', 'プロジェクト'], projectId: ['项目 ID', 'Project ID', 'ID de proyecto', 'プロジェクト ID'],
  revision: ['元信息版本', 'Metadata version', 'Versión de metadatos', 'メタデータの版'], workspace: ['项目目录', 'Project folder', 'Carpeta del proyecto', 'プロジェクトのフォルダー'],
  parent: ['搜索目录', 'Searched folder', 'Carpeta consultada', '検索フォルダー'], records: ['元信息记录', 'Metadata records', 'Registros de metadatos', 'メタデータ件数'],
  preparedCount: ['待下载影像', 'Images prepared', 'Imágenes preparadas', '取得準備済み画像'], job: ['任务 ID', 'Job ID', 'ID de tarea', 'ジョブ ID'],
  taskState: ['任务状态', 'Job state', 'Estado de la tarea', 'ジョブの状態'], total: ['影像总数', 'Total images', 'Total de imágenes', '画像総数'],
  completed: ['下载完成', 'Images downloaded', 'Imágenes descargadas', '取得済み画像'], failed: ['下载失败', 'Images failed', 'Imágenes fallidas', '取得失敗'],
  skipped: ['跳过已有', 'Existing images skipped', 'Existentes omitidas', '既存画像をスキップ'], percent: ['任务进度', 'Job progress', 'Progreso de la tarea', 'ジョブの進捗'],
  output: ['输出目录', 'Output folder', 'Carpeta de salida', '出力フォルダー'], saved: ['结果文件', 'Saved result', 'Resultado guardado', '保存済み結果'],
  checked: ['已检查位置', 'Locations checked', 'Ubicaciones revisadas', '確認済み地点'], locations: ['位置总数', 'Total locations', 'Total de ubicaciones', '地点総数'],
  panoIds: ['唯一 PanoID', 'Unique PanoIDs', 'PanoIDs únicos', '一意の PanoID'], errors: ['错误数量', 'Errors', 'Errores', 'エラー数'],
  successfulLocations: ['成功位置', 'Successful locations', 'Ubicaciones correctas', '成功地点'], failedLocations: ['失败位置', 'Failed locations', 'Ubicaciones fallidas', '失敗地点'],
  health: ['服务健康检查', 'Service health check', 'Estado del servicio', 'サービスのヘルスチェック'], version: ['服务版本', 'Service version', 'Versión del servicio', 'サービスの版'],
  service: ['服务地址', 'Service address', 'Dirección del servicio', 'サービスのアドレス'], route: ['MCP 出站方式', 'MCP outbound route', 'Ruta de salida MCP', 'MCP の外向き接続'],
  networkChecked: ['端点探测已执行', 'Endpoint probe performed', 'Sondeo realizado', '接続先の検査を実行'],
  onlineWorkers: ['在线 Worker', 'Online workers', 'Workers en línea', 'オンライン Worker'], listedWorkers: ['返回的 Worker', 'Workers returned', 'Workers devueltos', '返された Worker'],
  workerRegistered: ['本机 Worker 已注册', 'Local worker registered', 'Worker local registrado', 'ローカル Worker 登録済み'],
  listedJobs: ['返回的任务', 'Jobs returned', 'Tareas devueltas', '返されたジョブ'], listedProjects: ['返回的项目', 'Projects returned', 'Proyectos devueltos', '返されたプロジェクト'],
  operations: ['内置处理操作', 'Built-in operations', 'Operaciones incluidas', '内蔵の処理操作'], cancelAccepted: ['取消请求已接受', 'Cancellation accepted', 'Cancelación aceptada', 'キャンセル要求を受理'],
};
const titles: Record<string, Copy> = {
  panoon_pause_job: ['暂停下载任务', 'Pause download task', 'Pausar descarga', '取得ジョブを一時停止'],
  panoon_resume_job: ['继续下载任务', 'Resume download task', 'Reanudar descarga', '取得ジョブを再開'],
  panoon_status: ['检查 PanoOne 服务', 'Check PanoOne service', 'Comprobar PanoOne', 'PanoOne サービスの確認'],
  panoon_network_status: ['检查网络与代理', 'Check network and proxy', 'Comprobar red y proxy', '接続とプロキシの確認'],
  panoon_workers: ['查看 Worker', 'List workers', 'Consultar workers', 'Worker の確認'], panoon_jobs: ['查看下载任务', 'List download jobs', 'Consultar descargas', '取得ジョブの確認'],
  panoon_start_worker: ['启动本机 Worker 并继续队列', 'Start local worker and continue queue', 'Iniciar worker local y continuar cola', 'ローカル Worker を起動してキューを再開'],
  panoon_download: ['提交影像下载', 'Submit image download', 'Enviar descarga', '画像取得の開始'], panoon_job_status: ['检查下载状态', 'Check download state', 'Comprobar descarga', '取得状態の確認'],
  panoon_cancel_job: ['请求取消下载', 'Request download cancellation', 'Solicitar cancelación', '取得キャンセルの要求'], panoon_wait: ['等待并检查任务', 'Wait and check job', 'Esperar y consultar tarea', 'ジョブの待機と確認'],
  panoon_area_scan: ['提交区域采集', 'Submit area collection', 'Enviar recopilación', 'エリア収集の開始'], panoon_area_status: ['检查区域采集状态', 'Check collection state', 'Comprobar recopilación', 'エリア収集状態の確認'],
  panoon_area_result: ['读取区域采集结果', 'Read collection results', 'Leer resultados del área', 'エリア収集結果の読込み'], panoon_area_cancel: ['请求取消区域采集', 'Request collection cancellation', 'Cancelar recopilación', 'エリア収集キャンセルの要求'],
  panoon_project_create: ['创建项目', 'Create project', 'Crear proyecto', 'プロジェクトの作成'], panoon_project_open: ['检查项目', 'Inspect project', 'Consultar proyecto', 'プロジェクトの確認'],
  panoon_project_list: ['查找本机项目', 'Find local projects', 'Buscar proyectos locales', 'ローカルプロジェクトの検索'], panoon_project_import: ['导入项目元信息', 'Import project metadata', 'Importar metadatos', 'プロジェクトのメタデータ取込み'],
  panoon_project_process: ['处理项目元信息', 'Process project metadata', 'Procesar metadatos', 'プロジェクトのメタデータ処理'], panoon_project_operations: ['查看内置处理操作', 'List built-in operations', 'Consultar operaciones', '内蔵処理操作の確認'],
  panoon_project_prepare_download: ['准备项目下载清单', 'Prepare project download', 'Preparar descarga del proyecto', 'プロジェクトの取得準備'],
};
const taskStates: Record<string, Copy> = {
  pausing: ['正在暂停', 'Pausing', 'Pausando', '一時停止中'], paused: ['已暂停', 'Paused', 'En pausa', '一時停止済み'],
  queued: ['排队中', 'Queued', 'En cola', '待機中'], pending: ['等待中', 'Pending', 'Pendiente', '保留中'], running: ['执行中', 'Running', 'En curso', '実行中'],
  completed: ['已完成', 'Completed', 'Completada', '完了'], completed_with_errors: ['已结束，有失败项', 'Finished with errors', 'Finalizada con errores', 'エラーを含め終了'],
  failed: ['失败', 'Failed', 'Fallida', '失敗'], cancelled: ['已取消', 'Cancelled', 'Cancelada', 'キャンセル済み'], interrupted: ['已中断', 'Interrupted', 'Interrumpida', '中断'],
  prepared: ['清单已准备，尚未下载', 'Prepared; download not started', 'Preparada; sin iniciar descarga', '準備済み・未取得'], unknown: ['未知', 'Unknown', 'Desconocido', '不明'],
};
const states: Record<AgentToolState, Copy> = {
  completed: ['调用已完成', 'Call completed', 'Llamada completada', '呼び出し完了'], failed: ['调用失败', 'Call failed', 'Llamada fallida', '呼び出し失敗'],
  running: ['调用执行中', 'Call running', 'Llamada en curso', '呼び出し実行中'], interrupted: ['结果未确认', 'Result unconfirmed', 'Resultado sin confirmar', '結果未確認'], recorded: ['已记录', 'Recorded', 'Registrada', '記録済み'],
};
const localeName = (language: Locale) => ({ zh: 'zh-CN', en: 'en-US', es: 'es-ES', ja: 'ja-JP' }[language]);
const translate = (language: Locale) => (value: Copy) => value[language === 'zh' ? 0 : language === 'en' ? 1 : language === 'es' ? 2 : 3];
function displayFact(fact: AgentToolFact, language: Locale) {
  const t = translate(language);
  if (fact.label === 'health' && typeof fact.value === 'boolean') return t(fact.value ? ['正常', 'Healthy', 'Correcto', '正常'] : ['异常', 'Unhealthy', 'Con problemas', '異常']);
  if (fact.format === 'taskState' && typeof fact.value === 'string') return taskStates[fact.value] ? t(taskStates[fact.value]) : fact.value;
  if (fact.format === 'route') return fact.value === 'proxy' ? t(['代理', 'Proxy', 'Proxy', 'プロキシ']) : fact.value === 'direct' ? t(['直连', 'Direct', 'Directa', '直接接続']) : String(fact.value);
  if (typeof fact.value === 'boolean') return t(fact.value ? ['是', 'Yes', 'Sí', 'はい'] : ['否', 'No', 'No', 'いいえ']);
  if (typeof fact.value === 'number') return new Intl.NumberFormat(localeName(language), fact.format === 'percent' ? { style: 'percent', maximumFractionDigits: 1 } : {}).format(fact.format === 'percent' ? fact.value / 100 : fact.value);
  return fact.value;
}
function RawDetails({ tool, language }: { tool: AgentTool; language: Locale }) {
  let value: string;
  try { value = JSON.stringify({ input: tool.input, output: tool.output }, null, 2); }
  catch { value = translate(language)(['无法显示原始记录。', 'The raw record could not be displayed.', 'No se pudo mostrar el registro.', '元の記録を表示できません。']); }
  return <pre tabIndex={0} role="region" data-scroll-region aria-label={translate(language)(['原始详情', 'Raw details', 'Detalles originales', '元の詳細'])} className="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-4 text-xs">{value}</pre>;
}
/** The localized title of a tool call, as the tool trace shows it. */
export function agentToolTitle(tool: AgentTool, language: Locale): string {
  const t = translate(language);
  const result = summarizeAgentTool(tool);
  return result.name && titles[result.name] ? t(titles[result.name]) : tool.name || t(['工具调用', 'Tool call', 'Llamada de herramienta', 'ツール呼び出し']);
}

export function AgentToolResult({ tool, session, language, onOpenActivity, showRawDetails = true }: { tool: AgentTool; session?: AgentSession; language: Locale; onOpenActivity?: () => void; showRawDetails?: boolean }) {
  const t = translate(language); const titleId = useId(); const [opening, setOpening] = useState(false); const [openError, setOpenError] = useState(false);
  const platform = typeof navigator === 'undefined' ? undefined : /Win/i.test(navigator.platform) ? 'windows' : 'posix';
  const result = useMemo(() => summarizeAgentTool(tool, { platform }), [tool.name, tool.status, tool.output, tool.input, platform]);
  const followedTask = useMemo(() => session && createAgentFollowedTask(session, tool.id), [session, tool.id]);
  const title = result.name && titles[result.name] ? t(titles[result.name]) : tool.name || t(['工具调用', 'Tool call', 'Llamada de herramienta', 'ツール呼び出し']);
  const created = new Date(tool.createdAt); const hasDate = Number.isFinite(created.getTime());
  const openPath = async (path: string) => { setOpening(true); setOpenError(false); try { await invoke('open_path', { path }); } catch { setOpenError(true); } finally { setOpening(false); } };
  const openActivity = () => {
    const task = followedTask;
    if (task && !followedTaskStore.getSnapshot().some(existing => existing.id === task.id)) followedTaskStore.publish(task);
    onOpenActivity?.();
  };
  return <Collapsible role="listitem" data-agent-tool-id={tool.id}>
    <Item variant="outline" aria-labelledby={titleId}>
      <ItemContent className="min-w-0"><ItemTitle id={titleId} className="line-clamp-none flex-wrap break-words"><Wrench className="size-4 shrink-0" aria-hidden="true" />{title}<Badge variant="outline"><AgentRunningText active={result.status === 'running'}>{t(states[result.status])}</AgentRunningText></Badge></ItemTitle>
        <ItemDescription className="line-clamp-none break-all text-xs"><span className="font-mono">{tool.name}</span>{hasDate ? <> · <time dateTime={created.toISOString()}>{new Intl.DateTimeFormat(localeName(language), { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(created)}</time></> : null}</ItemDescription>
        {result.facts.length ? <dl className="mt-2 grid min-w-0 gap-x-5 gap-y-2 text-sm sm:grid-cols-2">{result.facts.map(fact => <div key={fact.label} className="min-w-0"><dt className="text-xs text-muted-foreground">{label[fact.label] ? t(label[fact.label]) : fact.label}</dt><dd className="m-0 whitespace-pre-wrap break-all tabular-nums">{displayFact(fact, language)}</dd></div>)}</dl> : <ItemDescription className="line-clamp-none">{result.status === 'completed' ? t(['原始结果已记录，可展开详情核对。', 'The raw result is recorded. Expand details to inspect it.', 'El resultado está registrado. Consulta los detalles.', '元の結果を記録しました。詳細で確認できます。']) : result.status === 'failed' ? t(['调用未成功，展开详情查看客户端返回的错误。', 'The call failed. Expand details for the client error.', 'La llamada falló. Consulta el error en los detalles.', '呼び出しに失敗しました。詳細でエラーを確認してください。']) : t(['显示调用时记录的状态；尚无可确认的结果摘要。', 'This is the recorded call state; no result summary is confirmed yet.', 'Estado registrado; el resumen aún no está confirmado.', '呼び出し時の状態です。結果の概要は未確認です。'])}</ItemDescription>}
        {result.timedOut ? <ItemDescription className="line-clamp-none">{t(['本次等待已超时。任务状态以返回快照为准，可继续查询。', 'This wait timed out. The snapshot shows the returned job state; query again for updates.', 'La espera agotó su tiempo. Consulta de nuevo para actualizar el estado.', '今回の待機はタイムアウトしました。状態は返されたスナップショットです。再照会できます。'])}</ItemDescription> : null}
        {result.partial ? <ItemDescription className="line-clamp-none">{t(['此结果有截断、分页或计数限制，请查看原始详情。', 'This result has pagination, truncation, or count limits. Inspect the raw details.', 'El resultado tiene paginación o límites. Consulta los detalles.', 'ページ分割・省略・件数の制限があります。元の詳細を確認してください。'])}</ItemDescription> : null}
      </ItemContent>
      {showRawDetails ? <ItemActions className="self-start"><CollapsibleTrigger asChild><Button variant="ghost" size="sm" aria-describedby={titleId}><ChevronDown aria-hidden="true" />{t(['原始详情', 'Raw details', 'Detalles originales', '元の詳細'])}</Button></CollapsibleTrigger></ItemActions> : null}
      {result.paths.length || followedTask && onOpenActivity ? <ItemFooter className="justify-start flex-wrap">{result.paths.map(item => <Button key={item.path} variant="outline" size="sm" disabled={opening} onClick={() => void openPath(item.path)}><FolderOpen aria-hidden="true" />{t(item.kind === 'project' ? ['打开项目目录', 'Open project folder', 'Abrir carpeta del proyecto', 'プロジェクトのフォルダーを開く'] : item.kind === 'saved' ? ['打开结果目录', 'Open result folder', 'Abrir carpeta del resultado', '結果のフォルダーを開く'] : ['打开输出目录', 'Open output folder', 'Abrir carpeta de salida', '出力フォルダーを開く'])}</Button>)}{followedTask && onOpenActivity ? <Button variant="outline" size="sm" onClick={openActivity}><ListChecks aria-hidden="true" />{t(['查看活动', 'View activity', 'Ver actividad', 'アクティビティを見る'])}</Button> : null}</ItemFooter> : null}
      {openError ? <p role="alert" className="basis-full text-sm text-destructive">{t(['无法打开目录。请确认路径在本机可访问，然后重试。', 'The folder could not be opened. Check that the path is accessible on this computer, then retry.', 'No se pudo abrir la carpeta. Comprueba el acceso local y reintenta.', 'フォルダーを開けません。この端末でアクセスできるパスか確認し、再試行してください。'])}</p> : null}
    </Item>
    {showRawDetails ? <CollapsibleContent><RawDetails tool={tool} language={language} /></CollapsibleContent> : null}
  </Collapsible>;
}

export function AgentToolTrace({ session, language, onOpenActivity }: { session?: AgentSession; language: Locale; onOpenActivity?: () => void }) {
  const t = translate(language);
  if (!session?.tools.length) return <Empty className="min-h-48"><EmptyHeader><EmptyMedia variant="icon"><Wrench aria-hidden="true" /></EmptyMedia><EmptyTitle>{t(['尚无工具调用', 'No tool calls yet', 'Todavía no hay llamadas', 'ツール呼び出しはありません'])}</EmptyTitle><EmptyDescription>{t(['Agent 调用工具后，这里会显示结果摘要、真实输入和原始结果。', 'Result summaries, actual inputs, and raw results appear here after the agent calls a tool.', 'Aquí aparecerán resúmenes, entradas y resultados reales.', '呼び出し後に概要、実際の入力、元の結果を表示します。'])}</EmptyDescription></EmptyHeader></Empty>;
  return <div className="grid min-w-0 gap-3 py-3"><p className="text-xs text-muted-foreground">{t(['以下是各次调用返回的快照。调用完成不代表下载或采集任务已结束。', 'These are snapshots returned by individual calls. A completed call does not mean its download or collection job has finished.', 'Son instantáneas de cada llamada. Completar una llamada no implica finalizar la descarga o recopilación.', '各呼び出しで返されたスナップショットです。呼び出し完了と取得・収集ジョブの完了は異なります。'])}</p><ItemGroup aria-label={t(['工具调用结果', 'Tool call results', 'Resultados de herramientas', 'ツール呼び出しの結果'])}>{session.tools.map(tool => <AgentToolResult key={tool.id} tool={tool} session={session} language={language} onOpenActivity={onOpenActivity} />)}</ItemGroup></div>;
}
