import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Field, FieldDescription, FieldError, FieldLabel, FieldTitle } from "@/components/ui/field";
import { HelpTip } from "./SessionIndicators";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { I18nResource } from "../i18n";
import type { JobConfig } from "../lib/appStorage";
import { profileLimits, type ProfileSettings } from "../lib/profiles";
import { formatTemplate } from "../lib/uiFormatters";
import { linkedOutputDimension, validateOutputDimensions } from "../lib/imageSize";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";

const googleOutputSizePresets = [
  [256, 256],
  [1024, 512],
  [2048, 1024],
  [3328, 1664],
  [6656, 3328],
  [13312, 6656],
] as const;
const mapillaryOutputSizePresets = [[256, 256], [1024, 1024], [2048, 2048], [4096, 4096]] as const;

export type ImageSizeSettingsProps = {
  config: JobConfig;
  sourceSizes?: string[];
  labels: I18nResource["preferences"];
  resetKey?: string | number;
  onChange: (patch: Partial<ProfileSettings>) => void;
  onMapillarySizeChange: (size: JobConfig["mapillary"]["imageSize"]) => void;
};

export function ImageSizeSettings({ config, sourceSizes, labels, resetKey, onChange, onMapillarySizeChange }: ImageSizeSettingsProps) {
  const id = useId();
  const [draftWidth, setDraftWidth] = useState(String(config.resizeWidth ?? ""));
  const [draftHeight, setDraftHeight] = useState(String(config.resizeHeight ?? ""));
  const [editingCustomSize, setEditingCustomSize] = useState(false);
  const [error, setError] = useState("");
  const [appliedSize, setAppliedSize] = useState<{ width: number; height: number } | null>(null);
  const customSize = editingCustomSize || (config.resizeWidth !== null && config.resizeHeight !== null);
  const automatic = config.sourceSizeMode === "auto";
  const hasSizeMode = config.provider === "google" || config.provider === "mapillary";
  const ratioLocked = config.provider === "google" && config.lockAspectRatio;
  const outputSizePresets = config.provider === "google"
    ? googleOutputSizePresets.filter(([width, height]) => !ratioLocked || width === height * 2)
    : mapillaryOutputSizePresets;
  const sourceDescription = config.provider === "google" ? labels.googleOutputSizeHelp : labels.mapillaryOutputSizeHelp;

  useEffect(() => {
    setDraftWidth(String(config.resizeWidth ?? ""));
    setDraftHeight(String(config.resizeHeight ?? ""));
    setEditingCustomSize(false);
    setError("");
    setAppliedSize((current) => current
      && current.width === config.resizeWidth && current.height === config.resizeHeight ? current : null);
  }, [config.resizeWidth, config.resizeHeight, config.provider, resetKey]);

  function commitDimensions() {
    const result = validateOutputDimensions(draftWidth, draftHeight, ratioLocked);
    if (!result.valid) {
      setAppliedSize(null);
      setError(result.reason === "ratio" ? labels.outputRatioInvalid : formatTemplate(labels.outputSizeInvalid, {
        widthMax: profileLimits.resizeWidth.max, heightMax: profileLimits.resizeHeight.max,
      }));
      return;
    }
    const { width, height } = result;
    setError("");
    setDraftWidth(String(width));
    setDraftHeight(String(height));
    setAppliedSize({ width, height });
    onChange({ resizeWidth: width, resizeHeight: height });
  }

  function changeRatioLock(enabled: boolean) {
    setAppliedSize(null);
    if (!enabled) {
      setError("");
      onChange({ lockAspectRatio: false });
      return;
    }
    const heightText = linkedOutputDimension(draftWidth, "width");
    const result = validateOutputDimensions(draftWidth, heightText, true);
    if (!result.valid) {
      setError(result.reason === "ratio" ? labels.outputRatioInvalid : formatTemplate(labels.outputSizeInvalid, {
        widthMax: profileLimits.resizeWidth.max, heightMax: profileLimits.resizeHeight.max,
      }));
      return;
    }
    setError("");
    setDraftWidth(String(result.width));
    setDraftHeight(String(result.height));
    onChange({ lockAspectRatio: true, resizeWidth: result.width, resizeHeight: result.height });
  }

  function chooseOutputMode(value: string) {
    if (value === "custom") {
      // Enter a local editor first. Native-size preferences have no dimensions
      // to commit until the user supplies a valid pair.
      setEditingCustomSize(true);
      setError("");
      setAppliedSize(null);
    }
    if (value === "native") {
      setEditingCustomSize(false);
      setAppliedSize(null);
      setDraftWidth("");
      setDraftHeight("");
      setError("");
      onChange({ resizeWidth: null, resizeHeight: null });
    }
  }

  return <Card className="parameter-card image-size-settings" size="sm" variant="flat">
    <CardContent className="image-size-settings-content">
    {hasSizeMode && <Field aria-labelledby={`${id}-source-label`}>
      <CardHeader className="parameter-head">
        <CardTitle className="flex items-center gap-1"><FieldLabel id={`${id}-source-label`} htmlFor={`${id}-source-mode`}>{labels.sourceSizeMode}</FieldLabel>
          <HelpTip name={labels.sourceSizeMode} label={`${labels.sourceSizeModeHelp} ${automatic ? labels.sourceSizeAutoHelp : labels.sourceSizeManualHelp}`} />
        </CardTitle>
        <FieldDescription id={`${id}-source-help`} className="sr-only">{labels.sourceSizeModeHelp}</FieldDescription>
      </CardHeader>
    <Select value={String(config.sourceSizeMode)} onValueChange={(value) => onChange({ sourceSizeMode: value as ProfileSettings["sourceSizeMode"] })}><SelectTrigger id={`${id}-source-mode`} aria-labelledby={`${id}-source-label`} aria-describedby={`${id}-source-help ${id}-source-behavior`} className={"w-full min-w-0 " + ("source-select")}><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
      <SelectItem value={"manual"}>{labels.sourceSizeManual}</SelectItem><SelectItem value={"auto"}>{labels.sourceSizeAuto}</SelectItem>
    </SelectGroup></SelectContent></Select>
    <FieldDescription id={`${id}-source-behavior`} className="sr-only">{automatic ? labels.sourceSizeAutoHelp : labels.sourceSizeManualHelp}</FieldDescription>
    </Field>}
    {hasSizeMode && !automatic && (config.provider === "google" ? <Field className="image-size-source-field">
      <div className="flex items-center gap-1"><FieldLabel id={`${id}-zoom-label`} htmlFor={`${id}-zoom`}>{labels.googleZoom}</FieldLabel><HelpTip label={labels.googleZoomHelp} name={labels.googleZoom} /></div>
      <Select value={String(config.zoom)} onValueChange={(value) => onChange({ zoom: Number(value) })}><SelectTrigger id={`${id}-zoom`} aria-labelledby={`${id}-zoom-label`} aria-describedby={`${id}-zoom-help`} className={"w-full min-w-0 " + ("source-select")}><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
        {(sourceSizes ?? ["1", "2", "3", "4", "5"]).map((zoom) => <SelectItem key={zoom} value={zoom}>{formatTemplate(labels.googleZoomLevel, { zoom })}</SelectItem>)}
      </SelectGroup></SelectContent></Select>
      <FieldDescription id={`${id}-zoom-help`} className="sr-only">{labels.googleZoomHelp}</FieldDescription>
    </Field> : <Field className="image-size-source-field">
      <div className="flex items-center gap-1"><FieldLabel id={`${id}-mapillary-size-label`} htmlFor={`${id}-mapillary-size`}>{labels.mapillaryImageSize}</FieldLabel><HelpTip label={labels.mapillaryImageSizeHelp} name={labels.mapillaryImageSize} /></div>
      <Select value={String(config.mapillary.imageSize)} onValueChange={(value) => onMapillarySizeChange(value as JobConfig["mapillary"]["imageSize"])}><SelectTrigger id={`${id}-mapillary-size`} aria-labelledby={`${id}-mapillary-size-label`} aria-describedby={`${id}-mapillary-size-help`} className={"w-full min-w-0 " + ("source-select")}><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
        {(sourceSizes ?? ["256", "1024", "2048", "original"]).map((size) => <SelectItem key={size} value={size}>{size === "original" ? labels.mapillaryOriginalSize : size}</SelectItem>)}
      </SelectGroup></SelectContent></Select>
      <FieldDescription id={`${id}-mapillary-size-help`} className="sr-only">{labels.mapillaryImageSizeHelp}</FieldDescription>
    </Field>)}
    <div className="flex items-center gap-1">
      <FieldTitle id={`${id}-output-label`}>{labels.outputShape}</FieldTitle>
      <HelpTip label={sourceDescription} name={labels.outputShape} />
      <FieldDescription id={`${id}-output-help`} className="sr-only">{sourceDescription}</FieldDescription>
    </div>
    <ToggleGroup className="image-size-mode" type="single" aria-labelledby={`${id}-output-label`} aria-describedby={`${id}-output-help`} value={customSize ? "custom" : "native"} onValueChange={chooseOutputMode}>
      <ToggleGroupItem value="native">{labels.keepSourceSize}</ToggleGroupItem><ToggleGroupItem value="custom">{config.provider === "google" ? labels.customOutputSize : labels.customOutputBounds}</ToggleGroupItem>
    </ToggleGroup>
    {customSize && <>
      {config.provider === "google" && <div className="image-size-ratio">
        <FieldLabel htmlFor={`${id}-ratio`}>{labels.lockAspectRatio}</FieldLabel>
        <Switch id={`${id}-ratio`} checked={ratioLocked} onCheckedChange={changeRatioLock} />
      </div>}
      <ToggleGroup className="resolution-presets" type="single" aria-label={labels.outputResolutionPresets} aria-describedby={`${id}-output-help`} value={`${config.resizeWidth}x${config.resizeHeight}`} onValueChange={(value) => {
        const preset = outputSizePresets.find(([width, height]) => `${width}x${height}` === value);
        if (preset) {
          setAppliedSize(null);
          onChange({ resizeWidth: preset[0], resizeHeight: preset[1] });
        }
      }}>
        {outputSizePresets.map(([width, height]) => <ToggleGroupItem key={`${width}x${height}`} value={`${width}x${height}`}>{`${width} × ${height}`}</ToggleGroupItem>)}
      </ToggleGroup>
      <div className="image-size-dimensions" onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) commitDimensions();
      }}>
        <Field data-invalid={!!error}><FieldLabel htmlFor={`${id}-width`}>{config.provider === "google" ? labels.resizeWidth : labels.maxOutputWidth}</FieldLabel><Input id={`${id}-width`} type="number" min={ratioLocked ? 2 : 1} max={profileLimits.resizeWidth.max} step={ratioLocked ? 2 : 1} value={draftWidth} aria-invalid={!!error} aria-describedby={`${id}-width-help ${id}-output-help${error ? ` ${id}-error` : ""}`} onChange={(event) => {
          setAppliedSize(null);
          setDraftWidth(event.target.value);
          if (ratioLocked) setDraftHeight(linkedOutputDimension(event.target.value, "width"));
        }} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); commitDimensions(); } }} /><FieldDescription id={`${id}-width-help`} className="image-size-description">{labels.resizeWidthHelp}</FieldDescription></Field>
        <Field data-invalid={!!error}><FieldLabel htmlFor={`${id}-height`}>{config.provider === "google" ? labels.resizeHeight : labels.maxOutputHeight}</FieldLabel><Input id={`${id}-height`} type="number" min={1} max={profileLimits.resizeHeight.max} step={1} value={draftHeight} aria-invalid={!!error} aria-describedby={`${id}-height-help ${id}-output-help${error ? ` ${id}-error` : ""}`} onChange={(event) => {
          setAppliedSize(null);
          setDraftHeight(event.target.value);
          if (ratioLocked) setDraftWidth(linkedOutputDimension(event.target.value, "height"));
        }} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); commitDimensions(); } }} /><FieldDescription id={`${id}-height-help`} className="image-size-description">{labels.resizeHeightHelp}</FieldDescription></Field>
        <Button type="button" variant="outline" onClick={commitDimensions}>{labels.applyOutputSize}</Button>
      </div>
      <FieldDescription role="status" aria-live="polite" aria-atomic="true" className="image-size-description">
        {appliedSize ? formatTemplate(labels.outputSizeApplied, appliedSize) : null}
      </FieldDescription>
    </>}
    {error && <FieldError id={`${id}-error`} className="image-size-error">{error}</FieldError>}
    </CardContent>
  </Card>;
}
