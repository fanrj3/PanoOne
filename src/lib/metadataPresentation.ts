type MetadataLabels = readonly [string, string, string, string];

const columnLabels: Record<string, MetadataLabels> = {
  source_id: ["影像 ID", "Image ID", "ID de imagen", "画像 ID"],
  id: ["影像 ID", "Image ID", "ID de imagen", "画像 ID"],
  longitude: ["经度", "Longitude", "Longitud", "経度"],
  latitude: ["纬度", "Latitude", "Latitud", "緯度"],
  captured_at: ["拍摄时间（UTC）", "Captured at (UTC)", "Fecha de captura (UTC)", "撮影日時（UTC）"],
  date: ["拍摄日期", "Capture date", "Fecha de captura", "撮影日"],
  year: ["拍摄年份", "Capture year", "Año de captura", "撮影年"],
  month: ["拍摄月份", "Capture month", "Mes de captura", "撮影月"],
  time_precision: ["时间精度", "Time precision", "Precisión temporal", "日時の精度"],
  image_type: ["影像类型", "Image type", "Tipo de imagen", "画像の種類"],
  capture_type: ["发现类型", "Discovery type", "Tipo de descubrimiento", "検出タイプ"],
  heading: ["朝向", "Heading", "Orientación", "方位"],
  width: ["宽度（像素）", "Width (px)", "Ancho (px)", "幅（px）"],
  height: ["高度（像素）", "Height (px)", "Alto (px)", "高さ（px）"],
  sequence_id: ["序列 ID", "Sequence ID", "ID de secuencia", "シーケンス ID"],
  sequence: ["序列 ID", "Sequence ID", "ID de secuencia", "シーケンス ID"],
};

const fieldLabels: Record<string, MetadataLabels> = {
  ...columnLabels,
  years: ["拍摄年份", "Capture years", "Años de captura", "撮影年"],
  required_fields: ["必需字段", "Required fields", "Campos obligatorios", "必須フィールド"],
  mode: ["处理方式", "Mode", "Modo", "処理方法"],
  // select_group_images: without these the other languages fell back to the plugin's Chinese labels.
  group_by: ["分组来源", "Group by", "Agrupar por", "グループ化の基準"],
  selection: ["选择时间", "Capture to keep", "Captura que conservar", "残す撮影時期"],
  relations: ["关系范围", "Relations", "Relaciones", "関係の範囲"],
  ties: ["同时间影像", "Images from the same time", "Imágenes de la misma fecha", "同時刻の画像"],
  single_phase: ["单个时相处理", "Groups with one capture", "Grupos con una sola captura", "時相が 1 つのグループ"],
  missing_date: ["缺少日期处理", "Records without a date", "Registros sin fecha", "日付のない記録"],
  frac: ["抽样比例", "Sample fraction", "Proporción de muestreo", "抽出割合"],
  count: ["抽样数量", "Sample count", "Cantidad de muestras", "抽出件数"],
  seed: ["随机种子", "Random seed", "Semilla aleatoria", "乱数シード"],
  precision: ["日期精度", "Date precision", "Precisión de fecha", "日付の精度"],
  from: ["开始日期", "Start date", "Fecha inicial", "開始日"],
  to: ["结束日期", "End date", "Fecha final", "終了日"],
  polygon: ["范围 GeoJSON", "Area GeoJSON", "Área GeoJSON", "範囲 GeoJSON"],
  csv_path: ["参考点 CSV", "Reference points CSV", "CSV de puntos de referencia", "参照点 CSV"],
  radius: ["距离（米）", "Radius (m)", "Radio (m)", "半径（m）"],
  latitude_field: ["纬度字段", "Latitude field", "Campo de latitud", "緯度フィールド"],
  longitude_field: ["经度字段", "Longitude field", "Campo de longitud", "経度フィールド"],
  interval: ["距离参数（米）", "Distance parameter (m)", "Parámetro de distancia (m)", "距離パラメーター（m）"],
  spacing: ["网格间距（米）", "Grid spacing (m)", "Espaciado de cuadrícula (m)", "グリッド間隔（m）"],
  origin: ["原点方式", "Grid origin", "Origen de la cuadrícula", "グリッドの原点"],
  origin_latitude: ["原点纬度", "Origin latitude", "Latitud del origen", "原点の緯度"],
  origin_longitude: ["原点经度", "Origin longitude", "Longitud del origen", "原点の経度"],
  keep: ["保留方式", "Keep", "Conservar", "保持方法"],
  min_captures: ["最小时相数", "Minimum captures", "Capturas mínimas", "最小撮影回数"],
  min_count: ["最小计数", "Minimum count", "Cantidad mínima", "最小件数"],
  unit: ["时间单位", "Time unit", "Unidad de tiempo", "時間単位"],
  sample_per_sequence: ["每条序列数量", "Samples per sequence", "Muestras por secuencia", "シーケンスごとの抽出件数"],
  keep_count: ["序列数量", "Sequence count", "Cantidad de secuencias", "シーケンス数"],
  txt_path: ["ID 清单", "ID list", "Lista de IDs", "ID リスト"],
  path: ["标签文件", "Label file", "Archivo de etiquetas", "ラベルファイル"],
  id_field: ["影像 ID 字段", "Image ID field", "Campo de ID de imagen", "画像 ID フィールド"],
  label_field: ["标签字段", "Label field", "Campo de etiqueta", "ラベルフィールド"],
  value: ["比较值", "Comparison value", "Valor de comparación", "比較値"],
  scope: ["筛选范围", "Filter scope", "Ámbito del filtro", "フィルターの範囲"],
  samples_per_sequence: ["每条序列标签数量", "Labels per sequence", "Etiquetas por secuencia", "シーケンスごとのラベル数"],
  text: ["版权文本", "Copyright text", "Texto de copyright", "著作権テキスト"],
  minimum: ["起始朝向", "Start heading", "Orientación inicial", "開始方位"],
  maximum: ["结束朝向", "End heading", "Orientación final", "終了方位"],
  min_width: ["最小宽度", "Minimum width", "Ancho mínimo", "最小幅"],
  max_width: ["最大宽度", "Maximum width", "Ancho máximo", "最大幅"],
  min_height: ["最小高度", "Minimum height", "Alto mínimo", "最小高さ"],
  max_height: ["最大高度", "Maximum height", "Alto máximo", "最大高さ"],
  logic: ["条件关系", "Condition logic", "Relación entre condiciones", "条件の関係"],
  conditions: ["筛选条件", "Filter conditions", "Condiciones del filtro", "絞り込み条件"],
  shape_path: ["形状 GeoJSON", "Shape GeoJSON", "Forma GeoJSON", "シェイプ GeoJSON"],
  buffer: ["缓冲距离（米）", "Buffer distance (m)", "Distancia de búfer (m)", "バッファー距離（m）"],
};

