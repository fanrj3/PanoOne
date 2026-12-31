import { HelpTip } from "./SessionIndicators";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { Locale } from "../i18n";
import { metadataFieldVisible, metadataListExample, type MetadataOperation, type MetadataStep, type MetadataStepIssue } from "../models/metadataSession";
import { metadataChoiceLabel, metadataFieldLabel } from "../lib/metadataPresentation";
import type { Text } from "./sessionWorkspaceText";

export function SessionMetadataStepFields({ definition, step, position, issues, onBlur, update, chooseFile, language, text }: {
  definition?: MetadataOperation;
  step: MetadataStep;
  position: number;
  issues: MetadataStepIssue[];
  onBlur: (key: string) => void;
  update: (key: string, value: unknown) => void;
  chooseFile: (key: string) => void;
  language: Locale;
  text: Text;
}) {
  const values = { ...definition?.defaults, ...step };
  return <div className="session-fields">{definition?.fields.filter((field) => metadataFieldVisible(field, values)).map((field) => {
    const id = `metadata-step-${position}-${field.key}`;
    const issue = issues.find((item) => item.key === field.key);
    const example = field.type === "list" ? metadataListExample(field) : "";
    const description = field.type === "list" ? text(`使用数组，例如 ${example}。`, `Use an array, for example ${example}.`, `Usa una lista, por ejemplo ${example}.`, `配列を入力します。例：${example}。`) : null;
    const accessibility = { id, "aria-invalid": !!issue, "aria-describedby": [description && `${id}-description`, issue && `${id}-error`].filter(Boolean).join(" ") || undefined };
    return <Field key={field.key} data-invalid={!!issue} onBlurCapture={(event) => {
      // Submit validates the whole draft. Showing a new error between pointer-down
      // and click would move that button and swallow the first submission.
      if (event.relatedTarget instanceof Element && event.relatedTarget.closest("[data-metadata-submit]")) return;
      onBlur(field.key);
    }}>
      <div className="flex items-center gap-1">
        <FieldLabel htmlFor={id}>{metadataFieldLabel(field.key, language, field.label)}</FieldLabel>
        {description && <HelpTip name={metadataFieldLabel(field.key, language, field.label)} label={description} />}
      </div>
      {field.type === "choice" ? <Select value={String(values[field.key] ?? "")} onValueChange={(value) => update(field.key, value)}><SelectTrigger {...accessibility} className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>{field.choices?.map((value) => <SelectItem key={value} value={value}>{metadataChoiceLabel(definition?.name, field.key, value, language, field.choiceLabels?.[value])}</SelectItem>)}</SelectGroup></SelectContent></Select>
        : field.type === "boolean" ? <Checkbox {...accessibility} checked={Boolean(values[field.key])} onCheckedChange={(checked) => update(field.key, checked === true)} />
          : field.type === "json" ? <Textarea {...accessibility} value={typeof values[field.key] === "string" ? values[field.key] as string : JSON.stringify(values[field.key], null, 2)} onChange={(event) => update(field.key, event.target.value)} />
            : <div className="session-path"><Input {...accessibility} type={field.type === "number" ? "number" : "text"} min={field.min} max={field.max} step={field.integer ? 1 : "any"} value={Array.isArray(values[field.key]) ? JSON.stringify(values[field.key]) : typeof values[field.key] === "number" && Number.isNaN(values[field.key]) ? "" : String(values[field.key] ?? "")} onChange={(event) => update(field.key, field.type === "number" ? event.target.value === "" ? NaN : Number(event.target.value) : event.target.value)} />{field.type === "file" && <Button type="button" variant="outline" onClick={() => chooseFile(field.key)}>{text("选择文件", "Browse", "Elegir archivo", "ファイルを選択")}</Button>}</div>}
      {description && <FieldDescription className="sr-only" id={`${id}-description`}>{description}</FieldDescription>}
      {issue && <FieldError id={`${id}-error`}>{issue.message}</FieldError>}
    </Field>;
  })}</div>;
}
