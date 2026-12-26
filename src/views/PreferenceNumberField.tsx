import { useEffect, useId, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { HelpTip } from "./SessionIndicators";
import { Input } from "@/components/ui/input";
import { Slider } from "@/components/ui/slider";
import { parsePreferenceNumberDraft, type PreferenceNumberIssue } from "../lib/preferenceNumberDraft";
import { formatTemplate } from "../lib/uiFormatters";

export type PreferenceNumberFieldProps = {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  description: string;
  /** Messages may contain {min}, {max}, {step}, {label} and {unit}. */
  errorMessages: Record<PreferenceNumberIssue, string>;
  /** Reset invalid local drafts when the owning profile/source is reset. */
  resetKey?: string | number;
  onChange: (value: number) => void;
};

/** Business composition of the official Field, Input and Slider components. */
export function PreferenceNumberField({
  label,
  value,
  min,
  max,
  step = 1,
  unit,
  description,
  errorMessages,
  resetKey,
  onChange,
}: PreferenceNumberFieldProps) {
  const id = useId();
  const inputId = `${id}-input`;
  const labelId = `${id}-label`;
  const descriptionId = `${id}-description`;
  const errorId = `${id}-error`;
  const [draft, setDraft] = useState(String(value));
  const [issue, setIssue] = useState<PreferenceNumberIssue | null>(null);

  useEffect(() => {
    setDraft(String(value));
    setIssue(null);
  }, [value, min, max, step, resetKey]);

  function commitDraft() {
    const result = parsePreferenceNumberDraft(draft, min, max, step);
    if (!result.ok) {
      setIssue(result.issue);
      return;
    }
    setIssue(null);
    setDraft(String(result.value));
    if (result.value !== value) onChange(result.value);
  }

  return (
    <Card className="parameter-card" size="sm" variant="flat">
      <CardContent className="parameter-card-content">
        <Field data-invalid={!!issue} aria-labelledby={labelId}>
          <div className="parameter-head">
            <div>
              <div className="flex items-center gap-1"><FieldLabel id={labelId} htmlFor={inputId}>{label}</FieldLabel><HelpTip label={description} name={label} /></div>
              <FieldDescription className="sr-only" id={descriptionId}>{description}</FieldDescription>
            </div>
          </div>
          <div className="parameter-control">
            <Slider
              value={[value]}
              min={min}
              max={max}
              step={step}
              aria-labelledby={labelId}
              aria-describedby={descriptionId}
              onValueChange={([next]) => {
                if (next === undefined) return;
                setDraft(String(next));
                setIssue(null);
                if (next !== value) onChange(next);
              }}
            />
            <Input
              id={inputId}
              type="number"
              min={min}
              max={max}
              step={step}
              required
              value={draft}
              aria-labelledby={labelId}
              aria-describedby={`${descriptionId}${issue ? ` ${errorId}` : ""}`}
              aria-invalid={!!issue}
              onChange={(event) => {
                setDraft(event.target.value);
                // Wait for blur/Enter before announcing a new validation result.
                setIssue(null);
              }}
              onBlur={commitDraft}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitDraft();
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  setDraft(String(value));
                  setIssue(null);
                }
              }}
            />
          </div>
          {issue ? (
            <FieldError id={errorId}>
              {formatTemplate(errorMessages[issue], { min, max, step, label, unit: unit ?? "" })}
            </FieldError>
          ) : null}
        </Field>
      </CardContent>
    </Card>
  );
}
