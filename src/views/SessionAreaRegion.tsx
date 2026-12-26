import { useId, useState, type Dispatch, type SetStateAction } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Check, ChevronDown } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Field, FieldLabel } from "@/components/ui/field";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { SessionCoordinateEditor } from "./SessionCoordinateEditor";
import { HelpTip } from "./SessionIndicators";
import { countText, sessionStatusLabel } from "./sessionWorkspaceText";
import { collectionReviewSettings } from "../lib/collectionReview";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { SessionMap, type MapMode } from "./SessionMap";
import { regionAreaKm2 } from "./sessionMapRegion";
import { discoveryParameters, type GsvCollectionSettings, type MetadataProvider, type MetadataWorkspaceData } from "../models/metadataSession";
import type { ActiveView } from "./AppChrome";
import type { JobConfig } from "../lib/appStorage";
import { MapillaryCredentialField } from "../components/MapillaryCredentialField";
import { kernelApi } from "../lib/kernelApi";
import { providerLabel, sourceOptions, sourcePluginText, type SourcePluginStatus } from "../lib/sourcePlugins";
import { collectionSource, sourceDefaults, sourceFormSchema, sourceFormState, usesPluginDiscovery } from "../lib/sourceSettings";
import { SourceSettingFields, useSourceDetail } from "./SourceSettingFields";
import { regionCounts, type RegionGeometry } from "../lib/regionGeometry";
import type { MetadataProgress, ProjectLoadState, SessionRangeMode } from "./sessionWorkspaceTypes";
import type { Text } from "./sessionWorkspaceText";
import { GsvCollectionControls } from "./GsvCollectionControls";
import { GsvCollectionPreview, type GsvCollectionPlanPreview } from "./GsvCollectionPreview";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";

export type SessionAreaRegionProps = {
  workspace: MetadataWorkspaceData | null;
  captureBatchId: string;
  chooseCaptureBatch: (batchId: string) => void;
  text: Text;
  source: MetadataProvider;
  captureBatch: MetadataWorkspaceData["manifest"]["batches"][number] | undefined;
  provider: MetadataProvider;
  setProvider: Dispatch<SetStateAction<MetadataProvider>>;
  onSetConfig: Dispatch<SetStateAction<JobConfig>>;
  batchName: string;
  setBatchName: Dispatch<SetStateAction<string>>;
  sessionName: string;
  setSessionName: Dispatch<SetStateAction<string>>;
  parentDir: string;
  setParentDir: Dispatch<SetStateAction<string>>;
  execute: (operation: () => Promise<void>) => Promise<boolean>;
  chooseDirectory: (target: "parent" | "session") => Promise<void>;
  busy: boolean;
  metadataPending: boolean;
  desktop: boolean;
  draftProject: boolean;
  changeRangeMode: (value: SessionRangeMode) => void;
  rangeMode: SessionRangeMode;
  reusableRangeBatches: MetadataWorkspaceData["manifest"]["batches"];
  rangeSourceBatchId: string;
  reuseBatchRange: (batchId: string) => void;
  areaTitle: string;
  areaInstruction: string;
  openRegionFile: () => Promise<void>;
  saveRegionFile: () => Promise<void>;
  bounds: string[];
  setBounds: Dispatch<SetStateAction<string[]>>;
  setRegionGeometry: Dispatch<SetStateAction<RegionGeometry | null>>;
  regionGeometry: RegionGeometry | null;
  regionInputError: string;
  setRegionInputError: Dispatch<SetStateAction<string>>;
  coordinateText: string;
  setCoordinateText: Dispatch<SetStateAction<string>>;
  livePoints: [number, number][];
  progress: MetadataProgress;
  areaMapPoints: [number, number][];
  areaMapMode: MapMode;
  projectLoad: ProjectLoadState | null;
  workerLocked: boolean;
  updateMapCoordinates: (value: RegionGeometry | null) => void;
  hasRegion: boolean;
  fetchSession: (settings?: Record<string, unknown>) => Promise<void>;
  refetchSession: () => Promise<void>;
  importFiles: () => Promise<void>;
  onNavigate: (view: ActiveView) => void;
  activeView: ActiveView;
  distance: number;
  gsvCollection: GsvCollectionSettings;
  setGsvCollection: Dispatch<SetStateAction<GsvCollectionSettings>>;
  serviceUrl: string;
  controllerPort: number;
  sourcePlugins: SourcePluginStatus;
  servicePairingCode?: string;
  onBeforeFetch: () => Promise<void>;
  setDistance: Dispatch<SetStateAction<number>>;
  outdoorOnly: boolean;
  setOutdoorOnly: Dispatch<SetStateAction<boolean>>;
  includeHistory: boolean;
  setIncludeHistory: Dispatch<SetStateAction<boolean>>;
};

