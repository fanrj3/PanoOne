// 主程序读取的下载字段不能被插件的默认值覆盖。
const downloadFields = new Set([
  "plugin", "sourceSizeMode", "workers", "autoWorkers", "metadataRetries", "tileRetries", "requestTimeoutSecs",
  "resizeWidth", "resizeHeight", "jpegQuality", "namingTemplate", "imageSubdir", "panoramaMetadata",
  "saveDepthMaps", "saveDepthMapMetadata",
]);

function canExpose(settings, name) {
  return !downloadFields.has(name) && !(name in settings);
}

// 旧任务和内置预设仍在顶层保存分辨率。只读取插件声明的专用字段。
export function pluginAcquisitionSettings(settings, schema) {
  const legacy = Object.keys(schema?.properties ?? {}).filter(name =>
    !downloadFields.has(name) && Object.hasOwn(settings, name));
  return { ...Object.fromEntries(legacy.map(name => [name, settings[name]])), ...settings.plugin };
}

export function resolvedAcquisitionSettings(settings, plugin) {
  const aliases = Object.fromEntries(Object.entries(plugin).filter(([name]) => canExpose(settings, name)));
  return { ...settings, ...aliases, plugin };
}

// 查找旧任务时，同名字段无法确定来源，必须分别保存和匹配。
export function legacyAcquisitionSettings({ plugin, ...settings }) {
  if (!plugin || typeof plugin !== "object" || Array.isArray(plugin)
      || !Object.keys(plugin).every(name => canExpose(settings, name))) return null;
  return { ...settings, ...plugin };
}
