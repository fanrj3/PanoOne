import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, ShieldCheck } from 'lucide-react';
import type { Locale } from '@/i18n';
import type { AgentPermission } from '@/lib/agentChat';
import { summarizeAgentPermission } from '@/lib/agentPermissions';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { BusyIcon } from '../feedback/LoadingStates';
import './agent-permissions.css';

const copy = (language: Locale) => (zh: string, en: string, es: string, ja: string) => ({ zh, en, es, ja }[language]);
type Respond = (requestId: string, approved: boolean, answers?: Record<string, unknown>) => Promise<void>;
type Entry = { permission: AgentPermission; exiting: boolean };

/** Keep resolved requests briefly in flow; sending approval never waits for motion. */
export function AgentPermissionNotices({ permissions, language, onRespond, children }: {
  permissions: AgentPermission[]; language: Locale; onRespond: Respond; children?: ReactNode;
}) {
  const [entries, setEntries] = useState<Entry[]>(() => permissions.map(permission => ({ permission, exiting: false })));
  const notices = useRef<HTMLDivElement>(null);
  const current = useRef(permissions); current.current = permissions;
  const removeTimer = useRef<ReturnType<typeof setTimeout>>();
  useLayoutEffect(() => {
    // Move keyboard focus before an approved/cancelled card becomes inert.
    // A user who already moved elsewhere keeps that focus unchanged.
    const host = notices.current;
    const focusedCard = document.activeElement?.closest<HTMLElement>('[data-agent-permission]');
    if (host && focusedCard && host.contains(focusedCard) && !permissions.some(permission => permission.requestId === focusedCard.dataset.agentPermission)) {
      const activeIds = new Set(permissions.map(permission => permission.requestId));
      const nextCard = [...host.querySelectorAll<HTMLElement>('[data-agent-permission]')].find(card => activeIds.has(card.dataset.agentPermission || ''));
      const chat = host.closest('.agent-chat');
      const targets = [nextCard?.querySelector<HTMLElement>('[data-agent-permission-allow]:not(:disabled)'), chat?.querySelector<HTMLElement>('#agent-draft:not(:disabled)'), ...Array.from(chat?.querySelectorAll<HTMLElement>('[data-agent-toolbar] button:not(:disabled), .agent-thread [tabindex="0"]') || [])];
      targets.find(target => target && target.getClientRects().length > 0 && !target.closest('[inert]'))?.focus({ preventScroll: true });
    }
    setEntries(previous => {
      // Permissions are immutable host records. Streaming messages may clone the
      // session hundreds of times; reuse unchanged entries instead of repainting.
      const next = permissions.map(permission => previous.find(entry => !entry.exiting && entry.permission.requestId === permission.requestId && entry.permission.createdAt === permission.createdAt) ?? { permission, exiting: false });
      for (const entry of previous) if (!permissions.some(permission => permission.requestId === entry.permission.requestId)) next.push(entry.exiting ? entry : { ...entry, exiting: true });
      return next.length === previous.length && next.every((entry, index) => entry === previous[index]) ? previous : next;
    });
  }, [permissions]);
  const departing = entries.filter(entry => entry.exiting).map(entry => entry.permission.requestId).join('\n');
  useEffect(() => {
    clearTimeout(removeTimer.current);
    if (departing) removeTimer.current = setTimeout(() => setEntries(previous => previous.filter(entry => !entry.exiting || current.current.some(permission => permission.requestId === entry.permission.requestId))), matchMedia('(prefers-reduced-motion: reduce)').matches ? 90 : 210);
    return () => clearTimeout(removeTimer.current);
  }, [departing]);
  if (!entries.length && !children) return null;
  return <div ref={notices} className="agent-chat-notices" data-agent-notices>
    {entries.map(({ permission, exiting }) => <div key={permission.requestId} className="agent-permission-presence" data-exiting={exiting || undefined} aria-hidden={exiting || undefined} {...(exiting ? { inert: '' } : {})}>
      <div className="agent-permission-clip"><PermissionRequest permission={permission} language={language} disabled={exiting} onRespond={(approved, answers) => onRespond(permission.requestId, approved, answers)} /></div>
    </div>)}
    {children}
  </div>;
}

