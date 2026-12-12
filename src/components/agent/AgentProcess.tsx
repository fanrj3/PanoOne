import { useMemo, useState } from 'react';
import { Brain, ChevronDown, ListChecks } from 'lucide-react';
import type { Locale } from '@/i18n';
import type { AgentProcessEvent, AgentSession } from '@/lib/agentChat';
import { AgentToolResult } from '@/components/agent/AgentToolTrace';
import { AgentRunningText } from '@/components/agent/AgentRunningText';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from '@/components/ui/item';

type Copy = readonly [string, string, string, string];
const translate = (language: Locale) => (value: Copy) => value[language === 'zh' ? 0 : language === 'en' ? 1 : language === 'es' ? 2 : 3];
const phaseLabels: Record<string, Copy> = {
  turn_start: ['本轮已开始', 'Turn started', 'Turno iniciado', '今回の応答を開始'],
  step_start: ['执行步骤已开始', 'Step started', 'Paso iniciado', 'ステップを開始'],
  step_end: ['执行步骤已结束', 'Step ended', 'Paso finalizado', 'ステップ終了'],
  turn_end: ['本轮执行已结束', 'Turn ended', 'Turno finalizado', '今回の実行が終了'],
  thinking: ['客户端报告思考中', 'Client reports thinking', 'El cliente indica que está pensando', 'クライアントが思考中と報告'],
  retrying: ['客户端正在重试', 'Client is retrying', 'El cliente está reintentando', 'クライアントが再試行中'],
  warning: ['客户端警告', 'Client warning', 'Aviso del cliente', 'クライアントの警告'],
};

function ThoughtRecord({ event, language, client }: { event: AgentProcessEvent; language: Locale; client: string }) {
  const t = translate(language); const [open, setOpen] = useState(false);
  const preview = event.text?.replace(/\s+/g, ' ').slice(0, 160);
  const title = t(event.source === 'codex.reasoning_summary'
    ? ['客户端思考摘要', 'Client thinking summary', 'Resumen de razonamiento del cliente', 'クライアントの思考要約']
    : ['客户端思考内容', 'Client thinking content', 'Razonamiento del cliente', 'クライアントの思考内容']);
  return <Collapsible open={open} onOpenChange={setOpen} role="listitem" className="agent-process-thought">
    <Item size="xs">
      <ItemContent className="min-w-0">
        <ItemTitle className="line-clamp-none flex-wrap"><Brain className="size-4 shrink-0" aria-hidden="true" />{title}<span className="text-xs font-normal text-muted-foreground">{client}</span></ItemTitle>
        {!open && preview ? <ItemDescription className="agent-process-thought-preview break-words text-xs">{preview}{event.text && event.text.length > 160 ? '…' : ''}</ItemDescription> : null}
      </ItemContent>
      {event.text ? <ItemActions className="self-start"><CollapsibleTrigger asChild><Button size="sm" variant="ghost" className="h-7 text-xs" aria-label={`${t(['查看内容', 'View content', 'Ver contenido', '内容を見る'])} · ${t(['思考记录', 'thinking record', 'razonamiento', '思考記録'])} · ${client}`}><ChevronDown aria-hidden="true" />{t(['查看内容', 'View content', 'Ver contenido', '内容を見る'])}</Button></CollapsibleTrigger></ItemActions> : null}
    </Item>
    <CollapsibleContent>{open ? <div className="grid gap-2 py-2"><p tabIndex={0} role="region" data-scroll-region aria-label={title} className="m-0 max-h-80 max-w-prose rounded-md px-1.5 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-relaxed">{event.text}</p>{event.truncated ? <p className="m-0 text-xs text-muted-foreground">{t(['此记录已达到显示上限，完整内容可在客户端原生会话中查看。', 'This record reached the display limit. Check the native client session for its full content.', 'El registro alcanzó el límite. Consulta la sesión nativa para ver el contenido completo.', '表示上限に達しました。全文はクライアントの元の会話で確認できます。'])}</p> : null}</div> : null}</CollapsibleContent>
  </Collapsible>;
}

