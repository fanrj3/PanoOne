import { useEffect, useId, useState, type Dispatch, type SetStateAction } from "react";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { kernelApi, localizedText, type SourceSettingsSchema } from "../lib/kernelApi";
import { sourceNamespace, sourcePluginText, type SourcePluginStatus } from "../lib/sourcePlugins";
import { sourceDefaults, sourceFormSchema, sourceFormState, sourceSizeOptions } from "../lib/sourceSettings";
import type { JobConfig } from "../lib/appStorage";

const labels = {
  zh: { yes: "是", no: "否", unset: "未设置", discovery: "采集参数", acquire: "下载参数", invalid: "请输入有效的 JSON 对象。", fields: "请检查参数" },
  en: { yes: "Yes", no: "No", unset: "Unset", discovery: "Collection settings", acquire: "Download settings", invalid: "Enter a valid JSON object.", fields: "Check settings" },
  es: { yes: "Sí", no: "No", unset: "Sin definir", discovery: "Ajustes de recopilación", acquire: "Ajustes de descarga", invalid: "Introduce un objeto JSON válido.", fields: "Revisa los ajustes" },
  ja: { yes: "はい", no: "いいえ", unset: "未設定", discovery: "取得設定", acquire: "ダウンロード設定", invalid: "有効な JSON オブジェクトを入力してください。", fields: "設定を確認してください" },
};

type Detail = Awaited<ReturnType<typeof kernelApi.sourceDetail>>;

export function useSourceDetail(port: number | undefined, namespace?: string, version?: string) {
  const key = JSON.stringify([port, namespace, version]);
  const [result, setResult] = useState<{ key: string; detail?: Detail; error?: string }>();
  useEffect(() => {
    if (!port || !namespace) return;
    let active = true;
    void kernelApi.sourceDetail(port, namespace).then(detail => {
      if (active) setResult({ key, detail });
    }, (cause: Error) => { if (active) setResult({ key, error: cause.message }); });
    return () => { active = false; };
  }, [key, namespace, port]);
  return result?.key === key ? result : undefined;
}

export function SourceSettingFields({ schema, json, mode, language, onChange, readOnly = false }: {
  schema: SourceSettingsSchema;
  json: string;
  mode: "discovery" | "acquire";
  language: string;
  onChange: (json: string) => void;
  readOnly?: boolean;
}) {
  const prefix = useId();
  const locale = language === "zh" ? "zh-CN" : language;
  const copy = labels[language.split("-")[0] as keyof typeof labels];
  const { values, invalid, valid } = sourceFormState(schema, json);
  const properties = Object.entries(schema.properties ?? {});
  const complex: string[] = [];
  const fields = properties.map(([key, field], index) => {
    if (field === false) return null;
    const spec = field === true ? {} : field;
    const choices = spec.enum ?? (spec.type === "boolean" ? [true, false] : undefined);
    const numeric = spec.type === "integer" || spec.type === "number";
    if (!choices && !numeric && spec.type !== "string") {
      complex.push(spec.type ? `${key} (${spec.type})` : key);
      return null;
    }
    if (!values || readOnly) return null;
    const value = Object.prototype.hasOwnProperty.call(values, key) ? values[key] : undefined;
    const update = (next: unknown) => onChange(JSON.stringify({ ...values, [key]: next }, null, 2));
    const id = `${prefix}-${index}`;
    const required = schema.required?.includes(key);
    const description = localizedText(spec.description, locale);
    return <Field key={key} data-invalid={invalid.has(key)}>
      <FieldLabel htmlFor={id}>{localizedText(spec.title, locale) || key}{required && " *"}</FieldLabel>
      {choices ? <Select value={JSON.stringify(value) ?? "unset"} onValueChange={item => update(item === "unset" ? undefined : JSON.parse(item))}>
        <SelectTrigger id={id} aria-invalid={invalid.has(key)}><SelectValue /></SelectTrigger>
        <SelectContent>
          {!required && <SelectItem value="unset">{copy.unset}</SelectItem>}
          {choices.map(choice => <SelectItem key={JSON.stringify(choice)} value={JSON.stringify(choice)}>
            {typeof choice === "boolean" ? choice ? copy.yes : copy.no : typeof choice === "string" ? choice : JSON.stringify(choice)}
          </SelectItem>)}
        </SelectContent>
      </Select> : <Input id={id} type={numeric ? "number" : "text"} min={spec.minimum} max={spec.maximum}
        step={spec.type === "integer" ? 1 : "any"} value={String(value ?? "")} required={required}
        placeholder={spec.default === undefined ? "" : String(spec.default)} aria-invalid={invalid.has(key)}
        onChange={event => update(numeric ? event.target.value ? event.target.valueAsNumber : undefined : event.target.value)} />}
      {description && <FieldDescription>{description}</FieldDescription>}
    </Field>;
  });
  return <>
    {fields}
    <details open={readOnly || !properties.length || Boolean(complex.length)}>
      <summary>{copy[mode]} (JSON)</summary>
      {complex.length > 0 && <FieldDescription>{complex.join(" · ")}</FieldDescription>}
      <Textarea id={mode === "discovery" ? "source-discovery-settings" : prefix + "-json"} rows={5}
        aria-label={copy[mode]} aria-invalid={!valid} readOnly={readOnly} value={json} onChange={event => onChange(event.target.value)} />
    </details>
    {!valid && <FieldError role="alert">{values ? `${copy.fields} · ${[...invalid].join(", ")}` : copy.invalid}</FieldError>}
  </>;
}

export function useAcquisitionFields(plugins: SourcePluginStatus, config: JobConfig,
  onChange: Dispatch<SetStateAction<JobConfig>>, language: string) {
  const { provider } = config;
  const catalog = plugins && plugins !== "error" ? plugins : undefined;
  const source = catalog?.sources.find(entry => entry.namespace === sourceNamespace(provider));
  const result = useSourceDetail(catalog?.port, source?.namespace, source?.version);
  const [draft, setDraft] = useState<{ key: string; json: string; saved: string }>();
  if (!source) return { ready: plugins === null, fields: null };
  if (!result) return { ready: false, fields: <p role="status">{sourcePluginText[language as keyof typeof sourcePluginText].loading}</p> };
  if (!result.detail) return { ready: false, fields: <p role="alert">{result.error}</p> };
  const options = sourceSizeOptions(result.detail.acquireSettingsSchema, provider);
  const schema = sourceFormSchema(result.detail.acquireSettingsSchema, provider, "acquire");
  if (!schema) return { ready: true, fields: null, options };
  const key = result.key;
  const values = { ...sourceDefaults(schema), ...config.pluginAcquireSettings?.[provider] };
  const saved = JSON.stringify(values, null, 2);
  const json = draft?.key === key && draft.saved === saved ? draft.json : saved;
  const fields = <SourceSettingFields key={key} mode="acquire" schema={schema} json={json} language={language} onChange={text => {
    const next = sourceFormState(schema, text);
    if (!next.valid || !next.values) {
      setDraft({ key, json: text, saved });
      return;
    }
    const settings = next.values;
    setDraft({ key, json: text, saved: JSON.stringify({ ...sourceDefaults(schema), ...settings }, null, 2) });
    onChange(current => ({ ...current, pluginAcquireSettings: { ...current.pluginAcquireSettings, [provider]: settings } }));
  }} />;
  return { ready: sourceFormState(schema, json).valid, fields, options };
}
