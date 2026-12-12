import { useEffect, useRef, useState } from 'react';
import { BrainCircuit, Cpu, RefreshCw } from 'lucide-react';
import type { Locale } from '@/i18n';
import { agentRequest } from '@/lib/agentChat';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ModelPicker, type PickerModel } from '@/components/ui/model-picker';
import { BusyIcon } from '../feedback/LoadingStates';

export type AgentModelCatalog = {
  agentId: string; models: {id: string; name?: string; description?: string; provider?: string; default?: boolean; reasoningStatus?: 'supported'|'unsupported'|'unknown'; reasoning?: {efforts: {id: string; name?: string; description?: string}[]; defaultEffort?: string; source?:'client_parameter'}}[];
  canSelect: boolean; source: 'client' | 'configured' | 'unavailable'; defaultModel?: string; error?: string; checkedAt: number;
};
const catalogs = new Map<string, AgentModelCatalog>();
const DEFAULT = '__panoone_client_default__';

export function AgentModelSelect({agentId, sessionId, cwd, model, reasoningEffort = null, disabled, language, onChange, onReasoningChange, onPendingChange}: {
  agentId: string; sessionId?: string; cwd: string; model: string | null; disabled?: boolean; language: Locale;
  onChange(model: string | null): Promise<void>; onPendingChange(pending: boolean): void;
  reasoningEffort?: string | null; onReasoningChange?(reasoningEffort: string | null): Promise<void>;
}) {
  const t = (zh: string, en: string, es: string, ja: string) => ({zh,en,es,ja}[language]);
  // Host catalogs are scoped to the client and working directory. Reuse their
  // labels when a draft becomes a session instead of flashing internal IDs.
  const key = JSON.stringify([agentId,cwd,model]);
  const currentKey = useRef(key); currentKey.current = key;
  const [catalog, setCatalog] = useState<AgentModelCatalog | undefined>(() => catalogs.get(key));
  const [loading, setLoading] = useState(false); const [saving,setSaving] = useState(false); const [error,setError] = useState('');
  const [reasoningRequested, setReasoningRequested] = useState(false);
  const inFlight = useRef('');
  useEffect(() => {setCatalog(catalogs.get(key)); setError(''); setLoading(false); setReasoningRequested(false);}, [key]);
  async function load(force = false) {
    const cached = catalogs.get(key);
    if (!agentId || inFlight.current === key || (!force && cached && Date.now() - cached.checkedAt < 300000)) return;
    const requestedKey = key; inFlight.current = key; setLoading(true); setError('');
    try {
      const result = await agentRequest<AgentModelCatalog>({action:'models',agentId,sessionId,cwd,model,refresh:force});
      if (result.source !== 'unavailable' && !result.error) catalogs.set(requestedKey,result);
      if (currentKey.current === requestedKey) {setCatalog(result); if(result.error) setError(result.error);}
    } catch {if(currentKey.current === requestedKey) setError('model_catalog_unavailable');}
    finally {if(inFlight.current === requestedKey) inFlight.current=''; if(currentKey.current === requestedKey) setLoading(false);}
  }
  async function select(value: string) {
    if (saving || disabled) return;
    setSaving(true); onPendingChange(true); setError('');
    try {await onChange(value === DEFAULT ? null : value);}
    catch {setError('model_change_failed');}
    finally {setSaving(false); onPendingChange(false);}
  }
  const options = catalog?.models || [];
  const missing = !!model && !options.some(option => option.id === model);
  const defaultLabel = t('客户端默认', 'Client default', 'Predeterminado del cliente', 'クライアントの既定');
  const selectedOption = options.find(option => option.id === (model || catalog?.defaultModel));
  const reasoning = selectedOption?.reasoning;
  const selectedEffort = reasoning?.efforts.find(effort => effort.id === reasoningEffort);
  const missingEffort = !!reasoningEffort && !selectedEffort;
  const effortLabel = (effort: {id: string; name?: string}) => effort.name || ({none:t('关闭','None','Ninguno','なし'),off:t('关闭','Off','Desactivado','オフ'),minimal:t('极低','Minimal','Mínimo','最小'),low:t('低','Low','Bajo','低'),medium:t('中','Medium','Medio','中'),high:t('高','High','Alto','高'),xhigh:t('极高','Extra high','Muy alto','最高'),max:t('最大','Maximum','Máximo','最大'),ultra:t('超高','Ultra','Ultra','超高')}[effort.id] || effort.id);
  async function selectReasoning(value: string) {
    if (saving || disabled || !onReasoningChange) return;
    setSaving(true); onPendingChange(true); setError('');
    try {await onReasoningChange(value === DEFAULT ? null : value);}
    catch {setError('reasoning_change_failed');}
    finally {setSaving(false); onPendingChange(false);}
  }
  const currentValue = model || DEFAULT;
  const icon = (id: string) => id === currentValue ? <BusyIcon busy={loading || saving} className="size-3.5"><Cpu className="size-3.5 shrink-0"/></BusyIcon> : <Cpu className="size-3.5 shrink-0"/>;
  function modelLabel(id: string) {
    const option = options.find(option=>option.id===id); if(option?.name) return option.name;
    // DSH uses a structured provider/model route as its protocol identifier.
    if(agentId === 'dsh') { try {const route: unknown=JSON.parse(id); if(Array.isArray(route) && route.length===2 && route.every(part=>typeof part==='string')) return `${route[1]} · ${route[0]}`;} catch {} }
    return id;
  }
  const pickerModels: PickerModel[] = [
    {id: DEFAULT, name: `${defaultLabel}${catalog?.defaultModel ? ` · ${modelLabel(catalog.defaultModel)}` : ''}`, icon: icon(DEFAULT)},
    ...(missing ? [{id: model!, name: modelLabel(model!), disabled: true, icon: icon(model!)}] : []),
    ...options.map(option => ({id: option.id, name: option.name || modelLabel(option.id), provider: option.provider, description: option.description, disabled: !catalog?.canSelect, icon: icon(option.id)})),
  ];
  return <div className="agent-model-control" data-agent-model-control>
    <div className="flex min-w-0 items-center gap-1">
      <ModelPicker
        className="min-w-0 max-w-full"
        models={pickerModels}
        value={model || DEFAULT}
        disabled={disabled || saving || !agentId}
        triggerTitle={model || defaultLabel}
        onOpenChange={open => {if(open) void load();}}
        onChange={value => void select(value)}
        status={loading ? t('读取客户端模型…','Reading client models…','Leyendo modelos…','モデルを読込み中…') : !options.length ? t('客户端暂未提供模型列表','No model list from this client','El cliente no ofrece una lista','モデル一覧は未提供です') : catalog && !catalog.canSelect ? t('此客户端不支持在这里切换模型，将使用客户端默认。','This client does not allow switching models here; its default is used.','Este cliente no permite cambiar de modelo aquí; se usa el predeterminado.','このクライアントでは、ここでモデルを切り替えられません。クライアントの既定のモデルを使用します。') : undefined}
        labels={{
          trigger: t('选择模型','Choose model','Elegir modelo','モデルを選択'),
          search: t('搜索模型','Search models','Buscar modelos','モデルを検索'),
          models: t('模型','Models','Modelos','モデル'),
          noMatch: t('没有匹配的模型','No models match','Ningún modelo coincide','一致するモデルはありません'),
        }}
        data-agent-model-options
      />
      {(reasoning?.efforts.length || reasoningEffort) && onReasoningChange ? <Select value={reasoningEffort || DEFAULT} disabled={disabled || saving} onOpenChange={open => {if(open) void load();}} onValueChange={value => void selectReasoning(value)}>
        <SelectTrigger size="sm" className="border-transparent bg-transparent text-xs shadow-none" aria-label={t('选择推理等级','Choose reasoning effort','Elegir esfuerzo de razonamiento','推論レベルを選択')}><BrainCircuit className="size-3.5"/><SelectValue/></SelectTrigger>
        <SelectContent position="popper" side="top" align="start" data-agent-reasoning-options><SelectItem value={DEFAULT}>{t('推理：客户端默认','Reasoning: client default','Razonamiento: predeterminado','推論：クライアント既定')}</SelectItem>{missingEffort ? <SelectItem value={reasoningEffort!} disabled>{effortLabel({id: reasoningEffort!})} · {t('待确认','Unverified','Sin confirmar','未確認')}</SelectItem> : null}{reasoning?.efforts.map(effort => <SelectItem key={effort.id} value={effort.id} title={effort.description}>{effortLabel(effort)}</SelectItem>)}</SelectContent>
      </Select> : null}
      {!reasoning?.efforts.length && !reasoningEffort && onReasoningChange && (!reasoningRequested || loading || !!error || selectedOption?.reasoningStatus !== 'unsupported') ? <Button type="button" variant="ghost" size="sm" className="h-8 gap-1.5 px-2 text-xs" disabled={disabled || saving || loading} aria-label={t('读取推理等级','Read reasoning options','Leer opciones de razonamiento','推論レベルを読込み')} onClick={() => {setReasoningRequested(true); void load(reasoningRequested || !!error);}}><BusyIcon busy={loading} className="size-3.5"><BrainCircuit className="size-3.5"/></BusyIcon>{t('推理','Reasoning','Razonamiento','推論')}</Button> : null}
      {error || catalog?.source === 'unavailable' ? <Button type="button" size="icon-sm" variant="ghost" disabled={disabled || loading || saving} onClick={()=>void load(true)} aria-label={t('重试读取模型','Retry model discovery','Reintentar modelos','モデルを再読込み')}><RefreshCw className="size-3.5"/></Button> : null}
    </div>
    <p role="status" className="text-xs text-muted-foreground empty:sr-only">{error ? (error === 'reasoning_change_failed' ? t('推理等级未更换，请重试。','Reasoning unchanged. Please retry.','El razonamiento no cambió. Reintenta.','推論レベルを変更できませんでした。再試行してください。') : error === 'model_change_failed' ? t('模型未更换，请重试。','Model unchanged. Please retry.','El modelo no cambió. Reintenta.','モデルを変更できませんでした。再試行してください。') : t('未能读取模型；仍可使用客户端默认设置。','Could not read models; the client default remains available.','No se pudieron leer modelos; sigue disponible el predeterminado.','一覧を取得できません。既定設定は引き続き使えます。')) : null}</p>
    <p role="status" className="text-xs text-muted-foreground empty:sr-only">{reasoning?.source === 'client_parameter' ? t('客户端推理参数；当前模型尚未列入能力目录。','Client reasoning parameters; this model is not in its capability catalog.','Parámetros del cliente; el modelo no figura en su catálogo.','クライアントの推論パラメーターです。このモデルの能力一覧は未提供です。') : reasoningRequested && !loading && !error && catalog && !reasoning?.efforts.length ? (selectedOption?.reasoningStatus === 'unsupported' ? t('当前模型未提供可选推理等级，使用客户端默认。','This model exposes no reasoning options; using its client default.','Este modelo no ofrece opciones de razonamiento; se usa el predeterminado.','このモデルは推論レベルを提供していません。クライアントの既定を使用します。') : t('尚未读取到当前模型的推理能力，可重试读取或继续使用客户端默认。','Reasoning capabilities are not available yet; retry or keep the client default.','Aún no se pudieron leer las capacidades; reintenta o usa el predeterminado.','推論機能をまだ取得できていません。再読込みするか、既定設定を使用できます。')) : null}</p>
  </div>;
}
