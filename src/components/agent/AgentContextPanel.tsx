import { useMemo } from 'react';
import { Info } from 'lucide-react';
import type { Locale } from '@/i18n';
import type { AgentSession } from '@/lib/agentChat';
import { summarizeAgentContext } from '@/lib/agentContext';
import { Badge } from '@/components/ui/badge';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Progress } from '@/components/ui/progress';
import { Separator } from '@/components/ui/separator';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import './agent-context.css';

export function AgentContextPanel({ session, language }: { session?: AgentSession; language: Locale }) {
  const t = (zh: string, en: string, es: string, ja: string) => ({ zh, en, es, ja }[language]);
  const data = useMemo(() => summarizeAgentContext(session), [session]);
  const locale = { zh: 'zh-CN', en: 'en-US', es: 'es-ES', ja: 'ja-JP' }[language];
  const number = new Intl.NumberFormat(locale);
  const value = (count?: number | null) => typeof count === 'number' && Number.isFinite(count) ? number.format(count) : '—';
  const latest = data.latest;
  const cumulative = latest?.cumulativeUsage ?? data.totals;
  const percent = latest?.usedTokens !== undefined && latest.contextWindow ? latest.usedTokens / latest.contextWindow * 100 : undefined;
  const labels = [t('输入', 'Input', 'Entrada', '入力'), t('输出', 'Output', 'Salida', '出力'), t('缓存读取', 'Cache read', 'Caché leída', 'キャッシュ読込'), t('缓存写入', 'Cache write', 'Caché escrita', 'キャッシュ作成')];
  const keys = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const;
  const metrics = (values: { key: string; label: string; count?: number | null }[]) => <dl className="agent-context-metrics">{values.map(item => <div key={item.key}><dt>{item.label}</dt><dd data-context-metric={item.key}>{value(item.count)}</dd></div>)}</dl>;
  const explanation = t('只显示客户端报告的数值，不从文字长度估算。快照是最近模型请求，后续工具结果可能尚未计入；容量未知时不显示使用率。', 'Only client-reported figures are shown. The snapshot describes the latest model request and may exclude later tool results. Unknown capacity has no utilization estimate.', 'Solo datos del cliente. La instantánea puede excluir resultados posteriores. Sin capacidad conocida, no hay porcentaje estimado.', 'クライアントの報告値のみです。直近のモデル要求で、後続のツール結果は未反映の場合があります。不明な容量は推定しません。');
  const source = ['codex.rollout', 'dsh.session'].includes(latest?.source || '') ? t('原生会话记录', 'Native session record', 'Registro de sesión nativa', 'クライアントの会話記録') : t('客户端实时报告', 'Client report', 'Informe del cliente', 'クライアントの報告');
  return <div className="agent-context-panel" data-agent-context-panel>
    <section className="agent-context-section" aria-labelledby="agent-context-window-title">
      <div className="agent-context-heading"><h3 id="agent-context-window-title">{t('上下文快照', 'Context snapshot', 'Instantánea del contexto', 'コンテキストの記録')}</h3><TooltipProvider><Tooltip><TooltipTrigger asChild><span tabIndex={0} className="agent-context-info" aria-label={t('上下文统计说明', 'Context statistics definitions', 'Definiciones de contexto', 'コンテキスト集計の定義')}><Info className="size-4" /></span></TooltipTrigger><TooltipContent><p>{explanation}</p></TooltipContent></Tooltip></TooltipProvider></div>
      {latest ? <>
        <div className="agent-context-window"><span className="font-medium tabular-nums" data-context-window>{value(latest.usedTokens)}<span className="text-muted-foreground"> / {value(latest.contextWindow)} Token</span></span>{percent !== undefined ? <Badge variant="secondary">{new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(percent)}%</Badge> : <span className="text-xs text-muted-foreground">{t('容量未报告', 'Capacity not reported', 'Capacidad no informada', '容量は未報告')}</span>}</div>
        {percent !== undefined ? <Progress value={Math.min(100, percent)} aria-label={t('客户端报告的上下文占用', 'Client-reported context occupancy', 'Ocupación informada por el cliente', 'クライアント報告の使用率')} aria-valuetext={`${value(latest.usedTokens)} / ${value(latest.contextWindow)} Token`} /> : null}
        <p className="agent-context-note">{latest.source === 'opencode.usage_update' ? t('客户端当前报告的占用。', 'Occupancy currently reported by the client.', 'Ocupación actual informada.', 'クライアントが報告した使用量です。') : t('最近一次模型请求', 'Latest model request', 'Última solicitud al modelo', '直近のモデル要求')}</p>
        {metrics(keys.map((key, index) => ({ key: `current-${key}`, label: labels[index], count: latest.lastRequest?.[key] })))}
        <p className="agent-context-note" data-context-source>{source}{latest.observedAt ? ` · ${new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(latest.observedAt)}` : ''}</p>
      </> : <Empty className="agent-context-empty"><EmptyHeader><EmptyTitle>{t('尚无上下文快照', 'No context snapshot yet', 'Aún no hay instantánea', 'コンテキスト記録はまだありません')}</EmptyTitle><EmptyDescription>{t('客户端报告后会在这里显示。缺失数值保留为未知。', 'Client reports will appear here. Missing figures remain unknown.', 'Aparecerá cuando informe el cliente. Los datos faltantes siguen desconocidos.', 'クライアントから報告されると表示します。未報告の値は不明のままです。')}</EmptyDescription></EmptyHeader></Empty>}
    </section>
    <Separator />
    <section className="agent-context-section" aria-labelledby="agent-context-usage-title"><div className="agent-context-heading"><h3 id="agent-context-usage-title">{t('本会话累计', 'Conversation totals', 'Totales de la conversación', 'この会話の累計')}</h3><span className="text-xs text-muted-foreground">{latest?.cumulativeUsage ? t('客户端累计快照', 'Client cumulative snapshot', 'Instantánea acumulada del cliente', 'クライアントの累計記録') : t(`已记录 ${data.recordedReplies} / ${data.assistantReplies} 条回复`, `${data.recordedReplies} / ${data.assistantReplies} replies recorded`, `${data.recordedReplies} / ${data.assistantReplies} respuestas registradas`, `${data.recordedReplies} / ${data.assistantReplies} 件を記録`)}</span></div>
      {metrics([{ key: 'total', label: 'Token', count: cumulative.totalTokens }, ...keys.map((key, index) => ({ key: `total-${key}`, label: labels[index], count: cumulative[key] })), { key: 'turns', label: t('手动轮次', 'Manual turns', 'Turnos manuales', '手動の依頼'), count: data.turns }, { key: 'tools', label: t('工具调用', 'Tool calls', 'Llamadas a herramientas', 'ツール呼び出し'), count: data.toolCalls }])}
      {data.automaticTurns ? <p className="agent-context-note">{t(`另有 ${data.automaticTurns} 轮任务自动汇报。`, data.automaticTurns === 1 ? '1 more turn was an automatic task report.' : `${data.automaticTurns} more turns were automatic task reports.`, data.automaticTurns === 1 ? '1 turno más fue un informe automático de tarea.' : `${data.automaticTurns} turnos más fueron informes automáticos de tareas.`, `自動タスクレポートが別途${data.automaticTurns}回あります。`)}</p> : null}
      <p className="agent-context-note">{latest?.cumulativeUsage ? t('用量来自客户端原生会话累计快照；轮次与工具按本应用记录计数。缓存已含在输入内。', 'Usage comes from the client’s native cumulative snapshot; turns and tools use this app’s records. Cache is included in input.', 'Uso acumulado nativo del cliente; turnos y herramientas según esta app. La caché está incluida.', '使用量はクライアントの累計、依頼とツールは本アプリの記録です。キャッシュは入力に含まれます。') : t('仅累计已保存的客户端用量；缓存已含在输入内，不重复加到合计。缺失项显示 —。', 'Totals use saved client usage. Cache is included in input and is not added again. Missing values show —.', 'Solo uso guardado. La caché ya está incluida en entrada. Falta: —.', '保存済み実測値のみ。キャッシュは入力に含まれ、二重加算しません。未記録は—です。')}</p>
      <div className="agent-context-model"><span className="text-muted-foreground">{t('已记录模型', 'Recorded models', 'Modelos registrados', '記録済みモデル')}</span><span className="break-all">{data.models.length ? data.models.join(' · ') : t('未记录', 'Not recorded', 'Sin registrar', '未記録')}</span></div>
      {data.modelSource === 'client' ? <p className="agent-context-note">{t('来自客户端确认的会话选择；实际执行模型如有报告，将优先显示。', 'Client-confirmed session selection; reported execution models take precedence.', 'Selección confirmada por el cliente; se prioriza el modelo ejecutado.', 'クライアントが確認した選択です。実行モデルの報告を優先します。')}</p> : null}
    </section>
    {data.tools.length ? <><Separator /><section className="agent-context-section" aria-labelledby="agent-context-tools-title"><h3 id="agent-context-tools-title">{t('工具分布', 'Tool distribution', 'Distribución de herramientas', 'ツールの内訳')}</h3><Table><TableHeader><TableRow><TableHead>{t('工具', 'Tool', 'Herramienta', 'ツール')}</TableHead><TableHead className="text-right">{t('调用', 'Calls', 'Llamadas', '回数')}</TableHead><TableHead className="text-right">{t('异常 / 中断', 'Failed / interrupted', 'Fallos / interrupciones', '失敗・中断')}</TableHead></TableRow></TableHeader><TableBody>{data.tools.map(tool => <TableRow key={tool.name}><TableCell className="break-all">{tool.name}</TableCell><TableCell className="text-right tabular-nums">{number.format(tool.calls)}</TableCell><TableCell className="text-right tabular-nums">{number.format(tool.failed)}</TableCell></TableRow>)}</TableBody></Table></section></> : null}
  </div>;
}
