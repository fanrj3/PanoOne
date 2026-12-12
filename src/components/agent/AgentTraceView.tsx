import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Bot, Brain, Check, CircleAlert, Copy, ListFilter, MessageSquare, Search, Square, Wrench, X } from 'lucide-react';
import type { Locale } from '@/i18n';
import type { AgentSession } from '@/lib/agentChat';
import { buildAgentTrace, traceRawContent, type AgentTraceKind, type AgentTraceRecord } from '@/lib/agentTrace';
import { writeClipboardText } from '@/lib/clipboard';
import { AgentMarkdown } from './AgentMarkdown';
import { AgentToolResult } from './AgentToolTrace';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import './agent-trace.css';

type CopySet = readonly [string, string, string, string];
const translation = (language: Locale) => (set: CopySet) => set[language === 'zh' ? 0 : language === 'en' ? 1 : language === 'es' ? 2 : 3];
const kindNames: Record<AgentTraceKind, CopySet> = { input: ['输入', 'Input', 'Entrada', '入力'], agent: ['Agent', 'Agent', 'Agent', 'Agent'], tool: ['工具', 'Tool', 'Herramienta', 'ツール'], thinking: ['过程摘要', 'Process summary', 'Resumen del proceso', '処理の要約'], status: ['状态', 'Status', 'Estado', '状態'] };
const stateNames = { completed: ['已完成', 'Completed', 'Completado', '完了'], failed: ['失败', 'Failed', 'Fallido', '失敗'], running: ['进行中', 'Running', 'En curso', '実行中'], interrupted: ['已中断', 'Interrupted', 'Interrumpido', '中断'], recorded: ['已记录', 'Recorded', 'Registrado', '記録済み'] } satisfies Record<string, CopySet>;
const KindIcon = ({ kind }: { kind: AgentTraceKind }) => { const Icon = kind === 'input' ? MessageSquare : kind === 'tool' ? Wrench : kind === 'thinking' ? Brain : kind === 'agent' ? Bot : ListFilter; return <Icon className="size-3.5 shrink-0" aria-hidden="true" />; };
function clock(record: AgentTraceRecord, language: Locale) { return record.at ? new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(record.at) : '—'; }
function turnName(record: { turnNumber?: number }, language: Locale) { const t = translation(language); return record.turnNumber ? `${t(['第', 'Turn', 'Turno', '応答'])} ${record.turnNumber}${language === 'zh' ? ' 轮' : ''}` : t(['未归组', 'Ungrouped', 'Sin agrupar', '未分類']); }
const recordedCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const recordedTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 8.64e15;
function recordedInterval(start: unknown, end: unknown) { return recordedTime(start) && recordedTime(end) && end >= start ? end - start : undefined; }

