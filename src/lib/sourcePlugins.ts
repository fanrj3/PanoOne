import type { JobConfig } from "./appStorage";
import { kernelApi, localizedText, type KernelSource } from "./kernelApi";

export const supportedSources = [
  { provider: "google", namespace: "gsv", pluginId: "panoone.gsv", label: "Google Street View" },
  { provider: "mapillary", namespace: "mapillary", pluginId: "panoone.mapillary", label: "Mapillary" },
] as const;

export type PluginSettingsId = (typeof supportedSources)[number]["pluginId"] | "panoone.gsv-depth";
export function hasPluginSettings(id: string): id is PluginSettingsId {
  return id === "panoone.gsv-depth" || supportedSources.some(source => source.pluginId === id);
}

export type SourcePlugins = {
  sources: KernelSource[];
  depth: boolean;
  depthDecoder: boolean;
};
export type SourcePluginStatus = SourcePlugins | "error" | null | undefined;

export async function readSourcePlugins(port: number): Promise<SourcePlugins> {
  const [sources, postprocessors] = await Promise.all([kernelApi.sources(port), kernelApi.postprocessors(port)]);
  const depthDecoder = postprocessors.some(({ pluginId, name }) => pluginId === "panoone.gsv-depth" && name === "decode");
  return {
    sources,
    depthDecoder,
    depth: depthDecoder && sources.some(({ namespace, capabilities }) => namespace === "gsv" && capabilities?.assets?.includes("depth/gsv")),
  };
}

export function sourceOptions(plugins: SourcePluginStatus, language: string, usage: "region" | "image") {
  return supportedSources.flatMap((source) => {
    const entry = plugins && plugins !== "error" ? plugins.sources.find(({ namespace }) => namespace === source.namespace) : undefined;
    const available = usage === "region" ? entry?.capabilities?.discover?.region?.length : entry?.capabilities?.assets?.includes("image");
    return plugins === null || available
      ? [{ ...source, label: localizedText(entry?.displayName, language) || source.label }]
      : [];
  });
}

export function withAvailableDownloadAssets(config: JobConfig, plugins: SourcePluginStatus): JobConfig {
  if (config.provider !== "google" || plugins === null || (plugins && plugins !== "error" && plugins.depth)) return config;
  return { ...config, saveDepthMaps: false, saveDepthMapMetadata: false };
}

export const sourcePluginText = {
  zh: { unavailable: "此数据源当前不可用。请在插件页启用对应插件。", empty: "请在插件页启用支持影像下载的数据源。", loading: "正在读取数据源插件…", loadFailed: "无法读取数据源插件。请检查本机服务后重试。", depth: "GSV 深度解码", idLimit: "单个 GSV 下载最多 20,000 个 ID。请拆分列表后分批下载。", outputFolder: "请选择绝对路径的输出文件夹。", remoteController: "GSV 下载不能发送到其他主控。请在主控电脑上开始下载。", browserKernel: "GSV 下载不能从此浏览器页面开始，请在桌面应用中开始。" },
  en: { unavailable: "This source is unavailable. Enable its plugin on the Plugins page.", empty: "Enable a source plugin with image downloads on the Plugins page.", loading: "Reading source plugins…", loadFailed: "Could not read source plugins. Check the local service and try again.", depth: "GSV depth decoder", idLimit: "A GSV download takes at most 20,000 IDs. Split the list into several downloads.", outputFolder: "Choose an output folder with an absolute path.", remoteController: "GSV downloads cannot be sent to another controller. Start the download on the controller computer.", browserKernel: "GSV downloads cannot start from this browser page. Start them in the desktop app." },
  es: { unavailable: "Este origen no está disponible. Activa su complemento en la página Complementos.", empty: "Activa un complemento de origen con descarga de imágenes en Complementos.", loading: "Leyendo complementos de origen…", loadFailed: "No se pudieron leer los complementos de origen. Comprueba el servicio local e inténtalo de nuevo.", depth: "Decodificador de profundidad GSV", idLimit: "Una descarga de GSV admite como máximo 20 000 ID. Divide la lista en varias descargas.", outputFolder: "Elige una carpeta de salida con una ruta absoluta.", remoteController: "Las descargas de GSV no se pueden enviar a otro controlador. Inicia la descarga en el equipo controlador.", browserKernel: "Las descargas de GSV no pueden iniciarse desde esta página del navegador. Inícialas en la aplicación de escritorio." },
  ja: { unavailable: "この取得元は利用できません。プラグイン画面で対応するプラグインを有効にしてください。", empty: "プラグイン画面で画像取得に対応するプラグインを有効にしてください。", loading: "取得元プラグインを読み込み中…", loadFailed: "取得元プラグインを読み込めませんでした。ローカルサービスを確認して再試行してください。", depth: "GSV 深度デコーダー", idLimit: "GSV のダウンロードは 1 回につき最大 20,000 件の ID です。リストを分けてダウンロードしてください。", outputFolder: "出力フォルダーは絶対パスで指定してください。", remoteController: "GSV のダウンロードは他のコントローラーに送信できません。コントローラーの端末でダウンロードを開始してください。", browserKernel: "GSV のダウンロードはこのブラウザー画面からは開始できません。デスクトップアプリで開始してください。" },
} as const;

export async function requireSourcePlugin(
  provider: JobConfig["provider"],
  read: () => Promise<SourcePlugins>,
  usage: "region" | "image",
  copy: { loadFailed: string; unavailable: string },
) {
  const plugins = await read().catch((cause: unknown) => { throw Object.assign(new Error(copy.loadFailed), { cause }); });
  if (!sourceOptions(plugins, "en", usage).some((source) => source.provider === provider)) {
    throw new Error(copy.unavailable);
  }
  return plugins;
}
