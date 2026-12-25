import type { JobConfig } from "./appStorage";
import { normalizeControllerUrl, pairedControllerUrlValid, validPairingCode } from "./workersSetup";
import type { Text } from "../views/sessionWorkspaceText";

/** The desktop service serializes the controller error body into its IPC error message. */
export function isDownloadDiskFullError(reason: unknown): boolean {
  if (reason && typeof reason === "object") {
    if ("code" in reason && reason.code === "output_disk_full") return true;
    if ("error" in reason && reason.error === "output_disk_full") return true;
  }
  const message = reason instanceof Error ? reason.message : String(reason);
  return message === "output_disk_full" || /"error"\s*:\s*"output_disk_full"/.test(message);
}

export type DownloadFieldKey = "nodeCount" | "workerConcurrency" | "controllerUrl" | "pairingCode" | "joinCommand" | "controllerPairingCode";
export type DownloadFieldInput = {
  mode: "local" | "controller" | "worker";
  nodeCount: number;
  workerConcurrency: number;
  controllerUrl: string;
  pairingCode: string;
  controllerPairingCode?: string;
};

/** Mirror the runner's action-specific checks without editing the entered values. */
export function validateDownloadFields(
  input: DownloadFieldInput,
  text: Text,
  scope: "launch" | "saveController" | "startWorker" = "launch",
): Partial<Record<DownloadFieldKey, string>> {
  const errors: Partial<Record<DownloadFieldKey, string>> = {};
  if (scope === "launch" && (!Number.isInteger(input.nodeCount) || input.nodeCount < 1 || input.nodeCount > 128)) {
    errors.nodeCount = text("电脑数量需要为 1 至 128 的整数。", "Computer count must be an integer from 1 to 128.", "La cantidad de equipos debe ser un entero de 1 a 128.", "コンピューター数は 1〜128 の整数で入力してください。");
  }
  if (scope === "startWorker" && (!Number.isInteger(input.workerConcurrency) || input.workerConcurrency < 1 || input.workerConcurrency > 128)) {
    errors.workerConcurrency = text("工作节点下载并发数需要为 1 至 128 的整数。", "Worker concurrency must be an integer from 1 to 128.", "La concurrencia del Worker debe ser un entero de 1 a 128.", "Worker の並列数は 1〜128 の整数で入力してください。");
  }
  const codeMessage = () => text("请输入 4–64 位配对码，仅限英文字母、数字、- 和 _。", "Enter a 4–64 character pairing code using ASCII letters, numbers, - and _.", "Introduce un código de 4–64 caracteres: letras ASCII, números, - y _.", "ペアリングコードは半角英数字・-・_ の 4〜64 文字で入力してください。");
  if (scope !== "launch" || input.mode === "worker") {
    if (input.controllerUrl.trim() && !pairedControllerUrlValid(normalizeControllerUrl(input.controllerUrl))) {
      errors.controllerUrl = text("请输入有效的主控 URL，以 http:// 或 https:// 开头。", "Enter a valid controller URL starting with http:// or https://.", "Introduce una URL válida del controlador que empiece por http:// o https://.", "http:// または https:// で始まる有効なコントローラー URL を入力してください。");
    }
    if (!validPairingCode(input.pairingCode)) errors.pairingCode = codeMessage();
  }
  // Local controller startup validates this code on the backend. Omission means
  // the caller has not supplied that setting, rather than an empty pairing code.
  if (scope === "launch" && input.mode === "controller" && input.controllerPairingCode !== undefined && !validPairingCode(input.controllerPairingCode)) {
    errors.controllerPairingCode = codeMessage();
  }
  return errors;
}

export function downloadStateLabel(state: string | undefined, text: Text): string {
  switch (state) {
    case "created": return text("已创建", "Created", "Creado", "作成済み");
    case "prepared": case "ready": return text("已准备", "Prepared", "Preparado", "準備済み");
    case "starting": return text("正在启动", "Starting", "Iniciando", "起動中");
    case "queued": return text("等待下载", "Queued", "En cola", "待機中");
    case "running": return text("下载中", "Downloading", "Descargando", "ダウンロード中");
    case "pausing": return text("正在暂停", "Pausing", "Pausando", "一時停止中");
    case "paused": return text("已暂停", "Paused", "Pausado", "一時停止済み");
    case "cancelling": return text("正在停止", "Stopping", "Deteniendo", "停止中");
    case "cancelled": return text("已停止", "Stopped", "Detenido", "停止済み");
    case "completed": case "complete": return text("已完成", "Completed", "Completado", "完了");
    case "completed_with_errors": return text("已完成，部分失败", "Completed with errors", "Completado con errores", "一部失敗して完了");
    case "failed": return text("下载失败", "Failed", "Error", "失敗");
    case "interrupted": return text("已中断，可继续", "Interrupted; can resume", "Interrumpido; se puede reanudar", "中断・再開可能");
    case "unknown": case undefined: case "": return text("状态未知", "Unknown state", "Estado desconocido", "状態不明");
    default: return state;
  }
}

