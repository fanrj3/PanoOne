import { useEffect, useRef, useState } from "react";
import { invoke } from "../lib/invoke";
import { kernelApi, KernelApiError } from "../lib/kernelApi";
import { ScanSearch } from "lucide-react";
import { Button } from "@/components/ui/button";
import { HelpTip } from "./SessionIndicators";
import { BusyIcon } from "../components/feedback/LoadingStates";
import { Alert, AlertDescription } from "@/components/ui/alert";
import type { RegionGeometry } from "../lib/regionGeometry";
import { gsvCollectionRequest, type GsvCollectionSettings } from "../models/metadataSession";
import { textLocale, type Text } from "./sessionWorkspaceText";

export type GsvCollectionPlanPreview = {
  collectionMode: "tile" | "sample"; totalUnits: number; collectionPlanFingerprint: string;
  summary: { candidateTiles: number | null; allTilesSelected: boolean | null; searchRadiusMeters: number | null;
    components: { effectiveSpacingMeters?: number }[] };
  previewUnits: { unitId: string; lat: number; lng: number; bounds?: [number, number, number, number] }[];
};

export function GsvCollectionPreview({ text, region, settings, distance, includeHistory, discoverySettings, serviceUrl, servicePairingCode, kernelPort, ensureService, onResult, disabled }: {
  text: Text; region: RegionGeometry | null; settings: GsvCollectionSettings; distance: number; includeHistory: boolean;
  discoverySettings?: Record<string, unknown>;
  serviceUrl: string; servicePairingCode?: string; kernelPort?: number; ensureService: () => Promise<void>; onResult: (value: GsvCollectionPlanPreview | null) => void; disabled?: boolean;
}) {
  const [value, setValue] = useState<GsvCollectionPlanPreview | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const operation = useRef(0);
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;
  useEffect(() => {
    operation.current += 1;
    setValue(null); setPending(false); setError(""); onResultRef.current(null);
    return () => { operation.current += 1; };
  }, [region, settings, distance, includeHistory, serviceUrl]);
  const preview = async () => {
    if (!region) return;
    const version = ++operation.current;
    setPending(true); setError("");
    try {
      await ensureService();
      if (version !== operation.current) return;
      const collection = gsvCollectionRequest(settings, distance, includeHistory);
      const fromPlugin = kernelPort === undefined ? undefined
        : await kernelApi.estimateGsvCollection<GsvCollectionPlanPreview>(kernelPort, region, discoverySettings ?? collection).catch((reason: unknown) => {
          if (reason instanceof KernelApiError && ["estimate_unsupported", "plugins_unavailable", "source_not_found", "not_found", "body_too_large"].includes(reason.code)) return undefined;
          throw reason;
        });
      if (version !== operation.current) return;
      const result = fromPlugin ?? await invoke<GsvCollectionPlanPreview>("plan_gsv_collection", {
        serverUrl: serviceUrl,
        pairingCode: servicePairingCode,
        request: {
          regionGeometry: region,
          crawlingDistanceMeters: distance,
          filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
          ...collection,
        },
      });
      if (version === operation.current) { setValue(result); onResultRef.current(result); }
    } catch (reason) {
      if (version === operation.current) setError(String(reason instanceof Error ? reason.message : reason));
    } finally { if (version === operation.current) setPending(false); }
  };
  const spacing = value?.collectionMode === "tile"
    ? [...new Set(value.summary.components.flatMap(({ effectiveSpacingMeters: meters }) => meters ? [Math.round(meters)] : []))]
    : [];
  return <div className="session-collection-plan">
    <div className="session-actions">
      <Button variant="outline" disabled={disabled || !region || pending} onClick={() => void preview()}><BusyIcon busy={pending}><ScanSearch aria-hidden="true" /></BusyIcon>{text("预览采集规划", "Preview collection plan", "Vista previa del plan", "取得計画をプレビュー")}</Button>
      <HelpTip name={text("采集规划", "Collection plan", "Plan", "取得計画")} label={!region ? text("应用有效区域后可查看瓦片或采样点规划。", "Apply a valid area to preview tiles or sample points.", "Aplica un área válida para ver el plan.", "有効な範囲を適用すると計画を確認できます。") : text("规划的是瓦片或采样点，不代表可用全景数或完整覆盖。", "Planned tiles or sample points do not represent available panoramas or full coverage.", "Las teselas o puntos previstos no representan panoramas disponibles ni cobertura completa.", "計画したタイルや地点数は、取得可能なパノラマ数や完全なカバレッジを表しません。")} />
    </div>
    {(error || value) && <div className="session-plan-result session-description">
    {error && <Alert variant="destructive" role="alert" className="session-error"><AlertDescription>{error}</AlertDescription></Alert>}
    {value && <p role="status">
      {value.collectionMode === "tile" ? <>
        {value.summary.candidateTiles != null && <>{text("候选瓦片", "Candidate tiles", "Teselas candidatas", "候補タイル")}: {value.summary.candidateTiles.toLocaleString(textLocale(text))} · </>}
        {text("选取瓦片", "Selected tiles", "Teselas seleccionadas", "選択タイル")}: {value.totalUnits.toLocaleString(textLocale(text))}
      </> : <>
        {text("采样点", "Sample points", "Puntos de muestreo", "採取地点")}: {value.totalUnits.toLocaleString(textLocale(text))} · {text("搜索半径", "Search radius", "Radio de búsqueda", "検索半径")}: {value.summary.searchRadiusMeters} m
      </>}
      {spacing.some(meters => meters !== distance) && <> · {text("有效间隔", "Effective spacing", "Separación efectiva", "実際の間隔")}: {spacing.join(" / ")} m</>}
      {value.previewUnits.length < value.totalUnits && <> · {text("地图显示", "Shown on map", "En el mapa", "地図表示")}: {value.previewUnits.length.toLocaleString(textLocale(text))}</>}
    </p>}
    </div>}
  </div>;
}
