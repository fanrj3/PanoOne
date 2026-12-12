import Papa from "papaparse";

function imageId(value: unknown): string {
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error("Mapillary ID 需要使用字符串保存，避免数值精度损失。");
  const id = String(value ?? "");
  if (!/^\d+$/.test(id)) throw new Error(`无效的 Mapillary 影像 ID：${id}`);
  return id;
}

export function mapillaryIdsFromText(text: string, filename = ""): string[] {
  if (filename.toLowerCase().endsWith(".csv")) {
    const result = Papa.parse<Record<string, string>>(text, { header: true, skipEmptyLines: "greedy", transformHeader: (header) => header.trim(), transform: (value) => value.trim() });
    if (result.errors.length) throw new Error(result.errors[0].message);
    return result.data.map((row) => {
      if (row.provider && row.provider !== "mapillary") throw new Error("CSV 中包含其他来源的记录。");
      return imageId(row.source_id ?? row.id ?? row.panoid);
    });
  }
  if (filename.toLowerCase().endsWith(".json") || /^[\s]*[\[{]/.test(text)) {
    const visit = (value: unknown): string[] => {
      if (Array.isArray(value)) return value.flatMap(visit);
      if (value && typeof value === "object") {
        const row = value as Record<string, unknown>;
        if (row.provider && row.provider !== "mapillary") throw new Error("JSON 中包含其他来源的记录。");
        if (row.source_id !== undefined || row.id !== undefined || row.panoid !== undefined) return [imageId(row.source_id ?? row.id ?? row.panoid)];
        if (row.data !== undefined || row.images !== undefined) return visit(row.data ?? row.images);
        throw new Error("JSON 缺少影像 ID。");
      }
      return [imageId(value)];
    };
    return visit(JSON.parse(text));
  }
  return text.split(/\s+/).filter(Boolean).map(imageId);
}
