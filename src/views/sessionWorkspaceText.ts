import type { Locale } from "../i18n";
import type { MetadataOperation } from "../models/metadataSession";

export type Text = (zh: string, en: string, es: string, ja: string) => string;

// Translate the runtime's numbered defaults for display only. Keep stored names and paths intact.
export function metadataDisplayName(text: Text, name: string) {
  const auto = /^(原始元信息|处理结果|GSV 元信息|Mapillary 元信息) (\d{3,})$/.exec(name);
  if (!auto) return name;
  const label = auto[1] === "原始元信息" ? text("原始元信息", "Original metadata", "Metadatos originales", "元メタデータ")
    : auto[1] === "处理结果" ? text("处理结果", "Result", "Resultado", "処理結果")
    : auto[1].split(" ")[0] + " " + text("元信息", "metadata", "metadatos", "メタデータ");
  return label + " " + auto[2];
}

export function sessionStatusLabel(text: Text, status: string): string {
  switch (status) {
    case "created": return text("已创建", "Created", "Creado", "作成済み");
    case "ready": return text("已就绪", "Ready", "Listo", "準備完了");
    case "running": case "fetching": return text("采集中", "Collecting", "Recopilando", "取得中");
    case "queued": return text("等待中", "Queued", "En cola", "待機中");
    case "completed": case "complete": return text("已完成", "Completed", "Completado", "完了");
    case "failed": return text("失败", "Failed", "Error", "失敗");
    case "cancelled": return text("已取消", "Cancelled", "Cancelado", "キャンセル済み");
    case "interrupted": return text("已中断", "Interrupted", "Interrumpido", "中断");
    case "processed": return text("已处理", "Processed", "Procesado", "処理済み");
    case "imported": return text("已导入", "Imported", "Importado", "取込済み");
    default: return status;
  }
}

export function projectFolderName(pathValue: string): string {
  const parts = pathValue.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || pathValue;
}

/** The UI language, read back through the text helper so components need no extra prop. */
export function textLocale(text: Text): Locale {
  return text("zh", "en", "es", "ja") as Locale;
}

export type CountForms = { zh: string; en: readonly [string, string]; es: readonly [string, string]; ja: string };

/** A count with its noun in the form the language needs; `{n}` is the count grouped for that language. */
export function countText(text: Text, count: number, forms: CountForms): string {
  const language = textLocale(text);
  const template = language === "zh" ? forms.zh : language === "ja" ? forms.ja
    : (language === "es" ? forms.es : forms.en)[new Intl.PluralRules(language).select(count) === "one" ? 0 : 1];
  return template.replace("{n}", count.toLocaleString(language));
}

export const recordForms: CountForms = { zh: "{n} 条记录", en: ["{n} record", "{n} records"], es: ["{n} registro", "{n} registros"], ja: "{n} 件" };
export const uniqueIdForms: CountForms = { zh: "{n} 个唯一 ID", en: ["{n} unique ID", "{n} unique IDs"], es: ["{n} ID único", "{n} IDs únicos"], ja: "一意 ID {n} 件" };