// Values emitted by session_sources.py; unknown/custom values remain unchanged.
const cellValueLabels: Record<string, Record<string, MetadataLabels>> = {
  image_type: {
    panorama: ["全景影像", "Panorama", "Panorámica", "パノラマ画像"],
    perspective: ["普通影像", "Perspective image", "Imagen en perspectiva", "通常画像"],
  },
  capture_type: {
    current: ["当前", "Current", "Actual", "現在"],
    historic: ["历史", "Historic", "Histórica", "過去"],
    adjacent: ["相邻", "Adjacent", "Adyacente", "隣接"],
  },
  time_precision: {
    year: ["年", "Year", "Año", "年"],
    month: ["月", "Month", "Mes", "月"],
    day: ["日", "Day", "Día", "日"],
    millisecond: ["毫秒", "Millisecond", "Milisegundo", "ミリ秒"],
  },
};

// Choice values of the processing operations in plugins/panoone.ops-core, keyed operation.field.value.
// A plugin's own Chinese choiceLabels still win in Chinese; unknown or custom values stay as they are.
const choiceLabels: Record<string, MetadataLabels> = {
  "filter_image_type.image_type.panorama": ["全景影像", "Panorama", "Panorámica", "パノラマ画像"],
  "filter_image_type.image_type.perspective": ["普通影像", "Perspective image", "Imagen en perspectiva", "通常画像"],
  "random_sample.mode.fraction": ["按比例", "By fraction", "Por proporción", "割合で"],
  "random_sample.mode.count": ["按数量", "By count", "Por cantidad", "件数で"],
  "filter_date_range.precision.month": ["按月", "By month", "Por mes", "月単位"],
  "filter_date_range.precision.day": ["按日", "By day", "Por día", "日単位"],
  "filter_by_point_distance.mode.include": ["保留范围内", "Keep inside", "Conservar dentro", "範囲内を保持"],
  "filter_by_point_distance.mode.exclude": ["排除范围内", "Exclude inside", "Excluir dentro", "範囲内を除外"],
  "resample_grid.origin.auto": ["数据均值", "Data mean", "Media de los datos", "データの平均"],
  "resample_grid.origin.manual": ["手动指定", "Manual", "Manual", "手動指定"],
  "resample_grid.keep.first": ["按 ID 首个", "First by ID", "Primero por ID", "ID 順の先頭"],
  "resample_grid.keep.newest": ["时间最新", "Newest", "Más reciente", "最新"],
  "resample_grid.keep.center": ["距格内图片分布中心最近", "Nearest the cell's image center", "Más cercana al centro de la celda", "セル内の分布中心に最も近い"],
  "select_group_images.group_by.sample": ["按采样点", "By sample point", "Por punto de muestreo", "採取地点ごと"],
  "select_group_images.group_by.history": ["按历史关系", "By history links", "Por relaciones históricas", "履歴の関係で"],
  "select_group_images.selection.newest": ["最新", "Newest", "Más reciente", "最新"],
  "select_group_images.selection.oldest": ["最早", "Oldest", "Más antigua", "最古"],
  "select_group_images.selection.both": ["最新和最早", "Newest and oldest", "Más reciente y más antigua", "最新と最古"],
  "select_group_images.relations.root_history": ["仅根历史", "Root history only", "Solo historial raíz", "ルート履歴のみ"],
  "select_group_images.relations.all": ["全部关系", "All relations", "Todas las relaciones", "すべての関係"],
  "select_group_images.time_precision.auto": ["自动", "Automatic", "Automática", "自動"],
  "select_group_images.time_precision.month": ["月", "Month", "Mes", "月"],
  "select_group_images.time_precision.day": ["日", "Day", "Día", "日"],
  "select_group_images.time_precision.timestamp": ["时间戳", "Timestamp", "Marca de tiempo", "タイムスタンプ"],
  "select_group_images.ties.all": ["全部保留", "Keep all", "Conservar todas", "すべて保持"],
  "select_group_images.ties.nearest": ["只保留最近的一张", "Nearest only", "Solo la más cercana", "最も近い 1 枚のみ"],
  "select_group_images.single_phase.exclude": ["排除该组", "Exclude the group", "Excluir el grupo", "グループを除外"],
  "select_group_images.single_phase.keep": ["保留该组", "Keep the group", "Conservar el grupo", "グループを保持"],
  "select_group_images.missing_date.exclude": ["排除该记录", "Exclude the record", "Excluir el registro", "記録を除外"],
  "select_group_images.missing_date.error": ["报错并停止", "Stop with an error", "Detener con un error", "エラーで停止"],
  "analyze_history.mode.mark": ["标注全部", "Mark all", "Marcar todo", "すべてマーク"],
  "analyze_history.mode.history_only": ["仅历史组", "History groups only", "Solo grupos con historial", "履歴グループのみ"],
  "analyze_history.mode.latest_only": ["仅最新时相", "Latest capture only", "Solo la captura más reciente", "最新時相のみ"],
  "analyze_density.mode.mark": ["标注全部", "Mark all", "Marcar todo", "すべてマーク"],
  "analyze_density.mode.dense": ["仅密集网格", "Dense cells only", "Solo celdas densas", "密なグリッドのみ"],
  "analyze_density.mode.sparse": ["仅稀疏网格", "Sparse cells only", "Solo celdas dispersas", "疎なグリッドのみ"],
  "split_by_time.unit.year": ["按年", "By year", "Por año", "年単位"],
  "split_by_time.unit.month": ["按年月", "By month", "Por mes", "年月単位"],
  "filter_by_ids.mode.include": ["保留清单中的影像", "Keep listed images", "Conservar las imágenes de la lista", "リストの画像を保持"],
  "filter_by_ids.mode.exclude": ["排除清单中的影像", "Exclude listed images", "Excluir las imágenes de la lista", "リストの画像を除外"],
  "filter_by_labels.scope.image": ["按影像", "Per image", "Por imagen", "画像単位"],
  "filter_by_labels.scope.sequence": ["按 sequence", "Per sequence", "Por secuencia", "シーケンス単位"],
  "filter_capture_type.capture_type.current": cellValueLabels.capture_type.current,
  "filter_capture_type.capture_type.historic": cellValueLabels.capture_type.historic,
  "filter_capture_type.capture_type.adjacent": cellValueLabels.capture_type.adjacent,
  "filter_by_keyvalue.logic.and": ["全部满足", "Match all", "Todas", "すべて一致"],
  "filter_by_keyvalue.logic.or": ["任一满足", "Match any", "Cualquiera", "いずれか一致"],
  "filter_by_shape.mode.include": ["保留形状内", "Keep inside the shape", "Conservar dentro de la forma", "形状の内側を保持"],
  "filter_by_shape.mode.exclude": ["排除形状内", "Exclude inside the shape", "Excluir dentro de la forma", "形状の内側を除外"],
};

