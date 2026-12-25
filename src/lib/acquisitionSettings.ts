import type { JobConfig } from "./appStorage";

type DownloadInput =
  | { kind: "ids"; normalizedWorkers: number; normalizedJpegQuality: number }
  | { kind: "project"; imageSubdir?: string };

// 项目下载与按 ID 下载使用同一组参数。插件字段只属于当前数据源。
export function acquisitionSettings(config: JobConfig, input: DownloadInput): Record<string, unknown> {
  const { provider, mapillary } = config;
  const project = input.kind === "project";
  const google = provider === "google";
  const plugin = config.pluginAcquireSettings?.[provider];
  const settings: Record<string, unknown> = {
    sourceSizeMode: config.sourceSizeMode,
    resizeWidth: config.resizeWidth ?? 0,
    resizeHeight: config.resizeHeight ?? 0,
    jpegQuality: project ? config.jpegQuality : input.normalizedJpegQuality,
    namingTemplate: config.namingTemplate,
    workers: project ? config.workers : input.normalizedWorkers,
    metadataRetries: config.metadataRetries,
    tileRetries: config.tileRetries,
  };
  if (config.autoWorkers) settings.autoWorkers = true;
  if (google) settings.zoom = config.zoom;
  if (provider === "mapillary") settings.imageSize = mapillary.imageSize;
  if (project || provider === "mapillary") settings.imageSubdir = project ? input.imageSubdir : mapillary.imageSubdir;
  if (project || provider !== "mapillary") {
    settings.panoramaMetadata = {
      xmp360: config.writeXmp360, panoId: config.writePanoId,
      copyright: config.writeCopyright, software: config.writeSoftware,
    };
  }
  if (project || (google && (config.saveDepthMaps || config.saveDepthMapMetadata))) {
    settings.saveDepthMaps = config.saveDepthMaps;
    settings.saveDepthMapMetadata = config.saveDepthMapMetadata;
  }
  if (plugin || (!google && provider !== "mapillary")) settings.plugin = plugin ?? {};
  return settings;
}
