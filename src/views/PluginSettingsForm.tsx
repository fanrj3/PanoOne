import { open } from "@tauri-apps/plugin-dialog";
import { startVisiblePolling } from "../lib/visiblePolling";
import { useEffect, useId, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { Locale } from "../i18n";
import { kernelApi, KernelApiError, localizedText, type PluginSettings, type PluginSettingSchema } from "../lib/kernelApi";
import { HelpTip } from "./SessionIndicators";

export const pluginSettingsText = {
  zh: { category: "插件", loading: "正在读取插件设置…", empty: "已启用的插件均未提供设置项。", failed: "无法读取插件设置。", retry: "重试", save: "保存设置", saving: "正在保存…", saved: "设置已保存", unset: "未设置", on: "开启", off: "关闭", clear: "清除", invalid: "请输入有效的 JSON 值", readOnly: "此插件的设置由 profiles/user.yml 管理。", changed: "设置已更改，请重新读取后再编辑。", reload: "重新读取设置", invalidConfig: "请检查插件设置。" },
  en: { category: "Plugins", loading: "Loading plugin settings…", empty: "No enabled plugins provide settings.", failed: "Plugin settings could not be loaded.", retry: "Retry", save: "Save settings", saving: "Saving…", saved: "Settings saved", unset: "Unset", on: "On", off: "Off", clear: "Clear", invalid: "Enter a valid JSON value", readOnly: "These settings are managed in profiles/user.yml.", changed: "Settings changed. Reload them before editing.", reload: "Reload settings", invalidConfig: "Check the plugin settings." },
  es: { category: "Plugins", loading: "Cargando ajustes de plugins…", empty: "Ningún plugin activo ofrece ajustes.", failed: "No se pudieron cargar los ajustes.", retry: "Reintentar", save: "Guardar ajustes", saving: "Guardando…", saved: "Ajustes guardados", unset: "Sin definir", on: "Activado", off: "Desactivado", clear: "Borrar", invalid: "Introduce un valor JSON válido", readOnly: "Estos ajustes se gestionan en profiles/user.yml.", changed: "Los ajustes han cambiado. Vuelve a cargarlos antes de editarlos.", reload: "Volver a cargar los ajustes", invalidConfig: "Revisa los ajustes del plugin." },
  ja: { category: "プラグイン", loading: "プラグイン設定を読み込み中…", empty: "設定を提供する有効なプラグインがありません。", failed: "設定を読み込めませんでした。", retry: "再試行", save: "設定を保存", saving: "保存中…", saved: "設定を保存しました", unset: "未設定", on: "オン", off: "オフ", clear: "クリア", invalid: "有効な JSON 値を入力してください", readOnly: "この設定は profiles/user.yml で管理されています。", changed: "設定が変更されました。編集前に再読み込みしてください。", reload: "設定を再読み込み", invalidConfig: "プラグイン設定を確認してください。" },
} satisfies Record<Locale, Record<string, string>>;

const remoteText = {
  zh: { enabled: "自动转存新下载", host: "SSH 主机别名", remoteRoot: "远端根目录", cacheRoot: "本地缓存目录", browse: "选择文件夹", pending: "待转存或清理", completed: "已转存", incomplete: "请填写主机别名、远端绝对路径，并选择本地缓存目录。", hint: "每个任务使用独立子目录。远端 SHA-256 校验通过后，自动删除对应缓存图片。" },
  en: { enabled: "Transfer new downloads", host: "SSH host alias", remoteRoot: "Remote directory", cacheRoot: "Local cache directory", browse: "Choose folder", pending: "Pending transfer or cleanup", completed: "Transferred", incomplete: "Enter the SSH host, an absolute remote path and a local cache folder.", hint: "Each task gets a subfolder. Cached images are removed after remote SHA-256 verification." },
  es: { enabled: "Transferir nuevas descargas", host: "Alias SSH", remoteRoot: "Carpeta remota", cacheRoot: "Caché local", browse: "Elegir carpeta", pending: "Por transferir o limpiar", completed: "Transferidas", incomplete: "Introduce el host SSH, la ruta remota absoluta y la carpeta local.", hint: "Cada tarea usa una subcarpeta. La caché se limpia tras verificar SHA-256 en el servidor." },
  ja: { enabled: "新規ダウンロードを転送", host: "SSH ホスト名", remoteRoot: "リモートフォルダー", cacheRoot: "ローカルキャッシュ", browse: "フォルダーを選択", pending: "転送・削除待ち", completed: "転送済み", incomplete: "SSH ホスト、リモートの絶対パス、キャッシュフォルダーを指定してください。", hint: "タスクごとにサブフォルダーを作成し、リモートの SHA-256 検証後にキャッシュを削除します。" },
};

type Draft = Record<string, string>;

function fieldOptions(schema: Exclude<PluginSettingSchema, boolean>, language: Locale) {
  const labels = pluginSettingsText[language];
  if (schema.enum?.length) return schema.enum.map((value) => ({
    value: JSON.stringify(value),
    label: typeof value === "string" && value ? value : JSON.stringify(value),
  }));
  if (schema.type === "boolean") return [{ value: "true", label: labels.on }, { value: "false", label: labels.off }];
  return null;
}

function toDraft(settings: PluginSettings): Draft {
  return Object.fromEntries(Object.entries(settings.config).map(([key, value]) => {
    const schema = settings.properties[key];
    const plainText = typeof schema === "object" && schema.type === "string" && !schema.enum?.length && typeof value === "string";
    return [key, plainText ? value : JSON.stringify(value)];
  }));
}

export function PluginSettingsForm({ port, pluginId, language }: { port: number; pluginId: string; language: Locale }) {
  const labels = pluginSettingsText[language];
  const remote = pluginId === "panoone.autoremote" ? remoteText[language] : null;
  const [transfers, setTransfers] = useState<Awaited<ReturnType<typeof kernelApi.autoRemoteTransfers>> | null>(null);
  useEffect(() => {
    if (!remote) return;
    let live = true;
    const stop = startVisiblePolling({ intervalMs: 5000, task: async () => {
      const data = await kernelApi.autoRemoteTransfers(port);
      if (live) setTransfers(data);
    }, onError: () => { if (live) setTransfers(null); } });
    return () => { live = false; stop(); };
  }, [remote, port]);
  const formId = useId();
  const [settings, setSettings] = useState<PluginSettings | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let current = true;
    void kernelApi.pluginSettings(port, pluginId).then((data) => {
      if (!current) return;
      setSettings(data);
      setDraft(toDraft(data));
    }, () => {
      if (current) setError(labels.failed);
    });
    return () => { current = false; };
  }, [labels.failed, pluginId, port, reload]);

  function change(key: string, value: string | undefined) {
    const next = value === undefined ? { ...draft } : { ...draft, [key]: value };
    if (value === undefined) delete next[key];
    setDraft(next);
    setSaved(false);
    setError(null);
    setFieldError(null);
  }

  function retry() {
    setSettings(null);
    setError(null);
    setReload((count) => count + 1);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!settings || settings.readOnly || saving) return;
    if (remote && draft.enabled === "true" && (!draft.host?.trim() || !draft.remoteRoot?.startsWith("/") || !draft.cacheRoot?.trim())) {
      setError(remote.incomplete);
      return;
    }
    const entries: [string, unknown][] = [];
    for (const [key, value] of Object.entries(draft)) {
      const schema = settings.properties[key];
      try {
        const plainText = typeof schema === "object" && schema.type === "string" && !schema.enum?.length;
        entries.push([key, plainText ? value : JSON.parse(value)]);
      } catch {
        setFieldError(key);
        setError(labels.invalid);
        return;
      }
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await kernelApi.savePluginSettings(port, pluginId, settings.revision, Object.fromEntries(entries));
      setSettings(updated);
      setDraft(toDraft(updated));
      setSaved(true);
    } catch (failure) {
      const api = failure instanceof KernelApiError ? failure : null;
      const message = api?.code === "settings_changed" ? labels.changed : api?.code === "settings_profile_managed" ? labels.readOnly
        : api?.code === "config_invalid" ? labels.invalidConfig : failure instanceof Error ? failure.message : String(failure);
      const details = api?.problems.map(({ detail }) => detail).filter(Boolean).join(" · ");
      setError(details ? `${message} ${details}` : message);
    } finally {
      setSaving(false);
    }
  }

  if (!settings) return error ? <div className="plugin-settings-actions"><FieldError>{error}</FieldError>
    <Button type="button" size="sm" variant="outline" onClick={retry}>{labels.retry}</Button>
  </div> : <p role="status">{labels.loading}</p>;

  const dirty = JSON.stringify(draft) !== JSON.stringify(toDraft(settings));
  return <form className="plugin-settings-form" onSubmit={(event) => void save(event)}>
    {Object.entries(settings.properties).map(([key, schemaValue], index) => {
      const schema = typeof schemaValue === "object" ? schemaValue : {};
      const label = (remote && remote[key as "enabled" | "host" | "remoteRoot" | "cacheRoot"]) || localizedText(schema.title, language) || key;
      const description = remote ? "" : localizedText(schema.description, language);
      const id = `${formId}-${index}`;
      const value = Object.prototype.hasOwnProperty.call(draft, key) ? draft[key] : undefined;
      const choices = fieldOptions(schema, language);
      const textInput = typeof schema.type === "string" && ["string", "integer", "number"].includes(schema.type);
      const disabled = saving || settings.readOnly;
      const common = { id, disabled, "aria-invalid": fieldError === key, "aria-describedby": fieldError === key ? `${formId}-error` : undefined };
      return <Field key={key} className="plugin-settings-field">
        <div className="plugin-settings-label">
          <FieldLabel htmlFor={id}>{label}</FieldLabel>
          {description && <HelpTip label={description} name={label} />}
        </div>
        <div className="plugin-settings-input">
          {choices ? <Select disabled={disabled} value={value === undefined ? "unset" : `value:${value}`}
            onValueChange={(next) => change(key, next === "unset" ? undefined : next.slice(6))}>
            <SelectTrigger {...common} className="w-full"><SelectValue placeholder={value ?? labels.unset} /></SelectTrigger>
            <SelectContent>
              <SelectItem value="unset">{labels.unset}</SelectItem>
              {choices.map((choice) => <SelectItem key={choice.value} value={`value:${choice.value}`}>{choice.label}</SelectItem>)}
            </SelectContent>
          </Select> : <>
            {textInput ? <Input {...common} value={value ?? ""} placeholder={schema.default === undefined ? labels.unset : String(schema.default)}
              inputMode={schema.type === "integer" ? "numeric" : schema.type === "number" ? "decimal" : undefined}
              onChange={(event) => change(key, event.target.value)} /> : <Textarea {...common} value={value ?? ""}
                placeholder={schema.default === undefined ? labels.unset : JSON.stringify(schema.default)}
                onChange={(event) => change(key, event.target.value)} />}
            {remote && key === "cacheRoot" && <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={async () => {
              try {
                const path = await open({ directory: true, multiple: false, title: remote.browse });
                if (typeof path === "string") change(key, path);
              } catch (reason) { setError(String(reason)); }
            }}>{remote.browse}</Button>}
            {!disabled && value !== undefined && <Button type="button" size="sm" variant="ghost"
              aria-label={`${labels.clear} ${label}`} onClick={() => change(key, undefined)}>{labels.clear}</Button>}
          </>}
        </div>
      </Field>;
    })}
    {remote && <div className="text-sm text-muted-foreground">
      <p>{remote.hint}</p>
      {transfers && <p role="status" className="tabular-nums">{remote.pending} {transfers.pending} · {remote.completed} {transfers.completed}</p>}
      {transfers?.error && <FieldError>{transfers.error}</FieldError>}
    </div>}
    {error && <FieldError id={`${formId}-error`}>{error}</FieldError>}
    {settings.readOnly ? <p role="status">{labels.readOnly}</p> : <div className="plugin-settings-actions">
      <Button type="submit" size="sm" disabled={saving || (!dirty && !settings.needsRepair)}>{saving ? labels.saving : labels.save}</Button>
      <span role="status">{saved ? labels.saved : ""}</span>
      {error === labels.changed && <Button type="button" size="sm" variant="outline" onClick={retry}>{labels.reload}</Button>}
    </div>}
  </form>;
}
