import { useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { CircleAlert, Info, RefreshCw } from 'lucide-react';
import type { Locale } from '@/i18n';
import type { AgentConversationOverviewData, AgentOverviewRange } from '@/lib/agentOverview';
import type { AgentDownloadOverviewData } from '@/lib/agentDownloadOverview';
import { AgentDownloadOverview } from './AgentDownloadOverview';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader } from '@/components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { BandSkeleton as Skeleton, TurningIcon } from '../feedback/LoadingStates';
import { ScrollArea } from '@/components/ui/scroll-area';

import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import './agent-conversation-overview.css';

export type AgentOverviewTab = 'downloads' | 'overview' | 'models';
type Props = {
  data?: AgentConversationOverviewData;
  range: AgentOverviewRange;
  onRangeChange(range: AgentOverviewRange): void;
  language: Locale;
  loading?: boolean;
  error?: string;
  onRetry?(): void;
  onCheck?: ReactNode;
  tab?: AgentOverviewTab;
  onTabChange?(tab: AgentOverviewTab): void;
  downloads?: AgentDownloadOverviewData;
  downloadsLoading?: boolean;
  downloadsError?: string;
  onRefreshDownloads?(): void;
  onOpenOutput?(path: string): void | Promise<void>;
  onOpenActivity?(): void;
  cached?: boolean;
};
function words(language: Locale) { return (zh: string, en: string, es: string, ja: string) => ({ zh, en, es, ja }[language]); }