/** Only explicit message metadata and paired host timestamps become metrics. */
function TraceRecordedMetrics({ record, language }: { record: AgentTraceRecord; language: Locale }) {
  const t = translation(language); const number = new Intl.NumberFormat(language);
  const message = record.message; const measured = record.tool || message;
  const model = message?.model?.trim(); const usage = message?.usage;
  const duration = recordedInterval(measured?.startedAt, measured?.completedAt);
  const firstText = recordedInterval(message?.startedAt, message?.firstTextAt);
  const firstTextWait = firstText !== undefined && (!recordedTime(message?.completedAt) || message!.firstTextAt! <= message.completedAt) ? firstText : undefined;
  const elapsed = (value: number) => value < 1000
    ? `${number.format(value)} ms`
    : `${new Intl.NumberFormat(language, { maximumFractionDigits: 2 }).format(value / 1000)} s`;
  const rows = [
    model ? { key: 'model', label: t(['模型', 'Model', 'Modelo', 'モデル']), value: model } : null,
    recordedCount(usage?.inputTokens) ? { key: 'input-tokens', label: t(['输入 Token', 'Input tokens', 'Tokens de entrada', '入力 Token']), value: number.format(usage.inputTokens) } : null,
    recordedCount(usage?.outputTokens) ? { key: 'output-tokens', label: t(['输出 Token', 'Output tokens', 'Tokens de salida', '出力 Token']), value: number.format(usage.outputTokens) } : null,
    recordedCount(usage?.totalTokens) ? { key: 'total-tokens', label: t(['Token 合计', 'Total tokens', 'Tokens totales', '合計 Token']), value: number.format(usage.totalTokens) } : null,
    duration !== undefined ? { key: 'duration', label: t(['总耗时（本机）', 'Total time (host)', 'Tiempo total (local)', '合計時間（端末）']), value: elapsed(duration) } : null,
    firstTextWait !== undefined ? { key: 'first-text-wait', label: t(['首段等待（本机）', 'First text wait (host)', 'Espera al texto (local)', '最初のテキスト（端末）']), value: elapsed(firstTextWait) } : null,
  ].filter(row => row !== null);
  if (!rows.length) return null;
  return <div className="grid gap-2" data-agent-trace-recorded-metrics><dl className="agent-trace-properties">{rows.map(row => <div key={row.key} data-agent-trace-metric={row.key}><dt>{row.label}</dt><dd className="tabular-nums">{row.value}</dd></div>)}</dl>
    {duration !== undefined || firstTextWait !== undefined ? <p className="text-xs text-muted-foreground">{t(['时间按 PanoOne 本机记录计算，包含客户端与工具等待。', 'Times use PanoOne host timestamps and include client and tool waits.', 'Los tiempos usan registros locales de PanoOne e incluyen esperas del cliente y las herramientas.', 'PanoOne が端末で記録した時間です。クライアントとツールの待機を含みます。'])}</p> : null}
  </div>;
}

const TraceTimeline = memo(function TraceTimeline({ records, selected, language, onSelect }: { records: AgentTraceRecord[]; selected?: string; language: Locale; onSelect(record: AgentTraceRecord): void }) {
  const t = translation(language);
  const lanes = useMemo(() => {
    const bins = Math.min(32, records.length); const lanes = new Map<string, Map<number, AgentTraceRecord[]>>(['input', 'agent', 'tool'].map(kind => [kind, new Map()]));
    records.forEach((record, index) => { const lane = record.kind === 'input' ? 'input' : record.kind === 'tool' ? 'tool' : 'agent'; const bin = Math.min(bins - 1, Math.floor(index / Math.max(1, records.length) * bins)); const groups = lanes.get(lane)!; const values = groups.get(bin) || []; values.push(record); groups.set(bin, values); });
    return { bins, values: [...lanes] };
  }, [records]);
  return <section className="agent-trace-timeline" aria-label={t(['事件顺序概览，横向位置不代表耗时', 'Event-order overview; horizontal position is not duration', 'Orden de eventos; la posición no indica duración', 'イベント順の概要。横位置は所要時間ではありません'])}>
    <div className="agent-trace-timeline-caption"><span>{t(['事件顺序 · 非耗时', 'Event order · not duration', 'Orden de eventos · no duración', 'イベント順・時間幅ではありません'])}</span><span className="tabular-nums">1–{records.length}</span></div>
    {lanes.values.map(([kind, groups]) => <div key={kind} className="agent-trace-lane"><span className="agent-trace-lane-label">{t(kindNames[kind as AgentTraceKind])}</span><div className="agent-trace-lane-track">{[...groups].map(([bin, values]) => {
      const current = values.some(record => record.id === selected); const failed = values.some(record => record.status === 'failed'); const label = `${t(kindNames[kind as AgentTraceKind])} · ${values.length} ${t(values.length === 1 ? ['项记录', 'record', 'registro', '件'] : ['项记录', 'records', 'registros', '件'])}${failed ? ` · ${t(stateNames.failed)}` : ''} · ${values[0].index + 1}–${values[values.length - 1].index + 1}`;
      return <Button key={bin} variant="ghost" size="icon-sm" className="agent-trace-lane-mark" style={{ left: `${bin / lanes.bins * 100}%`, width: `${100 / lanes.bins}%` }} data-kind={kind} data-current={current || undefined} data-failed={failed || undefined} aria-label={label} title={label} onClick={() => onSelect(values[0])}><span /></Button>;
    })}</div></div>)}
  </section>;
});

