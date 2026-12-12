import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import type { Locale } from "../i18n";
import {
  emptyTourSignals, readTourSavedProfile, readTourStep, sameProjectPath, setTourControl, tourDownloadProfileId, tourStepIds, useTourSignals,
  writeFirstPanoramaGuide, writeTourSavedProfile, writeTourStep, type TourSessionSignals, type TourStepId,
} from "../lib/onboarding";
import { measureClearChrome } from "../lib/windowChrome";
import { pageHeaderOf } from "../lib/workspaceHeader";
import type { ActiveView } from "./AppChrome";
import "./FirstPanoramaTour.css";

/**
 * First-download tour (docs/design/first-panorama-onboarding.md): a spotlight
 * over the real project flow in the tour's sample project. The page around the
 * highlighted control is dimmed like the classic Dialog overlay, so only that
 * control can be used; an official Popover anchored to it explains the step.
 */
export type FirstPanoramaTourProps = {
  language: Locale;
  /** The tour's sample project, open in the main window. */
  projectDir: string;
  activeView: ActiveView;
  onNavigate: (view: ActiveView) => void;
  viewerOpen: boolean;
  /** Google's download profile now; "custom" when the settings match no profile. */
  googleProfileId: string;
  /** Profiles that restore their settings exactly when selected again. */
  restorableProfileIds: readonly string[];
  onSelectGoogleProfile: (id: string) => void;
  /** Starts the local service again and rereads its source plugins. */
  onRetrySources: () => void;
};

type Copy = { title: string; body: string };
type Text = {
  count: string; next: string; back: string; skip: string; retry: string; finish: string; returnHere: string;
  preparing: Copy; elsewhere: Copy; pages: Record<"area" | "metadata" | "download" | "workers", string>;
  intro: Copy; area: Copy; areaDone: Copy; collect: Copy; collectDone: Copy; starting: Copy; blocked: Copy;
  collecting: Copy; collectFailed: Copy; process: Copy;
  sample: Copy; sampleUnavailable: Copy; run: Copy; running: Copy; openDownload: Copy;
  download: Copy; downloadCustom: Copy; downloading: Copy; downloadFailed: Copy; view: Copy; finished: Copy;
};