export function AgentConversationOverview({ data, range, onRangeChange, language, loading = false, error, onRetry, onCheck, tab: selectedTab, onTabChange, downloads, downloadsLoading = false, downloadsError, onRefreshDownloads, onOpenOutput, onOpenActivity, cached = false }: Props) {
  const t = words(language);
  const locale = { zh: 'zh-CN', en: 'en-US', es: 'es-ES', ja: 'ja-JP' }[language];
  const [localTab, setLocalTab] = useState<AgentOverviewTab>('downloads');
  const tab = selectedTab ?? localTab;
  const setTab = (value: string) => { setLocalTab(value as AgentOverviewTab); onTabChange?.(value as AgentOverviewTab); };
  const [activeDate, setActiveDate] = useState('');
  const heatmap = useRef<HTMLDivElement>(null);
  const currentDayId = useId();
  const number = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const compact = useMemo(() => new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }), [locale]);
  const shortDate = useMemo(() => new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' }), [locale]);
  const date = (key: string) => shortDate.format(new Date(key + 'T12:00:00Z'));
  const pending = !data && loading;
  const unknown = t('未记录', 'Not recorded', 'Sin registrar', '未記録');
  const activities = data?.activity || [];
  const currentIndex = Math.max(0, activities.findIndex(day => day.date === activeDate));
  const current = activities.find(day => day.date === activeDate) || activities[activities.length - 1];
  const pad = activities[0] ? (new Date(activities[0].date + 'T12:00:00Z').getUTCDay() + 6) % 7 : 0;
  const maxActivity = Math.max(1, ...activities.map(day => day.requests));
  const calendar = [...Array(pad).fill(null), ...activities];
  const weeks = Math.max(1, Math.ceil((calendar.length || 182) / 7));
  const tokenPages = data?.tokens && Number.isFinite(data.tokens.total) ? new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(data.tokens.total / 500) : null;
  const topModel = data?.models[0]?.name;
  const measuredCoverage = data?.tokens ? `${number.format(data.tokens.recordedReplies)} / ${number.format(data.assistantReplyCount)}` : '';
  const scopeLabel = tab === 'downloads'
    ? t('已知本地产出', 'Known local outputs', 'Resultados locales conocidos', '既知のローカル成果')
    : data?.sessionCount === 0 ? t('从第一条请求开始记录', 'Activity starts with your first request', 'La actividad empieza con tu primera solicitud', '最初の依頼から記録します') : t('PanoOne 本机会话', 'Local PanoOne conversations', 'Conversaciones locales de PanoOne', 'PanoOne のローカル会話');
  const scopeDescription = tab === 'downloads'
    ? t('读取当前工作区及 PanoOne 已有记录指向的输出目录。图像与字节按实际文件去重统计，任务状态来自保存记录。', 'Reads output folders from the current workspace and existing PanoOne records. Images and bytes are measured from deduplicated files; task states come from saved records.', 'Lee resultados del espacio actual y registros de PanoOne. Cuenta archivos únicos y bytes reales; los estados son los guardados.', '現在のワークスペースとPanoOneの記録内の出力先を確認します。画像と容量は重複を除いた実測値、タスク状態は保存記録です。')
    : t('按本机时区统计 PanoOne 会话。缺失的模型名称仅从该会话关联的客户端记录核对；不估算未报告的用量。', 'Counts PanoOne conversations in your local time zone. Missing model names are checked only in linked native session records; unreported usage is not estimated.', 'Cuenta conversaciones de PanoOne en hora local. Verifica modelos solo en registros nativos vinculados; no estima uso no informado.', 'PanoOneの会話を現地時間で集計します。モデル名は関連する会話記録のみで確認し、未報告の使用量は推定しません。') + (data?.timeZone ? ` (${data.timeZone})` : '');
  const statistic = (id: string, label: string, value: string, description: string) => <Tooltip key={id}>
    <TooltipTrigger asChild><div className="agent-overview-stat" tabIndex={0} data-overview-stat={id} aria-label={`${label}${t('：', ': ', ': ', '：')}${pending ? t('正在读取', 'Loading', 'Cargando', '読込中') : value}${t('。', '. ', '. ', '。')}${description}`}>
      <dt className="text-xs text-muted-foreground">{label}</dt><dd className="m-0 min-w-0 truncate text-sm font-medium tabular-nums">{pending ? <Skeleton className="my-0.5 h-4 w-12" /> : value}</dd>
    </div></TooltipTrigger><TooltipContent side="top"><p>{description}</p></TooltipContent>
  </Tooltip>;
  return <Card size="sm" className="agent-conversation-overview" data-agent-conversation-overview aria-busy={tab === 'downloads' ? downloadsLoading : loading}>
    <TooltipProvider delayDuration={180}><Tabs value={tab} onValueChange={setTab} className="gap-3">
      <CardHeader className="agent-overview-header">
        <TabsList variant="line" aria-label={t('新会话概览', 'New conversation overview', 'Resumen de nueva conversación', '新しい会話の概要')}>
          <TabsTrigger value="downloads">{t('街景数据', 'Street-view data', 'Datos de calle', '街路データ')}</TabsTrigger><TabsTrigger value="overview">{t('会话', 'Conversations', 'Conversaciones', '会話')}</TabsTrigger><TabsTrigger value="models">{t('模型', 'Models', 'Modelos', 'モデル')}</TabsTrigger>
        </TabsList>
        <div className="agent-overview-controls">{tab === 'downloads' ? <Button variant="ghost" size="sm" disabled={downloadsLoading || !onRefreshDownloads} onClick={onRefreshDownloads}><TurningIcon turning={downloadsLoading}><RefreshCw /></TurningIcon>{t('核验文件', 'Verify files', 'Verificar archivos', 'ファイルを検証')}</Button> : <ToggleGroup type="single" value={range} size="sm" spacing={0} aria-label={t('统计时间范围', 'Statistics period', 'Periodo estadístico', '集計期間')} onValueChange={value => { if (value) onRangeChange(value as AgentOverviewRange); }}>
          <ToggleGroupItem value="all">{t('全部', 'All', 'Todo', 'すべて')}</ToggleGroupItem><ToggleGroupItem value="30d">{t('30 天', '30 days', '30 días', '30日')}</ToggleGroupItem><ToggleGroupItem value="7d">{t('7 天', '7 days', '7 días', '7日')}</ToggleGroupItem>
        </ToggleGroup>}</div>
      </CardHeader>
      <CardContent className="agent-overview-content">
        {tab !== 'downloads' && error ? <Alert variant="destructive" className="mb-3" data-overview-error><CircleAlert /><AlertTitle>{t('统计暂不可用', 'Statistics unavailable', 'Estadísticas no disponibles', '統計を取得できません')}</AlertTitle><AlertDescription>{t('请重试，现有会话不受影响。', 'Retry to load statistics. Existing conversations remain available.', 'Reintenta cargar las estadísticas. Las conversaciones siguen disponibles.', '再試行してください。既存の会話は利用できます。')}{onRetry ? <Button variant="outline" size="sm" onClick={onRetry}><RefreshCw />{t('重试', 'Retry', 'Reintentar', '再試行')}</Button> : null}</AlertDescription></Alert> : null}
        <TabsContent value="downloads" className="agent-overview-panel mt-0" data-overview-downloads>
          <AgentDownloadOverview data={downloads} language={language} loading={downloadsLoading} error={downloadsError} onRetry={onRefreshDownloads} onOpenOutput={onOpenOutput} onOpenActivity={onOpenActivity} />
        </TabsContent>
        <TabsContent value="overview" className="agent-overview-panel mt-0" data-overview-panel>
          <dl className="agent-overview-stats">
            {statistic('sessions', t('会话', 'Conversations', 'Conversaciones', '会話'), data ? number.format(data.sessionCount) : '—', t('此时段内有消息的 PanoOne 会话；不按创建日期计数。', 'PanoOne conversations with messages in this period, regardless of creation date.', 'Conversaciones con mensajes en este periodo, sin importar cuándo se crearon.', '作成日に関係なく、期間内にメッセージがある会話です。'))}
            {statistic('messages', t('消息', 'Messages', 'Mensajes', 'メッセージ'), data ? number.format(data.messageCount) : '—', t('用户请求与 Agent 回复；不含系统发起的自动汇报请求。', 'User requests and agent replies; automatic report prompts are excluded.', 'Solicitudes y respuestas; excluye los avisos automáticos de informe.', 'ユーザーの依頼と応答です。自動レポート依頼は含みません。'))}
            {statistic('tokens', 'Token', data?.tokens ? compact.format(data.tokens.total) : '—', data?.tokens ? t(`已记录 ${number.format(data.tokens.total)} Token，覆盖 ${measuredCoverage} 条回复。`, `${number.format(data.tokens.total)} recorded tokens across ${measuredCoverage} replies.`, `${number.format(data.tokens.total)} tokens registrados en ${measuredCoverage} respuestas.`, `${measuredCoverage} 件の応答で ${number.format(data.tokens.total)} Token を記録。`) : t('客户端未返回 Token 用量，不从文字长度估算。', 'The client has not reported token usage. Text length is not used to estimate it.', 'El cliente no informó el uso de tokens; no se estima por la longitud.', 'クライアントの使用量記録がないため、文字数から推定しません。'))}
            {statistic('days', t('活跃天数', 'Active days', 'Días activos', '利用日数'), data ? number.format(data.activeDays) : '—', t('按所选时段内手动发送请求的本地日期去重。', 'Distinct local dates with manually sent requests in this period.', 'Fechas locales con solicitudes manuales en este periodo.', '期間内に手動で依頼を送った現地日付の数です。'))}
            {statistic('peak', t('高峰时段', 'Peak hour', 'Hora punta', 'よく使う時間帯'), data?.peakHour ? `${String(data.peakHour.hour).padStart(2, '0')}:00–${String((data.peakHour.hour + 1) % 24).padStart(2, '0')}:00` : '—', data?.peakHour ? t(`手动请求最集中的本地时段，共 ${number.format(data.peakHour.count)} 次；并列取较早时段。`, `Local hour with the most requests: ${number.format(data.peakHour.count)}. Ties use the earlier hour.`, `Hora local con más solicitudes: ${number.format(data.peakHour.count)}. En empate se usa la anterior.`, `手動依頼が最多の現地時間帯：${number.format(data.peakHour.count)} 件。同数なら早い時間を表示。`) : t('还没有手动请求记录。', 'No manual requests recorded yet.', 'Aún no hay solicitudes manuales.', '手動依頼の記録がまだありません。'))}
            {statistic('model', t('常用模型', 'Top model', 'Modelo habitual', 'よく使うモデル'), topModel || '—', topModel ? t(`${topModel} · 按已记录的回复次数排序。`, `${topModel} · Ranked by recorded replies.`, `${topModel} · Ordenado por respuestas registradas.`, `${topModel} · 記録済みの応答回数で集計。`) : t('客户端尚未记录模型名称，不以 Agent 名称替代。', 'The client has not recorded model names. Agent names are not used as substitutes.', 'El cliente no registró modelos; no se sustituyen por nombres de agentes.', 'モデル名の記録がありません。エージェント名で置き換えません。'))}
          </dl>
          {data ? <Tooltip><TooltipTrigger asChild><p className="agent-overview-token-scale" data-overview-token-scale tabIndex={0}>{tokenPages !== null ? t(`用量规模参考：约 ${tokenPages} 页`, `Usage scale: about ${tokenPages} pages`, `Escala de uso: unas ${tokenPages} páginas`, `使用量の目安：約${tokenPages}ページ`) : t('Token 用量尚未记录', 'Token usage has not been recorded', 'El uso de tokens no está registrado', 'Token使用量は未記録です')}</p></TooltipTrigger><TooltipContent side="top"><p>{tokenPages !== null ? t('按 500 Token/页换算，仅作规模参考，包含已报告的输入和输出；不是实际文稿页数，也不补算未报告的用量。', 'Uses 500 tokens per page only as a scale reference, including reported input and output. This is not a document page count; missing usage is never estimated.', 'Usa 500 tokens por página solo como referencia de escala, con entrada y salida registradas. No cuenta páginas reales ni estima uso no informado.', '報告済みの入力・出力を500 Token/ページで換算した目安です。実際の文書ページ数ではなく、未報告分は推定しません。') : t('客户端尚未报告用量，不从消息长度推算。', 'The client has not reported usage. Message length is not used to estimate it.', 'El cliente no informó el uso; no se estima por la longitud de los mensajes.', 'クライアントが使用量を報告していないため、文字数から推定しません。')}</p></TooltipContent></Tooltip> : null}
          <figure className="agent-overview-calendar" style={{ '--overview-weeks': weeks } as CSSProperties} aria-label={t('最近 26 周的请求活动', 'Request activity over the past 26 weeks', 'Actividad de solicitudes de las últimas 26 semanas', '過去26週間の依頼履歴')}>
            <figcaption className="agent-overview-calendar-caption"><span>{t('最近 26 周', 'Past 26 weeks', 'Últimas 26 semanas', '過去26週間')}</span><span>{data ? `${date(data.calendarStart)}–${date(data.calendarEnd)}` : '—'}</span></figcaption>
            <div className="agent-overview-calendar-scroll"><Tooltip><TooltipTrigger asChild><div ref={heatmap} className="agent-overview-heatmap" role="group" tabIndex={activities.length ? 0 : -1} aria-describedby={currentDayId} aria-label={t('活动日历。方向键逐日或逐周浏览，Home 到最早日期，End 到今天。', 'Activity calendar. Use arrow keys to browse days or weeks, Home for the first date, End for today.', 'Calendario de actividad. Usa las flechas, Inicio y Fin para explorar.', '履歴カレンダー。矢印キーとHome・Endで日付を移動できます。')} onKeyDown={event => {
              const index = activeDate ? currentIndex : activities.length - 1;
              const next = event.key === 'ArrowRight' ? index + 7 : event.key === 'ArrowLeft' ? index - 7 : event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowUp' ? index - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? activities.length - 1 : null;
              if (next !== null && activities.length) { event.preventDefault(); setActiveDate(activities[Math.max(0, Math.min(activities.length - 1, next))].date); }
            }}>
              {(calendar.length ? calendar : Array(182).fill(null)).map((day, index) => day ? <span key={day.date} className="agent-overview-day" data-level={day.requests ? Math.min(4, Math.max(1, Math.ceil(day.requests / maxActivity * 4))) : 0} data-active={day.date === current?.date || undefined} data-overview-date={day.date} data-requests={day.requests} aria-hidden="true" onPointerEnter={() => setActiveDate(day.date)} /> : <span key={`padding-${index}`} className="agent-overview-day" data-level="0" data-padding={!!data || undefined} aria-hidden="true" />)}
            </div></TooltipTrigger><TooltipContent side="top"><p>{current ? t(`${current.date} · ${number.format(current.requests)} 次请求`, `${current.date} · ${number.format(current.requests)} ${current.requests === 1 ? 'request' : 'requests'}`, `${current.date} · ${number.format(current.requests)} ${current.requests === 1 ? 'solicitud' : 'solicitudes'}`, `${current.date} · ${number.format(current.requests)} 件の依頼`) : t('正在读取活动', 'Loading activity', 'Cargando actividad', '履歴を読込中')}</p></TooltipContent></Tooltip></div>
            <span id={currentDayId} className="sr-only" role="status">{current ? t(`${current.date}，${number.format(current.requests)} 次请求`, `${current.date}, ${number.format(current.requests)} ${current.requests === 1 ? 'request' : 'requests'}`, `${current.date}, ${number.format(current.requests)} ${current.requests === 1 ? 'solicitud' : 'solicitudes'}`, `${current.date}、${number.format(current.requests)} 件の依頼`) : ''}</span>
            <div className="agent-overview-calendar-caption"><span>{t('手动请求 · 固定 26 周', 'Manual requests · fixed 26 weeks', 'Solicitudes · 26 semanas fijas', '手動依頼・固定26週間')}</span><span className="agent-overview-legend">{t('少', 'Less', 'Menos', '少')}{[0, 1, 2, 3, 4].map(level => <span key={level} className="agent-overview-day" data-level={level} aria-hidden="true" />)}{t('多', 'More', 'Más', '多')}</span></div>
          </figure>
        </TabsContent>
        <TabsContent value="models" className="agent-overview-panel mt-0" data-overview-models>
          {pending ? <div className="grid gap-3 py-3">{[0, 1, 2].map(index => <Skeleton key={index} className="h-7 w-full" />)}</div> : data?.models.length ? <ScrollArea className="agent-overview-model-scroll"><Table>
            <TableCaption className="text-xs">{data.unrecordedModelReplies ? t(`${number.format(data.unrecordedModelReplies)} 条回复未记录模型。`, data.unrecordedModelReplies === 1 ? '1 reply has no recorded model.' : `${number.format(data.unrecordedModelReplies)} replies have no recorded model.`, data.unrecordedModelReplies === 1 ? '1 respuesta no registró modelo.' : `${number.format(data.unrecordedModelReplies)} respuestas no registraron modelo.`, `${number.format(data.unrecordedModelReplies)} 件はモデル名が未記録です。`) : t('按已记录回复次数排序。', 'Ranked by recorded replies.', 'Ordenado por respuestas registradas.', '記録済みの応答回数で集計。')}</TableCaption>
            <TableHeader><TableRow><TableHead>{t('模型', 'Model', 'Modelo', 'モデル')}</TableHead><TableHead className="text-right">{t('回复', 'Replies', 'Respuestas', '応答')}</TableHead><TableHead className="text-right">{t('已记录 Token', 'Recorded tokens', 'Tokens registrados', '記録済みToken')}</TableHead></TableRow></TableHeader>
            <TableBody>{data.models.map(model => <TableRow key={model.name}><TableCell className="max-w-48 break-all font-medium"><Tooltip><TooltipTrigger asChild><span tabIndex={0}>{model.name}</span></TooltipTrigger><TooltipContent><p>{model.sources?.includes('client') ? t('包含客户端确认的会话模型；如有实际执行模型报告，优先使用实际记录。', 'Includes client-confirmed session models. Reported execution models take precedence.', 'Incluye modelos de sesión confirmados por el cliente; se priorizan los modelos ejecutados.', 'クライアントが確認したモデルを含みます。実行モデルの報告を優先します。') : t('来自客户端实际回复的模型记录。', 'Model recorded in client replies.', 'Modelo registrado en las respuestas del cliente.', 'クライアントの応答に記録されたモデルです。')}</p></TooltipContent></Tooltip></TableCell><TableCell className="text-right tabular-nums">{number.format(model.replies)}</TableCell><TableCell className="text-right tabular-nums"><Tooltip><TooltipTrigger asChild><span tabIndex={0}>{model.tokens === null ? '—' : compact.format(model.tokens)}</span></TooltipTrigger><TooltipContent><p>{model.tokens === null ? unknown : t(`${number.format(model.tokens)} Token，覆盖 ${number.format(model.recordedReplies)} / ${number.format(model.replies)} 条回复。`, `${number.format(model.tokens)} tokens across ${model.recordedReplies} / ${model.replies} replies.`, `${number.format(model.tokens)} tokens en ${model.recordedReplies} / ${model.replies} respuestas.`, `${model.recordedReplies} / ${model.replies} 件で ${number.format(model.tokens)} Token を記録。`)}</p></TooltipContent></Tooltip></TableCell></TableRow>)}</TableBody>
          </Table></ScrollArea> : <Empty className="agent-overview-model-empty"><EmptyHeader><EmptyTitle>{t('模型尚未记录', 'No model records yet', 'Aún no hay modelos registrados', 'モデル名が未記録です')}</EmptyTitle><EmptyDescription className="text-xs">{t('已有会话仍可继续。后续仅展示客户端返回的真实模型与用量。', 'Existing conversations remain available. Only client-reported models and usage are shown.', 'Puedes continuar las conversaciones. Solo se muestran datos reales del cliente.', '既存の会話は続けられます。クライアントの実際の記録のみ表示します。')}</EmptyDescription></EmptyHeader></Empty>}
        </TabsContent>
      </CardContent>
    </Tabs>
    <CardFooter className="agent-overview-footer"><Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={t('统计口径', 'Statistics definitions', 'Definiciones estadísticas', '集計の定義')}><Info /></Button></TooltipTrigger><TooltipContent side="top"><p>{scopeDescription}</p></TooltipContent></Tooltip><span className="min-w-0 flex-1 truncate text-muted-foreground" data-overview-cached={cached || undefined} role={cached ? 'status' : undefined} title={scopeLabel}>{cached ? t('保留上次统计，正在核验更新。', 'Saved summary · checking for updates', 'Resumen guardado · comprobando cambios', '前回の集計・更新を確認中') : scopeLabel}</span>{onCheck}</CardFooter>
    </TooltipProvider>
  </Card>;
}

