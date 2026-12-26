import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { checkMapillaryCredential, updateMapillaryCredential, useMapillaryCredential, useMapillaryCredentialStatus } from "../hooks/useMapillaryCredential";
import type { Locale } from "../i18n";
import { isTauri } from "../lib/invoke";
import type { CredentialCheckStatus } from "../lib/kernelApi";
import { isWebRuntime } from "../lib/webRuntime";
import "./MapillaryCredentialField.css";
import type { Text } from "../views/sessionWorkspaceText";

export function MapillaryCredentialField({ language = "en", text, checkCredential }: {
  language?: Locale;
  text?: Text;
  checkCredential?: () => Promise<CredentialCheckStatus>;
}) {
  const t: Text = text ?? ((zh, en, es, ja) => ({ zh, en, es: es ?? en, ja: ja ?? en })[language]);
  const input = useId();
  const statusId = useId();
  const [draft, setDraft] = useState("");
  useMapillaryCredential();
  const { status, busy, error, check } = useMapillaryCredentialStatus();
  const editable = isTauri() && !isWebRuntime();
  const label = t("Mapillary 访问令牌", "Mapillary access token", "Token de acceso de Mapillary", "Mapillary アクセストークン");
  let statusLabel = "";
  if (!editable) {
    statusLabel = t("服务器使用 MAPILLARY_ACCESS_TOKEN 环境变量。", "The server uses the MAPILLARY_ACCESS_TOKEN environment variable.", "El servidor usa la variable de entorno MAPILLARY_ACCESS_TOKEN.", "サーバーは環境変数 MAPILLARY_ACCESS_TOKEN を使用します。");
  } else if (status === "present") {
    statusLabel = t("已保存在系统凭据管理器", "Saved in the system credential manager", "Guardado en el gestor de credenciales del sistema", "システムの資格情報管理に保存済み");
  } else if (status === "absent") {
    statusLabel = t("尚未保存令牌", "No token saved", "No hay un token guardado", "トークンは未保存です");
  }
  if (editable && checkCredential && check) {
    statusLabel = {
      checking: t("正在检查已保存令牌…", "Checking the saved token…", "Comprobando el token guardado…", "保存済みトークンを確認中…"),
      valid: t("Mapillary 已接受此令牌", "Mapillary accepted this token", "Mapillary aceptó el token", "Mapillary がトークンを受け付けました"),
      invalid: t("Mapillary 拒绝了此令牌。请保存新令牌。", "Mapillary rejected this token. Save a new token.", "Mapillary rechazó el token. Guarda uno nuevo.", "Mapillary がトークンを拒否しました。新しいトークンを保存してください。"),
      absent: t("本机主控未找到令牌", "The local controller found no token", "El controlador local no encontró un token", "ローカルのコントローラーにトークンがありません"),
      unknown: t("无法确认令牌是否有效。请重试。", "Could not verify the token. Try again.", "No se pudo verificar el token. Inténtalo de nuevo.", "トークンを確認できませんでした。再試行してください。"),
    }[check];
  }
  async function save(value: string) {
    if (await updateMapillaryCredential(value)) setDraft("");
  }
  return <Field data-mapillary-credential={editable ? (status === "present" ? "saved" : "empty") : "server"}>
    {editable ? <FieldLabel htmlFor={input}>{label}</FieldLabel> : null}
    {editable && <>
      <Input id={input} type="password" autoComplete="off" spellCheck={false} value={draft} disabled={busy}
        aria-describedby={statusId} onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !draft.trim() || busy) return;
          event.preventDefault();
          void save(draft);
        }} />
      <div className="credential-actions flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={busy || !draft.trim()} onClick={() => void save(draft)}>
          {t("保存令牌", "Save token", "Guardar token", "トークンを保存")}
        </Button>
        {status === "present" && checkCredential && <Button type="button" size="sm" variant="outline" disabled={busy || Boolean(draft.trim())}
          onClick={() => void checkMapillaryCredential(checkCredential)}>
          {t("检查已保存令牌", "Check saved token", "Comprobar token guardado", "保存済みトークンを確認")}
        </Button>}
        {status === "present" && <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button type="button" size="sm" variant="destructive" disabled={busy}>
              {t("清除已保存令牌", "Clear saved token", "Borrar token guardado", "保存済みトークンを削除")}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle className="[text-wrap:balance] [word-break:auto-phrase]">{t("清除已保存的 Mapillary 令牌？", "Clear the saved Mapillary token?", "¿Borrar el token de Mapillary guardado?", "保存済みの Mapillary トークンを削除しますか？")}</AlertDialogTitle>
              <AlertDialogDescription>{t("清除后，需要重新粘贴令牌才能从 Mapillary 下载。", "To download from Mapillary again, you will need to paste the token again.", "Para volver a descargar de Mapillary tendrás que pegar el token de nuevo.", "Mapillary から再びダウンロードするには、トークンをもう一度貼り付ける必要があります。")}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t("取消", "Cancel", "Cancelar", "キャンセル")}</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={() => void save("")}>{t("清除令牌", "Clear token", "Borrar token", "トークンを削除")}</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>}
      </div>
    </>}
    <FieldDescription id={statusId} role="status">{statusLabel}</FieldDescription>
    {error && <FieldError>
      <span className="block">{t("无法访问系统凭据管理器。请重试。", "Could not reach the system credential manager. Try again.", "No se pudo acceder al gestor de credenciales del sistema. Inténtalo de nuevo.", "システムの資格情報管理にアクセスできませんでした。再試行してください。")}</span>
      <span className="block text-muted-foreground [overflow-wrap:anywhere]">{error}</span>
    </FieldError>}
  </Field>;
}