export function formatEta(seconds: number, text?: Text): string {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours <= 0) return `${minutes}:${String(secs).padStart(2, "0")}`;
  const language = text ? textLocale(text) : undefined;
  // Narrow reads "1h 5m" / "1小时 5分钟"; Japanese narrow is the Latin "1h 5m", so it gets "1 時間 5 分".
  const unit = (value: number, name: "hour" | "minute") =>
    new Intl.NumberFormat(language, { style: "unit", unit: name, unitDisplay: language === "ja" ? "short" : "narrow" }).format(value);
  return `${unit(hours, "hour")} ${unit(minutes, "minute")}`;
}

  export function sessionProgressLabel(text: Text, stage?: string) {
    switch (stage) {
      case "starting": return text("正在启动元信息程序…", "Starting the metadata runtime…", "Iniciando el motor de metadatos…", "メタデータ処理を起動しています…");
      case "opening_project": return text("正在读取项目…", "Opening the project…", "Abriendo el proyecto…", "プロジェクトを開いています…");
      case "restoring_metadata": return text("正在检查已保存的采集记录…", "Checking saved collection records…", "Verificando los registros guardados…", "保存済みの取得記録を確認しています…");
      case "import": return text("正在读取导入文件…", "Reading input files…", "Leyendo archivos…", "入力ファイルを読み込み中…");
      case "finalizing_metadata": return text("正在保存原始记录并更新项目…", "Saving original records and updating the project…", "Guardando registros originales y actualizando el proyecto…", "元のレコードを保存してプロジェクトを更新中…");
      case "saving_metadata": return text("正在生成已有元信息结果…", "Preparing saved metadata results…", "Preparando los resultados guardados…", "保存済みのメタデータ結果を準備しています…");
      case "building_metadata_index": return text("正在建立元信息查询索引…", "Building the metadata index…", "Creando el índice de metadatos…", "メタデータ検索インデックスを作成しています…");
      case "creating_project": return text("正在创建项目…", "Creating the project…", "Creando el proyecto…", "プロジェクトを作成しています…");
      case "inspecting_project": return text("正在刷新项目…", "Refreshing the project…", "Actualizando el proyecto…", "プロジェクトを更新しています…");
      case "fetching_metadata": return text("正在搜索影像 ID…", "Searching for image IDs…", "Buscando IDs de imagen…", "画像 ID を検索しています…");
      case "checking_journal": return text("正在检查已保存的采集记录…", "Checking saved collection records…", "Verificando los registros guardados…", "保存済みの取得記録を確認しています…");
      case "importing_metadata": return text("正在导入元信息…", "Importing metadata…", "Importando metadatos…", "メタデータを取り込んでいます…");
      case "processing_metadata": return text("正在处理元信息…", "Processing metadata…", "Procesando metadatos…", "メタデータを処理しています…");
      case "process": return text("正在处理元信息…", "Processing metadata…", "Procesando metadatos…", "メタデータを処理しています…");
      case "prepare_download": return text("正在生成下载清单…", "Preparing the download list…", "Preparando la lista de descarga…", "ダウンロードリストを準備しています…");
      case "record_download": return text("正在保存任务状态…", "Saving the task state…", "Guardando el estado de la tarea…", "タスク状態を保存しています…");
      case "discovery": return text("正在搜索影像…", "Discovering images…", "Descubriendo imágenes…", "画像を検出しています…");
      case "metadata": return text("正在抓取元信息…", "Fetching metadata…", "Obteniendo metadatos…", "メタデータを取得しています…");
      case "queued": return text("正在等待执行…", "Waiting in the queue…", "Esperando en la cola…", "実行待ちです…");
      case "planning": return text("正在规划探测位置…", "Planning probe locations…", "Planificando puntos de sondeo…", "探索地点を計画しています…");
      case "probing": return text("正在探测街景覆盖…", "Probing Street View coverage…", "Sondeando la cobertura…", "街景のカバレッジを確認しています…");
      case "recovering": return text("正在等待恢复…", "Waiting to retry…", "Esperando para reintentar…", "再試行を待っています…");
      case "cancelling": return text("正在取消并保存结果…", "Stopping and saving results…", "Deteniendo y guardando resultados…", "停止して結果を保存しています…");
      case "cancelled": return text("采集已取消", "Collection cancelled", "Recopilación cancelada", "取得をキャンセルしました");
      case "interrupted": return text("采集已中断，可继续采集", "Collection interrupted; resume is available", "Recopilación interrumpida; puedes reanudarla", "取得が中断されました。再開できます");
      case "stop_failed": return text("尚未确认采集进程退出", "Collection process exit is not confirmed", "No se ha confirmado el cierre del proceso de recopilación", "取得プロセスの終了を確認できていません");
      case "failed": return text("采集失败，已有结果已保留", "Collection failed; saved results are retained", "La recopilación falló; se conservan los resultados guardados", "取得に失敗しました。保存済みの結果は保持されています");
      case "completed": case "complete": return text("正在完成…", "Finishing…", "Finalizando…", "完了処理中…");
      // Workspace actions report their action name as the stage until the runtime sends its own.
      case "session_create": return text("正在创建项目…", "Creating the project…", "Creando el proyecto…", "プロジェクトを作成しています…");
      case "session_fetch": return text("正在搜索影像 ID…", "Searching for image IDs…", "Buscando IDs de imagen…", "画像 ID を検索しています…");
      case "session_import": return text("正在导入元信息…", "Importing metadata…", "Importando metadatos…", "メタデータを取り込んでいます…");
      case "session_file_columns": return text("正在读取文件列…", "Reading the file's columns…", "Leyendo las columnas del archivo…", "ファイルの列を読み込んでいます…");
      case "session_process": return text("正在处理元信息…", "Processing metadata…", "Procesando metadatos…", "メタデータを処理しています…");
      case "session_prepare_download": return text("正在生成下载清单…", "Preparing the download list…", "Preparando la lista de descarga…", "ダウンロードリストを準備しています…");
      case "session_record_download": return text("正在保存任务状态…", "Saving the task state…", "Guardando el estado de la tarea…", "タスク状態を保存しています…");
      // Never show an internal stage key; an unknown stage still says the work is going on.
      default: return text("正在执行…", "Working…", "Procesando…", "実行中…");
    }
  }

export function sessionProgressStepLabel(text: Text, step: string | undefined, resolveOperation: (name: string) => string) {
    if (step === "export") return text("写出结果文件", "Writing result files", "Escribiendo los archivos", "結果ファイルを書き出し");
    if (step === "done") return text("完成", "Done", "Completado", "完了");
    return step ? resolveOperation(step) : "";
  }

  export function sessionDownloadStageLabel(text: Text, stage?: string) {
    switch (stage) {
      case "preflight": return text("正在准备下载任务…", "Preparing the download…", "Preparando la descarga…", "ダウンロードを準備しています…");
      case "metadata": return text("正在采集全景元信息…", "Fetching panorama metadata…", "Obteniendo metadatos…", "パノラマメタデータを取得しています…");
      case "distributed": return text("正在分发与下载影像…", "Distributing and downloading images…", "Distribuyendo y descargando imágenes…", "画像を割り当ててダウンロードしています…");
      case "tiles": return text("正在下载全景瓦片…", "Downloading panorama tiles…", "Descargando mosaicos…", "パノラマタイルを取得しています…");
      case "write": return text("正在写出影像…", "Writing images…", "Escribiendo imágenes…", "画像を書き出しています…");
      case "done": return text("正在完成…", "Finishing…", "Finalizando…", "完了処理中…");
      case "queued": return text("正在等待执行…", "Waiting in the queue…", "Esperando en la cola…", "実行待ちです…");
      case "download": return text("正在下载影像…", "Downloading images…", "Descargando imágenes…", "画像を取得中…");
      default: return stage ? text("正在下载…", "Downloading…", "Descargando…", "ダウンロード中…") : text("正在启动下载任务…", "Starting the download…", "Iniciando la descarga…", "ダウンロードを開始しています…");
    }
  }

export function sessionOperationLabel(operations: MetadataOperation[], language: Locale, name: string) {
  const value = operations.find((item) => item.name === name);
  return value?.labels?.[({ zh: 0, en: 1, es: 2, ja: 3 })[language]] || value?.label || name;
}
