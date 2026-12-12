/** 输入文件的列映射候选（Quick 与 Project 共用；后端 COLUMN_TARGETS 与之对应）。 */
export const IMPORT_TARGETS: Array<{ key: string; label: [string, string, string, string]; required?: boolean }> = [
  { key: "id", label: ["影像 ID", "Image ID", "ID de imagen", "画像 ID"], required: true },
  { key: "latitude", label: ["纬度", "Latitude", "Latitud", "緯度"] },
  { key: "longitude", label: ["经度", "Longitude", "Longitud", "経度"] },
  { key: "captured_at", label: ["时间戳", "Captured at", "Marca de tiempo", "タイムスタンプ"] },
  { key: "date", label: ["日期", "Date", "Fecha", "日付"] },
  { key: "sequence", label: ["Sequence ID", "Sequence ID", "ID de secuencia", "シーケンス ID"] },
  { key: "heading", label: ["朝向", "Heading", "Rumbo", "方位"] },
  { key: "width", label: ["宽", "Width", "Ancho", "幅"] },
  { key: "height", label: ["高", "Height", "Alto", "高さ"] },
];

export const IMPORT_COLUMN_CANDIDATES: Record<string, string[]> = {
  id: ["source_id", "id", "panoid", "pano_id", "panoId"],
  latitude: ["latitude", "lat", "_lat"],
  longitude: ["longitude", "lon", "lng", "_lon"],
  captured_at: ["captured_at", "timestamp", "time"],
  date: ["date"],
  sequence: ["sequence", "sequence_id"],
  heading: ["heading", "compass_angle", "north_angle"],
  width: ["width"],
  height: ["height"],
};

export function autoImportMap(columns: string[]): Record<string, string> {
  const lower = new Map(columns.map((column) => [column.toLowerCase(), column]));
  const map: Record<string, string> = {};
  for (const [target, names] of Object.entries(IMPORT_COLUMN_CANDIDATES)) {
    const hit = names.map((name) => lower.get(name.toLowerCase())).find((value): value is string => Boolean(value));
    if (hit) map[target] = hit;
  }
  return map;
}