const copy: Record<Locale, Text> = {
  zh: {
    count: "第 {n} 步，共 {total} 步", next: "下一步", back: "上一步", skip: "跳过引导", retry: "重试", finish: "完成", returnHere: "回到这一步",
    preparing: { title: "正在准备…", body: "页面还在加载。后台程序第一次启动可能要几十秒。" },
    elsewhere: { title: "导览在等你", body: "导览停在“{page}”页。" },
    pages: { area: "元信息采集", metadata: "元信息处理", download: "影像下载", workers: "节点" },
    intro: { title: "三步拿到街景", body: "PanoOne 按三步工作：采集元信息、处理元信息、下载影像。这次在纽约一个街区走一遍，大约几分钟。" },
    area: { title: "划定范围", body: "引导已经填好熨斗大厦旁一个约 130 × 130 米的街区。点“应用矩形范围”或“下一步”。以后也可以直接在地图上画。" },
    collect: { title: "开始采集", body: "采集只查这个范围里有哪些全景、在哪里，不下载图片。点“开始采集新批次”或“下一步”。" },
    collecting: { title: "正在采集", body: "正在向 Google 查询这个街区的全景。后台程序第一次启动可能要几十秒。" },
    collectFailed: { title: "采集没有成功", body: "原因写在高亮的提示里。网络问题可以在“偏好设置 → 网络代理”里检查。" },
    areaDone: { title: "范围已经定好", body: "这个街区已经采集过，范围跟批次一起保存。新的范围可以在下次采集前划定。" },
    collectDone: { title: "已经采集过", body: "这个街区已经采到 {count} 条记录，不用再采一遍。点“下一步”继续。" },
    starting: { title: "正在启动后台服务", body: "采集要先启动后台服务、读到数据源。第一次启动可能要几十秒。" },
    blocked: { title: "暂时不能采集", body: "后台服务没有启动，读不到数据源，所以“开始采集新批次”还不能用，原因写在高亮处。点“重试”再启动一次；还不行的话，可以先跳过引导，到“{workers}”页查看后台服务。" },
    process: { title: "采到 {count} 条记录", body: "元信息采集完成。点“处理当前结果”或“下一步”，进入元信息处理。" },
    sample: { title: "处理元信息", body: "这里可以清洗、筛选、抽样。引导加了一步“随机抽样，按数量 5”，这样下载很快。" },
    sampleUnavailable: { title: "处理元信息", body: "这里可以清洗、筛选、抽样。核心操作插件没有启用，这次不抽样，会下载全部记录。" },
    run: { title: "保存处理结果", body: "点“执行处理并保存结果”或“下一步”。结果存成新版本，原始记录不变。" },
    running: { title: "正在处理", body: "正在处理并保存结果。" },
    openDownload: { title: "已保存 {count} 条记录", body: "点“下载当前版本的影像”或“下一步”，进入影像下载。" },
    download: { title: "下载影像", body: "引导临时换成“快速预览”档（1664 × 832），结束后换回原来的档位。点“开始下载”或“下一步”。" },
    downloadCustom: { title: "下载影像", body: "这次用你当前的下载设置。点“开始下载”或“下一步”。" },
    downloading: { title: "正在下载", body: "全景下载完成后自动进入下一步。" },
    downloadFailed: { title: "下载没有成功", body: "一张都没有下载成功，原因在高亮的结果卡片里。" },
    view: { title: "下载完成", body: "点“查看全景”或“下一步”，在应用里看看刚下载的街景。" },
    finished: { title: "完成了", body: "全景保存在 {path}。之后可以用自己的范围重复这三步。" },
  },
  en: {
    count: "Step {n} of {total}", next: "Next", back: "Back", skip: "Skip guide", retry: "Try again", finish: "Done", returnHere: "Go back to this step",
    preparing: { title: "Getting ready…", body: "The page is still loading. The first start of the background program can take tens of seconds." },
    elsewhere: { title: "The guide is waiting", body: "The guide is on the {page} page." },
    pages: { area: "Metadata collection", metadata: "Metadata processing", download: "Image download", workers: "Nodes" },
    intro: { title: "Street view in three steps", body: "PanoOne works in three steps: collect metadata, process it, download images. This guide walks through them for one block in New York. It takes a few minutes." },
    area: { title: "Set the area", body: "The guide has filled in a block of about 130 × 130 m next to the Flatiron Building. Choose Apply rectangle or Next. Later you can also draw on the map." },
    collect: { title: "Collect", body: "Collection only finds which panoramas exist in this area and where. It downloads no images. Choose Collect new batch or Next." },
    collecting: { title: "Collecting", body: "Asking Google for the panoramas in this block. The first start of the background program can take tens of seconds." },
    collectFailed: { title: "Collection failed", body: "The reason is in the highlighted notice. Check network problems in Preferences → Network proxy." },
    areaDone: { title: "The area is set", body: "This block has been collected, and its area is saved with the batch. You can set a new area before your next collection." },
    collectDone: { title: "Already collected", body: "{count} records were collected in this block, so there's no need to collect again. Choose Next to continue." },
    starting: { title: "Starting the background service", body: "Collection needs the background service and its list of sources. The first start can take tens of seconds." },
    blocked: { title: "Collection can't start yet", body: "The background service didn't start, so its sources couldn't be read and Collect new batch is unavailable. The reason is in the highlighted area. Choose Try again to start it again. If that doesn't help, skip the guide and check the background service on the {workers} page." },
    process: { title: "{count} records collected", body: "Metadata collection is done. Choose Process this result or Next to continue to metadata processing." },
    sample: { title: "Process metadata", body: "Here you can clean, filter and sample records. The guide added a step that randomly keeps 5 records, so the download is quick." },
    sampleUnavailable: { title: "Process metadata", body: "Here you can clean, filter and sample records. Core operations are not enabled, so this run keeps every record and downloads all of them." },
    run: { title: "Save the result", body: "Choose the button that runs processing and saves the result, or Next. It is saved as a new version; the collected records stay as they are." },
    running: { title: "Processing", body: "Processing and saving the result." },
    openDownload: { title: "{count} records saved", body: "Choose Download selected images or Next to continue to image download." },
    download: { title: "Download images", body: "The guide switched to the Quick preview preset (1664 × 832) for now and switches back when it ends. Choose Start download or Next." },
    downloadCustom: { title: "Download images", body: "This run uses your current download settings. Choose Start download or Next." },
    downloading: { title: "Downloading", body: "The guide continues when the panoramas are downloaded." },
    downloadFailed: { title: "Download failed", body: "No image was downloaded. The reason is in the highlighted result card." },
    view: { title: "Download complete", body: "Choose View panorama or Next to look at the street view you just downloaded." },
    finished: { title: "All done", body: "The panoramas are saved in {path}. You can repeat these three steps with your own area." },
  },
  es: {
    count: "Paso {n} de {total}", next: "Siguiente", back: "Atrás", skip: "Omitir guía", retry: "Reintentar", finish: "Listo", returnHere: "Volver a este paso",
    preparing: { title: "Preparando…", body: "La página aún se está cargando. El primer inicio del programa en segundo plano puede tardar decenas de segundos." },
    elsewhere: { title: "La guía te espera", body: "La guía está en la página {page}." },
    pages: { area: "Recopilación de metadatos", metadata: "Procesamiento de metadatos", download: "Descarga de imágenes", workers: "Nodos" },
    intro: { title: "Vista de calle en tres pasos", body: "PanoOne trabaja en tres pasos: recopilar metadatos, procesarlos y descargar imágenes. Esta guía los recorre en una manzana de Nueva York. Tarda unos minutos." },
    area: { title: "Define el área", body: "La guía rellenó una manzana de unos 130 × 130 m junto al edificio Flatiron. Elige Aplicar rectángulo o Siguiente. Más adelante también puedes dibujar en el mapa." },
    collect: { title: "Recopilar", body: "La recopilación solo busca qué panorámicas hay en esta área y dónde. No descarga imágenes. Elige Iniciar lote nuevo o Siguiente." },
    collecting: { title: "Recopilando", body: "Consultando a Google las panorámicas de esta manzana. El primer inicio del programa en segundo plano puede tardar decenas de segundos." },
    collectFailed: { title: "La recopilación falló", body: "El motivo está en el aviso resaltado. Revisa los problemas de red en Preferencias → Proxy de red." },
    areaDone: { title: "El área está definida", body: "Esta manzana ya se recopiló y su área se guarda con el lote. Puedes definir un área nueva antes de la próxima recopilación." },
    collectDone: { title: "Ya recopilado", body: "Se recopilaron {count} registros en esta manzana; no hace falta volver a recopilar. Elige Siguiente para continuar." },
    starting: { title: "Iniciando el servicio en segundo plano", body: "La recopilación necesita el servicio en segundo plano y su lista de fuentes. El primer inicio puede tardar decenas de segundos." },
    blocked: { title: "Aún no se puede recopilar", body: "El servicio en segundo plano no se inició, así que no se pudieron leer sus fuentes e Iniciar lote nuevo no está disponible. El motivo está en el área resaltada. Elige Reintentar para iniciarlo de nuevo. Si no funciona, omite la guía y revisa el servicio en la página {workers}." },
    process: { title: "{count} registros recopilados", body: "La recopilación terminó. Elige Procesar resultado o Siguiente para pasar al procesamiento de metadatos." },
    sample: { title: "Procesa los metadatos", body: "Aquí puedes limpiar, filtrar y muestrear registros. La guía añadió un paso que conserva 5 registros al azar, así la descarga es rápida." },
    sampleUnavailable: { title: "Procesa los metadatos", body: "Aquí puedes limpiar, filtrar y muestrear registros. Las operaciones básicas no están activadas, así que esta vez se descargan todos los registros." },
    run: { title: "Guarda el resultado", body: "Elige el botón que procesa y guarda el resultado, o Siguiente. Se guarda como una versión nueva; los registros recopilados no cambian." },
    running: { title: "Procesando", body: "Procesando y guardando el resultado." },
    openDownload: { title: "{count} registros guardados", body: "Elige Descargar imágenes seleccionadas o Siguiente para pasar a la descarga." },
    download: { title: "Descarga las imágenes", body: "La guía cambió por ahora al preajuste Vista rápida (1664 × 832) y vuelve al anterior al terminar. Elige Iniciar descarga o Siguiente." },
    downloadCustom: { title: "Descarga las imágenes", body: "Esta vez se usan tus ajustes de descarga actuales. Elige Iniciar descarga o Siguiente." },
    downloading: { title: "Descargando", body: "La guía continúa cuando terminen de descargarse las panorámicas." },
    downloadFailed: { title: "La descarga falló", body: "No se descargó ninguna imagen. El motivo está en la tarjeta de resultado resaltada." },
    view: { title: "Descarga completa", body: "Elige Ver panorámica o Siguiente para ver la vista de calle que acabas de descargar." },
    finished: { title: "Listo", body: "Las panorámicas están en {path}. Puedes repetir estos tres pasos con tu propia área." },
  },
  ja: {
    count: "ステップ {n} / {total}", next: "次へ", back: "戻る", skip: "ガイドをスキップ", retry: "再試行", finish: "完了", returnHere: "このステップに戻る",
    preparing: { title: "準備しています…", body: "ページを読み込んでいます。バックグラウンドの処理は初回起動に数十秒かかることがあります。" },
    elsewhere: { title: "ガイドが待っています", body: "ガイドは「{page}」ページにあります。" },
    pages: { area: "メタデータ取得", metadata: "メタデータ処理", download: "画像ダウンロード", workers: "Nodes" },
    intro: { title: "3 ステップでストリートビュー", body: "PanoOne はメタデータの取得、処理、画像のダウンロードの 3 ステップで動きます。ニューヨークの 1 街区で一通り試します。数分かかります。" },
    area: { title: "範囲を決める", body: "フラットアイアンビル横の約 130 × 130 m の街区を入力しました。「矩形の範囲を適用」か「次へ」を選んでください。地図上で描くこともできます。" },
    collect: { title: "取得を始める", body: "取得では、この範囲にあるパノラマとその位置を調べるだけで、画像はダウンロードしません。「新しいバッチを取得」か「次へ」を選んでください。" },
    collecting: { title: "取得しています", body: "この街区のパノラマを Google に問い合わせています。バックグラウンドの処理は初回起動に数十秒かかることがあります。" },
    collectFailed: { title: "取得できませんでした", body: "原因は強調表示された通知にあります。ネットワークの問題は「設定 → ネットワークプロキシ」で確認できます。" },
    areaDone: { title: "範囲は決まっています", body: "この街区は取得済みで、範囲はバッチと一緒に保存されています。新しい範囲は次の取得の前に決められます。" },
    collectDone: { title: "取得済みです", body: "この街区で {count} 件を取得済みなので、もう一度取得する必要はありません。「次へ」を選んで続けます。" },
    starting: { title: "バックグラウンドサービスを起動しています", body: "取得にはバックグラウンドサービスとデータソースの一覧が必要です。初回起動には数十秒かかることがあります。" },
    blocked: { title: "まだ取得できません", body: "バックグラウンドサービスが起動せず、データソースを読み込めなかったため、「新しいバッチを取得」は使えません。原因は強調表示された箇所にあります。「再試行」でもう一度起動してください。それでも解決しない場合は、ガイドをスキップして「{workers}」ページでバックグラウンドサービスを確認してください。" },
    process: { title: "{count} 件を取得しました", body: "メタデータの取得が終わりました。「結果を処理」か「次へ」を選んでメタデータ処理に進みます。" },
    sample: { title: "メタデータを処理する", body: "ここで整理、絞り込み、抽出ができます。ガイドは 5 件をランダムに残すステップを追加しました。ダウンロードがすぐ終わります。" },
    sampleUnavailable: { title: "メタデータを処理する", body: "ここで整理、絞り込み、抽出ができます。コア操作が有効でないため、今回は抽出せずすべてのレコードをダウンロードします。" },
    run: { title: "結果を保存する", body: "処理して結果を保存するボタンか「次へ」を選んでください。新しいバージョンとして保存され、取得したレコードはそのまま残ります。" },
    running: { title: "処理しています", body: "処理して結果を保存しています。" },
    openDownload: { title: "{count} 件を保存しました", body: "「選択中の画像を取得」か「次へ」を選んで画像ダウンロードに進みます。" },
    download: { title: "画像をダウンロードする", body: "ガイドは一時的に「クイックプレビュー」(1664 × 832) に切り替えました。終わると元に戻します。「ダウンロード開始」か「次へ」を選んでください。" },
    downloadCustom: { title: "画像をダウンロードする", body: "今回は現在のダウンロード設定を使います。「ダウンロード開始」か「次へ」を選んでください。" },
    downloading: { title: "ダウンロードしています", body: "パノラマのダウンロードが終わると次に進みます。" },
    downloadFailed: { title: "ダウンロードできませんでした", body: "1 枚もダウンロードできませんでした。原因は強調表示された結果カードにあります。" },
    view: { title: "ダウンロード完了", body: "「パノラマを表示」か「次へ」を選んで、ダウンロードしたストリートビューを見てみましょう。" },
    finished: { title: "完了です", body: "パノラマは {path} に保存されています。自分の範囲でこの 3 ステップを繰り返せます。" },
  },
};

