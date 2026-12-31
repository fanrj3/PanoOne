import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Braces, LocateFixed } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { HelpTip } from "./SessionIndicators";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { regionBounds, type RegionGeometry } from "../lib/regionGeometry";
import {
  boundsFields,
  validateBoundsInput,
  validateRegionJsonInput,
  type BoundsInputIssue,
  type BoundsInputIssues,
  type RegionJsonIssue,
} from "../lib/regionInputValidation";
import type { Text } from "./sessionWorkspaceText";
import "./SessionCoordinateEditor.css";

function boundsIssueMessage(text: Text, issue: BoundsInputIssue): string {
  switch (issue) {
    case "missing": return text("请填写此坐标。", "Enter this coordinate.", "Introduce esta coordenada.", "この座標を入力してください。");
    case "not-finite": return text("请输入有限数值，例如 116.38。", "Enter a finite number, such as 116.38.", "Introduce un número finito, por ejemplo 116.38.", "116.38 などの有限の数値を入力してください。");
    case "longitude-range": return text("经度须在 -180 至 180 之间。", "Longitude must be between -180 and 180.", "La longitud debe estar entre -180 y 180.", "経度は -180 から 180 の範囲で入力してください。");
    case "latitude-range": return text("纬度须在 -90 至 90 之间；当前区域支持 -85 至 85。", "Latitude must be between -90 and 90; areas currently support -85 to 85.", "La latitud debe estar entre -90 y 90; las áreas admiten de -85 a 85.", "緯度は -90 から 90 の範囲です。現在の範囲指定は -85 から 85 に対応しています。");
    case "supported-latitude": return text("当前区域仅支持 -85 至 85 的纬度，请缩小范围。", "Areas currently support latitude from -85 to 85. Reduce the area.", "Las áreas admiten latitudes de -85 a 85. Reduce el área.", "現在の範囲指定は緯度 -85 から 85 に対応しています。範囲を狭めてください。");
    case "longitude-order": return text("西侧经度须小于东侧经度，且两者不能相同。", "West longitude must be less than east longitude; they cannot be equal.", "La longitud oeste debe ser menor que la este; no pueden ser iguales.", "西側の経度は東側より小さくしてください。同じ値は指定できません。");
    case "latitude-order": return text("南侧纬度须小于北侧纬度，且两者不能相同。", "South latitude must be less than north latitude; they cannot be equal.", "La latitud sur debe ser menor que la norte; no pueden ser iguales.", "南側の緯度は北側より小さくしてください。同じ値は指定できません。");
    case "longitude-span": return text("矩形经度跨度不能超过 180°，请缩小东西范围。", "The rectangle cannot span more than 180° of longitude. Reduce its east–west extent.", "El rectángulo no puede abarcar más de 180° de longitud. Reduce su extensión este-oeste.", "矩形の経度の幅は 180° 以内にしてください。東西の範囲を狭めてください。");
    case "geometry": return text("这些坐标无法形成有效矩形，请调整范围后重试。", "These coordinates do not form a valid rectangle. Adjust the bounds and try again.", "Estas coordenadas no forman un rectángulo válido. Ajusta los límites e inténtalo de nuevo.", "この座標では有効な矩形を作成できません。範囲を調整して再度適用してください。");
  }
}

