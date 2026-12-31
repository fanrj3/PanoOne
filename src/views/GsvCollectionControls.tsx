import { useEffect, useId, useRef, type Dispatch, type SetStateAction } from "react";
import { Input } from "@/components/ui/input";
import { REGION_PLANNER, QUERY_UNIT_PLANNER, type GsvCollectionSettings } from "../models/metadataSession";
import type { Text } from "./sessionWorkspaceText";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldLabel } from "@/components/ui/field";
import { HelpTip } from "./SessionIndicators";

export function GsvCollectionControls({ text, settings, setSettings, distance, setDistance,
  includeHistory, setIncludeHistory, outdoorOnly, setOutdoorOnly, disabled = false }: {
    text: Text; settings: GsvCollectionSettings; setSettings: Dispatch<SetStateAction<GsvCollectionSettings>>;
    distance: number; setDistance: Dispatch<SetStateAction<number>>;
    includeHistory: boolean; setIncludeHistory: Dispatch<SetStateAction<boolean>>; disabled?: boolean;
    outdoorOnly: boolean; setOutdoorOnly: Dispatch<SetStateAction<boolean>>;
  }) {
  const id = useId();
  const intervals = useRef({ tile: 463, sample: 100 });
  const regionBoundary = settings.collectionPlannerVersion !== QUERY_UNIT_PLANNER;
  const includeLinkedHistory = settings.collectionMode === "sample" && includeHistory;
  const restrictLabel = includeLinkedHistory
    ? text("按边界筛选主图与邻接影像", "Filter current and adjacent images by area", "Filtrar imágenes actuales y adyacentes por área", "現在と隣接の画像を範囲で絞り込む")
    : text("仅保留区域内影像", "Only keep images inside the area", "Solo imágenes dentro del área", "範囲内の画像のみ保存");
  const collectionHelp = settings.collectionMode === "sample"
    ? regionBoundary
      ? text("此批次按搜索半径和区域边界筛选影像，并保留符合条件的历史记录。", "This batch filters images by radius and area boundaries and retains the matching history.", "Este lote filtra las imágenes por radio de búsqueda y límites del área, y conserva el historial que cumple las condiciones.", "このバッチは検索半径と範囲の境界で画像を絞り込み、条件に合う履歴を保持します。")
      : text("采样点位于区域内。搜索半径内的街景可位于区域外。", "Sample points stay within the area. Images within the search radius may lie outside it.", "Los puntos de muestreo quedan dentro del área. Las imágenes dentro del radio de búsqueda pueden quedar fuera de ella.", "採取地点は範囲内に置かれます。検索半径内の画像は範囲外にある場合があります。")
    : regionBoundary
      ? text("此批次按边界筛选瓦片返回的街景。有效间隔取决于当地瓦片尺寸。", "This batch filters returned imagery by the area boundary. Effective spacing follows local tile size.", "Este lote filtra las imágenes devueltas por el límite del área. La separación efectiva depende del tamaño local de las teselas.", "このバッチは返された画像を範囲の境界で絞り込みます。実際の間隔は地域のタイルサイズによって決まります。")
      : text("有效间隔取决于当地瓦片尺寸。范围外的瓦片影像也会保留，拍摄日期可能缺失。", "Effective spacing follows local tile size. Imagery outside the area can be retained, and capture dates can be unavailable.", "La separación efectiva depende del tamaño local de las teselas. Se pueden conservar imágenes fuera del área y puede faltar la fecha de captura.", "実際の間隔は地域のタイルサイズによって決まります。範囲外のタイル画像も保持され、撮影日が取得できない場合があります。");
  useEffect(() => { intervals.current[settings.collectionMode] = distance; }, [distance, settings.collectionMode]);
  return <>
    <div className="session-fields">
      <Field><div className="flex items-center gap-1">
        <FieldLabel htmlFor={`${id}-mode`}>{text("采集模式", "Collection mode", "Modo de recopilación", "取得モード")}</FieldLabel>
        <HelpTip label={collectionHelp} name={text("采集模式", "Collection mode", "Modo de recopilación", "取得モード")} />
      </div><Select disabled={disabled} value={String(settings.collectionMode)} onValueChange={(value) => { const collectionMode = value as "tile" | "sample";
          setSettings(current => ({ ...current, collectionMode })); setDistance(intervals.current[collectionMode]); }}><SelectTrigger id={`${id}-mode`} className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
        <SelectItem value={"tile"}>{text("瓦片采集", "Tile collection", "Recopilación por teselas", "タイル単位で取得")}</SelectItem>
        <SelectItem value={"sample"}>{text("采样点采集", "Sample point collection", "Recopilación por puntos de muestreo", "採取地点で取得")}</SelectItem>
      </SelectGroup></SelectContent></Select></Field>
      <label>{settings.collectionMode === "tile" ? text("瓦片目标间隔（米）", "Target tile spacing (meters)", "Separación objetivo de teselas (metros)", "タイルの目標間隔（m）") : text("采样点间隔（米）", "Sample spacing (meters)", "Separación de muestreo (metros)", "採取地点の間隔（m）")}
        <Input type="number" min={10} max={5000} value={distance} disabled={disabled} onChange={event => setDistance(Number(event.target.value))} /></label>
      {settings.collectionMode === "sample" && <label>{text("搜索半径", "Search radius", "Radio de búsqueda", "検索半径")}<Select disabled={disabled} value={String(settings.radiusMultiplier)} onValueChange={(value) => setSettings(current => ({ ...current, radiusMultiplier: Number(value) }))}><SelectTrigger className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
        {[0.5, 1, 2].map(value => <SelectItem key={value} value={String(value)}>{value} × {text("采样间隔", "sample spacing", "separación de muestreo", "採取間隔")} · {distance * value} m</SelectItem>)}
      </SelectGroup></SelectContent></Select></label>}
    </div>
    <Field orientation="horizontal" data-disabled={disabled} className="items-center">
      <Checkbox id={id + "-boundary"} disabled={disabled} checked={regionBoundary}
        onCheckedChange={checked => setSettings(current => ({ ...current, collectionPlannerVersion: checked === true ? REGION_PLANNER : QUERY_UNIT_PLANNER }))} />
      <FieldLabel htmlFor={id + "-boundary"}>{restrictLabel}</FieldLabel>
      <HelpTip name={restrictLabel} label={includeLinkedHistory ? text(
        "历史影像随主图保留，拍摄位置可能在边界外。",
        "Historical images follow the current panorama and may have been captured outside the boundary.",
        "Las imágenes históricas siguen al panorama actual y pueden estar fuera del área.",
        "過去の画像は現在のパノラマに紐づくため、撮影位置が範囲外の場合があります。"
      ) : text(
        "关闭后会保留整块瓦片或搜索半径内的结果，可能包含区域外的点位。",
        "Turn off to include results from whole tiles or search radii, including points outside the area.",
        "Desactiva esta opción para conservar las teselas o los radios de búsqueda completos, incluidos los puntos fuera del área.",
        "オフにすると、タイル全体または検索半径内の範囲外の地点も含めます。"
      )} />
    </Field>
    {settings.collectionMode === "sample" && (
      <div className="session-fields session-sample-options">
        <Field orientation="horizontal" data-disabled={disabled}><Checkbox id={`${id}-history`} checked={includeHistory} disabled={disabled} onCheckedChange={checked => setIncludeHistory(checked === true)} /><FieldLabel htmlFor={`${id}-history`}>{text("包含历史影像", "Include historical images", "Incluir imágenes históricas", "過去の画像を含める")}</FieldLabel></Field>
        <Field orientation="horizontal" data-disabled={disabled}><Checkbox id={`${id}-adjacent`} checked={settings.includeAdjacent} disabled={disabled} onCheckedChange={checked => setSettings(current => ({ ...current, includeAdjacent: checked === true }))} /><FieldLabel htmlFor={`${id}-adjacent`}>{text("包含邻接影像", "Include adjacent images", "Incluir imágenes adyacentes", "隣接画像を含める")}</FieldLabel></Field>
        <Field orientation="horizontal" data-disabled={disabled}><Checkbox id={`${id}-outdoor`} checked={outdoorOnly} disabled={disabled} onCheckedChange={checked => setOutdoorOnly(checked === true)} /><FieldLabel htmlFor={`${id}-outdoor`}>{text("仅包含室外影像", "Outdoor images only", "Solo imágenes exteriores", "屋外画像のみ")}</FieldLabel></Field>
      </div>
    )}
  </>;
}
