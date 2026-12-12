import { useEffect, useState, type ComponentType } from "react";
import { ChevronDown, CircleAlert, Copy, FileJson, X } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { localizeErrorDescriptionOnDemand } from "../controllers/toastController";
import { isTauri } from "../lib/invoke";
import { copyOrShowText } from "../lib/manualCopy";
import type { Locale } from "../i18n";
import type { Text } from "./sessionWorkspaceText";

type DiagnosticsDialog = ComponentType<{ open: boolean; onOpenChange: (open: boolean) => void }>;

/** `String(error)` prefixes "Error: "; the notice shows the message itself. */
export function sessionErrorMessage(raw: string) {
  return raw.replace(/^(?:[A-Za-z]*Error:\s*)+/, "").trim();
}

/**
 * A failed project action, shown in the page instead of a modal: a readable summary, the original
 * message under "Details", and the ways to recover. The page stays usable, so the action can be
 * tried again from where it was started.
 */
export function SessionErrorNotice({ error, language, text, onDismiss }: {
  error: string;
  language: Locale;
  text: Text;
  onDismiss: () => void;
}) {
  const message = sessionErrorMessage(error);
  const firstLine = message.split(/\r?\n/).find((line) => line.trim())?.trim() ?? message;
  const [summary, setSummary] = useState(firstLine);
  const [Diagnostics, setDiagnostics] = useState<DiagnosticsDialog | null>(null);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);

  useEffect(() => {
    let live = true;
    setSummary(firstLine);
    void localizeErrorDescriptionOnDemand(message, language).then((value) => {
      if (live && value && value !== message) setSummary(value);
    });
    // The action may have been started far down the page; bring the notice into view.
    document.getElementById("session-error-notice")?.scrollIntoView({ block: "nearest" });
    return () => { live = false; };
  }, [message, firstLine, language]);

  async function openDiagnostics() {
    if (Diagnostics) { setDiagnosticsOpen(true); return; }
    setDiagnosticsLoading(true);
    try {
      const { RuntimeDiagnosticsDialog } = await import("../components/RuntimeDiagnosticsDialog");
      setDiagnostics(() => RuntimeDiagnosticsDialog);
      setDiagnosticsOpen(true);
    } finally {
      setDiagnosticsLoading(false);
    }
  }

  const dismissLabel = text("关闭提示", "Dismiss", "Descartar", "閉じる");
  const copyTitle = text("复制错误详情", "Copy error details", "Copiar detalles del error", "エラーの詳細をコピー");
  return (
    <Alert id="session-error-notice" variant="destructive" className="session-error-notice">
      <CircleAlert aria-hidden="true" />
      <AlertTitle>{text("操作没有完成", "The action did not finish", "La acción no se completó", "操作を完了できませんでした")}</AlertTitle>
      <AlertDescription className="session-error-notice-body">
        <p className="session-error-notice-summary">{summary}</p>
        <p className="session-error-notice-hint">{isTauri()
          ? text("请修正原因后在原位置重试；仍失败时复制详情或打开诊断。", "Fix the cause and try again where you started. If it keeps failing, copy the details or open diagnostics.", "Corrige la causa y vuelve a intentarlo donde empezaste. Si sigue fallando, copia los detalles o abre el diagnóstico.", "原因を修正し、開始した場所からもう一度実行してください。失敗が続く場合は詳細をコピーするか診断を開いてください。")
          : text("请修正原因后在原位置重试；仍失败时复制详情。", "Fix the cause and try again where you started. If it keeps failing, copy the details.", "Corrige la causa y vuelve a intentarlo donde empezaste. Si sigue fallando, copia los detalles.", "原因を修正し、開始した場所からもう一度実行してください。失敗が続く場合は詳細をコピーしてください。")}</p>
        {message !== summary && <Collapsible className="session-error-notice-details">
          <CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm">{text("详细信息", "Details", "Detalles", "詳細")}<ChevronDown aria-hidden="true" /></Button></CollapsibleTrigger>
          <CollapsibleContent><pre>{message}</pre></CollapsibleContent>
        </Collapsible>}
        <div className="session-error-notice-actions">
          <Button type="button" variant="outline" size="sm" onClick={() => void copyOrShowText(message, copyTitle)}><Copy aria-hidden="true" />{text("复制详情", "Copy details", "Copiar detalles", "詳細をコピー")}</Button>
          {isTauri() && <Button type="button" variant="outline" size="sm" disabled={diagnosticsLoading} aria-busy={diagnosticsLoading} onClick={() => void openDiagnostics()}><FileJson aria-hidden="true" />{text("打开诊断", "Open diagnostics", "Abrir diagnóstico", "診断を開く")}</Button>}
        </div>
      </AlertDescription>
      <AlertAction><Button type="button" variant="ghost" size="icon-sm" className="session-error-notice-dismiss" aria-label={dismissLabel} title={dismissLabel} onClick={onDismiss}><X aria-hidden="true" /></Button></AlertAction>
      {Diagnostics ? <Diagnostics open={diagnosticsOpen} onOpenChange={setDiagnosticsOpen} /> : null}
    </Alert>
  );
}