function jsonIssueMessage(text: Text, issue: RegionJsonIssue): string {
  switch (issue) {
    case "missing": return text("请粘贴区域 JSON 后再应用。", "Paste an area JSON before applying it.", "Pega el JSON de un área antes de aplicarlo.", "範囲の JSON を貼り付けてから適用してください。");
    case "syntax": return text("JSON 格式有误。请检查逗号、引号和括号配对后重试。", "The JSON syntax is invalid. Check commas, quotation marks and matching brackets, then try again.", "La sintaxis JSON no es válida. Revisa comas, comillas y paréntesis, e inténtalo de nuevo.", "JSON の書式が正しくありません。カンマ、引用符、括弧の対応を確認してください。");
    case "coordinates": return text("坐标须为有限数值并按 [经度, 纬度] 排列；经度为 -180 至 180，当前支持纬度 -85 至 85。", "Use finite [longitude, latitude] values: longitude from -180 to 180 and supported latitude from -85 to 85.", "Usa valores finitos [longitud, latitud]: longitud de -180 a 180 y latitud admitida de -85 a 85.", "座標は有限の数値で [経度, 緯度] の順に指定してください。経度は -180～180、対応する緯度は -85～85 です。");
    case "vertices": return text("多边形至少需要三个不同且不共线的坐标点，请补充或修正顶点。", "A polygon needs at least three distinct, non-collinear points. Add or correct its vertices.", "El polígono necesita al menos tres puntos distintos y no alineados. Añade o corrige sus vértices.", "ポリゴンには同一直線上にない異なる座標が最低 3 点必要です。頂点を追加または修正してください。");
    case "longitude-span": return text("单个多边形的经度跨度不能超过 180°，请缩小范围或拆分为多个多边形。", "Each polygon can span at most 180° of longitude. Reduce the area or split it into multiple polygons.", "Cada polígono puede abarcar como máximo 180° de longitud. Reduce el área o divídela en varios polígonos.", "各ポリゴンの経度の幅は 180° 以内にしてください。範囲を狭めるか、複数のポリゴンに分割してください。");
    case "geometry": return text("JSON 可读取，但区域几何无效。请使用 Polygon、MultiPolygon、FeatureCollection 或坐标数组，并检查顶点不共线、边界不自交。", "The JSON is readable, but its area geometry is invalid. Use Polygon, MultiPolygon, FeatureCollection or coordinate pairs, and check for collinear vertices or crossing edges.", "El JSON se puede leer, pero el área no es válida. Usa Polygon, MultiPolygon, FeatureCollection o pares de coordenadas y revisa vértices alineados o bordes cruzados.", "JSON は読み取れますが、範囲の形状が無効です。Polygon、MultiPolygon、FeatureCollection または座標の配列を使い、頂点の一直線配置や辺の交差を確認してください。");
  }
}

type EditorProps = {
  text: Text;
  mode: "bounds" | "json";
  region: RegionGeometry | null;
  preset?: readonly string[];
  disabled?: boolean;
  onApply: (geometry: RegionGeometry) => void;
};

