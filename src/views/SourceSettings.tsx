import { lazy, Suspense, type Dispatch, type SetStateAction } from "react";
import type { JobConfig } from "../lib/appStorage";
import { getI18nResource, type Locale } from "../i18n";
import { sourceOptions, sourcePluginText, type SourcePluginStatus } from "../lib/sourcePlugins";
import { useToast } from "../controllers/toastContext";
import { Field, FieldLabel } from "@/components/ui/field";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";

const MapillarySourceSettings = lazy(async () => ({ default: (await import("./MapillarySourceSettings")).MapillarySourceSettings }));
const sourceLabels = { zh: "街景来源", en: "Imagery source", es: "Origen de imágenes", ja: "画像の提供元" };
export function SourceSettings({ config, sourcePlugins, onSetConfig, language, onOpenMetadata }: {
  config: JobConfig; sourcePlugins: SourcePluginStatus; onSetConfig: Dispatch<SetStateAction<JobConfig>>; language: Locale; onOpenMetadata: () => void;
}) {
  const options = sourceOptions(sourcePlugins, language, "ids");
  const selected = options.find(({ provider }) => provider === config.provider);
  const copy = sourcePluginText[language];
  const toast = useToast();
  /** A new source starts with empty inputs; when that throws away pasted IDs or chosen files, offer Undo. */
  function changeSource(value: string) {
    const option = options.find(({ provider }) => provider === value);
    if (!option || option.provider === config.provider) return;
    const previous = { provider: config.provider, inputPaths: config.inputPaths, inlinePanoids: config.inlinePanoids };
    onSetConfig((current) => ({ ...current, provider: option.provider, inputPaths: [], inlinePanoids: "" }));
    if (!previous.inputPaths.length && !previous.inlinePanoids.trim()) return;
    const resource = getI18nResource(language);
    toast.showActionToast({
      title: resource.download.inputsCleared,
      // Stays until used or closed, with no countdown: the Undo brings back what the user typed.
      durationMs: Infinity,
      action: { label: resource.common.undo, doneTitle: resource.download.inputsRestored, onAction: () => onSetConfig((current) => ({ ...current, ...previous })) },
    });
  }
  return <>
    <Field data-source-option="provider">
      <FieldLabel htmlFor="imagery-provider">{sourceLabels[language]}</FieldLabel>
      <Select value={selected?.provider ?? ""} disabled={!options.length} onValueChange={changeSource}>
        <SelectTrigger id="imagery-provider" className="w-full min-w-0 source-select"><SelectValue placeholder={sourceLabels[language]} /></SelectTrigger>
        <SelectContent position="popper"><SelectGroup>
          {options.map(({ provider, label }) => <SelectItem key={provider} value={provider}>{label}</SelectItem>)}
        </SelectGroup></SelectContent>
      </Select>
      {!selected && <p className="muted" role="status">{sourcePlugins === undefined ? copy.loading : sourcePlugins === "error" ? copy.loadFailed : options.length ? copy.unavailable : copy.empty}</p>}
    </Field>
    {selected?.provider === "mapillary" ? <Suspense fallback={<p role="status">{getI18nResource(language).common.loading}</p>}>
      <MapillarySourceSettings config={config} onSetConfig={onSetConfig} language={language} onOpenMetadata={onOpenMetadata} />
    </Suspense> : null}
  </>;
}