/** The label for one choice of a processing operation's field, in the UI language. */
export function metadataChoiceLabel(operation: string | undefined, field: string, value: string, language = "zh", pluginLabel?: string): string {
  const index = languageIndex(language);
  if (index === 0 && pluginLabel) return pluginLabel;
  return choiceLabels[`${operation}.${field}.${value}`]?.[index] ?? value;
}

function languageIndex(language: string): number {
  return ({ zh: 0, en: 1, es: 2, ja: 3 })[language.split(/[-_]/)[0] as "zh" | "en" | "es" | "ja"] ?? 1;
}

export function metadataColumnLabel(key: string, language = "zh", labels?: Record<string, string>): string {
  const locale = language.split(/[-_]/)[0];
  return labels?.[language] ?? labels?.[locale === "zh" ? "zh-CN" : locale]
    ?? labels?.en ?? columnLabels[key]?.[languageIndex(language)] ?? key;
}

/** Preserve a source operation's Chinese label, while translating known parameter keys. */
export function metadataFieldLabel(key: string, language = "zh", fallback = key): string {
  const index = languageIndex(language);
  return index === 0 && fallback !== key ? fallback.replace(/\s*\bsequence\b\s*/gi, "序列") : fieldLabels[key]?.[index] ?? fallback;
}

