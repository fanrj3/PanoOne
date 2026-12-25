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
  port?: number;
  sources: KernelSource[];
  depth: boolean;
  depthDecoder: boolean;
};
export type SourcePluginStatus = SourcePlugins | "error" | null | undefined;

export function sourceNamespace(provider: string) {
  return supportedSources.find(source => source.provider === provider)?.namespace ?? provider;
}

function sourceLabel(source: KernelSource, sources: KernelSource[], language: string) {
  const locale = language === "zh" ? "zh-CN" : language;
  const label = localizedText(source.displayName, locale) || source.namespace;
  const duplicate = sources.some(other => other.namespace !== source.namespace
    && (localizedText(other.displayName, locale) || other.namespace) === label);
  return duplicate ? `${label} (${source.namespace})` : label;
}

export function providerLabel(provider: string, plugins?: SourcePluginStatus, language = "en"): string {
  const known = supportedSources.find(source => source.provider === provider || source.namespace === provider);
  if (plugins && plugins !== "error") {
    const source = plugins.sources.find(entry => entry.namespace === sourceNamespace(provider));
    if (source) return sourceLabel(source, plugins.sources, language);
  }
  return known?.label ?? provider;
}

export function supportsIdDownload(source: KernelSource) {
  const { ids, acquire } = source.capabilities;
  return !!ids && (ids.lookup || acquire?.idsWithoutLookup === true);
}

export function requiresLocalAcquisition(sources: Pick<KernelSource, "namespace" | "capabilities">[], provider: string) {
  const namespace = sourceNamespace(provider);
  const acquire = sources.find(entry => entry.namespace === namespace)?.capabilities.acquire;
  return acquire?.distributable === false || acquire?.strategies?.every(strategy => strategy === "plugin") === true;
}

export async function readSourcePlugins(port: number): Promise<SourcePlugins> {
  const [sources, postprocessors] = await Promise.all([kernelApi.sources(port), kernelApi.postprocessors(port)]);
  const depthDecoder = postprocessors.some(({ pluginId, name }) => pluginId === "panoone.gsv-depth" && name === "decode");
  return {
    sources, port,
    depthDecoder,
    depth: depthDecoder && sources.some(({ namespace, capabilities }) => namespace === "gsv" && capabilities?.assets?.includes("depth/gsv")),
  };
}

export function sourceOptions(plugins: SourcePluginStatus, language: string, usage: "region" | "image" | "ids") {
  if (plugins === null) return [...supportedSources];
  if (!plugins || plugins === "error") return [];
  return plugins.sources.flatMap(source => {
    const { namespace, capabilities } = source;
    const available = usage === "region" ? capabilities.discover?.region?.length
      : capabilities.assets?.some(kind => kind === "image" || kind.startsWith("image/"));
    if (!available || (usage === "ids" && !supportsIdDownload(source))) return [];
    const known = supportedSources.find(entry => entry.namespace === namespace);
    const label = sourceLabel(source, plugins.sources, language);
    return [{ namespace, provider: known?.provider ?? namespace, pluginId: source.pluginId, label }];
  });
}

export function withAvailableDownloadAssets(config: JobConfig, plugins: SourcePluginStatus): JobConfig {
  if (config.provider === "google" && (plugins === null || (plugins && plugins !== "error" && plugins.depth))) return config;
  return { ...config, saveDepthMaps: false, saveDepthMapMetadata: false };
}

export const sourcePluginText = {
  zh: {
    unavailable: "此数据源当前不可用。请在插件页启用对应插件。", empty: "请在插件页启用支持此操作的数据源。",
    loading: "正在读取数据源插件…", loadFailed: "无法读取数据源插件。请检查本机服务后重试。", depth: "GSV 深度解码",
    idLimit: "单个下载任务最多接受 20,000 个 ID。请分批下载。", outputFolder: "请选择绝对路径的输出文件夹。",
    remoteController: "请在主控电脑上开始此来源的下载。", browserKernel: "请在桌面应用中开始此来源的下载。",
  },
  en: {
    unavailable: "This source is unavailable. Enable its plugin on the Plugins page.", empty: "Enable a source plugin that supports this action on the Plugins page.",
    loading: "Reading source plugins…", loadFailed: "Could not read source plugins. Check the local service and try again.", depth: "GSV depth decoder",
    idLimit: "Each download accepts up to 20,000 IDs. Split the list into several downloads.", outputFolder: "Choose an output folder with an absolute path.",
    remoteController: "Start this download on the controller computer.", browserKernel: "Start this download in the desktop app.",
  },
  es: {
    unavailable: "Este origen no está disponible. Activa su complemento en la página Complementos.", empty: "Activa un complemento compatible con esta acción en la página Complementos.",
    loading: "Leyendo complementos de origen…", loadFailed: "No se pudieron leer los complementos de origen. Comprueba el servicio local e inténtalo de nuevo.", depth: "Decodificador de profundidad GSV",
    idLimit: "Una descarga admite como máximo 20 000 ID. Divide la lista en varias descargas.", outputFolder: "Elige una carpeta de salida con una ruta absoluta.",
    remoteController: "Inicia la descarga en el equipo controlador.", browserKernel: "Inicia la descarga en la aplicación de escritorio.",
  },
  ja: {
    unavailable: "この取得元は利用できません。プラグイン画面で対応するプラグインを有効にしてください。", empty: "プラグイン画面でこの操作に対応する取得元プラグインを有効にしてください。",
    loading: "取得元プラグインを読み込み中…", loadFailed: "取得元プラグインを読み込めませんでした。ローカルサービスを確認して再試行してください。", depth: "GSV 深度デコーダー",
    idLimit: "1 回のダウンロードにつき最大 20,000 件の ID です。リストを分けてダウンロードしてください。", outputFolder: "出力フォルダーは絶対パスで指定してください。",
    remoteController: "コントローラーの端末でダウンロードを開始してください。", browserKernel: "デスクトップアプリでダウンロードを開始してください。",
  },
} as const;

export async function requireSourcePlugin(
  provider: JobConfig["provider"],
  read: () => Promise<SourcePlugins>,
  usage: "region" | "image" | "ids",
  copy: { loadFailed: string; unavailable: string },
) {
  const plugins = await read().catch((cause: unknown) => { throw Object.assign(new Error(copy.loadFailed), { cause }); });
  if (!sourceOptions(plugins, "en", usage).some((source) => source.provider === provider)) {
    throw new Error(copy.unavailable);
  }
  return plugins;
}
