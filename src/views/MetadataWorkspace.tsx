import { invoke, isTauri } from "../lib/invoke";
import { open, save } from "@tauri-apps/plugin-dialog";
import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { Button } from "@/components/ui/button";
import { MapillaryCredentialField } from "../components/MapillaryCredentialField";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import type { JobConfig } from "../lib/appStorage";
import { mapillaryProxyUrl } from "../lib/mapillaryProxy";
import type { Locale } from "../i18n";
import "./MetadataWorkspace.css";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

type Step = { name: string; [key: string]: unknown };
type Summary = { count: number; uniqueImages: number; sequenceCount: number; years: Record<string, number>; types: Record<string, number>; missingCoordinates: number; missingDates: number };
type Workspace = {
  workspaceDir: string; revision: string; summary: Summary; page: number; pageSize: number;
  manifest: { revisions: { id: string; createdAt: string; summary: Summary }[] };
  rows: Record<string, string | number | null>[]; points: [number, number][]; pointCount: number;
  files: Record<string, string>; recipe: Step[]; report: { name: string; before: number; after: number; removed: number }[];
};
type Progress = { stage?: string; completed?: number; total?: number; images?: number };
type FieldSpec = { key: string; label: string; type: "number" | "text" | "list" | "file" | "choice"; choices?: string[] };
type Operation = { name: string; labels: string[]; defaults: Step; fields: FieldSpec[] };
const numberField = (key: string): FieldSpec => ({ key, label: key, type: "number" });
const fileField = (key: string): FieldSpec => ({ key, label: key, type: "file" });
const textField = (key: string): FieldSpec => ({ key, label: key, type: "text" });
const operations: Operation[] = [
  { name: "normalize_fields", labels: ["规范字段", "Normalize fields", "Normalizar campos", "フィールドの正規化"], defaults: { name: "normalize_fields" }, fields: [] },
  { name: "deduplicate", labels: ["按影像 ID 去重", "Deduplicate image IDs", "Eliminar IDs duplicados", "画像 ID の重複除去"], defaults: { name: "deduplicate" }, fields: [] },
  { name: "remove_missing_fields", labels: ["必需字段筛选", "Required fields", "Campos obligatorios", "必須フィールド"], defaults: { name: "remove_missing_fields", required_fields: ["captured_at", "latitude", "longitude"] }, fields: [{ key: "required_fields", label: "required_fields", type: "list" }] },
  { name: "only_pano", labels: ["仅保留全景影像", "Panoramas only", "Solo panorámicas", "パノラマのみ"], defaults: { name: "only_pano" }, fields: [] },
  { name: "only_perspective", labels: ["仅保留普通影像", "Perspective images only", "Solo perspectiva", "通常画像のみ"], defaults: { name: "only_perspective" }, fields: [] },
  { name: "filter_year", labels: ["按年份筛选", "Filter years", "Filtrar años", "撮影年で絞り込み"], defaults: { name: "filter_year", years: [2024, 2025, 2026] }, fields: [{ key: "years", label: "years", type: "list" }] },
  { name: "filter_by_csv_points", labels: ["保留参考点附近影像", "Near reference points", "Cerca de puntos de referencia", "参照点の近傍"], defaults: { name: "filter_by_csv_points", csv_path: "", radius: 20, latitude_field: "latitude", longitude_field: "longitude" }, fields: [fileField("csv_path"), numberField("radius"), textField("latitude_field"), textField("longitude_field")] },
  { name: "filter_by_interval", labels: ["空间聚类采样", "Spatial cluster sampling", "Muestreo por grupos espaciales", "空間クラスタリング抽出"], defaults: { name: "filter_by_interval", interval: 50 }, fields: [numberField("interval")] },
  { name: "sample_by_frac", labels: ["按比例随机抽样", "Sample a fraction", "Muestrear una proporción", "割合でランダム抽出"], defaults: { name: "sample_by_frac", frac: 0.3, seed: 42 }, fields: [numberField("frac"), numberField("seed")] },
  { name: "sample_count", labels: ["按数量随机抽样", "Sample a count", "Muestrear una cantidad", "件数でランダム抽出"], defaults: { name: "sample_count", count: 100, seed: 42 }, fields: [numberField("count"), numberField("seed")] },
  { name: "sample_by_sequence", labels: ["每条 sequence 抽样", "Sample each sequence", "Muestrear cada sequence", "sequence ごとに抽出"], defaults: { name: "sample_by_sequence", sample_per_sequence: 3, seed: 42 }, fields: [numberField("sample_per_sequence"), numberField("seed")] },
  { name: "filter_by_random_sequence", labels: ["随机保留完整 sequence", "Sample whole sequences", "Muestrear sequences completas", "sequence 単位でランダム抽出"], defaults: { name: "filter_by_random_sequence", keep_count: 10, seed: 42 }, fields: [numberField("keep_count"), numberField("seed")] },
  { name: "filter_by_sequence_txt", labels: ["按 sequence 清单筛选", "Sequence list", "Lista de sequences", "sequence リストで絞り込み"], defaults: { name: "filter_by_sequence_txt", txt_path: "" }, fields: [fileField("txt_path")] },
  { name: "filter_by_labels", labels: ["按外部标签筛选", "External labels", "Etiquetas externas", "外部ラベルで絞り込み"], defaults: { name: "filter_by_labels", path: "", id_field: "matched_id", label_field: "response", value: "A", scope: "image", samples_per_sequence: 3 }, fields: [fileField("path"), textField("id_field"), textField("label_field"), textField("value"), { key: "scope", label: "scope", type: "choice", choices: ["image", "sequence"] }, numberField("samples_per_sequence")] },
];

