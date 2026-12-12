import { useState, type ComponentType } from "react";
import { FileJson } from "lucide-react";
import { getI18nResource, readStoredLocale } from "../i18n";
import { reportRuntimeError } from "../lib/runtimeLogger";
import "./runtimeDiagnostics.css";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";

type DiagnosticsDialog = ComponentType<{ open: boolean; onOpenChange: (open: boolean) => void }>;

export function RuntimeDiagnosticsAccess() {
  const [Dialog, setDialog] = useState<DiagnosticsDialog | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const labels = getI18nResource(readStoredLocale()).runtimeDiagnostics;
  async function openDiagnostics() {
    setError("");
    if (Dialog) { setOpen(true); return; }
    setLoading(true);
    try {
      const { RuntimeDiagnosticsDialog } = await import("./RuntimeDiagnosticsDialog");
      setDialog(() => RuntimeDiagnosticsDialog);
      setOpen(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      reportRuntimeError(reason, "DIAGNOSTICS_MODULE_LOAD_FAILED", "diagnostics");
    } finally { setLoading(false); }
  }
  return <>
    <Button className="runtime-diagnostics-access" variant="outline" size="icon-sm" type="button" title={labels.title} aria-label={labels.title}
      disabled={loading} aria-busy={loading} onClick={() => { void openDiagnostics(); }}><FileJson size={14} /></Button>
    {error ? <Alert className="runtime-diagnostics-load-error" variant="destructive" role="alert"><AlertDescription><p>{labels.openFailed}</p><p className="text-muted-foreground [overflow-wrap:anywhere]">{error}</p></AlertDescription></Alert> : null}
    {Dialog ? <Dialog open={open} onOpenChange={setOpen} /> : null}
  </>;
}