function PermissionRequest({ permission, language, onRespond, disabled }: { permission: AgentPermission; language: Locale; disabled: boolean; onRespond(approved: boolean, answers?: Record<string, unknown>): Promise<void> }) {
  const t = copy(language); const [answers, setAnswers] = useState<Record<string, string>>({}); const [pending, setPending] = useState(false); const [error, setError] = useState(''); const responding = useRef(false);
  const summary = summarizeAgentPermission(permission);
  const details = permission.details && typeof permission.details === 'object' ? permission.details as Record<string, unknown> : {};
  const toolInput = details.input && typeof details.input === 'object' ? details.input as Record<string, unknown> : {};
  const rawQuestions = permission.questions || (Array.isArray(details.questions) ? details.questions : Array.isArray(toolInput.questions) ? toolInput.questions : []) as NonNullable<AgentPermission['questions']>;
  const questions = rawQuestions.map((question, index) => ({ ...question, id: question.id || question.question || String(index) }));
  const schema = details.requestedSchema && typeof details.requestedSchema === 'object' ? details.requestedSchema as { properties?: Record<string, { title?: string; type?: string; enum?: string[]; format?: string }>; required?: string[] } : {};
  const fields = questions.length ? questions.map(question => ({ id: question.id, label: question.question || question.header || question.id, options: question.options?.map(option => option.label), secret: question.isSecret, required: true, type: 'string' }))
    : Object.entries(schema.properties || {}).map(([id, value]) => ({ id, label: value.title || id, options: value.enum || (value.type === 'boolean' ? ['true', 'false'] : undefined), secret: value.format === 'password', required: schema.required?.includes(id), type: value.type }));
  const canAllow = fields.every(field => (!field.required && !answers[field.id]) || (!!answers[field.id]?.trim() && (!['number', 'integer'].includes(field.type || '') || Number.isFinite(Number(answers[field.id])))));
  async function respond(approved: boolean) {
    if (responding.current || disabled) return;
    responding.current = true; setPending(true); setError('');
    try { await onRespond(approved, questions.length ? Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, permission.kind === 'tool' ? answer : [answer]])) : Object.fromEntries(fields.filter(field => answers[field.id] !== undefined).map(field => [field.id, field.type === 'boolean' ? answers[field.id] === 'true' : field.type === 'number' || field.type === 'integer' ? Number(answers[field.id]) : answers[field.id]]))); }
    catch (reason) { setError(String(reason instanceof Error ? reason.message : reason)); }
    finally { responding.current = false; setPending(false); }
  }
  const labels: Record<string, string> = { name: t('名称', 'Name', 'Nombre', '名前'), parentDir: t('父目录', 'Parent folder', 'Carpeta superior', '親フォルダー'), projectPath: t('项目', 'Project', 'Proyecto', 'プロジェクト'), output: t('输出', 'Output', 'Salida', '出力'), input: t('输入', 'Input', 'Entrada', '入力'), outputDir: t('输出目录', 'Output folder', 'Carpeta de salida', '出力先'), inputFile: t('输入文件', 'Input file', 'Archivo de entrada', '入力ファイル') };
  return <Alert className="agent-permission-request" data-agent-permission={permission.requestId}>
    <ShieldCheck /><AlertTitle>{questions.length || fields.length ? t('Agent 需要你的回答', 'Agent needs your answer', 'El agente necesita tu respuesta', 'エージェントが回答を求めています') : t('允许这次操作？', 'Allow this action?', '¿Permitir esta acción?', 'この操作を許可しますか？')}</AlertTitle><AlertDescription>
      {summary.reason ? <div className="agent-permission-reason"><p className="text-xs font-medium">{t('Agent 提供的理由', 'Reason from the agent', 'Motivo del agente', 'エージェントの理由')}</p><p>{summary.reason}</p></div> : <p className="text-xs">{t('客户端未提供执行理由，请核对操作内容。', 'The client did not provide a reason. Review the action below.', 'El cliente no proporcionó un motivo. Revisa la acción.', 'クライアントから理由が届いていません。操作内容を確認してください。')}</p>}
      {summary.toolName ? <p className="agent-permission-tool"><span>{t('操作', 'Action', 'Acción', '操作')}</span><code>{summary.toolName}</code></p> : permission.title && permission.title !== summary.reason ? <p>{permission.title}</p> : null}
      {summary.description ? <p className="agent-permission-description"><span>{t('工具说明：', 'Tool description: ', 'Descripción: ', 'ツールの説明：')}</span>{summary.description}</p> : null}
      {summary.command ? <code className="agent-permission-command" tabIndex={0} role="region" data-scroll-region aria-label={t('待批准的命令', 'Command to approve', 'Comando por aprobar', '承認するコマンド')}>{summary.command}</code> : null}
      {summary.parameters.length ? <dl className="agent-permission-parameters">{summary.parameters.filter(parameter => parameter.key !== 'command').map(parameter => <div key={parameter.key}><dt>{labels[parameter.key] || parameter.key}</dt><dd>{parameter.value}</dd></div>)}</dl> : null}
      {fields.map(field => <Field key={field.id} className="mt-2"><FieldLabel htmlFor={`permission-${permission.requestId}-${field.id}`}>{field.label}</FieldLabel>{field.options ? <Select disabled={pending || disabled} value={answers[field.id]} onValueChange={value => setAnswers(previous => ({ ...previous, [field.id]: value }))}><SelectTrigger id={`permission-${permission.requestId}-${field.id}`}><SelectValue placeholder={t('请选择', 'Choose an answer', 'Elige una respuesta', '回答を選択')} /></SelectTrigger><SelectContent>{field.options.map(option => <SelectItem key={option} value={option}>{option}</SelectItem>)}</SelectContent></Select> : <Input disabled={pending || disabled} id={`permission-${permission.requestId}-${field.id}`} type={field.secret ? 'password' : field.type === 'number' || field.type === 'integer' ? 'number' : 'text'} value={answers[field.id] || ''} onChange={event => setAnswers(previous => ({ ...previous, [field.id]: event.target.value }))} required={field.required} />}</Field>)}
      {error ? <p role="alert" className="text-sm text-destructive">{t('未能提交，请重试。', 'Could not submit. Try again.', 'No se pudo enviar. Reintenta.', '送信できませんでした。再試行してください。')}<span className="agent-permission-error">{error}</span></p> : null}
      <div className="flex flex-wrap gap-2"><Button size="sm" data-agent-permission-allow disabled={pending || disabled || !canAllow} onClick={() => void respond(true)}><BusyIcon busy={pending}><Check /></BusyIcon>{questions.length || fields.length ? t('提交回答', 'Submit answers', 'Enviar respuestas', '回答を送信') : t('仅允许这次', 'Allow once', 'Permitir una vez', '今回のみ許可')}</Button><Button size="sm" variant="outline" disabled={pending || disabled} onClick={() => void respond(false)}>{t('拒绝', 'Deny', 'Denegar', '拒否')}</Button></div>
      <Collapsible className="min-w-0"><CollapsibleTrigger asChild><Button variant="ghost" size="sm" className="px-0"><ChevronDown />{t('请求详情', 'Request details', 'Detalles de la solicitud', '要求の詳細')}</Button></CollapsibleTrigger><CollapsibleContent><pre className="agent-permission-json" tabIndex={0} role="region" data-scroll-region aria-label={t('请求详情', 'Request details', 'Detalles de la solicitud', '要求の詳細')}>{typeof permission.details === 'string' ? permission.details : JSON.stringify(permission.details, null, 2)}</pre></CollapsibleContent></Collapsible>
    </AlertDescription>
  </Alert>;
}