export function SessionAreaRegion(props: SessionAreaRegionProps) {
  const [collectionPreview, setCollectionPreview] = useState<{ key: string; value: GsvCollectionPlanPreview } | null>(null);
  const areaTitleId = useId();
  const {
    workspace,
    captureBatchId,
    chooseCaptureBatch,
    text,
    source,
    captureBatch,
    setProvider,
    onSetConfig,
    batchName,
    setBatchName,
    sessionName,
    setSessionName,
    parentDir,
    setParentDir,
    execute,
    chooseDirectory,
    busy,
    metadataPending,
    desktop,
    draftProject,
    changeRangeMode,
    rangeMode,
    reusableRangeBatches,
    rangeSourceBatchId,
    reuseBatchRange,
    areaTitle,
    areaInstruction,
    openRegionFile,
    saveRegionFile,
    bounds,
    setBounds,
    setRegionGeometry,
    regionGeometry,
    regionInputError,
    setRegionInputError,
    coordinateText,
    setCoordinateText,
    livePoints,
    progress,
    areaMapPoints,
    areaMapMode,
    projectLoad,
    workerLocked,
    updateMapCoordinates,
    hasRegion,
    fetchSession,
    refetchSession,
    importFiles,
    onNavigate,
    activeView,
    controllerPort,
    sourcePlugins,
    distance,
    gsvCollection,
    setGsvCollection,
    setDistance,
    outdoorOnly,
    setOutdoorOnly,
    includeHistory,
    setIncludeHistory,
  } = props;
  const languageTag = text("zh-CN", "en", "es", "ja");
  const pluginText = sourcePluginText[text("zh", "en", "es", "ja") as keyof typeof sourcePluginText];
  const options = sourceOptions(sourcePlugins, languageTag, "region");
  const selectedSource = options.find((option) => option.provider === source);
  const sourceEntry = sourcePlugins && sourcePlugins !== "error"
    ? sourcePlugins.sources.find(entry => entry.namespace === selectedSource?.namespace) : undefined;
  const unsupportedArea = Boolean(sourceEntry && regionGeometry && !sourceEntry.capabilities.discover?.region?.includes(regionGeometry.type));
  const result = useSourceDetail(controllerPort, sourceEntry?.namespace, sourceEntry?.version);
  const settingsKey = JSON.stringify([result?.key, source, sourceEntry?.pluginId, captureBatch?.id]);
  const [draft, setDraft] = useState<{ key: string; json: string }>();
  const [estimate, setEstimate] = useState<{ key: string; label: string }>();
  const builtin = source === "google" || source === "mapillary";
  const stored = captureBatch?.source.discoverySettings;
  const schema = sourceFormSchema(result?.detail?.settingsSchema ?? null, source, "discovery");
  const json = draft?.key === settingsKey && !captureBatch ? draft.json
    : JSON.stringify(stored ?? (builtin ? {} : sourceDefaults(schema)), null, 2);
  const form = sourceFormState(schema, json);
  const pluginSource = Boolean(stored) || usesPluginDiscovery(source, form.values ?? {});
  const discoverySettings = (sourcePlugins === null || result?.detail) && form.valid && form.values
    ? stored ?? discoveryParameters(source, form.values, gsvCollection, distance, includeHistory, outdoorOnly)
    : undefined;
  const fields = schema && (!captureBatch || stored) && <SourceSettingFields mode="discovery" schema={schema}
    language={languageTag} readOnly={Boolean(captureBatch)} json={json} onChange={json => setDraft({ key: settingsKey, json })} />;
  const estimateKey = JSON.stringify([settingsKey, regionGeometry, discoverySettings]);
  async function estimateDiscovery() {
    if (!regionGeometry || !discoverySettings || !selectedSource) return;
    await props.onBeforeFetch();
    const result = await kernelApi.estimateSource(controllerPort, selectedSource.namespace, regionGeometry, discoverySettings);
    const values = [
      [result.requests, result.requests === 1 ? text("次请求", "request", "solicitud", "リクエスト") : text("次请求", "requests", "solicitudes", "リクエスト")],
      [result.records, result.records === 1 ? text("条记录", "record", "registro", "件") : text("条记录", "records", "registros", "件")],
      [result.bytes, result.bytes === 1 ? text("字节", "byte", "byte", "バイト") : text("字节", "bytes", "bytes", "バイト")],
      [result.duration, result.duration === 1 ? text("秒", "second", "segundo", "秒") : text("秒", "seconds", "segundos", "秒")],
    ].filter(([value]) => value !== undefined).map(([value, label]) => `${value} ${label}`);
    setEstimate({ key: estimateKey, label: values.join(" · ") || text("插件未提供估算值", "No estimate available", "No hay estimación", "推定値はありません") });
  }
  const sourceUnavailable = !selectedSource;
  const sourceNotice = sourcePlugins === undefined ? pluginText.loading
    : sourcePlugins === "error" ? pluginText.loadFailed : pluginText.unavailable;
  const previewKey = JSON.stringify([source, captureBatch?.id, hasRegion, regionGeometry, gsvCollection, distance, includeHistory, json, props.serviceUrl, props.servicePairingCode]);
  const previewKernelPort = props.serviceUrl === `http://127.0.0.1:${controllerPort}`
    && sourcePlugins && sourcePlugins !== "error"
    && sourcePlugins.sources.some(({ namespace, capabilities }) => namespace === "gsv" && capabilities.estimate)
    ? controllerPort : undefined;
  const settingsValid = sourceUnavailable || source !== "google" || Boolean(captureBatch)
    || (Number.isFinite(distance) && distance >= 10 && distance <= 5000);
  const sourceLabel = selectedSource?.label ?? (captureBatch ? providerLabel(source, sourcePlugins, languageTag) : "—");
  const editableArea = !workspace || draftProject;
  const reviewBatch = captureBatch && { ...captureBatch, source: collectionSource(captureBatch)! };
  const review = collectionReviewSettings(reviewBatch, gsvCollection, distance, includeHistory, outdoorOnly);
  const known = (value: boolean | null) => value === null
    ? text("未记录", "Not recorded", "No registrado", "未記録")
    : value ? text("包含", "Included", "Incluido", "含む") : text("不包含", "Excluded", "Excluido", "含まない");
  const batchLabel = captureBatch?.name || batchName.trim()
    || text("自动命名（来源＋批次编号）", "Automatic (source + batch number)", "Automático (fuente + número)", "自動（ソース＋バッチ番号）");
  const areaSummary = hasRegion && regionGeometry
    ? `${regionAreaKm2(regionGeometry).toFixed(2)} km² · ${countText(text, regionCounts(regionGeometry).polygons, { zh: "{n} 个多边形", en: ["{n} polygon", "{n} polygons"], es: ["{n} polígono", "{n} polígonos"], ja: "ポリゴン {n} 個" })}`
    : regionInputError ? text("输入尚未应用", "Input not applied", "Entrada sin aplicar", "入力は未適用")
      : text("尚未选择区域", "No area selected", "Ningún área seleccionada", "範囲未選択");
  return (
    <fieldset className="session-disabled-fieldset session-area-workbench" data-source={source} disabled={busy || metadataPending || !!projectLoad || !desktop || workerLocked}>
      <legend className="sr-only">{text("元信息采集", "Collect metadata", "Obtener metadatos", "メタデータ取得")}</legend>
      <div className="session-area-columns">
        <Card variant="flat" className="session-card session-area-map-card" size="sm">
          <CardHeader className="session-area-titlebar">
            <CardTitle className="flex items-center gap-1" role="heading" aria-level={2} aria-labelledby={areaTitleId}><span id={areaTitleId}>{text("研究区域", "Study area", "Área de estudio", "研究範囲")}</span>
              {editableArea && <HelpTip label={`${areaTitle}。 ${areaInstruction}`} />}
            </CardTitle>
            {editableArea && <ToggleGroup className="session-range-toggle" type="single" variant="default" aria-label={text("范围选择方式", "Area selection method", "Método de selección", "範囲の選択方法")} value={rangeMode} onValueChange={value => { if (value) changeRangeMode(value as SessionRangeMode); }} disabled={busy}>
              <ToggleGroupItem value="map-rectangle"><Check aria-hidden="true" />{text("地图矩形", "Rectangle", "Rectángulo", "矩形")}</ToggleGroupItem>
              <ToggleGroupItem value="map-polygon"><Check aria-hidden="true" />{text("地图多边形", "Polygon", "Polígono", "ポリゴン")}</ToggleGroupItem>
              <ToggleGroupItem value="bounds"><Check aria-hidden="true" />{text("输入经纬度", "Coordinates", "Coordenadas", "座標")}</ToggleGroupItem>
              <ToggleGroupItem value="polygon-coordinates"><Check aria-hidden="true" />{text("输入区域 JSON", "Area JSON", "JSON del área", "範囲 JSON")}</ToggleGroupItem>
              {reusableRangeBatches.length > 0 && <ToggleGroupItem value="batch"><Check aria-hidden="true" />{text("复用批次范围", "Reuse batch area", "Reutilizar área del lote", "バッチの範囲を再利用")}</ToggleGroupItem>}
            </ToggleGroup>}
          </CardHeader>
          <CardContent className="session-card-content">
            {editableArea && <div className="session-area-selection">
              {rangeMode === "batch" && <Field>
                <FieldLabel htmlFor="area-range-batch">{text("来源批次", "Source batch", "Lote de origen", "元のバッチ")}</FieldLabel>
                <Select value={"value:" + rangeSourceBatchId} onValueChange={value => reuseBatchRange(value.slice(6))}>
                  <SelectTrigger id="area-range-batch" className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent position="popper"><SelectGroup>
                    <SelectItem value="value:">{text("选择已有批次", "Choose a batch", "Elige un lote", "バッチを選択")}</SelectItem>
                    {reusableRangeBatches.map(batch => <SelectItem key={batch.id} value={"value:" + batch.id}>{batch.name} · {providerLabel(batch.provider, sourcePlugins, languageTag)}</SelectItem>)}
                  </SelectGroup></SelectContent>
                </Select>
              </Field>}
              {(rangeMode === "bounds" || rangeMode === "polygon-coordinates") && <SessionCoordinateEditor key={rangeMode} text={text} mode={rangeMode} bounds={bounds} setBounds={setBounds} coordinateText={coordinateText} setCoordinateText={setCoordinateText} regionInputError={regionInputError} setRegionInputError={setRegionInputError} setRegionGeometry={setRegionGeometry} />}
              {regionInputError && rangeMode !== "bounds" && rangeMode !== "polygon-coordinates" && <Alert variant="destructive"><AlertDescription>{regionInputError}</AlertDescription></Alert>}
            </div>}
            <SessionMap rememberView={false} key={captureBatch ? captureBatch.id : rangeMode === "batch" ? `batch-${rangeSourceBatchId}` : "draft-map"} regionGeometry={regionGeometry} points={areaMapPoints} collectionPreview={!sourceUnavailable && source === "google" && hasRegion && !captureBatch && collectionPreview?.key === previewKey ? collectionPreview.value : null} editable={draftProject && !busy && !metadataPending && !projectLoad && !workerLocked && areaMapMode !== null} mode={areaMapMode} active={activeView === "area"} onChange={value => { updateMapCoordinates(value); setRegionInputError(""); }} text={text} />
            <div className="session-area-details">
              <p className="session-description session-area-extent" role="status">{areaSummary}{hasRegion && regionGeometry && <> · {countText(text, regionCounts(regionGeometry).holes, { zh: "{n} 个内部空洞", en: ["{n} hole", "{n} holes"], es: ["{n} hueco", "{n} huecos"], ja: "穴 {n} 個" })}</>}</p>
              {(livePoints.length > 0 || metadataPending) && <p className="session-description">{text("已发现点位", "Discovered points", "Puntos encontrados", "検出した地点")}: {progress.images ?? 0}</p>}
              {editableArea && <Collapsible>
                <CollapsibleTrigger asChild><Button variant="ghost" size="sm">{text("区域文件", "Area files", "Archivos del área", "範囲ファイル")}<ChevronDown size={14} aria-hidden="true" /></Button></CollapsibleTrigger>
                <CollapsibleContent className="session-area-file-actions">
                  <div className="session-actions">
                    <Button variant="outline" onClick={() => void openRegionFile()}>{text("打开区域 JSON", "Open area JSON", "Abrir JSON del área", "範囲 JSON を開く")}</Button>
                    <Button variant="outline" disabled={!hasRegion} onClick={() => void saveRegionFile()}>{text("保存区域 JSON", "Save area JSON", "Guardar JSON del área", "範囲 JSON を保存")}</Button>
                  </div>
                </CollapsibleContent>
              </Collapsible>}
            </div>
          </CardContent>
        </Card>

        <Card variant="flat" className="session-card session-area-settings" size="sm" id="area-collection-settings">
          <CardHeader className="session-area-titlebar"><CardTitle role="heading" aria-level={2}>{text("采集设置", "Collection settings", "Ajustes de recopilación", "取得設定")}</CardTitle></CardHeader>
          <CardContent className="session-card-content">
            {workspace && <Field>
              <FieldLabel htmlFor="area-capture-batch">{text("采集批次", "Collection batch", "Lote de recopilación", "取得バッチ")}</FieldLabel>
              <Select value={"value:" + captureBatchId} onValueChange={value => chooseCaptureBatch(value.slice(6))}>
                <SelectTrigger id="area-capture-batch" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent position="popper"><SelectGroup>
                  <SelectItem value="value:">{text("新建元信息批次", "New metadata batch", "Nuevo lote", "新しいバッチ")}</SelectItem>
                  {workspace.manifest.batches.filter(batch => batch.source.kind === "area").map(batch => <SelectItem key={batch.id} value={"value:" + batch.id}>{batch.name} · {sessionStatusLabel(text, batch.status)} · {batch.summary.count}</SelectItem>)}
                </SelectGroup></SelectContent>
              </Select>
            </Field>}
            <Field>
              <FieldLabel htmlFor="area-source">{text("数据源", "Source", "Fuente", "データソース")}</FieldLabel>
              {captureBatch ? <p>{sourceLabel}</p> : <Select value={selectedSource?.provider ?? ""} disabled={!options.length} onValueChange={value => {
                const option = options.find((item) => item.provider === value);
                if (!option) return;
                setProvider(option.provider);
                onSetConfig(current => ({ ...current, provider: option.provider }));
                setCollectionPreview(null);
              }}>
                <SelectTrigger id="area-source" aria-describedby={sourceUnavailable ? "area-source-status" : undefined} className="w-full"><SelectValue placeholder={text("选择数据源", "Choose a source", "Elige una fuente", "データソースを選択")} /></SelectTrigger>
                <SelectContent position="popper"><SelectGroup>
                  {options.map((option) => <SelectItem key={option.provider} value={option.provider}>{option.label}</SelectItem>)}
                </SelectGroup></SelectContent>
              </Select>}
              {sourceUnavailable && <p id="area-source-status" role="status" className="session-description">
                {sourceNotice}
              </p>}
            </Field>
            {!captureBatch && <Field>
              <FieldLabel htmlFor="area-batch-name">{text("批次名称", "Batch name", "Nombre del lote", "バッチ名")}</FieldLabel>
              <Input id="area-batch-name" value={batchName} placeholder={text("留空自动命名", "Leave blank to name automatically", "Vacío para nombre automático", "空欄で自動命名")} onChange={event => setBatchName(event.target.value)} />
            </Field>}
            {!workspace && <>
              <Field><FieldLabel htmlFor="area-project-name-input">{text("项目名称", "Project name", "Nombre del proyecto", "プロジェクト名")}</FieldLabel><Input id="area-project-name-input" value={sessionName} onChange={event => setSessionName(event.target.value)} /></Field>
              <Field><FieldLabel htmlFor="area-parent-dir">{text("输出父目录", "Parent directory", "Directorio principal", "親ディレクトリ")}</FieldLabel><div className="session-path"><Input id="area-parent-dir" value={parentDir} onChange={event => setParentDir(event.target.value)} /><Button variant="outline" onClick={() => void execute(() => chooseDirectory("parent"))}>{text("选择目录", "Choose folder", "Elegir carpeta", "フォルダーを選択")}</Button></div></Field>
            </>}
            {!sourceUnavailable && source === "mapillary" && <MapillaryCredentialField text={text} checkCredential={async () => {
              await props.onBeforeFetch();
              return kernelApi.checkCredential(props.controllerPort, "mapillary", "accessToken");
            }} />}
            {!sourceUnavailable && source === "google" && <GsvCollectionControls text={text} settings={gsvCollection} setSettings={setGsvCollection} distance={distance} setDistance={setDistance} includeHistory={includeHistory} setIncludeHistory={setIncludeHistory} outdoorOnly={outdoorOnly} setOutdoorOnly={setOutdoorOnly} disabled={Boolean(captureBatch)} />}
            {unsupportedArea && <p role="alert">{text("该数据源不支持当前区域类型。", "This source does not support this area type.", "La fuente no admite este tipo de área.", "この範囲の種類は対応していません。")}</p>}
            {sourceEntry && !result && <p role="status">{pluginText.loading}</p>}
            {result?.error && <p role="alert">{result.error}</p>}
            {fields && (builtin ? <details open={Boolean(captureBatch)}>
              <summary>{text("插件采集参数", "Plugin collection settings", "Ajustes de recopilación del plugin", "プラグインの取得設定")}</summary>
              {fields}
            </details> : fields)}
            {sourceEntry?.capabilities.estimate && source !== "google" && !captureBatch && <Button variant="outline" disabled={!hasRegion || unsupportedArea || !discoverySettings}
              onClick={() => void execute(estimateDiscovery)}>{text("估算采集量", "Estimate collection", "Estimar la recopilación", "取得量を見積もる")}</Button>}
            {estimate?.key === estimateKey && <p role="status">{estimate.label}</p>}
            {captureBatch?.source.discoveryCompleteness && captureBatch.source.discoveryCompleteness !== "complete" &&
              <p role="status">{text("上次采集仅返回了部分结果。", "The previous collection returned partial results.", "La recopilación anterior devolvió resultados parciales.", "前回の取得結果は一部のみです。")}</p>}
            {!settingsValid && <Alert variant="destructive"><AlertDescription>{text("采集间距需为 10–5000 米，请修改后再规划或开始。", "Spacing must be 10–5000 meters. Correct it before planning or collecting.", "La separación debe ser de 10 a 5000 m. Corrígela antes de planificar o recopilar.", "間隔は 10～5000 m にしてください。修正してから計画・取得してください。")}</AlertDescription></Alert>}
            {captureBatch && <p className="session-description">{text("继续采集使用该批次保存的范围与参数。", "Resume uses this batch’s saved area and settings.", "Continuar usa el área y los ajustes guardados del lote.", "再開時はバッチに保存された範囲と設定を使用します。")}</p>}
            {!sourceUnavailable && source === "google" && !captureBatch && <GsvCollectionPreview key={previewKey} text={text} region={hasRegion ? regionGeometry : null} settings={gsvCollection} distance={distance} includeHistory={includeHistory} discoverySettings={discoverySettings} serviceUrl={props.serviceUrl} servicePairingCode={props.servicePairingCode} kernelPort={previewKernelPort} ensureService={props.onBeforeFetch} onResult={value => setCollectionPreview(value ? { key: previewKey, value } : null)} disabled={metadataPending || busy || !settingsValid || !discoverySettings} />}
          </CardContent>
        </Card>
      </div>

      <Card variant="flat" className="session-card session-area-review" size="sm">
        <CardHeader><CardTitle role="heading" aria-level={2}>{text("开始前核对", "Review before collecting", "Revisar antes de iniciar", "開始前の確認")}</CardTitle></CardHeader>
        <CardContent>
          <dl className="session-collection-summary">
            <div><dt>{text("数据源", "Source", "Fuente", "データソース")}</dt><dd>{sourceLabel}</dd></div>
            <div><dt>{text("批次", "Batch", "Lote", "バッチ")}</dt><dd>{batchLabel}</dd></div>
            <div><dt>{text("区域", "Area", "Área", "範囲")}</dt><dd>{areaSummary}</dd></div>
            {source === "google" && (!sourceUnavailable || captureBatch) && <>
              <div><dt>{text("采集模式", "Collection mode", "Modo", "取得モード")}</dt><dd>{review.collectionMode === "tile" ? text("瓦片采集", "Tile collection", "Recopilación por teselas", "タイル単位で取得") : review.collectionMode === "sample" ? text("采样点采集", "Sample point collection", "Recopilación por puntos de muestreo", "採取地点で取得") : text("未记录", "Not recorded", "No registrado", "未記録")}</dd></div>
              <div><dt>{text("目标间距", "Target spacing", "Separación", "目標間隔")}</dt><dd>{review.spacingMeters === null ? text("未记录", "Not recorded", "No registrado", "未記録") : `${review.spacingMeters} m`}</dd></div>
              {review.collectionMode === "sample" && <>
                <div><dt>{text("搜索半径", "Search radius", "Radio", "検索半径")}</dt><dd>{review.searchRadiusMeters === null ? text("未记录", "Not recorded", "No registrado", "未記録") : `${review.searchRadiusMeters} m`}</dd></div>
                <div><dt>{text("历史 / 邻接影像", "Historical / adjacent", "Históricas / adyacentes", "過去 / 隣接画像")}</dt><dd>{known(review.includeHistory)} / {known(review.includeAdjacent)}</dd></div>
                <div><dt>{text("仅室外", "Outdoor only", "Solo exteriores", "屋外のみ")}</dt><dd>{review.outdoorOnly === null ? known(null) : review.outdoorOnly ? text("是", "Yes", "Sí", "はい") : text("否", "No", "No", "いいえ")}</dd></div>
              </>}
            </>}
          </dl>
        </CardContent>
      </Card>
      <div className="session-area-launch">
        <div className="session-area-launch-copy"><p className="session-description">{!hasRegion ? regionInputError ? text("请先应用或修正区域输入。", "Apply or correct the area input first.", "Aplica o corrige el área primero.", "範囲入力を適用または修正してください。") : text("请先在地图上选择区域，或输入坐标。", "Select an area on the map or enter coordinates first.", "Selecciona un área o introduce coordenadas.", "地図で範囲を選択するか座標を入力してください。")
          : text("范围与参数已列出。采集结果取决于来源实际覆盖。", "Review the area and settings above. Results depend on source coverage.", "Revisa el área y los ajustes; el resultado depende de la cobertura.", "範囲と設定を確認してください。結果はソースのカバレッジによります。")}</p></div>
        <div className="session-actions">
          <Button variant="ghost" disabled={!!captureBatch || (!workspace && !parentDir.trim())} onClick={() => void execute(importFiles)}>{text("导入元信息文件", "Import metadata files", "Importar metadatos", "メタデータを取り込む")}</Button>
          {captureBatch && source === "google" && !pluginSource && <Button variant="outline" disabled={busy || metadataPending || sourceUnavailable} onClick={() => void execute(refetchSession)}>{text("重新采集当前范围", "Re-collect this area", "Volver a obtener el área", "現在の範囲を再取得")}</Button>}
          {workspace?.revision && <Button data-area-process variant="outline" onClick={() => onNavigate("metadata")}>{text("处理当前结果", "Process this result", "Procesar resultado", "結果を処理")}</Button>}
          <Button data-area-submit disabled={!hasRegion || !settingsValid || sourceUnavailable || unsupportedArea || !discoverySettings || (!workspace && !parentDir.trim())}
            onClick={() => void execute(() => fetchSession(discoverySettings))}>{metadataPending ? text("正在执行…", "Working…", "Procesando…", "実行中…") : captureBatch && pluginSource
              ? text("重新采集当前范围", "Re-collect this area", "Volver a obtener el área", "現在の範囲を再取得")
              : captureBatch ? text("继续采集当前批次", "Resume selected batch", "Continuar lote", "選択バッチを再開") : text("开始采集新批次", "Collect new batch", "Iniciar lote nuevo", "新しいバッチを取得")}</Button>
        </div>
      </div>
    </fieldset>
  );
}