const terminalStates = new Set(["completed", "completed_with_errors", "cancelled", "failed", "interrupted"]);

/** The page each step works on; the introduction points at the sidebar from anywhere. */
const stepPage: Record<TourStepId, "area" | "metadata" | "download" | null> = {
  intro: null, area: "area", collect: "area", process: "area",
  sample: "metadata", run: "metadata", "open-download": "metadata", download: "download", view: "download",
};

type Frame = {
  key: string;
  target: string | null;
  /** The real control this step uses. It takes focus, and Next presses it, so either one moves the tour on. */
  control?: string;
  /** Popover control that takes focus. On a step with a page control this is Next, which presses that control. */
  focus: "next" | "finish" | "retry" | "restart" | "title";
  copy: Copy;
  busy?: boolean;
  /** "retry" hands the step back to its button; "restart" starts the local service again. */
  actions: ("back" | "next" | "retry" | "restart" | "finish" | "return")[];
};

function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => key in values ? String(values[key]) : match);
}

type Local = { retrying: boolean; viewerSeen: boolean; profileMode: "switched" | "custom" | null };

/**
 * What the popover shows for a step. `held` means the user walked back to a step
 * the project already shows as done: the frame says what was done instead of
 * asking for it again, and Next moves on without pressing anything.
 */