export type MetadataCellPresentation = { text: string; detail?: string };

/** Only a complete result proves that a column is empty. Keep the schema stable across pages. */
export function metadataVisibleColumns(columns: string[], rows: Record<string, unknown>[], total: number, raw: boolean) {
  if (raw || !rows.length || rows.length !== total) return columns;
  const populated = columns.filter(key => rows.some(row => row[key] != null && row[key] !== ""));
  return populated.length ? populated : columns;
}

/** Format display values without coercing identifiers or inventing capture-date precision. */
export function metadataCellPresentation(key: string, value: unknown, language = "zh"): MetadataCellPresentation {
  if (value === null || value === undefined || value === "") return { text: "—" };
  const text = String(value);
  const index = languageIndex(language);
  // A compact coordinate is for the table only. The tooltip and raw view use the source value.
  if ((key === "longitude" || key === "latitude") && typeof value === "number" && Number.isFinite(value)) {
    const compact = value.toFixed(6);
    if (Number(compact) !== value) return { text: compact, detail: text };
  }
  const valueLabel = typeof value === "string" ? cellValueLabels[key]?.[value]?.[index] : undefined;
  if (valueLabel) return { text: valueLabel, detail: ["原始值", "Original value", "Valor original", "元の値"][index] + `: ${text}` };
  if (key === "captured_at") {
    const numeric = typeof value === "number" || (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value));
    const timestamp = numeric ? Number(value) : NaN;
    const date = new Date(timestamp);
    if (Number.isFinite(timestamp) && timestamp >= 0 && Number.isInteger(timestamp) && !Number.isNaN(date.getTime())) {
      return {
        text: date.toISOString().replace("T", " ").replace(/\.000Z$/, " UTC").replace(/Z$/, " UTC"),
        detail: ["原始时间戳", "Original timestamp", "Marca de tiempo original", "元のタイムスタンプ"][index] + `: ${text} ms`,
      };
    }
    return { text, detail: ["无法解析拍摄时间，已保留原始值。", "Invalid capture timestamp; original value preserved.", "Marca de tiempo no válida; se conserva el valor original.", "撮影日時を解釈できないため、元の値を表示しています。"][index] };
  }
  // Google dates may contain only a year or a year and month. Keep their original precision.
  return { text };
}