export function SessionCoordinateEditor({ text, mode, disabled, ...props }: EditorProps) {
  const [open, setOpen] = useState(false);
  // Escape can arrive while focus is still on the trigger and the portal is mounting.
  function closeOnEscape(event: KeyboardEvent) {
    if (!open || event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
  }
  const rectangle = mode === "bounds";
  const title = rectangle
    ? text("输入经纬度", "Coordinates", "Coordenadas", "座標を入力")
    : text("输入区域 JSON", "Area JSON", "JSON del área", "範囲 JSON");
  const hint = rectangle
    ? text("经度范围 −180° 到 180°，纬度范围 −85° 到 85°。西侧小于东侧，南侧小于北侧。", "Longitude ranges from −180° to 180° and latitude from −85° to 85°. West must be less than east, and south less than north.", "Longitud de −180° a 180° y latitud de −85° a 85°. Oeste debe ser menor que este y sur menor que norte.", "経度は −180°～180°、緯度は −85°～85°。西側は東側より、南側は北側より小さい値を指定してください。")
    : text("支持 GeoJSON Polygon、MultiPolygon、FeatureCollection 和 [经度, 纬度] 坐标数组。", "Use a GeoJSON Polygon, MultiPolygon, FeatureCollection or an array of [longitude, latitude] pairs.", "Usa un Polygon, MultiPolygon o FeatureCollection de GeoJSON, o una matriz de pares [longitud, latitud].", "GeoJSON の Polygon、MultiPolygon、FeatureCollection または [経度, 緯度] の配列を使用します。");
  return <Popover modal={false} open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild onKeyDown={closeOnEscape}>
      <Button type="button" variant="ghost" size="sm" disabled={disabled} data-area-bounds={rectangle || undefined} data-area-json={!rectangle || undefined}>
        {rectangle ? <LocateFixed aria-hidden="true" /> : <Braces aria-hidden="true" />}{title}
      </Button>
    </PopoverTrigger>
    <PopoverContent onKeyDown={closeOnEscape} className="session-coordinate-popover" data-mode={mode} aria-label={title}
      side="bottom" sideOffset={6} align="center" collisionPadding={12} hideWhenDetached
      onOpenAutoFocus={event => {
        const input = (event.target as HTMLElement).querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
        if (input) { event.preventDefault(); input.focus({ preventScroll: true }); }
      }}>
      <CoordinateForm {...props} text={text} mode={mode} disabled={disabled} hint={hint} title={title}
        onCancel={() => setOpen(false)} onApply={geometry => { props.onApply(geometry); setOpen(false); }} />
    </PopoverContent>
  </Popover>;
}

// Drafts live only while the popover is mounted. The map changes on Apply.
function CoordinateForm({ text, mode, region, preset, onApply, disabled, title, hint, onCancel }: EditorProps & {
  title: string;
  hint: string;
  onCancel: () => void;
}) {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const [bounds, setBounds] = useState(() => mode === "bounds" && region
    ? regionBounds(region).map(String) : preset ? [...preset] : ["", "", "", ""]);
  const [json, setJson] = useState(() => mode === "json" && region ? JSON.stringify(region, null, 2) : "");
  const [boundsIssues, setBoundsIssues] = useState<BoundsInputIssues>({});
  const [jsonIssue, setJsonIssue] = useState<RegionJsonIssue | null>(null);
  const labels = [
    text("西侧经度", "West longitude", "Longitud oeste", "西側の経度"),
    text("南侧纬度", "South latitude", "Latitud sur", "南側の緯度"),
    text("东侧经度", "East longitude", "Longitud este", "東側の経度"),
    text("北侧纬度", "North latitude", "Latitud norte", "北側の緯度"),
  ];

  function apply() {
    if (disabled) return;
    if (mode === "json") {
      const result = validateRegionJsonInput(json);
      if (result.ok) return onApply(result.geometry);
      setJsonIssue(result.issue);
      form.current?.querySelector("textarea")?.focus();
    } else {
      const result = validateBoundsInput(bounds);
      if (result.ok) return onApply(result.geometry);
      setBoundsIssues(result.issues);
      const index = boundsFields.findIndex(field => result.issues[field]);
      form.current?.querySelectorAll("input")[index]?.focus();
    }
  }

  return <form ref={form} className="session-coordinate-editor" onSubmit={event => { event.preventDefault(); apply(); }}>
    <div className="session-coordinate-body">
      {mode === "bounds" ? <div className="session-coordinate-fields">
        {boundsFields.map((field, index) => {
          const issue = boundsIssues[field];
          return <Field key={field} data-invalid={Boolean(issue)}>
            <FieldLabel htmlFor={`${id}-${field}`}>{labels[index]}</FieldLabel>
            <Input id={`${id}-${field}`} type="text" inputMode="decimal" value={bounds[index]}
              aria-required="true" aria-invalid={Boolean(issue)} aria-describedby={issue ? `${id}-${field}-error` : undefined}
              onChange={event => {
                setBounds(bounds.map((value, i) => i === index ? event.target.value : value));
                setBoundsIssues({});
              }} />
            {issue && <FieldError id={`${id}-${field}-error`}>{boundsIssueMessage(text, issue)}</FieldError>}
          </Field>;
        })}
      </div> : <Field data-invalid={Boolean(jsonIssue)}>
        <Textarea id={`${id}-json`} value={json} spellCheck={false}
          aria-label={text("区域 JSON", "Area JSON", "JSON del área", "範囲 JSON")}
          placeholder="[[116.38,39.90],[116.40,39.90],[116.40,39.92],[116.38,39.92]]"
          aria-invalid={Boolean(jsonIssue)} aria-required="true" aria-describedby={jsonIssue ? `${id}-json-error` : undefined}
          onChange={event => { setJson(event.target.value); setJsonIssue(null); }} />
        {jsonIssue && <FieldError id={`${id}-json-error`}>{jsonIssueMessage(text, jsonIssue)}</FieldError>}
      </Field>}
    </div>
    <div className="session-coordinate-actions">
      <HelpTip name={title} label={hint} />
      <Button size="sm" type="button" variant="ghost" onClick={onCancel}>{text("取消", "Cancel", "Cancelar", "キャンセル")}</Button>
      <Button type="submit" size="sm" disabled={disabled}>{mode === "bounds"
        ? text("应用矩形范围", "Apply rectangle", "Aplicar rectángulo", "矩形の範囲を適用")
        : text("应用区域 JSON", "Apply area JSON", "Aplicar JSON del área", "範囲 JSON を適用")}</Button>
    </div>
  </form>;
}
