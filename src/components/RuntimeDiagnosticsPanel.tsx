import { useId } from "react";
import { getI18nResource, readStoredLocale } from "../i18n";
import { RuntimeDiagnosticsStatus } from "./RuntimeDiagnosticsStatus";
import { RuntimeDiagnosticsHistory } from "./RuntimeDiagnosticsHistory";
import { RuntimeLoggingSettings } from "./RuntimeLoggingSettings";
import { Item, ItemContent, ItemTitle } from "./ui/item";
import { Button } from "./ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/collapsible";
import { ChevronDown } from "lucide-react";
import "./runtimeDiagnostics.css";

export function RuntimeDiagnosticsPanel({ reload = false, settings = false, embedded = false }: { reload?: boolean; settings?: boolean; embedded?: boolean }) {
  const labels = getI18nResource(readStoredLocale()).runtimeDiagnostics;
  const titleId = useId();
  return <section className="runtime-diagnostics-panel" aria-labelledby={embedded ? undefined : titleId}>
    {!embedded && <Item className="runtime-diagnostics-intro">
      <ItemContent>
        <ItemTitle id={titleId} role="heading" aria-level={3}>{labels.title}</ItemTitle>
        <p className="runtime-diagnostics-privacy">{labels.privacy}</p>
      </ItemContent>
    </Item>}
    <div className="runtime-diagnostics-content">
    <RuntimeDiagnosticsStatus reload={reload} />
    <Collapsible className="runtime-diagnostics-disclosure">
      <CollapsibleTrigger asChild><Button variant="outline" className="runtime-disclosure-trigger group">{labels.history}<ChevronDown data-icon="inline-end" className="group-data-[state=open]:rotate-180" /></Button></CollapsibleTrigger>
      <CollapsibleContent><RuntimeDiagnosticsHistory /></CollapsibleContent>
    </Collapsible>
    {settings ? <Collapsible className="runtime-diagnostics-disclosure">
      <CollapsibleTrigger asChild><Button variant="outline" className="runtime-disclosure-trigger group">{labels.settingsTitle}<ChevronDown data-icon="inline-end" className="group-data-[state=open]:rotate-180" /></Button></CollapsibleTrigger>
      <CollapsibleContent><RuntimeLoggingSettings /></CollapsibleContent>
    </Collapsible> : null}
    </div>
  </section>;
}