function frameFor(step: TourStepId, signals: TourSessionSignals, local: Local, held: boolean, text: Text): Frame {
  const download = signals.download;
  const downloadEnded = Boolean(download && terminalStates.has(download.state));
  const downloaded = Boolean(download && download.success + download.exists > 0);
  switch (step) {
    case "intro":
      return { key: step, target: '[aria-describedby="app-nav-status-area"]', focus: "next", copy: text.intro, actions: ["next"] };
    case "area":
      // A collected batch keeps its area, and the page no longer shows the coordinate editor.
      if (signals.batches > 0) return { key: "area-done", target: ".session-area-map-card", focus: "next", copy: text.areaDone, actions: ["back", "next"] };
      return { key: step, target: ".session-coordinate-editor", control: ".session-coordinate-editor .session-actions button", focus: "next", copy: text.area, actions: ["back", "next"] };
    case "collect":
      if (signals.metadataPending) return { key: "collecting", target: ".session-progress", focus: "title", copy: text.collecting, busy: true, actions: [] };
      if (signals.error && !local.retrying) return { key: "collect-failed", target: "#session-error-notice", focus: "retry", copy: text.collectFailed, actions: ["back", "retry"] };
      if (held) return { key: "collect-done", target: "[data-area-submit]", focus: "next", copy: { ...text.collectDone, body: fill(text.collectDone.body, { count: signals.records }) }, actions: ["back", "next"] };
      // Collecting needs the local service's source plugins (SessionAreaRegion keeps the button disabled without them).
      if (signals.sources === "loading") return { key: "starting", target: "[data-area-submit]", focus: "title", copy: text.starting, busy: true, actions: [] };
      if (signals.sources === "failed") return { key: "blocked", target: '[data-slot="field"]:has(> #area-source-status)', focus: "restart", copy: { ...text.blocked, body: fill(text.blocked.body, { workers: text.pages.workers }) }, actions: ["back", "restart"] };
      return { key: step, target: "[data-area-submit]", control: "[data-area-submit]", focus: "next", copy: text.collect, actions: ["back", "next"] };
    case "process":
      return { key: step, target: "[data-area-process]", control: "[data-area-process]", focus: "next", copy: { ...text.process, title: fill(text.process.title, { count: signals.records }) }, actions: ["back", "next"] };
    case "sample":
      return { key: step, target: ".metadata-processing-card", focus: "next", copy: signals.sampleAvailable ? text.sample : text.sampleUnavailable, actions: ["back", "next"] };
    case "run":
      if (signals.metadataPending) return { key: "running", target: "[data-metadata-submit]", focus: "title", copy: text.running, busy: true, actions: [] };
      return { key: step, target: "[data-metadata-submit]", control: "[data-metadata-submit]", focus: "next", copy: text.run, actions: ["back", "next"] };
    case "open-download":
      return { key: step, target: "[data-metadata-download]", control: "[data-metadata-download]", focus: "next", copy: { ...text.openDownload, title: fill(text.openDownload.title, { count: signals.processed ?? signals.records }) }, actions: ["back", "next"] };
    case "download":
      if (download && !downloadEnded) return { key: "downloading", target: ".session-run-group, .download-runtime", focus: "title", copy: text.downloading, busy: true, actions: [] };
      if (downloadEnded && !downloaded && !local.retrying) return { key: "download-failed", target: ".download-result-card", focus: "retry", copy: text.downloadFailed, actions: ["back", "retry"] };
      return { key: step, target: "[data-download-submit]", control: "[data-download-submit]", focus: "next", copy: local.profileMode === "custom" ? text.downloadCustom : text.download, actions: ["back", "next"] };
    case "view":
      if (local.viewerSeen) return { key: "finished", target: ".download-result-card", focus: "finish", copy: { ...text.finished, body: fill(text.finished.body, { path: signals.downloadDir || "downloads" }) }, actions: ["back", "finish"] };
      return { key: step, target: "[data-download-view]", control: "[data-download-view]", focus: "next", copy: text.view, actions: ["back", "next"] };
  }
}

/** A step is done when the project shows it, so a resumed tour skips finished steps. */
function stepComplete(step: TourStepId, signals: TourSessionSignals, activeView: ActiveView): boolean {
  const download = signals.download;
  switch (step) {
    case "area": return signals.regionApplied || signals.batches > 0;
    case "collect": return signals.batches > 0 && !signals.metadataPending && !signals.error;
    case "process": return activeView === "metadata";
    case "run": return signals.processed !== null && !signals.metadataPending;
    case "open-download": return activeView === "download";
    case "download": return Boolean(download && terminalStates.has(download.state) && download.success + download.exists > 0);
    default: return false;
  }
}

function nextStep(step: TourStepId): TourStepId | null {
  const index = tourStepIds.indexOf(step);
  return index >= 0 && index + 1 < tourStepIds.length ? tourStepIds[index + 1] : null;
}

/** A CSS cubic-bezier() timing function, solved for x by bisection. */
function cubicBezier(x1: number, y1: number, x2: number, y2: number): (progress: number) => number {
  const coefficients = (p1: number, p2: number) => { const c = 3 * p1; const b = 3 * (p2 - p1) - c; return [1 - c - b, b, c] as const; };
  const [ax, bx, cx] = coefficients(x1, x2);
  const [ay, by, cy] = coefficients(y1, y2);
  const curve = (a: number, b: number, c: number, t: number) => ((a * t + b) * t + c) * t;
  return (progress) => {
    if (progress <= 0) return 0;
    if (progress >= 1) return 1;
    let low = 0;
    let high = 1;
    let t = progress;
    for (let index = 0; index < 24; index += 1) {
      const x = curve(ax, bx, cx, t);
      if (Math.abs(x - progress) < 1e-6) break;
      if (x < progress) low = t; else high = t;
      t = (low + high) / 2;
    }
    return curve(ay, by, cy, t);
  };
}

/** How long the spotlight takes to travel to the control that Next or Back leads to (design §6). */
const glideMs = 400;
/** A gentle start and a long deceleration, so the spotlight lifts off and settles on the new control. */
const glideEase = cubicBezier(0.2, 0, 0, 1);
/** The popover opens at the new control once the spotlight has covered this much of the way. */
const glideArrived = 0.9;
/** How long a glide waits for its control to appear, such as while Back opens another page. */
const glideWaitMs = 600;
const mix = (from: number, to: number, amount: number) => from + (to - from) * amount;
/** This frame's time: the timestamp requestAnimationFrame callbacks get in the same frame. */
const frameTime = () => Number(document.timeline.currentTime ?? performance.now());
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function boxOf(element: Element | null): DOMRect | null {
  const box = element && element.getClientRects().length ? element.getBoundingClientRect() : null;
  return box && box.width > 0 && box.height > 0 ? box : null;
}