function TraceInspector({ record, session, language, onOpenActivity }: { record: AgentTraceRecord; session?: AgentSession; language: Locale; onOpenActivity?: () => void }) {
  const t = translation(language); const [copied, setCopied] = useState(false); const [copyError, setCopyError] = useState(false);
  const raw = useMemo(() => traceRawContent(record), [record]);
  useEffect(() => { setCopied(false); setCopyError(false); }, [record.id]);
  const text = record.message?.text || record.event?.text || '';
  return <section className="agent-trace-inspector" data-agent-trace-inspector>
    <div className="agent-trace-inspector-heading"><KindIcon kind={record.kind} /><h3>{record.tool?.name || t(kindNames[record.kind])}</h3><Badge variant={record.status === 'failed' ? 'destructive' : 'outline'}>{t(stateNames[record.status])}</Badge></div>
    <Tabs defaultValue="summary" className="min-h-0 gap-3"><TabsList variant="line" aria-label={t(['记录详情', 'Record details', 'Detalles del registro', '記録の詳細'])}><TabsTrigger value="summary">{t(['概述', 'Overview', 'Resumen', '概要'])}</TabsTrigger><TabsTrigger value="preview">{t(['预览', 'Preview', 'Vista previa', 'プレビュー'])}</TabsTrigger><TabsTrigger value="raw">{t(['原始内容', 'Raw', 'Original', '元の内容'])}</TabsTrigger></TabsList>
      <TabsContent value="summary" className="agent-trace-inspector-content"><dl className="agent-trace-properties"><div><dt>{t(['轮次', 'Turn', 'Turno', '応答'])}</dt><dd>{turnName(record, language)}</dd></div><div><dt>{t(['记录时间', 'Recorded at', 'Fecha registrada', '記録時刻'])}</dt><dd>{record.at ? <time dateTime={new Date(record.at).toISOString()}>{new Date(record.at).toLocaleString(language)}</time> : t(['未提供', 'Not provided', 'No disponible', '未提供'])}</dd></div><div><dt>{t(['来源', 'Source', 'Origen', 'ソース'])}</dt><dd>{record.source}</dd></div></dl>
        <TraceRecordedMetrics record={record} language={language} />
        {record.tool ? <AgentToolResult tool={record.tool} session={session} language={language} onOpenActivity={onOpenActivity} showRawDetails={false} /> : <p className="agent-trace-summary-text">{text || t(['客户端未提供文本内容。', 'The client provided no text content.', 'El cliente no proporcionó texto.', 'クライアントのテキスト記録はありません。'])}</p>}
        {record.kind === 'thinking' ? <p className="text-xs text-muted-foreground">{t(['仅展示客户端返回的过程摘要；未推断内部思考或耗时。', 'Only the client-returned process summary is shown. Internal reasoning and duration are not inferred.', 'Solo se muestra el resumen enviado por el cliente, sin inferir razonamiento ni duración.', 'クライアントが返した処理要約のみを表示し、内部の思考や時間は推定しません。'])}</p> : null}
        {record.event?.truncated ? <p className="text-xs text-muted-foreground">{t(['此记录已达到本地保留上限。', 'This record reached the local retention limit.', 'El registro alcanzó el límite local.', 'ローカルの保持上限に達しました。'])}</p> : null}
      </TabsContent>
      <TabsContent value="preview" className="agent-trace-inspector-content">{record.message?.role === 'assistant' ? <AgentMarkdown text={text} material="solid" language={language} animate={false} /> : <pre className="agent-trace-preview">{record.tool ? JSON.stringify({ input: record.tool.input, output: record.tool.output }, null, 2) : text || t(['没有可预览的文本。', 'No text to preview.', 'No hay texto para previsualizar.', 'プレビュー可能なテキストはありません。'])}</pre>}</TabsContent>
      <TabsContent value="raw" className="agent-trace-inspector-content"><div className="agent-trace-copy"><Button variant="outline" size="sm" onClick={() => { setCopyError(false); void writeClipboardText(raw).then(() => setCopied(true)).catch(() => setCopyError(true)); }}><Copy />{t(['复制原始内容', 'Copy raw record', 'Copiar original', '元の記録をコピー'])}</Button><span role="status" className="text-xs text-muted-foreground">{copyError ? t(['复制失败，请选择内容手动复制。', 'Copy failed. Select the content to copy manually.', 'No se pudo copiar. Selecciona el contenido.', 'コピーできません。内容を選択してコピーしてください。']) : copied ? t(['已复制', 'Copied', 'Copiado', 'コピーしました']) : ''}</span></div><pre className="agent-trace-raw">{raw}</pre></TabsContent>
    </Tabs>
  </section>;
}