const localeIndex: Record<Locale, number> = { zh: 0, en: 1, es: 2, ja: 3 };
const storageKey = "panoon.metadata.workspace.v1";

function PointMap({ points, active, bounds, onBounds, text }: {
  points: [number, number][]; active: boolean; bounds: number[]; onBounds: (value: number[]) => void; text: (zh: string, en: string, es: string, ja: string) => string;
}) {
  const element = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map>();
  const layer = useRef<L.LayerGroup>();
  const rectangle = useRef<L.Rectangle>();
  const draw = useRef<{ enabled: boolean; first: L.LatLng | null }>({ enabled: false, first: null });
  const [drawing, setDrawing] = useState(false);
  const callback = useRef(onBounds);
  callback.current = onBounds;
  useEffect(() => {
    const instance = L.map(element.current!, { preferCanvas: true }).setView([30, 10], 2);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap contributors" }).addTo(instance);
    map.current = instance;
    layer.current = L.layerGroup().addTo(instance);
    instance.on("click", (event: L.LeafletMouseEvent) => {
      if (!draw.current.enabled) return;
      if (!draw.current.first) { draw.current.first = event.latlng; return; }
      const region = L.latLngBounds(draw.current.first, event.latlng);
      callback.current([region.getWest(), region.getSouth(), region.getEast(), region.getNorth()]);
      draw.current = { enabled: false, first: null };
      setDrawing(false);
    });
    return () => { instance.remove(); map.current = undefined; };
  }, []);
  useEffect(() => {
    layer.current!.clearLayers();
    points.forEach((point) => L.circleMarker(point, { radius: 3, weight: 0, fillOpacity: 0.65 }).addTo(layer.current!));
    if (points.length) map.current!.fitBounds(L.latLngBounds(points), { padding: [20, 20], maxZoom: 18 });
  }, [points]);
  useEffect(() => {
    rectangle.current?.remove();
    const [west, south, east, north] = bounds;
    if (bounds.every(Number.isFinite) && west < east && south < north) {
      rectangle.current = L.rectangle([[south, west], [north, east]], { color: "#c06a30", weight: 2, fillOpacity: 0.05 }).addTo(map.current!);
    }
  }, [bounds]);
  useEffect(() => { if (active) requestAnimationFrame(() => map.current?.invalidateSize()); }, [active]);
  return <div className="metadata-map-panel">
    <div className="metadata-actions">
      <Button variant="outline" onClick={() => { draw.current = { enabled: !drawing, first: null }; setDrawing(!drawing); }}>
        {drawing ? text("在地图依次点击两个角点；再次点击此按钮取消", "Click two corners; click here to cancel", "Marque dos esquinas; pulse aquí para cancelar", "対角の 2 点を選択・ここでキャンセル") : text("绘制矩形范围", "Draw bounds", "Dibujar área", "矩形を描画")}
      </Button>
      <Button variant="outline" onClick={() => { const value = map.current!.getBounds(); onBounds([value.getWest(), value.getSouth(), value.getEast(), value.getNorth()]); }}>
        {text("使用当前地图范围", "Use map bounds", "Usar área visible", "表示範囲を使用")}
      </Button>
    </div>
    <div ref={element} className="metadata-map" aria-label={text("元信息点位地图", "Metadata point map", "Mapa de metadatos", "メタデータ地図")} />
  </div>;
}

