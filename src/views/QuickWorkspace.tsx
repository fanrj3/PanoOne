import { invoke, isTauri } from "../lib/invoke";
import { DeleteButton } from "@/components/ui/delete-button";
import { deleteConfirmLabels } from "@/lib/deleteConfirmLabels";
import { open, save } from "@tauri-apps/plugin-dialog";
import { ArrowRight, CheckCircle2, ChevronDown, Download, FileJson, ListFilter, MapPinned, Play, Save, Workflow, Zap } from "lucide-react";
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import type { Locale } from "../i18n";
import type { JobConfig } from "../lib/appStorage";
import { autoImportMap, IMPORT_TARGETS } from "../lib/importMapping";
import { resolveNetworkProxy } from "../lib/networkProxy";
import { parseRegionGeometry, regionBounds, regionCounts, type RegionGeometry } from "../lib/regionGeometry";
import {
  metadataFieldVisible, prepareMetadataSteps,
  type MetadataOperation, type MetadataProvider, type MetadataStep,
} from "../models/metadataSession";
import type { DownloadViewProps } from "./DownloadView";
import { DownloadView } from "./DownloadView";
import {
  emptyPoints, regionAreaKm2, regionCoordinatesFromPayload, regionPayload, SessionMap, type RangeMode,
} from "./SessionWorkspace";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { MapillaryCredentialField } from "../components/MapillaryCredentialField";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import "./QuickWorkspace.css";
import { DEFAULT_GSV_COLLECTION_SETTINGS, gsvCollectionRequest } from "../models/metadataSession";
import { GsvCollectionControls } from "./GsvCollectionControls";
import { GsvCollectionPreview, type GsvCollectionPlanPreview } from "./GsvCollectionPreview";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

/**
 * 0.3.1 Quick Start（壳内页面）：文件基的无状态流程。
 * 元信息爬取（区域划定 + 采样距离，完整功能）· 处理（操作链）· 下载（外部下载组件）。
 * 与项目的区别：没有项目状态，一切输入输出都是单独文件。
 * 0.4.3: 已从产品隐藏（App 不再引用）；保留代码待后续重新设计。
 */

export type QuickWorkspaceProps = {
  activeView: "area" | "metadata" | "download";
  language: Locale;
  config: JobConfig;
  onSetConfig: Dispatch<SetStateAction<JobConfig>>;
  serviceUrl: string;
  onBeforeFetch: () => Promise<void>;
  onShowError: (error: unknown) => void;
  onNavigate: (view: "area" | "metadata" | "download") => void;
  downloadViewProps: DownloadViewProps | null;
};

const QUICK_FORMATS = ["json", "jsonl", "csv", "geojson", "txt"] as const;