/** Read-only inspection of retained client records; selecting/filtering starts no task. */
export function AgentTraceView({ session, language, onOpenActivity }: { session?: AgentSession; language: Locale; onOpenActivity?: () => void }) {
  const t = translation(language); const root = useRef<HTMLDivElement>(null); const ledger = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState(''); const search = useDeferredValue(query.trim().toLocaleLowerCase());
  const [kind, setKind] = useState('all'); const [status, setStatus] = useState('all'); const [turn, setTurn] = useState('all');
  const [selectedId, setSelectedId] = useState(''); const [compact, setCompact] = useState(false); const [detailOpen, setDetailOpen] = useState(false); const [scrollTop, setScrollTop] = useState(0); const [listHeight, setListHeight] = useState(400);
  const model = useMemo(() => buildAgentTrace(session), [session?.id, session?.agentId, session?.messages, session?.processEvents, session?.tools]);
  const filtered = useMemo(() => model.records.filter(record => (kind === 'all' || record.kind === kind) && (status === 'all' || record.status === status) && (turn === 'all' || record.turnKey === turn) && (!search || record.searchText.includes(search))), [model, search, kind, status, turn]);
  const selected = model.records.find(record => record.id === selectedId) || filtered[0];
  const rowHeight = 48; const start = Math.max(0, Math.floor(Math.max(0, scrollTop - 32) / rowHeight) - 5); const end = Math.min(filtered.length, start + Math.ceil(listHeight / rowHeight) + 10);
  useEffect(() => { setQuery(''); setKind('all'); setStatus('all'); setTurn('all'); setSelectedId(''); setDetailOpen(false); }, [session?.id]);
  useEffect(() => { if (ledger.current) ledger.current.scrollTop = 0; setScrollTop(0); }, [search, kind, status, turn]);
  useEffect(() => {
    const element = root.current; if (!element) return;
    const observer = new ResizeObserver(() => { setCompact(element.clientWidth < 900); if (ledger.current) setListHeight(ledger.current.clientHeight); }); observer.observe(element); if (ledger.current) observer.observe(ledger.current); return () => observer.disconnect();
  }, [model.records.length > 0]);
  const select = (record: AgentTraceRecord) => { setSelectedId(record.id); if (compact) setDetailOpen(true); const index = filtered.findIndex(row => row.id === record.id); if (ledger.current && index >= 0) { const top = index * rowHeight + 32; if (top < ledger.current.scrollTop || top + rowHeight > ledger.current.scrollTop + ledger.current.clientHeight) ledger.current.scrollTop = Math.max(0, top - rowHeight); } };
  const clear = () => { setQuery(''); setKind('all'); setStatus('all'); setTurn('all'); };
  if (!model.records.length) return <Empty className="min-h-48" data-agent-trace-empty><EmptyHeader><EmptyMedia variant="icon"><ListFilter /></EmptyMedia><EmptyTitle>{t(['尚无执行记录', 'No execution records yet', 'No hay registros de ejecución', '実行記録はありません'])}</EmptyTitle><EmptyDescription>{t(['发送消息后，可在此检索输入、Agent 回复和客户端返回的工具记录。', 'After sending a message, inspect inputs, agent replies, and client-returned tool records here.', 'Tras enviar un mensaje, consulta entradas, respuestas y herramientas.', '送信後に入力・返信・ツールの記録を確認できます。'])}</EmptyDescription></EmptyHeader></Empty>;
  return <div ref={root} className="agent-trace" data-agent-trace data-compact={compact || undefined}>
    <TraceTimeline records={model.records} selected={selected?.id} language={language} onSelect={select} />
    <div className="agent-trace-filters"><InputGroup><InputGroupAddon><Search /></InputGroupAddon><InputGroupInput aria-label={t(['搜索执行记录', 'Search execution records', 'Buscar registros', '実行記録を検索'])} placeholder={t(['搜索消息、工具或摘要', 'Search messages, tools, or summaries', 'Buscar mensajes, herramientas o resúmenes', 'メッセージ・ツール・要約を検索'])} value={query} onChange={event => setQuery(event.target.value)} />{query ? <InputGroupAddon align="inline-end"><Button variant="ghost" size="icon-sm" aria-label={t(['清空搜索', 'Clear search', 'Borrar búsqueda', '検索を消去'])} onClick={() => setQuery('')}><X /></Button></InputGroupAddon> : null}</InputGroup>
      <Select value={kind} onValueChange={setKind}><SelectTrigger aria-label={t(['记录类型', 'Record type', 'Tipo de registro', '記録の種類'])}><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">{t(['全部类型', 'All types', 'Todos los tipos', 'すべての種類'])}</SelectItem>{Object.entries(kindNames).map(([value, name]) => <SelectItem key={value} value={value}>{t(name)}</SelectItem>)}</SelectContent></Select>
      <Select value={status} onValueChange={setStatus}><SelectTrigger aria-label={t(['记录状态', 'Record status', 'Estado del registro', '記録の状態'])}><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">{t(['全部状态', 'All statuses', 'Todos los estados', 'すべての状態'])}</SelectItem>{Object.entries(stateNames).map(([value, name]) => <SelectItem key={value} value={value}>{t(name)}</SelectItem>)}</SelectContent></Select>
      <Select value={turn} onValueChange={setTurn}><SelectTrigger aria-label={t(['轮次筛选', 'Filter by turn', 'Filtrar por turno', '応答で絞り込む'])}><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">{t(['全部轮次', 'All turns', 'Todos los turnos', 'すべての応答'])}</SelectItem>{model.turns.map(item => <SelectItem key={item.key} value={item.key}>{turnName({ turnNumber: item.number }, language)}</SelectItem>)}</SelectContent></Select>
    </div>
    <div className="agent-trace-workspace"><section className="agent-trace-ledger"><div className="agent-trace-ledger-caption"><span className="tabular-nums">{filtered.length} / {model.records.length} {t(model.records.length === 1 ? ['项记录', 'record', 'registro', '件'] : ['项记录', 'records', 'registros', '件'])}</span>{query || kind !== 'all' || status !== 'all' || turn !== 'all' ? <Button variant="ghost" size="sm" onClick={clear}>{t(['清除筛选', 'Clear filters', 'Quitar filtros', '絞り込みを解除'])}</Button> : null}</div>
      <div ref={ledger} className="agent-trace-ledger-scroll" onScroll={event => setScrollTop(event.currentTarget.scrollTop)} data-agent-trace-scroll>
        <Table aria-label={t(['执行记录列表', 'Execution records', 'Registros de ejecución', '実行記録一覧'])} aria-rowcount={filtered.length + 1}><TableHeader><TableRow><TableHead className="agent-trace-col-turn">{t(['轮次', 'Turn', 'Turno', '応答'])}</TableHead><TableHead className="agent-trace-col-kind">{t(['类型', 'Type', 'Tipo', '種類'])}</TableHead><TableHead>{t(['记录预览', 'Record preview', 'Vista previa del registro', '記録のプレビュー'])}</TableHead><TableHead className="agent-trace-col-status">{t(['状态', 'Status', 'Estado', '状態'])}</TableHead><TableHead className="agent-trace-col-time">{t(['时间', 'Time', 'Hora', '時刻'])}</TableHead></TableRow></TableHeader><TableBody>
          {start > 0 ? <TableRow aria-hidden="true"><TableCell colSpan={5} style={{ height: start * rowHeight, padding: 0 }} /></TableRow> : null}
          {filtered.slice(start, end).map((record, offset) => <TableRow key={record.id} tabIndex={0} className="agent-trace-record" data-agent-trace-record={record.id} data-state={selected?.id === record.id ? 'selected' : undefined} aria-selected={selected?.id === record.id} aria-rowindex={start + offset + 2} onClick={() => select(record)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(record); } if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); const next = filtered[start + offset + (event.key === 'ArrowDown' ? 1 : -1)]; if (next) { select(next); requestAnimationFrame(() => ledger.current?.querySelector<HTMLElement>(`[data-agent-trace-record="${CSS.escape(next.id)}"]`)?.focus()); } } }}>
            <TableCell className="agent-trace-col-turn text-muted-foreground">{turnName(record, language)}</TableCell><TableCell className="agent-trace-col-kind"><span className="agent-trace-record-kind"><KindIcon kind={record.kind} />{t(kindNames[record.kind])}</span></TableCell><TableCell><span className="agent-trace-record-title">{record.tool?.name || record.preview || t(kindNames[record.kind])}</span>{record.tool ? <span className="agent-trace-record-preview">{record.preview || record.source}</span> : null}</TableCell><TableCell className="agent-trace-col-status"><span className="agent-trace-record-status" data-status={record.status}>{record.status === 'failed' ? <CircleAlert /> : record.status === 'completed' ? <Check /> : record.status === 'interrupted' ? <Square /> : null}{t(stateNames[record.status])}</span></TableCell><TableCell className="agent-trace-col-time text-muted-foreground tabular-nums">{clock(record, language)}</TableCell>
          </TableRow>)}
          {end < filtered.length ? <TableRow aria-hidden="true"><TableCell colSpan={5} style={{ height: (filtered.length - end) * rowHeight, padding: 0 }} /></TableRow> : null}
        </TableBody></Table>
        {!filtered.length ? <Empty className="min-h-48"><EmptyHeader><EmptyTitle>{t(['没有匹配的记录', 'No matching records', 'No hay coincidencias', '一致する記録はありません'])}</EmptyTitle><EmptyDescription>{t(['更换关键词或清除筛选。', 'Change the search or clear filters.', 'Cambia la búsqueda o quita los filtros.', '検索語か絞り込みを変更してください。'])}</EmptyDescription></EmptyHeader><Button variant="outline" size="sm" onClick={clear}>{t(['清除筛选', 'Clear filters', 'Quitar filtros', '絞り込みを解除'])}</Button></Empty> : null}
      </div></section>
      {!compact && selected ? <TraceInspector record={selected} session={session} language={language} onOpenActivity={onOpenActivity} /> : null}
    </div>
    {compact ? <Sheet open={detailOpen && !!selected} onOpenChange={setDetailOpen}><SheetContent side="right" className="agent-trace-detail-sheet" data-agent-trace-detail-sheet><SheetHeader className="sr-only"><SheetTitle>{t(['记录详情', 'Record details', 'Detalles del registro', '記録の詳細'])}</SheetTitle><SheetDescription>{t(['查看所选客户端记录。', 'Inspect the selected client record.', 'Consulta el registro seleccionado.', '選択したクライアントの記録を確認します。'])}</SheetDescription></SheetHeader>{selected ? <TraceInspector record={selected} session={session} language={language} onOpenActivity={onOpenActivity} /> : null}</SheetContent></Sheet> : null}
  </div>;
}