/** A read-only description of config, not a prediction of per-image dimensions. */
export function downloadSpecification(settings: JobConfig, text: Text, mode: "local" | "controller" | "worker" = "local"): { source: string; output: string; execution: string } {
  const sizedOutput = Boolean(settings.resizeWidth && settings.resizeHeight);
  const dimensions = `${settings.resizeWidth} × ${settings.resizeHeight}`;
  let source: string;
  if (settings.provider === "mapillary") {
    source = settings.sourceSizeMode === "auto"
      ? sizedOutput
        ? text("从已保存的规格链接中逐图自动选择满足输出的规格。", "Automatically select an available saved size URL for each image to meet the output.", "Selecciona automáticamente un enlace de tamaño guardado por imagen para la salida.", "保存済みリンクから、出力寸法を満たすサイズを画像ごとに自動選択します。")
        : text("逐图使用已保存链接中的最大可用规格。", "Use the largest available saved size URL for each image.", "Usa el enlace guardado del mayor tamaño disponible por imagen.", "画像ごとに保存済みリンクの最大利用可能サイズを使用します。")
      : text(`使用已保存的 ${settings.mapillary.imageSize === "original" ? "原图" : settings.mapillary.imageSize} 规格链接；实际像素以取得的影像为准。`, `Use saved ${settings.mapillary.imageSize} size URLs; actual dimensions depend on the image.`, `Usa enlaces guardados de tamaño ${settings.mapillary.imageSize}; los píxeles dependen de la imagen.`, `保存済みの ${settings.mapillary.imageSize} サイズリンクを使用します。実寸は画像によって異なります。`);
  } else if (settings.provider !== "google") {
    const options = Object.entries(settings.pluginAcquireSettings?.[settings.provider] ?? {})
      .map(([key, value]) => `${key} = ${typeof value === "object" ? JSON.stringify(value) : String(value)}`);
    source = [settings.provider, ...options].join(" · ");
  } else {
    source = settings.sourceSizeMode === "auto"
      ? sizedOutput
        ? text("按逐图元信息自动选择满足输出的最小可用规格；不足时使用最大规格。", "Select the smallest available size meeting the output from each image’s metadata; use the largest if none meets it.", "Elige el menor tamaño disponible que cubra la salida según cada imagen; si no existe, usa el mayor.", "各画像のメタデータから出力を満たす最小サイズを選択し、満たせない場合は最大サイズを使用します。")
        : text("按逐图元信息自动选择最大可用规格。", "Select the largest available size from each image’s metadata.", "Elige el mayor tamaño disponible según los metadatos de cada imagen.", "各画像のメタデータから最大利用可能サイズを自動選択します。")
      : text(`Google zoom ${settings.zoom}；实际像素以逐图元信息为准。`, `Google zoom ${settings.zoom}; actual dimensions come from each image’s metadata.`, `Google zoom ${settings.zoom}; las dimensiones dependen de los metadatos de cada imagen.`, `Google zoom ${settings.zoom}。実寸は各画像のメタデータによって異なります。`);
  }
  const output = sizedOutput
    ? settings.provider === "mapillary"
      ? text(`等比例缩小至 ${dimensions} 范围内，不放大。`, `Proportionally downsample within ${dimensions}; do not upscale.`, `Reduce proporcionalmente dentro de ${dimensions}, sin ampliar.`, `縦横比を保って ${dimensions} 以内に縮小します。拡大しません。`)
      : text(`输出 ${dimensions} 像素。`, `Output ${dimensions} pixels.`, `Salida de ${dimensions} píxeles.`, `出力 ${dimensions} ピクセル。`)
    : text("保留取得规格的尺寸，不再缩放。", "Keep the downloaded size without additional resizing.", "Conserva el tamaño descargado sin redimensionarlo.", "取得したサイズを保持し、追加のリサイズは行いません。");
  const concurrency = mode !== "local"
    ? text("并发由各工作节点的设置决定", "Concurrency follows each Worker’s settings", "La concurrencia depende de cada Worker", "並列数は各 Worker の設定に従います")
    : settings.autoWorkers
    ? text("并发自动（按输入数量）", "Automatic concurrency (by input count)", "Concurrencia automática (según la cantidad de entrada)", "並列数は入力件数に応じて自動設定")
    : text(`并发 ${settings.workers}`, `Concurrency ${settings.workers}`, `Concurrencia ${settings.workers}`, `並列数 ${settings.workers}`);
  const attempts = settings.provider === "mapillary"
    ? text(`影像请求最多 ${Math.max(1, settings.tileRetries)} 次`, `Up to ${Math.max(1, settings.tileRetries)} image request attempts`, `Hasta ${Math.max(1, settings.tileRetries)} intentos por imagen`, `画像リクエストは最大 ${Math.max(1, settings.tileRetries)} 回`)
    : text(`元信息请求最多 ${Math.max(1, settings.metadataRetries)} 次，瓦片请求最多 ${Math.max(1, settings.tileRetries)} 次`, `Up to ${Math.max(1, settings.metadataRetries)} metadata and ${Math.max(1, settings.tileRetries)} tile request attempts`, `Hasta ${Math.max(1, settings.metadataRetries)} intentos de metadatos y ${Math.max(1, settings.tileRetries)} de teselas`, `メタデータは最大 ${Math.max(1, settings.metadataRetries)} 回、タイルは最大 ${Math.max(1, settings.tileRetries)} 回試行`);
  return { source, output, execution: `${concurrency} · JPEG ${settings.jpegQuality}% · ${attempts}` };
}
