import { useEffect, useId, useRef, useState } from "react";
import { invoke, isTauri } from "../lib/invoke";
import { getI18nResource, readStoredLocale } from "../i18n";
import { parsePreferenceNumberDraft } from "../lib/preferenceNumberDraft";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";

type LogSettings = { level: string; logRetentionDays: number; logBudgetBytes: number; reportRetentionDays: number; reportBudgetBytes: number; reportLimit: number; debugExpiresAtMillis: number };

export function RuntimeLoggingSettings() {
  const resources = getI18nResource(readStoredLocale());
  const labels = resources.runtimeDiagnostics;
  const fieldId = useId();
  const [settings, setSettings] = useState<LogSettings | null>(null);
  const [level, setLevel] = useState("info");
  const [days, setDays] = useState("");
  const [capacity, setCapacity] = useState("");
  const [loading, setLoading] = useState(isTauri());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [edited, setEdited] = useState(false);
  const lock = useRef(false);
  const mounted = useRef(true);
  async function load() {
    if (!isTauri() || lock.current) return;
    lock.current = true; setLoading(true); setError("");
    try {
      const status = await invoke<{ settings: LogSettings }>("get_logging_status");
      if (!mounted.current) return;
      setSettings(status.settings); setLevel(status.settings.level);
      setDays(String(status.settings.logRetentionDays)); setCapacity(String(status.settings.logBudgetBytes / 1024 / 1024));
      setEdited(false);
    } catch (reason) { if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { lock.current = false; if (mounted.current) setLoading(false); }
  }
  useEffect(() => { mounted.current = true; void load(); return () => { mounted.current = false; }; }, []);
  const validDays = parsePreferenceNumberDraft(days, 1, 365);
  const validCapacity = parsePreferenceNumberDraft(capacity, 16, 16384);
  const valid = validDays.ok && validCapacity.ok;
  function change() { setEdited(true); setSaved(false); }
  return <form className="runtime-logging-settings" onSubmit={(event) => {
    event.preventDefault();
    if (!settings || !validDays.ok || !validCapacity.ok || lock.current) return;
    lock.current = true; setBusy(true); setError(""); setSaved(false);
    const next = { ...settings, level, logRetentionDays: validDays.value, logBudgetBytes: validCapacity.value * 1024 * 1024 };
    void invoke("update_logging_settings", { settings: next }).then(() => {
      if (mounted.current) { setSettings(next); setSaved(true); setEdited(false); }
    }).catch((reason: unknown) => { if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason)); })
      .finally(() => { lock.current = false; if (mounted.current) setBusy(false); });
  }}>
    <p className="runtime-diagnostics-hint">{labels.settingsHelp}</p>
    {loading ? <p role="status">{resources.common.loading}</p> : null}
    {error ? <Alert variant="destructive"><AlertTitle>{settings ? labels.saveFailed : labels.readFailed}</AlertTitle><AlertDescription><p>{error}</p>{!settings && <Button type="button" variant="outline" disabled={loading} onClick={() => { void load(); }}>{labels.refresh}</Button>}</AlertDescription></Alert> : null}
    {!isTauri() ? <p>{labels.browserOnly}</p> : null}
    <FieldGroup className="runtime-settings-fields">
      <Field><FieldLabel htmlFor={fieldId + "-level"}>{labels.level}</FieldLabel><Select disabled={!settings || busy} value={level} onValueChange={(value) => { setLevel(value); change(); }}><SelectTrigger id={fieldId + "-level"} className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup><SelectItem value="info">{labels.infoLevel}</SelectItem><SelectItem value="debug">{labels.debugLevel}</SelectItem></SelectGroup></SelectContent></Select></Field>
      <Field data-invalid={edited && !validDays.ok}><FieldLabel htmlFor={fieldId + "-days"}>{labels.days}</FieldLabel><Input id={fieldId + "-days"} type="number" min={1} max={365} step={1} disabled={!settings || busy} value={days} onChange={(event) => { setDays(event.target.value); change(); }} aria-invalid={edited && !validDays.ok} aria-describedby={fieldId + "-days-help"} /><FieldDescription id={fieldId + "-days-help"}>{labels.daysRange}</FieldDescription></Field>
      <Field data-invalid={edited && !validCapacity.ok}><FieldLabel htmlFor={fieldId + "-capacity"}>{labels.capacity}</FieldLabel><Input id={fieldId + "-capacity"} type="number" min={16} max={16384} step={1} disabled={!settings || busy} value={capacity} onChange={(event) => { setCapacity(event.target.value); change(); }} aria-invalid={edited && !validCapacity.ok} aria-describedby={fieldId + "-capacity-help"} /><FieldDescription id={fieldId + "-capacity-help"}>{labels.capacityRange}</FieldDescription></Field>
    </FieldGroup>
    {edited && !valid ? <FieldError>{labels.invalidSettings}</FieldError> : null}
    <div className="runtime-diagnostics-actions"><Button type="submit" disabled={!settings || !valid || busy || loading} aria-busy={busy}>{labels.save}</Button></div>
    <p className="runtime-diagnostics-feedback" role="status">{saved ? labels.settingsSaved : ""}</p>
  </form>;
}