/** One turn's recorded client events. Reading a process never starts an agent. */
export function AgentProcess({ session, language, userMessageId, onOpenActivity }: {
  session?: AgentSession; language: Locale; userMessageId?: string; onOpenActivity?: () => void;
}) {
  const t = translate(language); const [open, setOpen] = useState(false);
  const process = useMemo(() => {
    const messages = session?.messages ?? [];
    let lastUserId: string | undefined;
    for (let index = messages.length - 1; index >= 0; index--) if (messages[index].role === 'user') { lastUserId = messages[index].id; break; }
    const events = (session?.processEvents ?? []).filter(event => !userMessageId || event.userMessageId === userMessageId);
    const legacyEvents = userMessageId && userMessageId === lastUserId ? (session?.processEvents ?? []).filter(event => !event.userMessageId) : [];
    const tools = (session?.tools ?? []).filter(tool => !userMessageId || tool.userMessageId === userMessageId);
    const referenced = new Set(events.filter(event => event.kind === 'tool').map(event => event.toolId));
    // Old history and records outside the event cap have no trustworthy ordering.
    // Keep them in a separately named section instead of synthesizing a timeline.
    const ungrouped = (session?.tools ?? []).filter(tool => (!tool.userMessageId && (!userMessageId || userMessageId === lastUserId)) || tools.includes(tool) && !referenced.has(tool.id));
    return { events, legacyEvents, tools: new Map(tools.map(tool => [tool.id, tool])), ungrouped, lastUserId };
  }, [session?.messages, session?.processEvents, session?.tools, userMessageId]);
  if (!session || !process.events.length && !process.legacyEvents.length && !process.ungrouped.length) return null;
  const thinkingCount = new Set(process.events.filter(event => event.kind === 'thinking').map(event => event.activityId || event.id)).size;
  const toolCount = new Set([...process.events.filter(event => event.kind === 'tool').map(event => event.toolId), ...process.ungrouped.map(tool => tool.id)]).size;
  const busy = session.busy && (!userMessageId || userMessageId === process.lastUserId);
  const client = ({ codex: 'Codex', claude: 'Claude Code', dsh: 'DSH', opencode: 'OpenCode' } as Record<string, string>)[session.agentId] ?? session.agentId;
  return <Collapsible open={open} onOpenChange={setOpen} className="min-w-0" data-agent-process={userMessageId ?? session.id}>
    <CollapsibleTrigger asChild><Button variant="ghost" size="sm" className="h-auto max-w-full justify-start gap-2 whitespace-normal py-1.5 text-left text-xs">
      <ListChecks className="size-4 shrink-0" aria-hidden="true" /><AgentRunningText active={busy}>{t(['执行过程', 'Execution process', 'Proceso de ejecución', '実行過程'])}{thinkingCount ? <> · {t(['思考', 'Thinking', 'Razonamiento', '思考'])} {thinkingCount}</> : null}{toolCount ? <> · {t(['工具', 'Tools', 'Herramientas', 'ツール'])} {toolCount}</> : null}</AgentRunningText>
      <Badge variant="outline" className="text-[11px]">{t(busy ? ['进行中', 'In progress', 'En curso', '進行中'] : ['已记录', 'Recorded', 'Registrado', '記録済み'])}</Badge><ChevronDown className="size-4 shrink-0" aria-hidden="true" />
    </Button></CollapsibleTrigger>
    <CollapsibleContent>{open ? <div className="agent-process-body grid min-w-0 gap-2">
      <p className="m-0 text-xs leading-relaxed text-muted-foreground">{t(['以下按接收顺序显示本地保留的客户端记录。工具调用完成不代表下载或采集任务已结束。', 'Locally retained client records appear in received order. A completed tool call does not mean its download or collection job has finished.', 'Registros locales del cliente en orden de recepción. Completar una llamada no implica finalizar la descarga o recopilación.', 'ローカルに保持したクライアントの記録を受信順に表示します。ツール呼び出し完了と取得・収集ジョブの完了は異なります。'])}</p>
      <ItemGroup className="agent-process-records" aria-label={t(['本轮客户端过程记录', 'Client process records for this turn', 'Registros del cliente de este turno', '今回のクライアント処理記録'])}>
        {process.events.map(event => {
          if (event.kind === 'thinking') return <ThoughtRecord key={event.id} event={event} language={language} client={client} />;
          if (event.kind === 'tool') {
            const tool = event.toolId ? process.tools.get(event.toolId) : undefined;
            return tool ? <AgentToolResult key={event.id} tool={tool} session={session} language={language} onOpenActivity={onOpenActivity} /> : <Item role="listitem" size="xs" key={event.id}><ItemContent><ItemDescription>{t(['此工具的原始详情已超出本地保留范围。', 'This tool’s raw details are outside the local retention limit.', 'Los detalles originales superan el límite local.', 'このツールの元の詳細はローカル保持上限を超えています。'])}</ItemDescription></ItemContent></Item>;
          }
          const phase = event.status && phaseLabels[event.status];
          return <Item role="listitem" size="xs" className="agent-process-state" key={event.id}><ItemContent className="min-w-0"><ItemTitle className="text-xs">{phase ? t(phase) : t(['客户端状态', 'Client status', 'Estado del cliente', 'クライアントの状態'])}</ItemTitle>{event.text && (!phase || event.text !== event.status) ? <ItemDescription className="line-clamp-none whitespace-pre-wrap break-words text-xs">{event.text}</ItemDescription> : null}</ItemContent></Item>;
        })}
      </ItemGroup>
      {process.ungrouped.length || process.legacyEvents.length ? <div className="grid min-w-0 gap-2"><p className="m-0 text-xs text-muted-foreground">{t(['未归组记录：旧记录或过程已超出保留范围，未推断原始顺序。', 'Ungrouped records: old records or events outside retention. Their original order has not been inferred.', 'Registros sin agrupar: antiguos o fuera del límite; no se ha inferido el orden.', '未分類の記録：過去の記録または保持上限外です。元の順序は推定していません。'])}</p><ItemGroup className="agent-process-records" aria-label={t(['未归组客户端记录', 'Ungrouped client records', 'Registros del cliente sin agrupar', '未分類のクライアント記録'])}>{process.legacyEvents.filter(event => event.kind !== 'tool').map(event => event.kind === 'thinking' ? <ThoughtRecord key={event.id} event={event} language={language} client={client} /> : <Item role="listitem" size="xs" className="agent-process-state" key={event.id}><ItemContent><ItemDescription className="line-clamp-none whitespace-pre-wrap break-words text-xs">{event.text || event.status}</ItemDescription></ItemContent></Item>)}{process.ungrouped.map(tool => <AgentToolResult key={tool.id} tool={tool} session={session} language={language} onOpenActivity={onOpenActivity} />)}</ItemGroup></div> : null}
    </div> : null}</CollapsibleContent>
  </Collapsible>;
}
