import type { Dispatch, SetStateAction } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { type JobConfig } from "../lib/appStorage";
import { getI18nResource, type Locale } from "../i18n";
import { useToast } from "../controllers/toastContext";
import { Field, FieldLabel } from "@/components/ui/field";
import { MapillaryCredentialField } from "../components/MapillaryCredentialField";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";

const labels = {
  zh: { size: "影像规格", mode: "输入方式", ids: "影像 ID 或元信息文件", area: "区域范围", west: "西侧经度", south: "南侧纬度", east: "东侧经度", north: "北侧纬度", note: "区域采集包含全景和普通影像。影像保持原始宽高比例，原始元信息随下载结果保存。" },
  en: { size: "Image size", mode: "Input", ids: "Image IDs or metadata files", area: "Bounding box", west: "West longitude", south: "South latitude", east: "East longitude", north: "North latitude", note: "Includes panoramic and perspective images. Aspect ratios and source metadata are preserved." },
  es: { size: "Tamaño de imagen", mode: "Entrada", ids: "IDs o archivos de metadatos", area: "Área rectangular", west: "Longitud oeste", south: "Latitud sur", east: "Longitud este", north: "Latitud norte", note: "Incluye imágenes panorámicas y de perspectiva. Conserva proporciones y metadatos originales." },
  ja: { size: "画像サイズ", mode: "入力方法", ids: "画像 ID またはメタデータファイル", area: "取得範囲", west: "西端の経度", south: "南端の緯度", east: "東端の経度", north: "北端の緯度", note: "パノラマ画像と通常画像を取得します。縦横比と元のメタデータを保持します。" },
};

const originalNames = { zh: "原始尺寸", en: "Original", es: "Original", ja: "元のサイズ" };

export function MapillarySourceSettings({ config, onSetConfig, language, onOpenMetadata }: {
  config: JobConfig; onSetConfig: Dispatch<SetStateAction<JobConfig>>; language: Locale; onOpenMetadata: () => void;
}) {
  const text = labels[language];
  const desktop = isTauri();
  const toast = useToast();
  /** Switching between IDs and a bounding box empties the inputs; offer Undo when that discards something. */
  function changeInputMode(value: string) {
    const previous = { inputPaths: config.inputPaths, inlinePanoids: config.inlinePanoids, bbox: config.mapillary.bbox };
    onSetConfig((current) => ({ ...current, inputPaths: [], inlinePanoids: "", mapillary: { ...current.mapillary, bbox: value === "area" ? [0, 0, 0, 0] : null } }));
    // Typed area bounds are input too: switching mode drops them, so they also get an Undo.
    const hadBounds = !!previous.bbox && previous.bbox.some((value) => value !== 0);
    if (!previous.inputPaths.length && !previous.inlinePanoids.trim() && !hadBounds) return;
    const resource = getI18nResource(language);
    toast.showActionToast({
      title: resource.download.inputsCleared,
      // Stays until used or closed, with no countdown: the Undo brings back what the user typed.
      durationMs: Infinity,
      action: { label: resource.common.undo, doneTitle: resource.download.inputsRestored, onAction: () => onSetConfig((current) => ({ ...current, inputPaths: previous.inputPaths, inlinePanoids: previous.inlinePanoids, mapillary: { ...current.mapillary, bbox: previous.bbox } })) },
    });
  }
  return <>
      <Field data-source-option="size">
        <FieldLabel htmlFor="mapillary-size">{text.size}</FieldLabel>
        <Select value={String(config.mapillary.imageSize)} onValueChange={(value) => onSetConfig((current) => ({ ...current,
          mapillary: { ...current.mapillary, imageSize: value as JobConfig["mapillary"]["imageSize"] } }))}><SelectTrigger id="mapillary-size" className={"w-full min-w-0 " + ("source-select")}><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
          <SelectItem value={"256"}>256 px</SelectItem><SelectItem value={"1024"}>1024 px</SelectItem><SelectItem value={"2048"}>2048 px</SelectItem><SelectItem value={"original"}>{originalNames[language]}</SelectItem>
        </SelectGroup></SelectContent></Select>
      </Field>
      <Field data-source-option="mode">
        <FieldLabel htmlFor="mapillary-input-mode">{text.mode}</FieldLabel>
        <Select value={String(config.mapillary.bbox ? "area" : "ids")} onValueChange={changeInputMode}><SelectTrigger id="mapillary-input-mode" className={"w-full min-w-0 " + ("source-select")}><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
          <SelectItem value={"ids"}>{text.ids}</SelectItem><SelectItem value={"area"} disabled={!desktop}>{text.area}</SelectItem>
        </SelectGroup></SelectContent></Select>
      </Field>
      <MapillaryCredentialField language={language} />
      <Field data-source-option="proxy">
        <FieldLabel htmlFor="mapillary-proxy-port">{{ zh: "代理端口（可选）", en: "Proxy port (optional)", es: "Puerto proxy (opcional)", ja: "プロキシポート（任意）" }[language]}</FieldLabel>
        <Input id="mapillary-proxy-port" type="number" min={1} max={65535} disabled={!desktop}
          value={config.mapillary.proxyPort ?? ""} onChange={(event) => onSetConfig((current) => ({ ...current,
            mapillary: { ...current.mapillary, proxyPort: event.target.value === "" ? null : Number(event.target.value) } }))} />
        <p className="muted">{{ zh: "元信息采集与桌面影像下载共用本机 HTTP 代理端口。", en: "Metadata collection and desktop image downloads share this local HTTP proxy port.", es: "Los metadatos y las descargas de escritorio comparten este puerto HTTP local.", ja: "メタデータ取得とデスクトップ画像取得で共通のローカル HTTP プロキシポートです。" }[language]}</p>
      </Field>
      <div className="source-guide">
        <p className="muted">{{ zh: "Mapillary 影像分三步获取：采集点位 → 处理元信息 → 下载影像。", en: "Mapillary images take three steps: collect points → process metadata → download images.", es: "Las imágenes de Mapillary se obtienen en tres pasos: obtener puntos → procesar metadatos → descargar.", ja: "Mapillary の画像は 3 段階で取得します：地点取得 → メタデータ処理 → 画像ダウンロード。" }[language]}</p>
        <Button type="button" variant="link" size="sm" onClick={onOpenMetadata}>
          {{ zh: "前往「元信息处理」", en: "Go to Process metadata", es: "Ir a Procesar metadatos", ja: "「メタデータ処理」へ移動" }[language]}
        </Button>
      </div>
      {config.mapillary.bbox && <div className="source-bounds">
        {([text.west, text.south, text.east, text.north]).map((label, index) => <Field key={index}>
          <FieldLabel htmlFor={`mapillary-bound-${index}`}>{label}</FieldLabel>
          <Input id={`mapillary-bound-${index}`} type="number" step="any" value={Number.isFinite(config.mapillary.bbox![index]) ? config.mapillary.bbox![index] : ""}
            onChange={(event) => onSetConfig((current) => {
              const bbox = [...current.mapillary.bbox!] as [number, number, number, number];
              bbox[index] = event.target.value === "" ? Number.NaN : Number(event.target.value);
              return { ...current, mapillary: { ...current.mapillary, bbox } };
            })} />
        </Field>)}
      </div>}
      {config.mapillary.bbox && <p className="muted source-area-note">{text.note}</p>}
  </>;
}
