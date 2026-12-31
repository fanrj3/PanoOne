import type { MetadataOperation } from "../models/metadataSession";
import type { Text } from "./sessionWorkspaceText";

export function metadataOperationGroups(operations: MetadataOperation[], text: Text) {
  const categories = [
    { kind: "clean" as const, label: text("清洗", "Clean", "Limpiar", "クリーンアップ"), names: ["normalize_fields", "deduplicate", "remove_missing_fields"] },
    { kind: "filter" as const, label: text("筛选", "Filter", "Filtrar", "絞り込み"), names: ["filter_year", "filter_date_range", "filter_by_polygon", "filter_by_csv_points", "filter_by_point_distance", "filter_by_ids", "filter_by_labels", "filter_heading", "filter_dimensions", "filter_by_keyvalue", "filter_by_shape", "filter_copyright", "filter_capture_type", "filter_image_type", "filter_by_sequence_txt"] },
    { kind: "sample" as const, label: text("采样", "Sample", "Muestrear", "サンプリング"), names: ["filter_by_interval", "resample_grid", "random_sample", "sample_by_sequence", "filter_by_random_sequence"] },
    { kind: "analyze" as const, label: text("分析与切分", "Analyze and split", "Analizar y dividir", "分析・分割"), names: ["analyze_history", "analyze_density", "split_by_time", "split_by_grid"] },
  ];
  const known = new Set(categories.flatMap((group) => group.names));
  return [
    ...categories.map((group) => ({ kind: group.kind, label: group.label, operations: operations.filter((item) => group.names.includes(item.name)) })),
    { kind: "custom" as const, label: text("其他与自定义", "Other and custom", "Otros y personalizados", "その他・カスタム"), operations: operations.filter((item) => !known.has(item.name)) },
  ].filter((group) => group.operations.length > 0);
}