const emptyPoints: [number, number][] = [];

export function MetadataWorkspace({ config, onSetConfig, language, active, onUseResult }: {
  config: JobConfig; onSetConfig: (updater: (current: JobConfig) => JobConfig) => void; language: Locale; active: boolean;
  onUseResult: (path: string, outputDir: string) => void;
}) {
  const index = localeIndex[language];
  const text = (zh: string, en: string, es: string, ja: string) => [zh, en, es, ja][index];
  const desktop = isTauri();
  const [directory, setDirectory] = useState(() => localStorage.getItem(storageKey) || "");
  const [bounds, setBounds] = useState<number[]>(config.mapillary.bbox || [0, 0, 0, 0]);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [steps, setSteps] = useState<Step[]>([{ name: "deduplicate" }]);
  const [operation, setOperation] = useState("filter_year");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState<Progress>({});
  const operationLabel = (name: string) => operations.find((value) => value.name === name)?.labels[index] || name;
  const fieldLabels: Record<string, string> = {
    required_fields: text("必需字段（逗号分隔）", "Required fields (comma separated)", "Campos obligatorios (comas)", "必須フィールド（カンマ区切り）"),
    years: text("年份（逗号分隔）", "Years (comma separated)", "Años (comas)", "撮影年（カンマ区切り）"),
    radius: text("搜索半径（米）", "Search radius (m)", "Radio de búsqueda (m)", "検索半径（m）"),
    interval: text("聚类邻域直径（米）", "Cluster neighborhood diameter (m)", "Diámetro del entorno (m)", "クラスタ近傍の直径（m）"),
    frac: text("保留比例（0–1）", "Fraction (0–1)", "Proporción (0–1)", "保持割合（0–1）"),
    seed: text("随机种子", "Random seed", "Semilla aleatoria", "乱数シード"),
    count: text("影像数量", "Image count", "Cantidad de imágenes", "画像件数"),
    sample_per_sequence: text("每条 sequence 的影像数量", "Images per sequence", "Imágenes por sequence", "sequence ごとの画像件数"),
    keep_count: text("保留 sequence 数量", "Sequences to keep", "Sequences a conservar", "保持する sequence 件数"),
    latitude_field: text("纬度字段", "Latitude field", "Campo latitud", "緯度フィールド"),
    longitude_field: text("经度字段", "Longitude field", "Campo longitud", "経度フィールド"),
    id_field: text("影像 ID 字段", "Image ID field", "Campo ID de imagen", "画像 ID フィールド"),
    label_field: text("标签字段", "Label field", "Campo de etiqueta", "ラベルフィールド"),
    value: text("保留的标签值", "Accepted label", "Etiqueta aceptada", "保持するラベル値"),
    scope: text("筛选单位", "Selection unit", "Unidad de selección", "選択単位"),
    samples_per_sequence: text("sequence 必须满足的标签数量", "Required labels per sequence", "Etiquetas requeridas por sequence", "sequence に必要なラベル件数"),
    csv_path: text("参考点 CSV", "Reference CSV", "CSV de referencia", "参照点 CSV"),
    txt_path: text("sequence TXT", "Sequence TXT", "TXT de sequences", "sequence TXT"),
    path: text("标签 JSON / CSV", "Label JSON / CSV", "Etiquetas JSON / CSV", "ラベル JSON / CSV"),
  };
  useEffect(() => {
    if (!busy || !desktop) return;
    let disposed = false;
    const timer = window.setInterval(() => {
      void invoke<Progress>("metadata_progress").then((value) => { if (!disposed) setProgress(value); }).catch((reason) => { if (!disposed) setError(String(reason)); });
    }, 500);
    return () => { disposed = true; clearInterval(timer); };
  }, [busy, desktop]);

  async function run(action: string, extra: Record<string, unknown> = {}) {
    setBusy(true); setError(""); setProgress({ stage: action });
    try {
      const result = await invoke<Workspace>("metadata_request", { request: {
        action, workspaceDir: directory, bbox: bounds, accessToken: config.mapillary.accessToken,
        workers: config.workers, timeoutSecs: config.requestTimeoutSecs, retries: config.metadataRetries,
        proxyUrl: mapillaryProxyUrl(config.mapillary.proxyPort), ...extra,
      } });
      setWorkspace(result); setDirectory(result.workspaceDir); localStorage.setItem(storageKey, result.workspaceDir);
      if (action === "inspect" && result.revision !== "raw" && !extra.page) setSteps(result.recipe);
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  }

  async function chooseDirectory() {
    const selected = await open({ directory: true, multiple: false });
    if (typeof selected === "string") { setDirectory(selected); setWorkspace(null); }
  }
  async function importFiles(folder: boolean) {
    const selected = await open({ directory: folder, multiple: !folder, filters: folder ? undefined : [{ name: "Metadata", extensions: ["json", "csv", "geojson"] }] });
    if (selected) await run("import", { inputPaths: Array.isArray(selected) ? selected : [selected] });
  }
  function updateStep(position: number, key: string, value: unknown) {
    setSteps((current) => current.map((step, item) => item === position ? { ...step, [key]: value } : step));
  }
  function moveStep(position: number, target: number) {
    setSteps((current) => { const result = [...current]; [result[position], result[target]] = [result[target], result[position]]; return result; });
  }
  function preparedSteps() {
    return steps.map((step) => {
      const result = { ...step };
      for (const field of operations.find((item) => item.name === step.name)?.fields || []) {
        if (field.type === "list" && typeof result[field.key] === "string") {
          const values = (result[field.key] as string).split(/[,，\s]+/).filter(Boolean);
          result[field.key] = field.key === "years" ? values.map(Number) : values;
        }
      }
      return result;
    });
  }
  async function loadRecipe() {
    const path = await open({ multiple: false, filters: [{ name: "JSON", extensions: ["json"] }] });
    if (typeof path !== "string") return;
    const value: unknown = JSON.parse(await invoke<string>("read_text_file", { path }));
    if (!Array.isArray(value) || value.some((step) => !step || typeof step !== "object" || !operations.some((item) => item.name === step.name))) {
      throw new Error(text("处理方案需要包含有效的步骤数组", "A recipe must contain valid processing steps", "La receta debe contener pasos válidos", "有効な処理ステップの配列が必要です"));
    }
    setSteps(value as Step[]);
  }
  async function saveRecipe() {
    const path = await save({ defaultPath: "recipe.json", filters: [{ name: "JSON", extensions: ["json"] }] });
    if (path) await invoke("write_text_file", { path, contents: JSON.stringify(preparedSteps(), null, 2) });
  }
  function useResult() {
    if (!workspace) return;
    onUseResult(workspace.files.json, `${workspace.workspaceDir}/downloads/${workspace.revision}`);
  }

  return <section className="metadata-workspace" aria-label={text("Mapillary 元信息", "Mapillary metadata", "Metadatos de Mapillary", "Mapillary メタデータ")}>
    {!desktop && <Card className="metadata-notice" size="sm"><CardContent>{text("元信息获取和处理通过桌面应用或 CLI 运行。", "Use the desktop app or CLI to collect and process metadata.", "Use la aplicación de escritorio o CLI para obtener y procesar metadatos.", "メタデータの取得と処理にはデスクトップアプリまたは CLI を使用してください。")}</CardContent></Card>}
    <div className="metadata-flow"><Badge variant="outline">1 · {text("获取元信息", "Collect metadata", "Obtener metadatos", "メタデータ取得")}</Badge><Badge variant="outline">2 · {text("处理元信息", "Process metadata", "Procesar metadatos", "メタデータ処理")}</Badge><Badge variant="outline">3 · {text("下载影像", "Download images", "Descargar imágenes", "画像ダウンロード")}</Badge></div>
    <fieldset disabled={busy || !desktop} className="metadata-fieldset">
      <legend className="sr-only">1 · {text("获取元信息或打开数据集", "Collect or open a dataset", "Obtener o abrir un conjunto", "データセットの取得・読み込み")}</legend>
      <Card className="metadata-card" size="sm">
      <CardHeader><CardTitle>1 · {text("获取元信息或打开数据集", "Collect or open a dataset", "Obtener o abrir un conjunto", "データセットの取得・読み込み")}</CardTitle></CardHeader>
      <CardContent className="metadata-card-content">
      <label>{text("数据集目录", "Dataset directory", "Carpeta del conjunto", "データセットフォルダー")}<div className="metadata-path"><Input value={directory} onChange={(event) => { setDirectory(event.target.value); setWorkspace(null); }} /><Button variant="outline" onClick={() => void chooseDirectory().catch((reason) => setError(String(reason)))}>{text("选择目录", "Choose folder", "Elegir carpeta", "フォルダー選択")}</Button></div></label>
      <p className="muted">{text("每个区域使用独立目录。原始点位与每次处理结果均保留，关闭程序后可以重新打开。", "Use a directory for each area. Original data and every processing result remain available after reopening.", "Use una carpeta por área. Se conservan los datos originales y cada resultado.", "範囲ごとにフォルダーを指定します。元データと各処理結果は再起動後も利用できます。")}</p>
      <div className="metadata-actions">
        <Button variant="outline" disabled={!directory} onClick={() => void run("inspect")}>{text("打开已有数据集", "Open dataset", "Abrir conjunto", "データセットを開く")}</Button>
        <Button variant="outline" disabled={!directory || !!workspace} onClick={() => void importFiles(false).catch((reason) => setError(String(reason)))}>{text("导入元信息文件", "Import metadata files", "Importar metadatos", "メタデータファイルを取り込む")}</Button>
        <Button variant="outline" disabled={!directory || !!workspace} onClick={() => void importFiles(true).catch((reason) => setError(String(reason)))}>{text("导入 JSON 文件夹", "Import JSON folder", "Importar carpeta JSON", "JSON フォルダーを取り込む")}</Button>
      </div>
      <div className="metadata-fields">
        <MapillaryCredentialField language={language} />
        <label>{text("代理端口（可选）", "Proxy port (optional)", "Puerto proxy (opcional)", "プロキシポート（任意）")}<Input type="number" min={1} max={65535} value={config.mapillary.proxyPort ?? ""} onChange={(event) => onSetConfig((current) => ({ ...current, mapillary: { ...current.mapillary, proxyPort: event.target.value === "" ? null : Number(event.target.value) } }))} /></label>
      </div>
      <div className="metadata-fields metadata-bounds">{[text("西侧经度", "West", "Oeste", "西端経度"), text("南侧纬度", "South", "Sur", "南端緯度"), text("东侧经度", "East", "Este", "東端経度"), text("北侧纬度", "North", "Norte", "北端緯度")].map((label, position) => <label key={position}>{label}<Input type="number" step="any" value={Number.isNaN(bounds[position]) ? "" : bounds[position]} onChange={(event) => setBounds(bounds.map((value, item) => item === position ? event.target.value === "" ? NaN : Number(event.target.value) : value))} /></label>)}</div>
      <Button disabled={!directory || !!workspace} onClick={() => void run("fetch")}>{text("获取元信息 / 继续获取", "Collect / resume metadata", "Obtener / reanudar metadatos", "メタデータ取得・再開")}</Button>
      <p className="muted">{text("此操作保存点位与元信息。影像下载在第三步启动。Token 仅在当前会话使用，也支持 MAPILLARY_ACCESS_TOKEN。", "This saves locations and metadata. Start image downloads in step 3. Token is session-only; MAPILLARY_ACCESS_TOKEN is supported.", "Guarda puntos y metadatos. Las imágenes se descargan en el paso 3. Token de sesión o MAPILLARY_ACCESS_TOKEN.", "地点とメタデータを保存します。画像取得は手順 3 で開始します。Token はセッション内のみ保持し、MAPILLARY_ACCESS_TOKEN にも対応します。")}</p>
      </CardContent>
      </Card>
    </fieldset>
    {busy && <Card className="metadata-notice" size="sm" role="status"><CardContent className="metadata-notice-content"><span>{progress.stage} · {progress.completed ?? 0} / {progress.total ?? "…"} · {progress.images ?? 0} {text("条影像记录", "image records", "registros", "画像レコード")}</span><Button variant="outline" onClick={() => void invoke("cancel_metadata").catch((reason) => setError(String(reason)))}>{text("取消任务", "Cancel", "Cancelar", "キャンセル")}</Button></CardContent></Card>}
    {error && <Card className="metadata-error" size="sm" role="alert"><CardContent className="metadata-error-content">{error}</CardContent></Card>}
    <PointMap points={workspace?.points || emptyPoints} active={active} bounds={bounds} onBounds={setBounds} text={text} />
    <fieldset disabled={busy || !desktop || !workspace} className="metadata-fieldset">
      <legend className="sr-only">2 · {text("处理元信息", "Process metadata", "Procesar metadatos", "メタデータ処理")}</legend>
      <Card className="metadata-card" size="sm">
      <CardHeader><CardTitle>2 · {text("处理元信息", "Process metadata", "Procesar metadatos", "メタデータ処理")}</CardTitle></CardHeader>
      <CardContent className="metadata-card-content">
      <p className="muted">{text("步骤从上到下执行，每次均以原始数据为输入，并保存独立结果。", "Steps run in order from the original data and save a separate result each time.", "Los pasos se ejecutan en orden sobre los datos originales y guardan un resultado independiente.", "元データに対して上から順に処理し、毎回独立した結果を保存します。")}</p>
      <div className="metadata-actions"><Button variant="outline" onClick={() => void loadRecipe().catch((reason) => setError(String(reason)))}>{text("加载处理方案", "Load recipe", "Cargar receta", "処理設定を読み込む")}</Button><Button variant="outline" onClick={() => void saveRecipe().catch((reason) => setError(String(reason)))}>{text("保存处理方案", "Save recipe", "Guardar receta", "処理設定を保存")}</Button></div>
      {steps.map((step, position) => {
        const definition = operations.find((value) => value.name === step.name);
        return <Card className="metadata-step" size="sm" key={position}><CardContent className="metadata-step-content">
          <div className="metadata-step-title"><strong>{position + 1}. {operationLabel(step.name)}</strong><div className="metadata-actions">
            <Button variant="ghost" disabled={position === 0} onClick={() => moveStep(position, position - 1)} aria-label={text("向上移动", "Move up", "Subir", "上へ")}>↑</Button>
            <Button variant="ghost" disabled={position === steps.length - 1} onClick={() => moveStep(position, position + 1)} aria-label={text("向下移动", "Move down", "Bajar", "下へ")}>↓</Button>
            <Button variant="ghost" onClick={() => setSteps(steps.filter((_, item) => item !== position))}>{text("移除", "Remove", "Eliminar", "削除")}</Button>
          </div></div>
          <div className="metadata-fields">{definition?.fields.map((field) => <label key={field.key}>{fieldLabels[field.key] || field.label}
            {field.type === "choice" ? <Select value={String(String(step[field.key]))} onValueChange={(value) => updateStep(position, field.key, value)}><SelectTrigger className={"w-full min-w-0 " + ("source-select")}><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>{field.choices!.map((value) => <SelectItem key={value} value={String(value)}>{value}</SelectItem>)}</SelectGroup></SelectContent></Select> : <div className="metadata-path">
              <Input type={field.type === "number" ? "number" : "text"} step="any" value={Array.isArray(step[field.key]) ? (step[field.key] as unknown[]).join(", ") : String(step[field.key] ?? "")}
                onChange={(event) => updateStep(position, field.key, field.type === "number" ? Number(event.target.value) : event.target.value)} />
              {field.type === "file" && <Button variant="outline" onClick={() => void open({ multiple: false }).then((path) => { if (typeof path === "string") updateStep(position, field.key, path); }).catch((reason) => setError(String(reason)))}>{text("选择文件", "Browse", "Examinar", "参照")}</Button>}
            </div>}
          </label>)}</div>
          {step.name === "filter_by_interval" && <p className="muted">{text("使用 DBSCAN 连通聚类，每组保留一张。相邻点可以形成连续的长分组。", "DBSCAN keeps one image per connected cluster. Neighboring points can form long connected groups.", "DBSCAN conserva una imagen por grupo conectado. Puntos vecinos pueden formar grupos largos.", "DBSCAN の連結クラスタごとに 1 枚保持します。隣接点が長いグループを形成する場合があります。")}</p>}
          {step.name === "filter_by_labels" && <p className="muted">{text("sequence 模式要求同一 sequence 的指定数量标签全部匹配，然后保留该 sequence 在当前数据中的全部影像。", "Sequence mode requires the specified number of matching labels, then keeps all current images in that sequence.", "El modo sequence requiere la cantidad indicada de etiquetas coincidentes y conserva sus imágenes actuales.", "sequence モードは指定件数のラベルがすべて一致した sequence の現在の画像を保持します。")}</p>}
        </CardContent></Card>;
      })}
      <div className="metadata-actions"><Select value={String(operation)} onValueChange={(value) => setOperation(value)}><SelectTrigger className={"w-full min-w-0 " + ("source-select")}><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>{operations.map((item) => <SelectItem key={item.name} value={String(item.name)}>{item.labels[index]}</SelectItem>)}</SelectGroup></SelectContent></Select><Button variant="outline" onClick={() => setSteps([...steps, { ...operations.find((item) => item.name === operation)!.defaults }])}>{text("添加步骤", "Add step", "Añadir paso", "処理を追加")}</Button><Button onClick={() => void run("process", { steps: preparedSteps() })}>{text("执行处理并保存结果", "Process and save result", "Procesar y guardar", "処理して結果を保存")}</Button></div>
      </CardContent>
      </Card>
    </fieldset>
    {workspace && <Card className="metadata-card" size="sm">
      <CardHeader><CardTitle>3 · {text("检查结果并下载影像", "Review and download images", "Revisar y descargar imágenes", "結果の確認と画像ダウンロード")}</CardTitle></CardHeader>
      <CardContent className="metadata-card-content">
      <label>{text("当前查看的数据", "Current data", "Datos actuales", "表示データ")}<Select disabled={busy} value={String(workspace.revision)} onValueChange={(value) => void run("inspect", { revision: value })}><SelectTrigger className={"w-full min-w-0 " + ("source-select")}><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
        <SelectItem value={"raw"}>{text("原始点位", "Original points", "Puntos originales", "元の地点")}</SelectItem>
        {workspace.manifest.revisions.map((revision) => <SelectItem key={revision.id} value={String(revision.id)}>{new Date(revision.createdAt).toLocaleString(language)} · {revision.summary.count}</SelectItem>)}
      </SelectGroup></SelectContent></Select></label>
      <div className="metadata-statistics"><strong>{workspace.summary.count.toLocaleString()} {text("条记录", "records", "registros", "件")}</strong><span>{workspace.summary.uniqueImages.toLocaleString()} ID</span><span>{workspace.summary.sequenceCount.toLocaleString()} sequence</span><span>{Object.entries(workspace.summary.types).map(([key, value]) => `${key}: ${value}`).join(" · ")}</span></div>
      <p>{text("拍摄年份", "Capture years", "Años de captura", "撮影年")}: {Object.entries(workspace.summary.years).map(([key, value]) => `${key}: ${value}`).join(" · ")}</p>
      <p className="muted">{text("缺少坐标", "Missing coordinates", "Sin coordenadas", "座標なし")}: {workspace.summary.missingCoordinates} · {text("缺少时间", "Missing date", "Sin fecha", "日時なし")}: {workspace.summary.missingDates} · {text("地图显示点位", "Points shown on map", "Puntos en el mapa", "地図上の点")}: {workspace.points.length} / {workspace.pointCount}</p>
      {workspace.report.length > 0 && <ol>{workspace.report.map((report, position) => <li key={position}>{operationLabel(report.name)}: {report.before} → {report.after}</li>)}</ol>}
      <div className="metadata-table"><Table><TableHeader><TableRow>{["source_id", "longitude", "latitude", "captured_at", "image_type", "sequence_id"].map((key) => <TableHead key={key}>{key}</TableHead>)}</TableRow></TableHeader><TableBody>{workspace.rows.map((row, position) => <TableRow key={position}>{["source_id", "longitude", "latitude", "captured_at", "image_type", "sequence_id"].map((key) => <TableCell key={key}>{key === "captured_at" && row[key] ? new Date(Number(row[key])).toISOString().slice(0, 10) : String(row[key] ?? "—")}</TableCell>)}</TableRow>)}</TableBody></Table></div>
      <div className="metadata-actions"><Button variant="outline" disabled={busy || workspace.page === 1} onClick={() => void run("inspect", { revision: workspace.revision, page: workspace.page - 1 })}>{text("上一页", "Previous", "Anterior", "前へ")}</Button><span>{workspace.page} / {Math.max(1, Math.ceil(workspace.summary.count / workspace.pageSize))}</span><Button variant="outline" disabled={busy || workspace.page * workspace.pageSize >= workspace.summary.count} onClick={() => void run("inspect", { revision: workspace.revision, page: workspace.page + 1 })}>{text("下一页", "Next", "Siguiente", "次へ")}</Button></div>
      <div className="metadata-actions"><Button disabled={busy || workspace.summary.count === 0} onClick={useResult}>{text("将当前结果用于影像下载", "Use this result for image download", "Descargar imágenes de este resultado", "この結果で画像をダウンロード")}</Button><Button variant="outline" onClick={() => void invoke("open_path", { path: workspace.files.json.replace(/[\\/][^\\/]+$/, "") }).catch((reason) => setError(String(reason)))}>{text("打开导出目录", "Open exports", "Abrir exportaciones", "出力フォルダーを開く")}</Button></div>
      <p className="muted">JSON · CSV · GeoJSON · IDs TXT · sequence TXT · {text("统计与处理记录", "Statistics and processing records", "Estadísticas y registro de procesamiento", "統計と処理記録")}</p>
      <p className="metadata-path-text">{workspace.files.json}</p>
      </CardContent>
    </Card>}
  </section>;
}
