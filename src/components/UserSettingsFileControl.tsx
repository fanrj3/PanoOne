import { FileJson, RefreshCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import { HelpTip } from "../views/SessionIndicators";
import type { Locale } from "../i18n";
import { openUserSettingsFile } from "../lib/userSettings";
import type { useUserSettingsFile } from "../hooks/useUserSettingsFile";

const fileCopy = {
  zh: {
    open: "打开 settings.json", reload: "重新读取", reloading: "正在读取…", reloaded: "已应用文件设置",
    help: "在文本编辑器中保存 settings.json，再点击「重新读取」。",
    invalid: "settings.json 无法解析。请修正文件后重新读取。", read: "无法读取 settings.json。请点击「重新读取」重试。",
    write: "无法保存到 settings.json。请确认文件不是只读且未被其他程序占用；下次修改设置时会再次保存。", changed: "settings.json 已在应用外修改。请重新读取。",
    missing: "找不到 settings.json。", apply: "无法应用文件中的设置。请修正文件后重新读取。", fileHelp: "settings.json 位置与用法",
  },
  en: {
    open: "Open settings.json", reload: "Reload", reloading: "Reading…", reloaded: "Settings applied",
    help: "Save settings.json in a text editor, then select Reload.",
    invalid: "Could not parse settings.json. Fix the file, then reload it.", read: "Could not read settings.json. Select Reload to try again.",
    write: "Could not save to settings.json. Check that the file is not read-only or open elsewhere; your next change saves again.", changed: "settings.json was edited outside the app. Reload it to apply the changes.",
    missing: "Could not find settings.json.", apply: "Could not apply the settings from the file. Fix the file, then select Reload.", fileHelp: "settings.json location and use",
  },
  es: {
    open: "Abrir settings.json", reload: "Recargar", reloading: "Leyendo…", reloaded: "Ajustes aplicados",
    help: "Guarda settings.json en un editor de texto y selecciona Recargar.",
    invalid: "No se pudo interpretar settings.json. Corrige el archivo y vuelve a cargarlo.", read: "No se pudo leer settings.json. Selecciona Recargar para volver a intentarlo.",
    write: "No se pudo guardar settings.json. Comprueba que no sea de solo lectura ni esté abierto en otro programa; el próximo cambio se volverá a guardar.", changed: "settings.json se editó fuera de la aplicación. Vuelve a cargarlo.",
    missing: "No se encontró settings.json.", apply: "No se pudieron aplicar los ajustes del archivo. Corrige el archivo y selecciona Recargar.", fileHelp: "Ubicación y uso de settings.json",
  },
  ja: {
    open: "settings.json を開く", reload: "再読み込み", reloading: "読み込み中…", reloaded: "設定を適用しました",
    help: "テキストエディターで settings.json を保存し、再読み込みしてください。",
    invalid: "settings.json を解析できません。修正して再読み込みしてください。", read: "settings.json を読み込めませんでした。「再読み込み」でもう一度お試しください。",
    write: "settings.json を保存できませんでした。読み取り専用でないか、他のアプリで開いていないか確認してください。次の変更時に再度保存します。", changed: "settings.json がアプリの外で変更されました。再読み込みしてください。",
    missing: "settings.json が見つかりません。", apply: "ファイルの設定を適用できませんでした。ファイルを修正して再読み込みしてください。", fileHelp: "settings.json の場所と使い方",
  },
};

export function UserSettingsFileControl({ language, settings, onError }: {
  language: Locale;
  settings: NonNullable<ReturnType<typeof useUserSettingsFile>>;
  onError: (error: unknown) => void;
}) {
  const copy = fileCopy[language];
  return <div className="preferences-settings-file">
    <Button type="button" size="sm" variant="outline" disabled={!settings.fileReady}
      onClick={() => void openUserSettingsFile().catch(onError)}>
      <FileJson size={15} aria-hidden="true" />{copy.open}
    </Button>
    <Button type="button" size="sm" variant="outline" disabled={settings.reloading}
      onClick={() => void settings.reload()}>
      <RefreshCcw size={15} aria-hidden="true" />{settings.reloading ? copy.reloading : copy.reload}
    </Button>
    <HelpTip label={settings.path ? `${settings.path} · ${copy.help}` : copy.help} name={copy.fileHelp} />
    <p role="status">{settings.reloaded && !settings.issue ? copy.reloaded : ""}</p>
    {settings.issue ? <FieldError className="preferences-settings-file-error">{copy[settings.issue]}</FieldError> : null}
  </div>;
}