/** The lower edge of the page header over a page control, and the columns it spans. */
type Header = { left: number; right: number; bottom: number };

function headerOf(element: Element | null): Header | null {
  const header = pageHeaderOf(element);
  if (!header) return null;
  const { left, right, bottom } = header.getBoundingClientRect();
  return { left, right, bottom };
}

/**
 * The highest a control's hole may reach between `left` and `right`. The title bar
 * sits over the page and the sidebar runs over the bar, so a page control's hole
 * starts below the bar; the page header stays over the page as it scrolls, so it
 * starts below the header too wherever the header spans.
 */
function ceilingOf(left: number, right: number, header: Header | null): number {
  const chrome = measureClearChrome();
  const bar = right <= chrome.sideRight ? 0 : chrome.top;
  return header && right > header.left && left < header.right ? Math.max(bar, header.bottom) : bar;
}

/** Whether the control is wholly in the window and clear of the title bar and the page header. */
function inView(box: DOMRect, header: Header | null): boolean {
  return box.top >= ceilingOf(box.left, box.right, header) && box.bottom <= window.innerHeight && box.left >= 0 && box.right <= window.innerWidth;
}

type ScrollStep = { element: Element; from: [number, number]; to: [number, number]; last: [number, number] };

/**
 * The scroll positions that bring `element` to the middle of the window. It scrolls
 * there and back at once, before anything is painted, and keeps what changed.
 */
function planScroll(element: Element): ScrollStep[] {
  const scrollers: Element[] = [];
  for (let node = element.parentElement; node; node = node.parentElement) scrollers.push(node);
  const root = document.scrollingElement;
  if (root && !scrollers.includes(root)) scrollers.push(root);
  const position = (node: Element): [number, number] => [node.scrollLeft, node.scrollTop];
  const before = scrollers.map(position);
  element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  const after = scrollers.map(position);
  scrollers.forEach((node, index) => node.scrollTo({ left: before[index][0], top: before[index][1], behavior: "instant" }));
  return scrollers.flatMap((node, index) => before[index][0] === after[index][0] && before[index][1] === after[index][1] ? []
    : [{ element: node, from: before[index], to: after[index], last: before[index] }]);
}

/** Moves each scroller along the glide's curve. A scroller the user has scrolled meanwhile is left to them. */
function stepScroll(steps: ScrollStep[], amount: number): ScrollStep[] {
  return steps.filter((step) => {
    const { element } = step;
    if (Math.abs(element.scrollLeft - step.last[0]) > 1 || Math.abs(element.scrollTop - step.last[1]) > 1) return false;
    element.scrollTo({ left: mix(step.from[0], step.to[0], amount), top: mix(step.from[1], step.to[1], amount), behavior: "instant" });
    step.last = [element.scrollLeft, element.scrollTop];
    return true;
  });
}

type Move = {
  selector: string | null;
  /** Where the spotlight was painted when the step changed. Null when it moves at once. */
  from: DOMRect | null;
  /** When the glide began: the frame the new control appeared in. */
  start: number | null;
  created: number;
  revealed: boolean;
  scroll: ScrollStep[];
};
const still: Move = { selector: null, from: null, start: null, created: 0, revealed: false, scroll: [] };
type Target = { rect: DOMRect | null; header: Header | null; moving: boolean; at: (time: number) => DOMRect | null; destination: () => DOMRect | null };

/** Where the control will be once the glide's scrolling is done: it moves up by however far its scrollers still have to go. */
function destinationOf(move: Move): DOMRect | null {
  if (!move.selector) return null;
  if (!move.revealed) return move.from;
  const box = boxOf(document.querySelector(move.selector));
  if (!box) return null;
  let left = 0;
  let top = 0;
  for (const step of move.scroll) {
    left += step.to[0] - step.element.scrollLeft;
    top += step.to[1] - step.element.scrollTop;
  }
  return left || top ? new DOMRect(box.x - left, box.y - top, box.width, box.height) : box;
}

/**
 * The highlighted element's box, followed every frame (scrolling, layout and page
 * changes). It is measured before paint and tagged with its selector, so the
 * spotlight stays on its control while the page scrolls or a click changes the
 * step. Only a step change that Next or Back caused (`glide`) travels: the box
 * glides straight from where it was painted to where the new control will be,
 * and when that control is out of view the page scrolls it there on the same
 * curve, so both arrive together. `moving` is true until the box has nearly
 * arrived. With reduced motion every change happens at once.
 *
 * `at(time)` gives the box at a frame time; the spotlight commits it in its own
 * frame callback. `destination()` is where the box is going, and the popover is
 * anchored there, so it opens in place while the box settles.
 */
