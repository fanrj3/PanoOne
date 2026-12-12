import { useEffect, useId, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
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

export type SessionCoordinateEditorProps = {
  text: Text;
  mode: "bounds" | "polygon-coordinates";
  bounds: string[];
  setBounds: Dispatch<SetStateAction<string[]>>;
  coordinateText: string;
  setCoordinateText: Dispatch<SetStateAction<string>>;
  regionInputError: string;
  setRegionInputError: Dispatch<SetStateAction<string>>;
  setRegionGeometry: Dispatch<SetStateAction<RegionGeometry | null>>;
};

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

export function SessionCoordinateEditor({
  text, mode, bounds, setBounds, coordinateText, setCoordinateText,
  regionInputError, setRegionInputError, setRegionGeometry,
}: SessionCoordinateEditorProps) {
  const id = useId();
  const container = useRef<HTMLDivElement>(null);
  const [boundsIssues, setBoundsIssues] = useState<BoundsInputIssues>({});
  const [jsonIssue, setJsonIssue] = useState<RegionJsonIssue | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    setBoundsIssues({});
    setJsonIssue(null);
    setPending(false);
  }, [mode]);

  useEffect(() => {
    if (!regionInputError) {
      setBoundsIssues({});
      setJsonIssue(null);
      setPending(false);
    }
  }, [regionInputError]);

  const labels = [
    text("西侧经度", "West longitude", "Longitud oeste", "西側の経度"),
    text("南侧纬度", "South latitude", "Latitud sur", "南側の緯度"),
    text("东侧经度", "East longitude", "Longitud este", "東側の経度"),
    text("北侧纬度", "North latitude", "Latitud norte", "北側の緯度"),
  ];
  const pendingMessage = mode === "bounds"
    ? text("尚未应用。请点击“应用矩形范围”确认修改。", "Not applied yet. Choose Apply rectangle to confirm your changes.", "Sin aplicar. Elige Aplicar rectángulo para confirmar los cambios.", "未適用です。「矩形の範囲を適用」で変更を確定してください。")
    : text("尚未应用。请点击“应用区域 JSON”确认修改。", "Not applied yet. Choose Apply area JSON to confirm your changes.", "Sin aplicar. Elige Aplicar JSON del área para confirmar los cambios.", "未適用です。「範囲 JSON を適用」で変更を確定してください。");

  function markPending() {
    setBoundsIssues({});
    setJsonIssue(null);
    setPending(true);
    // The parent must keep collection/preview disabled until this draft is applied.
    setRegionInputError(pendingMessage);
  }

  function applyBounds() {
    const result = validateBoundsInput(bounds);
    setPending(false);
    if (!result.ok) {
      setBoundsIssues(result.issues);
      const firstIndex = boundsFields.findIndex((field) => result.issues[field]);
      const firstIssue = result.issues[boundsFields[firstIndex]];
      setRegionInputError(`${labels[firstIndex]}: ${boundsIssueMessage(text, firstIssue ?? "geometry")}`);
      container.current?.querySelectorAll<HTMLInputElement>("input")[firstIndex]?.focus();
      return;
    }
    setRegionGeometry(result.geometry);
    setCoordinateText(JSON.stringify(result.geometry, null, 2));
    setBoundsIssues({});
    setRegionInputError("");
  }

  function applyJson() {
    const result = validateRegionJsonInput(coordinateText);
    setPending(false);
    if (!result.ok) {
      setJsonIssue(result.issue);
      setRegionInputError(jsonIssueMessage(text, result.issue));
      // Textarea retains its official React 18 component API; focus its native control.
      container.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
      return;
    }
    setRegionGeometry(result.geometry);
    setBounds(regionBounds(result.geometry).map(String));
    setJsonIssue(null);
    setRegionInputError("");
  }

  return (
    <div ref={container} className="session-coordinate-editor grid gap-3">
      {mode === "bounds" ? <>
        <FieldDescription id={`${id}-bounds-hint`}>
          {text("经度 -180 至 180；当前支持纬度 -85 至 85。西侧须小于东侧，南侧须小于北侧。", "Longitude: -180 to 180. Supported latitude: -85 to 85. West must be less than east, and south less than north.", "Longitud: -180 a 180. Latitud admitida: -85 a 85. Oeste debe ser menor que este, y sur menor que norte.", "経度は -180～180、対応する緯度は -85～85 です。西側は東側より、南側は北側より小さい値にしてください。")}
        </FieldDescription>
        <div className="grid grid-cols-2 gap-3">
          {boundsFields.map((field, index) => {
            const issue = regionInputError ? boundsIssues[field] : undefined;
            return <Field key={field} data-invalid={Boolean(issue)}>
              <FieldLabel htmlFor={`${id}-${field}`}>{labels[index]}</FieldLabel>
              <Input id={`${id}-${field}`} type="text" inputMode="decimal" value={bounds[index] ?? ""}
                aria-invalid={Boolean(issue)} aria-required="true"
                aria-describedby={`${id}-bounds-hint${issue ? ` ${id}-${field}-error` : ""}`}
                onChange={(event) => {
                  setBounds(boundsFields.map((_, position) => position === index ? event.target.value : bounds[position] ?? ""));
                  markPending();
                }} />
              <div className="session-coordinate-feedback text-sm">
                <span aria-hidden="true" className="invisible">{boundsIssueMessage(text, field === "north" || field === "south" ? "latitude-range" : "longitude-span")}</span>
                {issue && <FieldError id={`${id}-${field}-error`}>{boundsIssueMessage(text, issue)}</FieldError>}
              </div>
            </Field>;
          })}
        </div>
        <div className="session-actions">
          <Button type="button" variant="outline" onClick={applyBounds}>{text("应用矩形范围", "Apply rectangle", "Aplicar rectángulo", "矩形の範囲を適用")}</Button>
        </div>
      </> : <>
        <Field data-invalid={Boolean(regionInputError && jsonIssue)}>
          <FieldLabel htmlFor={`${id}-json`}>{text("区域 JSON", "Area JSON", "JSON del área", "範囲 JSON")}</FieldLabel>
          <FieldDescription id={`${id}-json-hint`}>{text("支持 GeoJSON Polygon、MultiPolygon、FeatureCollection 或 [经度, 纬度] 坐标数组。", "Use GeoJSON Polygon, MultiPolygon, FeatureCollection or an array of [longitude, latitude] pairs.", "Usa GeoJSON Polygon, MultiPolygon, FeatureCollection o una matriz de pares [longitud, latitud].", "GeoJSON の Polygon、MultiPolygon、FeatureCollection、または [経度, 緯度] の配列を指定できます。")}</FieldDescription>
          <Textarea id={`${id}-json`} value={coordinateText} placeholder="[[116.38,39.90],[116.40,39.90],[116.40,39.92],[116.38,39.92]]"
            aria-invalid={Boolean(regionInputError && jsonIssue)} aria-required="true"
            aria-describedby={`${id}-json-hint${regionInputError && jsonIssue ? ` ${id}-json-error` : ""}`}
            onChange={(event) => { setCoordinateText(event.target.value); markPending(); }} />
          {regionInputError && jsonIssue && <FieldError id={`${id}-json-error`}>{jsonIssueMessage(text, jsonIssue)}</FieldError>}
        </Field>
        <div className="session-actions">
          <Button type="button" variant="outline" onClick={applyJson}>{text("应用区域 JSON", "Apply area JSON", "Aplicar JSON del área", "範囲 JSON を適用")}</Button>
        </div>
      </>}
      <FieldDescription role="status" className={pending && regionInputError ? undefined : "invisible"}>{pendingMessage}</FieldDescription>
    </div>
  );
}