export function QuickWorkspace({ activeView, language, config, onSetConfig, serviceUrl, onBeforeFetch, onShowError, onNavigate, downloadViewProps }: QuickWorkspaceProps) {
  const text = (zh: string, en: string, es = en, ja = en) => ({ zh, en, es, ja }[language]);
  const [provider, setProvider] = useState<MetadataProvider>(config.provider);
  const [rangeMode, setRangeMode] = useState<RangeMode>("map-rectangle");
  const [bounds, setBounds] = useState(["", "", "", ""]);
  const [coordinateText, setCoordinateText] = useState("");
  const [regionGeometry, setRegionGeometry] = useState<RegionGeometry | null>(null);
  const [regionInputError, setRegionInputError] = useState("");
  const [distance, setDistance] = useState(463);
  const [gsvCollection, setGsvCollection] = useState(DEFAULT_GSV_COLLECTION_SETTINGS);
  const [collectionPreview, setCollectionPreview] = useState<GsvCollectionPlanPreview | null>(null);
  const [outdoorOnly, setOutdoorOnly] = useState(true);
  const [includeHistory, setIncludeHistory] = useState(true);
  const [crawling, setCrawling] = useState(false);
  const [crawlResult, setCrawlResult] = useState<{ count: number; outputPath: string } | null>(null);
  const [files, setFiles] = useState<string[]>(() => config.inputPaths.slice());
  const [probe, setProbe] = useState<{ columns: string[]; sample: Record<string, string> } | null>(null);
  const [columnMap, setColumnMap] = useState<Record<string, string>>({});
  const [operations, setOperations] = useState<MetadataOperation[]>([]);
  const [steps, setSteps] = useState<MetadataStep[]>([]);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<{ count: number; outputPath: string; report: Array<Record<string, number>> } | null>(null);

  async function adoptOutputFile(path: string) {
    setFiles(path ? [path] : []);
    setProbe(null);
    setColumnMap({});
    onSetConfig((current) => ({ ...current, provider, inputPaths: path ? [path] : [], inlinePanoids: "" }));
    if (!path || !isTauri()) return;
    try {
      const info = await invoke<{ columns?: string[]; sample?: Record<string, string> }>("metadata_request", { request: { action: "session_file_columns", path } });
      const columns = Array.isArray(info?.columns) ? info.columns : [];
      setProbe({ columns, sample: info?.sample ?? {} });
      setColumnMap(autoImportMap(columns));
    } catch {
      // The file is still a valid next-step input even when probing is unavailable.
    }
  }

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void invoke<{ operations: MetadataOperation[] }>("metadata_request", { request: { action: "operations", provider } })
      .then((value) => { if (!cancelled) setOperations(value.operations ?? []); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [provider]);

  function regionFromBounds() {
    const values = bounds.map((value) => value.trim() ? Number(value) : NaN);
    const [west, south, east, north] = values;
    if (!values.every(Number.isFinite) || west >= east || south >= north) throw new Error(text("请输入有效的西、南、东、北边界", "Enter valid west, south, east and north bounds."));
    return parseRegionGeometry([west, south, east, north]);
  }

  function readyRegion(): RegionGeometry {
    if (!regionGeometry || regionInputError) throw new Error(regionInputError || text("请提供有效的区域范围。", "Provide a valid region geometry."));
    return parseRegionGeometry(regionGeometry);
  }

  const hasRegion = Boolean(regionGeometry) && !regionInputError;

  function updateRegion(value: RegionGeometry | null) {
    setRegionGeometry(value);
    setCoordinateText(value ? JSON.stringify(value, null, 2) : "");
    setBounds(value ? regionBounds(value).map(String) : ["", "", "", ""]);
    setRegionInputError("");
  }

  async function openRegionJson() {
    try {
      if (!isTauri()) throw new Error(text("浏览器预览无法打开区域文件，请使用桌面应用。", "Opening a region file requires the desktop app."));
      const path = await open({ multiple: false, filters: [{ name: "Region JSON", extensions: ["json", "geojson"] }] });
      if (typeof path !== "string" || !path) return;
      const parsed = regionCoordinatesFromPayload(JSON.parse(await invoke<string>("read_text_file", { path })));
      updateRegion(parsed);
      setRangeMode("map-polygon");
    } catch (error) {
      onShowError(error);
    }
  }

  async function saveRegionJson() {
    if (!hasRegion || !regionGeometry || !isTauri()) return;
    try {
      const path = await save({ defaultPath: "panoon-region.geojson", filters: [{ name: "Region JSON", extensions: ["geojson", "json"] }] });
      if (typeof path !== "string" || !path) return;
      await invoke("write_text_file", { path, contents: regionPayload(regionGeometry) });
    } catch (error) {
      onShowError(error);
    }
  }

  async function crawlAndSave() {
    if (!isTauri()) throw new Error(text("爬取需要在桌面应用中进行。", "Collecting requires the desktop app."));
    const region = readyRegion();
    const suggested = `panoon-metadata-${new Date().toISOString().slice(0, 10)}.json`;
    const outputPath = await save({ defaultPath: suggested, filters: [{ name: "Metadata", extensions: ["json", "jsonl", "csv", "geojson", "txt"] }] });
    if (typeof outputPath !== "string" || !outputPath) return;
    setCrawling(true);
    setCrawlResult(null);
    try {
      if (provider === "google") await onBeforeFetch();
      const value = await invoke<{ count: number; outputPath: string }>("metadata_request", {
        request: {
          action: "quick_fetch", provider, regionGeometry: region, outputPath,
          crawlingDistanceMeters: distance, outdoorOnly, includeHistory, serviceUrl,
          ...(provider === "google" ? gsvCollectionRequest(gsvCollection, distance, includeHistory) : {}),
          workers: config.workers, timeoutSecs: config.requestTimeoutSecs, retries: config.metadataRetries,
          accessToken: config.mapillary.accessToken, proxyUrl: await resolveNetworkProxy(config.network),
        },
      });
      const next = { count: value.count ?? 0, outputPath: value.outputPath ?? outputPath };
      setCrawlResult(next);
      await adoptOutputFile(next.outputPath);
    } catch (error) {
      onShowError(error);
    } finally {
      setCrawling(false);
    }
  }

  async function chooseFiles() {
    // Outside the desktop app the button is disabled and says why.
    if (!isTauri()) return;
    try {
      const paths = await open({ multiple: true, filters: [{ name: "Metadata", extensions: ["json", "jsonl", "csv", "geojson", "txt"] }] });
      if (!paths) return;
      const list = (Array.isArray(paths) ? paths : [paths]).filter((item): item is string => typeof item === "string");
      setFiles(list);
      setResult(null);
      if (list.length) {
        const info = await invoke<{ columns?: string[]; sample?: Record<string, string> }>("metadata_request", {
          request: { action: "session_file_columns", path: list[0] },
        });
        setProbe({ columns: Array.isArray(info?.columns) ? info.columns : [], sample: info?.sample ?? {} });
        setColumnMap(autoImportMap(Array.isArray(info?.columns) ? info.columns : []));
      }
    } catch (error) {
      onShowError(error);
    }
  }

  async function exportFile() {
    // The button stays disabled until input files are chosen.
    if (!files.length) return;
    const stem = (files[0].split(/[\\/]/).pop() ?? "metadata").replace(/\.[^.]+$/, "");
    const outputPath = await save({
      defaultPath: `${stem}-export.json`,
      filters: [{ name: "Metadata", extensions: ["json", "jsonl", "csv", "geojson", "txt"] }],
    });
    if (typeof outputPath !== "string" || !outputPath) return;
    setRunning(true);
    try {
      const value = await invoke<{ count: number; outputPath: string }>("metadata_request", {
        request: {
          action: "quick_export", provider, inputPaths: files,
          columnMap: Object.keys(columnMap).length ? columnMap : undefined, outputPath,
        },
      });
      const next = { count: value.count ?? 0, outputPath: value.outputPath ?? outputPath, report: [] };
      setResult(next);
      await adoptOutputFile(next.outputPath);
    } catch (error) {
      onShowError(error);
    } finally {
      setRunning(false);
    }
  }

  function updateStep(position: number, key: string, value: unknown) {
    setSteps((current) => current.map((step, index) => index === position ? { ...step, [key]: value } : step));
  }

  async function runProcess() {
    // The button stays disabled until input files are chosen.
    if (!files.length) return;
    const suggested = `${(files[0].split(/[\\/]/).pop() ?? "metadata").replace(/\.[^.]+$/, "")}-processed.json`;
    const outputPath = await save({ defaultPath: suggested, filters: [{ name: "JSON", extensions: ["json"] }] });
    if (typeof outputPath !== "string" || !outputPath) return;
    setRunning(true);
    try {
      const value = await invoke<{ count: number; outputPath: string; report?: Array<Record<string, number>> }>("metadata_request", {
        request: {
          action: "quick_process", provider, inputPaths: files,
          columnMap: Object.keys(columnMap).length ? columnMap : undefined,
          steps: prepareMetadataSteps(steps, operations), outputPath, format: "json",
        },
      });
      const next = { count: value.count ?? 0, outputPath: value.outputPath ?? outputPath, report: value.report ?? [] };
      setResult(next);
      await adoptOutputFile(next.outputPath);
    } catch (error) {
      onShowError(error);
    } finally {
      setRunning(false);
    }
  }

  const providerFields = provider === "mapillary"
    ? <div className="quick-fields"><MapillaryCredentialField language={language} /><label>{text("代理端口", "Proxy port")}<Input type="number" min={1} max={65535} value={config.mapillary.proxyPort || ""} onChange={(event) => onSetConfig((current) => ({ ...current, mapillary: { ...current.mapillary, proxyPort: event.target.value ? Number(event.target.value) : null } }))} /></label></div>
    : <GsvCollectionControls text={text} settings={gsvCollection} setSettings={setGsvCollection} distance={distance} setDistance={setDistance} includeHistory={includeHistory} setIncludeHistory={setIncludeHistory} outdoorOnly={outdoorOnly} setOutdoorOnly={setOutdoorOnly} />;

  const filesCard = (
    <>
      <div className="quick-actions">
        <Button type="button" variant="outline" disabled={!isTauri()} title={!isTauri() ? text("浏览器预览无法选择文件，请使用桌面应用。", "Choosing files requires the desktop app.", "Elegir archivos requiere la aplicación de escritorio.", "ファイルの選択にはデスクトップアプリが必要です。") : undefined} onClick={() => void chooseFiles()}><FileJson size={16} /> {text("选择已有文件", "Choose existing files", "Elegir archivos", "既存ファイルを選択")}</Button>
        <span className="quick-hint">{text("JSON / JSONL / CSV / GeoJSON / TXT", "JSON / JSONL / CSV / GeoJSON / TXT")}</span>
      </div>
      {files.length > 0 && <Card className="quick-file-list" size="sm"><CardContent className="quick-file-list-content">{files.map((path) => <code key={path} title={path}>{path}</code>)}</CardContent></Card>}
      {probe && probe.columns.length > 0 && <div className="quick-mapping">
        <p className="quick-hint">{text("列映射（自动识别；可调整）", "Column mapping (auto-detected; adjustable)", "Mapeo de columnas (automático; ajustable)", "列マッピング（自動検出・調整可）")}</p>
        <div className="quick-mapping-grid">
          {IMPORT_TARGETS.map((target) => <label key={target.key}>{text(...target.label)}{target.required ? " *" : ""}
            <Select value={"value:" + String(columnMap[target.key] ?? "")} onValueChange={(value) => { const selectedValue = value.slice(6); setColumnMap((current) => ({ ...current, [target.key]: selectedValue })); }}><SelectTrigger className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
              <SelectItem value={"value:" + ""}>—</SelectItem>
              {probe.columns.map((column) => <SelectItem key={column} value={"value:" + String(column)}>{column}</SelectItem>)}
            </SelectGroup></SelectContent></Select>
          </label>)}
        </div>
      </div>}
    </>
  );

  const stepLabels = [
    { view: "area" as const, icon: <MapPinned size={15} />, title: text("来源", "Source", "Fuente", "ソース") },
    { view: "metadata" as const, icon: <Workflow size={15} />, title: text("处理", "Process", "Procesar", "処理") },
    { view: "download" as const, icon: <Download size={15} />, title: text("下载", "Download", "Descargar", "ダウンロード") },
  ];
  const handled = activeView === "area" ? 0 : activeView === "metadata" ? 1 : 2;
  const quickHeader = (
    <nav className="quick-workflow-steps" aria-label={text("快速开始流程", "Quick Start flow", "Flujo de Quick Start", "クイックスタートの流れ")}>
      {stepLabels.map((step, index) => {
        const state = step.view === activeView ? "active" : index < handled ? "done" : "todo";
        return (
          <span key={step.view} className="quick-workflow-step-slot">
            {index > 0 && <span className="quick-workflow-line" aria-hidden="true" />}
            <Button type="button" size="sm" variant={state === "active" ? "default" : "outline"} data-state={state} aria-current={state === "active" ? "step" : undefined} onClick={() => onNavigate(step.view)}>
              <span aria-hidden="true">{state === "done" ? "✓" : index + 1}</span>
              <span>{step.title}</span>
            </Button>
          </span>
        );
      })}
    </nav>
  );
  const quickRail = (
    <aside className="quick-side-rail" aria-hidden="true">
      <Card className="quick-side-rail-card" size="sm"><CardContent className="quick-side-rail-content">{stepLabels.map((step) => (
        <Badge key={step.view} variant={step.view === activeView ? "default" : "outline"} className="quick-side-rail-item">
          {step.icon}
          <span>{step.title}</span>
        </Badge>
      ))}</CardContent></Card>
    </aside>
  );

  if (activeView === "area") {
    return (
      <div className="quick-shell" data-view-transition>
        <div className="quick-workspace">
          {quickHeader}
          <section className="quick-card-section">
          <Card className="quick-card">
            <CardHeader className="quick-card-header"><CardTitle className="quick-card-title"><MapPinned size={18} />{text("元信息爬取", "Collect metadata", "Obtener metadatos", "メタデータ取得")}</CardTitle></CardHeader>
            <CardContent className="quick-card-content">
            <div className="quick-fields">
              <label>{text("数据源", "Provider", "Fuente", "データソース")}
                <Select value={String(provider)} onValueChange={(value) => { const next = value as MetadataProvider; setProvider(next); onSetConfig((current) => ({ ...current, provider: next })); }}><SelectTrigger className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
                  <SelectItem value={"google"}>{"Google Street View"}</SelectItem>
                  <SelectItem value={"mapillary"}>{"Mapillary"}</SelectItem>
                </SelectGroup></SelectContent></Select>
              </label>
            </div>
            <div className="quick-actions">
              <Button type="button" variant="outline" onClick={() => void openRegionJson()}><FileJson size={15} />{text("打开区域 JSON", "Open region JSON", "Abrir región JSON", "範囲 JSON を開く")}</Button>
              <Button type="button" variant="outline" disabled={!hasRegion} onClick={() => void saveRegionJson()}><Save size={15} />{text("保存区域 JSON", "Save region JSON", "Guardar región JSON", "範囲を JSON に保存")}</Button>
            </div>
            {providerFields}
            <div className="quick-range-mode">
              <span>{text("范围选择方式", "Area selection method", "Método de selección", "範囲の選択方法")}</span>
              <ToggleGroup className="session-range-toggle" type="single" variant="outline" value={rangeMode} onValueChange={(value) => { if (value) { updateRegion(regionGeometry); setRangeMode(value as RangeMode); } }}>
                <ToggleGroupItem value="map-rectangle">{text("地图矩形", "Map rectangle", "Rectángulo", "地図の矩形")}</ToggleGroupItem>
                <ToggleGroupItem value="map-polygon">{text("地图多边形", "Map polygon", "Polígono", "地図のポリゴン")}</ToggleGroupItem>
                <ToggleGroupItem value="bounds">{text("输入经纬度", "Enter bounds", "Coordenadas", "座標を入力")}</ToggleGroupItem>
                <ToggleGroupItem value="polygon-coordinates">{text("输入多边形 JSON", "Polygon JSON", "JSON polígono", "ポリゴン JSON")}</ToggleGroupItem>
              </ToggleGroup>
            </div>
            {rangeMode === "bounds" && <div className="quick-fields quick-bounds">{[text("西侧经度", "West longitude"), text("南侧纬度", "South latitude"), text("东侧经度", "East longitude"), text("北侧纬度", "North latitude")].map((label, index) => <label key={label}>{label}<Input type="number" step="any" value={bounds[index]} onChange={(event) => {
              const next = bounds.map((value, position) => position === index ? event.target.value : value);
              setBounds(next);
              setRegionInputError(text("请点击“应用矩形范围”确认区域。", "Choose Apply rectangle to confirm these bounds."));
            }} /></label>)}</div>}
            {rangeMode === "bounds" && <Button variant="outline" onClick={() => {
              try { updateRegion(regionFromBounds()); }
              catch (reason) { setRegionInputError(String(reason instanceof Error ? reason.message : reason)); }
            }}>{text("应用矩形范围", "Apply rectangle")}</Button>}
            {rangeMode === "polygon-coordinates" && <label>{text("GeoJSON Polygon、MultiPolygon、FeatureCollection 或 [经度, 纬度] 数组", "GeoJSON Polygon, MultiPolygon, FeatureCollection or [longitude, latitude] pairs")}
              <Textarea rows={6} value={coordinateText} placeholder="[[116.38,39.90],[116.40,39.90],[116.40,39.92],[116.38,39.92]]" onChange={(event) => {
                setCoordinateText(event.target.value);
                setRegionInputError(text("请点击“应用 JSON 范围”确认区域。", "Choose Apply JSON region to confirm this input."));
              }} />
              <Button variant="outline" onClick={() => {
                try { updateRegion(parseRegionGeometry(JSON.parse(coordinateText))); }
                catch (reason) { setRegionInputError(String(reason instanceof Error ? reason.message : reason)); }
              }}>{text("应用 JSON 范围", "Apply JSON region")}</Button>
            </label>}
            {regionInputError && <Alert variant="destructive" className="session-error" role="alert"><AlertDescription>{regionInputError}</AlertDescription></Alert>}
            {provider === "google" && <GsvCollectionPreview text={text} region={hasRegion ? regionGeometry : null} settings={gsvCollection} distance={distance} includeHistory={includeHistory} serviceUrl={serviceUrl} ensureService={onBeforeFetch} onResult={setCollectionPreview} disabled={crawling} />}
            <SessionMap regionGeometry={regionGeometry} points={emptyPoints} collectionPreview={provider === "google" ? collectionPreview : null} active editable={!crawling} mode={rangeMode === "map-rectangle" ? "rectangle" : rangeMode === "map-polygon" ? "polygon" : null} onChange={updateRegion} text={text} />
            {regionGeometry && <p className="quick-description">{regionCounts(regionGeometry).polygons} {text("个多边形", "polygons")} · {regionCounts(regionGeometry).holes} {text("个内部空洞", "holes")} · {text("区域面积", "Region area", "Área de la región", "範囲の面積")}: {regionAreaKm2(regionGeometry).toFixed(2)} km²</p>}
            <div className="quick-actions">
              <Button disabled={crawling || !hasRegion} onClick={() => void crawlAndSave()}><Play size={15} />{crawling ? text("爬取中…", "Collecting…", "Obteniendo…", "取得中…") : text("爬取并保存到文件", "Collect and save to file", "Obtener y guardar", "取得して保存")}</Button>
              <span className="quick-hint">{text("爬取结果保存为元信息文件，并自动预填到后续处理/下载。", "Results are saved as a metadata file and pre-filled for processing/download.", "Los resultados se guardan como archivo de metadatos y se precargan.", "結果はメタデータファイルとして保存され、後続処理にプリフィルされます。")}</span>
            </div>
            {crawlResult && <Card className="quick-success" size="sm"><CardContent className="quick-success-content"><CheckCircle2 size={17} /><p><strong>{text("采集完成", "Collection complete", "Obtención completada", "取得完了")}</strong><span><code title={crawlResult.outputPath}>{crawlResult.outputPath}</code> · {crawlResult.count} {text("条记录", "records", "registros", "件")}</span></p><Button type="button" variant="outline" size="sm" onClick={() => onNavigate("metadata")}><ArrowRight size={14} />{text("继续处理", "Continue to process", "Continuar", "処理へ")}</Button></CardContent></Card>}
          </CardContent></Card>
          </section>
          <Card className="quick-card"><CardContent className="quick-card-content">
          <Collapsible className="quick-existing">
            <CollapsibleTrigger asChild>
              <Button type="button" variant="ghost" className="w-full justify-start">
                {text("已有元信息文件？转换 / 导出为其他格式", "Already have metadata files? Convert or export", "¿Ya tiene metadatos? Convertir o exportar", "既存のメタ情報を変換・エクスポート")}
                <ChevronDown className="ml-auto" size={16} aria-hidden="true" />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              {filesCard}
              <div className="quick-actions"><Button type="button" disabled={!files.length || running} onClick={() => void exportFile()}><Zap size={16} /> {running ? text("导出中…", "Exporting…") : text("转换并保存为文件", "Convert and save to file", "Convertir y guardar", "変換して保存")}</Button></div>
              {result && !steps.length && <p className="quick-result">{text("已输出", "Saved")}: <code title={result.outputPath}>{result.outputPath}</code> · {result.count} {text("条记录", "records")}</p>}
            </CollapsibleContent>
          </Collapsible>
          </CardContent></Card>
        </div>
        {quickRail}
      </div>
    );
  }

  if (activeView === "metadata") {
    return (
      <div className="quick-shell" data-view-transition>
        <div className="quick-workspace">
          {quickHeader}
          <section className="quick-card-section">
          <Card className="quick-card">
            <CardHeader className="quick-card-header"><CardTitle className="quick-card-title"><Workflow size={18} />{text("元信息处理", "Process metadata", "Procesar metadatos", "メタデータ処理")}</CardTitle></CardHeader>
            <CardContent className="quick-card-content">
            {filesCard}
            <div className="quick-actions">
              <label className="quick-add-step"><span><ListFilter size={15} />{text("添加处理步骤", "Add processing step", "Añadir paso", "処理を追加")}</span><Select value="" onValueChange={(value) => {
                const item = operations.find((item) => item.name === value);
                if (item) setSteps((current) => [...current, { ...item.defaults, name: item.name }]);
              }}><SelectTrigger aria-label={text("处理操作", "Processing operation")} className="w-full min-w-0"><SelectValue placeholder={text("添加处理步骤…", "Add a processing step…", "Añadir paso…", "処理を追加…")} /></SelectTrigger><SelectContent position="popper"><SelectGroup>

                {operations.map((item) => <SelectItem key={item.name} value={String(item.name)}>{item.labels?.[({ zh: 0, en: 1, es: 2, ja: 3 } as const)[language]] || item.name}</SelectItem>)}
              </SelectGroup></SelectContent></Select></label>
              <Button type="button" variant="outline" disabled={!files.length || running} onClick={() => void runProcess()}><Play size={15} />{running ? text("处理中…", "Processing…") : text("处理并保存到文件", "Process and save to file", "Procesar y guardar", "処理して保存")}</Button>
            </div>
            {steps.map((step, position) => {
              const definition = operations.find((item) => item.name === step.name);
              return <Card className="quick-step" size="sm" key={position}><CardContent className="quick-step-content">
                <div className="quick-step-head">
                  <strong>{position + 1}. {definition?.labels?.[({ zh: 0, en: 1, es: 2, ja: 3 } as const)[language]] || step.name}</strong>
                  <DeleteButton size="sm" labels={{ delete: text("移除步骤", "Remove step", "Eliminar paso", "ステップを削除"), ...deleteConfirmLabels(text) }} onConfirm={() => setSteps((current) => current.filter((_, index) => index !== position))} />
                </div>
                <div className="quick-step-fields">
                  {definition?.fields.filter((field) => metadataFieldVisible(field, step)).map((field) => <label key={field.key}>{field.label}
                    {field.type === "choice" ? <Select value={String(String(step[field.key] ?? ""))} onValueChange={(value) => updateStep(position, field.key, value)}><SelectTrigger className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>{field.choices?.map((value) => <SelectItem key={value} value={String(value)}>{language === "zh" ? field.choiceLabels?.[value] || value : value}</SelectItem>)}</SelectGroup></SelectContent></Select>
                      : field.type === "boolean" ? <Checkbox checked={Boolean(step[field.key])} onCheckedChange={(checked) => updateStep(position, field.key, checked === true)} />
                        : field.type === "json" || field.type === "list" ? <Textarea rows={2} value={typeof step[field.key] === "string" ? step[field.key] as string : JSON.stringify(step[field.key], null, 2)} onChange={(event) => updateStep(position, field.key, event.target.value)} />
                          : <div className="quick-path">
                            <Input type={field.type === "number" ? "number" : "text"} step={field.integer ? 1 : "any"} value={Array.isArray(step[field.key]) ? JSON.stringify(step[field.key]) : String(step[field.key] ?? "")} onChange={(event) => updateStep(position, field.key, field.type === "number" ? Number(event.target.value) : event.target.value)} />
                            {field.type === "file" && <Button type="button" variant="outline" onClick={() => void (async () => {
                              const path = await open({ multiple: false });
                              if (typeof path === "string") updateStep(position, field.key, path);
                            })()}>{text("选择文件", "Browse", "Elegir", "参照")}</Button>}
                          </div>}
                  </label>)}
                </div>
              </CardContent></Card>;
            })}
            {result && <Card className="quick-success" size="sm"><CardContent className="quick-success-content"><CheckCircle2 size={17} /><p><strong>{text("处理完成", "Processing complete", "Procesamiento completado", "処理完了")}</strong><span><code title={result.outputPath}>{result.outputPath}</code> · {result.count} {text("条记录", "records", "registros", "件")}{result.report.length > 0 && <> · {result.report.map((report, index) => <span key={index}>{String(report.name)}: {report.before}→{report.after} </span>)}</>}</span></p><Button type="button" variant="outline" size="sm" onClick={() => onNavigate("download")}><ArrowRight size={14} />{text("继续下载", "Continue to download", "Continuar", "ダウンロードへ")}</Button></CardContent></Card>}
            {!result && <p className="quick-hint">{text("不添加步骤时，也可直接“处理并保存”完成格式归一化；结果会自动预填到下载输入。", "With no steps this still normalizes the file; the result is pre-filled for download.", "Sin pasos igualmente normaliza; el resultado se precarga para descargar.", "ステップなしでも正規化して保存。結果はダウンロード入力にプリフィルされます。")}</p>}
          </CardContent></Card>
          </section>
        </div>
        {quickRail}
      </div>
    );
  }

  return (
    <div className="quick-shell" data-view-transition>
      <div className="quick-workspace">
        {quickHeader}
        <section className="quick-card-section">
        <Card className="quick-card">
          <CardHeader className="quick-card-header"><CardTitle className="quick-card-title"><Download size={18} />{text("影像下载", "Download images", "Descargar imágenes", "画像取得")}</CardTitle></CardHeader>
          <CardContent className="quick-card-content">
          {downloadViewProps ? <DownloadView {...downloadViewProps} /> : <p className="quick-hint">{text("下载组件仅桌面应用可用。", "The download panel is available in the desktop app.")}</p>}
        </CardContent></Card>
        </section>
      </div>
      {quickRail}
    </div>
  );
}