function useTargetRect(selector: string | null, enabled: boolean, glide: boolean): Target {
  const [state, setState] = useState<{ selector: string | null; rect: DOMRect | null; header: Header | null; moving: boolean }>({ selector: null, rect: null, header: null, moving: false });
  const painted = useRef<DOMRect | null>(null);
  const move = useRef<Move>(still);
  const destination = useRef(() => destinationOf(move.current)).current;
  const at = useRef((time: number): DOMRect | null => {
    const { from, start } = move.current;
    // A glide waiting for its control keeps the box where it was.
    const to = destinationOf(move.current);
    if (!to || !from || start === null) return to;
    const amount = glideEase((time - start) / glideMs);
    return new DOMRect(mix(from.x, to.x, amount), mix(from.y, to.y, amount), mix(from.width, to.width, amount), mix(from.height, to.height, amount));
  }).current;
  useLayoutEffect(() => {
    if (!enabled) painted.current = null;
    if (!selector || !enabled) { move.current = still; setState({ selector, rect: null, header: null, moving: false }); return; }
    const current: Move = { selector, from: glide && !reducedMotion() ? painted.current : null, start: null, created: frameTime(), revealed: false, scroll: [] };
    move.current = current;
    let frame = 0;
    let last: string | null = null;
    const measure = (time: number, sync: boolean) => {
      if (!current.revealed) {
        const element = document.querySelector(selector);
        const box = boxOf(element);
        if (element && box) {
          current.revealed = true;
          const { from } = current;
          const apart = from && [from.x - box.x, from.y - box.y, from.width - box.width, from.height - box.height].some((value) => Math.abs(value) > 1);
          const seen = inView(box, headerOf(element));
          if (apart) {
            current.start = time;
            if (!seen) current.scroll = planScroll(element);
          } else {
            current.from = null;
            if (!seen) element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
          }
        } else if (current.from && time - current.created > glideWaitMs) {
          // The control is late: the popover says the page is getting ready, and the box appears at once when it can.
          current.from = null;
        }
      }
      let amount = 0;
      if (current.start !== null) {
        amount = glideEase((time - current.start) / glideMs);
        current.scroll = stepScroll(current.scroll, amount);
        if (amount >= 1) { current.from = null; current.start = null; current.scroll = []; }
      }
      const rect = at(time);
      const header = rect ? headerOf(document.querySelector(selector)) : null;
      const moving = current.from !== null && amount < glideArrived;
      const key = (rect ? [rect.left, rect.top, rect.width, rect.height].map((value) => Math.round(value * 4)).join() : "")
        + (header ? `/${[header.left, header.right, header.bottom].map(Math.round).join()}` : "") + (moving ? ":moving" : "");
      if (key === last) return;
      last = key;
      painted.current = rect;
      const next = { selector, rect, header, moving };
      if (sync) flushSync(() => setState(next));
      else setState(next);
    };
    measure(frameTime(), false);
    const follow = (time: number) => { measure(time, true); frame = requestAnimationFrame(follow); };
    frame = requestAnimationFrame(follow);
    return () => cancelAnimationFrame(frame);
  }, [selector, enabled, glide, at]);
  const current = state.selector === selector;
  return { rect: current ? state.rect : null, header: current ? state.header : null, moving: current && state.moving, at, destination };
}

/** Whether `element` can scroll further the way the wheel turns, as the browser's own wheel scrolling decides. */
function scrollsFurther(element: Element, deltaX: number, deltaY: number): boolean {
  const root = element === document.scrollingElement;
  const styles = root ? [getComputedStyle(document.documentElement), getComputedStyle(document.body)] : [getComputedStyle(element)];
  // The viewport scrolls through the document's scrolling element, whose computed overflow is visible.
  const scrolls = (axis: "overflowX" | "overflowY") => root
    ? styles.every((style) => !/hidden|clip/.test(style[axis]))
    : /auto|scroll|overlay/.test(styles[0][axis]);
  const vertical = deltaY > 0 ? element.scrollTop + element.clientHeight < element.scrollHeight - 1 : deltaY < 0 && element.scrollTop > 0;
  const horizontal = deltaX > 0 ? element.scrollLeft + element.clientWidth < element.scrollWidth - 1 : deltaX < 0 && element.scrollLeft > 0;
  return (vertical && scrolls("overflowY")) || (horizontal && scrolls("overflowX"));
}

/**
 * While the tour is shown it scrolls the page for the wheel, over the overlay, the
 * hole and the popover alike: it scrolls what is under the pointer at once, so the
 * page and the spotlight move in the same frame. The browser's own scrolling runs
 * apart from the page's script and would leave the spotlight a frame behind.
 * Ctrl+wheel and controls that handle the wheel themselves, such as a map, keep it.
 */
function useWheelBeneath(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.defaultPrevented) return;
      const layers = [document.querySelector("[data-tour-layer]"), document.querySelector("[data-tour-popover]")?.parentElement]
        .filter((layer): layer is Element => Boolean(layer));
      const inTour = (element: Element) => layers.some((layer) => layer.contains(element));
      const { deltaX, deltaY } = event;
      const origin = event.target instanceof Element ? event.target : null;
      // Text in the popover that scrolls by itself comes first.
      for (let node = origin; node && inTour(node); node = node.parentElement) if (scrollsFurther(node, deltaX, deltaY)) return;
      let scroller: Element | null = origin && !inTour(origin) ? origin
        : document.elementsFromPoint(event.clientX, event.clientY).find((element) => !inTour(element)) ?? null;
      while (scroller && !scrollsFurther(scroller, deltaX, deltaY)) scroller = scroller.parentElement;
      event.preventDefault();
      if (!scroller) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroller.clientHeight : 1;
      scroller.scrollBy({ left: deltaX * unit, top: deltaY * unit, behavior: "instant" });
    };
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => window.removeEventListener("wheel", onWheel);
  }, [enabled]);
}

/**
 * An app dialog is open, such as the close confirmation. The tour steps aside so
 * its popover never covers the dialog. Radix portals mount directly in body.
 */
function useAppDialogOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const check = () => setOpen(Boolean(document.querySelector('[data-slot="dialog-content"], [data-slot="alert-dialog-content"]')));
    check();
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true });
    return () => observer.disconnect();
  }, []);
  return open;
}

/** Whether the step's control can be used now; Next stays disabled while it cannot. */
function useControlReady(selector: string | null, enabled: boolean): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!selector || !enabled) { setReady(false); return; }
    let frame = 0;
    const check = () => {
      const element = document.querySelector<HTMLElement>(selector);
      setReady(Boolean(element && !element.matches(":disabled, [aria-disabled=\"true\"]")));
      frame = requestAnimationFrame(check);
    };
    check();
    return () => cancelAnimationFrame(frame);
  }, [selector, enabled]);
  return ready;
}

const spotlightPadding = 6;
/** Corner radius of the hole and its ring: rounded-lg, the app's --radius of 0.5rem. */
const spotlightRadius = 8;
/** Clips the ring to the dim area, so only its outer half shows around the hole. One tour is shown at a time. */
const ringClipId = "first-panorama-tour-ring-clip";

function roundedRect(left: number, top: number, right: number, bottom: number, radius: number): string {
  const r = Math.max(0, Math.min(radius, (right - left) / 2, (bottom - top) / 2));
  const arc = (x: number, y: number) => `A${r} ${r} 0 0 1 ${x} ${y}`;
  return `M${left + r} ${top}H${right - r}${arc(right, top + r)}V${bottom - r}${arc(right - r, bottom)}`
    + `H${left + r}${arc(left, bottom - r)}V${top + r}${arc(left + r, top)}Z`;
}

/**
 * One dim layer over the window with a rounded hole around the highlighted control,
 * as shadcn's classic Dialog overlay (bg-black/50) without the blur: the rest of the
 * window stays readable but out of focus. It covers the whole window, title bar and
 * sidebar included, except the window controls, as the app's dialog overlays do
 * (src/lib/windowChrome.ts). The hole and the notch take no clicks, so the control in
 * the hole and the window controls stay usable. A page control scrolled under the
 * title bar or the page header shows only below them: the hole never reaches into
 * either. The dim area and the ring are two paths with the same outline in one SVG,
 * so they always paint together.
 */
function Spotlight({ rect, header }: { rect: DOMRect | null; header: Header | null }) {
  const chrome = measureClearChrome();
  const width = window.innerWidth;
  const height = window.innerHeight;
  const notch = chrome.controls;
  const covered = notch
    ? `M0 0H${notch.left}V${notch.bottom}H${notch.right}V0H${width}V${height}H0Z`
    : `M0 0H${width}V${height}H0Z`;
  const box = rect && (() => {
    const left = Math.max(0, rect.left - spotlightPadding);
    const right = Math.min(width, rect.right + spotlightPadding);
    // A page control's hole stops at the title bar and the page header, which both sit over the page.
    const top = Math.min(height, Math.max(ceilingOf(left, right, header), rect.top - spotlightPadding));
    const bottom = Math.max(top, Math.min(height, rect.bottom + spotlightPadding));
    return { left, top, right, bottom };
  })();
  const hole = box ? roundedRect(box.left, box.top, box.right, box.bottom, spotlightRadius) : "";
  const dim = `${covered}${hole}`;
  return (
    <svg className="pointer-events-none fixed inset-0 z-50 size-full animate-in fade-in-0 duration-200" data-tour-layer="" aria-hidden="true">
      <defs><clipPath id={ringClipId}><path d={dim} clipRule="evenodd" /></clipPath></defs>
      <path d={dim} fillRule="evenodd" className="pointer-events-auto fill-black/50" data-tour-overlay="" data-tour-hole={box ? "true" : "false"} />
      {box ? <path d={hole} clipPath={`url(#${ringClipId})`} className="fill-none stroke-ring" strokeWidth={4} data-tour-spotlight="" /> : null}
    </svg>
  );
}

export function FirstPanoramaTour({ language, projectDir, activeView, onNavigate, viewerOpen, googleProfileId, restorableProfileIds, onSelectGoogleProfile, onRetrySources }: FirstPanoramaTourProps) {
  const text = copy[language] ?? copy.en;
  // Signals from another project (a previous sample project) never count here.
  const reported = useTourSignals();
  const signals = sameProjectPath(reported.workspaceDir, projectDir) ? reported : emptyTourSignals;
  const [step, setStep] = useState<TourStepId>(readTourStep);
  const index = tourStepIds.indexOf(step);
  // The furthest step reached. Before it the user is walking back over finished steps (design §5).
  const [furthest, setFurthest] = useState(index);
  if (index > furthest) setFurthest(index);
  // A finished step the user walked back to waits for Next instead of moving on by itself.
  const [held, setHeld] = useState<TourStepId | null>(null);
  const [local, setLocal] = useState<Local>({ retrying: false, viewerSeen: false, profileMode: null });
  const titleId = useId();
  const bodyId = useId();
  const contentRef = useRef<HTMLDivElement>(null);

  /** `view` is the page the step will show on, for steps whose completion is a page. */
  function goTo(next: TourStepId, view: ActiveView = activeView) {
    const reviewing = tourStepIds.indexOf(next) < furthest;
    setHeld(reviewing && stepComplete(next, signals, stepPage[next] ?? view) ? next : null);
    writeTourStep(next);
    setLocal((current) => ({ ...current, retrying: false }));
    setStep(next);
  }

  useEffect(() => {
    setTourControl({ projectDir, step });
  }, [projectDir, step]);
  useEffect(() => () => setTourControl({ projectDir: "", step: null }), []);

  const isHeld = held === step;
  const complete = stepComplete(step, signals, activeView);
  // Redoing a held step's work, such as a new collection, releases it: it moves on when that work is done.
  useEffect(() => {
    if (isHeld && !complete) setHeld(null);
  }, [isHeld, complete]);
  useEffect(() => {
    if (!complete || isHeld) return;
    const next = nextStep(step);
    if (next) goTo(next);
    // goTo reads the render it was called from; the step moves on only when these change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [complete, step, isHeld]);

  // A retry hands the step back to its button until the next run starts.
  const running = step === "collect" ? signals.metadataPending
    : step === "download" ? Boolean(signals.download && !terminalStates.has(signals.download.state)) : false;
  useEffect(() => {
    if (running) setLocal((current) => current.retrying ? { ...current, retrying: false } : current);
  }, [running]);

  // Step 8 switches Google to Quick Preview once; App switches it back when the tour ends (design §7).
  // A ref, not state: the switch must not repeat before its own update renders.
  const profileHandled = useRef(false);
  useEffect(() => {
    if (step !== "download" || profileHandled.current) return;
    profileHandled.current = true;
    if (googleProfileId === tourDownloadProfileId) { setLocal((current) => ({ ...current, profileMode: "switched" })); return; }
    if (!restorableProfileIds.includes(googleProfileId)) { setLocal((current) => ({ ...current, profileMode: "custom" })); return; }
    if (!readTourSavedProfile()) writeTourSavedProfile(googleProfileId);
    onSelectGoogleProfile(tourDownloadProfileId);
    setLocal((current) => ({ ...current, profileMode: "switched" }));
  }, [step, googleProfileId, restorableProfileIds, onSelectGoogleProfile]);

  useEffect(() => {
    if (step === "view" && viewerOpen) setLocal((current) => current.viewerSeen ? current : { ...current, viewerSeen: true });
  }, [step, viewerOpen]);

  const page = stepPage[step];
  const elsewhere = page !== null && activeView !== page;
  const frame: Frame = elsewhere
    ? { key: `elsewhere-${page}`, target: null, focus: "title", copy: { ...text.elsewhere, body: fill(text.elsewhere.body, { page: text.pages[page!] }) }, actions: ["return"] }
    : frameFor(step, signals, local, isHeld, text);
  // Next and Back make the spotlight travel to the frame they lead to; a click on the page or a step
  // that moves on by itself moves it at once (design §6). A press counts for the next frame change.
  const [pressedOn, setPressedOn] = useState<string | null>(null);
  const [glideTo, setGlideTo] = useState<string | null>(null);
  if (pressedOn !== null && pressedOn !== frame.key) {
    setPressedOn(null);
    setGlideTo(frame.key);
  }
  const dialogOpen = useAppDialogOpen();
  const visible = !viewerOpen && !dialogOpen;
  const target = useTargetRect(frame.target, visible, glideTo === frame.key);
  useWheelBeneath(visible);
  const rect = target.rect;
  // The popover closes while the spotlight travels and opens again at the new control.
  const popoverOpen = !target.moving;
  const controlReady = useControlReady(frame.control ?? null, visible);
  const located = frame.target === null || rect !== null;
  const shown: Frame = located ? frame : { ...frame, key: `${frame.key}-preparing`, copy: text.preparing, busy: true, actions: [], focus: "title" };
  const previous = index > 0 ? tourStepIds[index - 1] : null;

  // The anchor is where the spotlight is going: the popover opens in place and stays on the control as the page scrolls.
  const anchor = useRef({
    getBoundingClientRect: () => target.destination() ?? new DOMRect(window.innerWidth / 2, window.innerHeight / 2 - 120, 0, 0),
  });

  // Focus follows the step (design §6): a popover button once the popover is open, so Tab stays among Skip, Back and Next.
  // Next is disabled until its control is ready, so focus moves to it then.
  const focusKey = `${shown.key}:${located}:${popoverOpen}:${controlReady}`;
  useEffect(() => {
    if (!visible) return;
    const handle = requestAnimationFrame(() => {
      const element = contentRef.current?.querySelector<HTMLElement>(`[data-tour-focus="${shown.focus}"]:not(:disabled)`);
      const target = element ?? contentRef.current?.querySelector<HTMLElement>('[data-tour-focus="title"]');
      target?.focus({ preventScroll: true });
      // In a short window the popover scrolls: bring the focused button into its view without moving the page.
      const scroller = target?.closest<HTMLElement>('[data-slot="popover-content"]');
      if (target && scroller && scroller.scrollHeight > scroller.clientHeight) {
        const box = target.getBoundingClientRect();
        const view = scroller.getBoundingClientRect();
        const inset = parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
        if (box.bottom > view.bottom - inset) scroller.scrollTop += box.bottom - view.bottom + inset;
        else if (box.top < view.top) scroller.scrollTop -= view.top - box.top + inset;
      }
    });
    return () => cancelAnimationFrame(handle);
    // Focus moves only when the frame changes, not on every measurement.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey, visible]);

  if (!visible) return null;
  const actions = shown.actions;
  // On a step with a control, Next presses it; the step then advances on the project's state as usual.
  // A held step is already done, so Next only moves on.
  const pressNext = () => {
    setPressedOn(frame.key);
    if (shown.control && !isHeld) { document.querySelector<HTMLElement>(shown.control)?.click(); return; }
    const following = nextStep(step);
    if (following) goTo(following);
  };
  // Back opens the previous step on its page. From the closing message it returns to View panorama.
  const goBack = () => {
    setPressedOn(frame.key);
    if (shown.key === "finished") { setLocal((current) => ({ ...current, viewerSeen: false })); return; }
    if (!previous) return;
    const previousPage = stepPage[previous];
    if (previousPage && previousPage !== activeView) onNavigate(previousPage);
    goTo(previous, previousPage ?? activeView);
  };
  return <>
    {createPortal(<Spotlight rect={rect} header={target.header} />, document.body)}
    {/* The popover opens anew for each frame, so screen readers hear each step from here instead. */}
    <div className="sr-only" aria-live="polite">
      <p>{shown.copy.title}</p>
      <p>{shown.copy.body}</p>
    </div>
    {/* Keyed by frame: each step's popover opens with the Popover's own enter animation, at its control. */}
    {popoverOpen ? <Popover key={shown.key} open>
      <PopoverAnchor virtualRef={anchor} />
      <PopoverContent
        className="z-[51] max-h-(--radix-popover-content-available-height) w-80 overflow-y-auto overscroll-contain"
        side="bottom"
        align={rect ? "start" : "center"}
        sideOffset={12}
        collisionPadding={16}
        updatePositionStrategy="always"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        data-tour-popover=""
        data-tour-step={step}
        data-tour-frame={shown.key}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => event.preventDefault()}
      >
        <div ref={contentRef} className="first-panorama-tour">
        <div className="first-panorama-tour-head">
          <p className="text-xs text-muted-foreground">{fill(text.count, { n: index + 1, total: tourStepIds.length })}</p>
          <h2 id={titleId} className="first-panorama-tour-title font-medium" tabIndex={-1} data-tour-focus="title">{shown.copy.title}</h2>
        </div>
        <div id={bodyId} className="first-panorama-tour-body text-sm text-muted-foreground">
          {shown.busy
            ? <p className="first-panorama-tour-busy"><Spinner aria-hidden="true" />{shown.copy.body}</p>
            : <p>{shown.copy.body}</p>}
        </div>
        <div className="first-panorama-tour-actions">
          <div className="first-panorama-tour-actions-start">
            <Button type="button" variant="ghost" size="sm" onClick={() => writeFirstPanoramaGuide("dismissed")}>{text.skip}</Button>
            {actions.includes("back") ? <Button type="button" variant="outline" size="sm" onClick={goBack}>{text.back}</Button> : null}
          </div>
          {actions.includes("return") && page ? <Button type="button" size="sm" onClick={() => onNavigate(page)}>{text.returnHere}</Button> : null}
          {actions.includes("retry") ? <Button type="button" size="sm" data-tour-focus="retry" onClick={() => setLocal((current) => ({ ...current, retrying: true }))}>{text.retry}</Button> : null}
          {actions.includes("restart") ? <Button type="button" size="sm" data-tour-focus="restart" onClick={onRetrySources}>{text.retry}</Button> : null}
          {actions.includes("next") ? <Button type="button" size="sm" data-tour-focus="next" disabled={Boolean(shown.control) && !isHeld && !controlReady} onClick={pressNext}>{text.next}</Button> : null}
          {actions.includes("finish") ? <Button type="button" size="sm" data-tour-focus="finish" onClick={() => writeFirstPanoramaGuide("done")}>{text.finish}</Button> : null}
        </div>
        </div>
      </PopoverContent>
    </Popover> : null}
  </>;
}
