import type { JobConfig } from "../lib/appStorage";
import type { RegionGeometry } from "../lib/regionGeometry";
import { metadataFieldLabel } from "../lib/metadataPresentation";
import { isKeyvalueOp, keyvalueValueVisible } from "../lib/keyvalueFilter";

export type MetadataProvider = string;
export type GsvCollectionSettings = {
  collectionMode: "tile" | "sample";
  radiusMultiplier: number;
  includeAdjacent: boolean;
  collectionPlannerVersion?: string;
};
// The existing planner versions have different boundary semantics. Never upgrade a saved job on resume.
export const REGION_PLANNER = "gsv-collection-units-v1";
export const QUERY_UNIT_PLANNER = "gsv-collection-units-v2";
export const DEFAULT_GSV_COLLECTION_SETTINGS: GsvCollectionSettings = {
  collectionMode: "tile", radiusMultiplier: 1, includeAdjacent: true, collectionPlannerVersion: REGION_PLANNER,
};

export function gsvCollectionRequest(settings: GsvCollectionSettings, distance: number, includeHistory: boolean) {
  const sample = settings.collectionMode === "sample";
  const collectionPlannerVersion = settings.collectionPlannerVersion ?? REGION_PLANNER;
  return { collectionMode: settings.collectionMode, collectionPlannerVersion,
    resultBoundaryPolicy: collectionPlannerVersion === REGION_PLANNER ? "region" : "query-unit",
    samplingIntervalMeters: distance,
    radiusMultiplier: sample ? settings.radiusMultiplier : 1,
    searchRadiusMeters: sample ? distance * settings.radiusMultiplier : null,
    includeHistory: sample && includeHistory, includeAdjacent: sample && settings.includeAdjacent };
}

export function discoveryParameters(provider: MetadataProvider, settings: Record<string, unknown>, gsv: GsvCollectionSettings,
  distance: number, includeHistory: boolean, outdoorOnly: boolean) {
  if (provider !== "google") return settings;
  return { ...settings, ...gsvCollectionRequest(gsv, distance, includeHistory), outdoorOnly };
}

export function gsvCollectionFromSource(source?: MetadataSource): GsvCollectionSettings {
  if (!source) return DEFAULT_GSV_COLLECTION_SETTINGS;
  return { collectionMode: source?.collectionMode ?? (source?.searchMode === "rpc" ? "sample" : "tile"),
    radiusMultiplier: source?.radiusMultiplier ?? 1, includeAdjacent: source?.includeAdjacent ?? true,
    collectionPlannerVersion: source?.collectionPlannerVersion
      ?? (source.resultBoundaryPolicy === "region" || (!source.resultBoundaryPolicy && source.collectionMode && (source.startedAt || source.jobId)) ? REGION_PLANNER : QUERY_UNIT_PLANNER) };
}
export type MetadataCoordinate = [number, number];
export type MetadataStep = { name: string; [key: string]: unknown };
export type MetadataOperation = {
  name: string;
  operationSource?: { kind: string };
  label: string;
  description?: string;
  labels?: string[];
  requiredFields?: string[];
  defaults: MetadataStep;
  fields: {
    key: string;
    label: string;
    type: "number" | "text" | "list" | "json" | "file" | "choice" | "boolean";
    choices?: string[];
    choiceLabels?: Record<string, string>;
    visibleWhen?: Record<string, unknown>;
    min?: number;
    max?: number;
    integer?: boolean;
    itemType?: "integer" | "number" | "string" | "boolean";
    default?: unknown;
  }[];
};
export type MetadataSummary = {
  count: number;
  uniqueImages: number;
  sequenceCount: number;
  years: Record<string, number>;
  types: Record<string, number>;
  missingCoordinates: number;
  missingDates: number;
  timeRange?: { min: number; max: number } | null;
  /** Records per capture day ("YYYY-MM-DD") or, when only the month is known, per month ("YYYY-MM"). */
  captureDates?: Record<string, number>;
};
export type MetadataField = {
  key: string;
  types: Record<string, number>;
  count: number;
  examples: unknown[];
  declaredType?: string;
  label?: Record<string, string>;
  unit?: string;
  semantics?: string[];
};
export type MetadataSource = {
  discoverySettings?: Record<string, unknown>;
  discoveryCompleteness?: "complete" | "partial" | "truncated";
  kind: "area" | "import";
  bbox?: number[];
  regionGeometry?: RegionGeometry;
  boundsCoordinates?: MetadataCoordinate[];
  inputs?: { path: string; sha256?: string }[];
  jobId?: string;
  serviceUrl?: string;
  workers?: number;
  timeoutSecs?: number;
  retries?: number;
  crawlingDistanceMeters?: number;
  collectionMode?: "tile" | "sample";
  collectionPlannerVersion?: string;
  resultBoundaryPolicy?: "region" | "query-unit";
  samplingIntervalMeters?: number;
  radiusMultiplier?: number;
  searchRadiusMeters?: number | null;
  includeAdjacent?: boolean;
  searchMode?: string;
  outdoorOnly?: boolean;
  includeHistory?: boolean;
  rangeSourceBatchId?: string;
  proxyUrl?: string | null;
  startedAt?: string;
  finishedAt?: string;
};
export type MetadataBatch = {
  id: string;
  name: string;
  provider: MetadataProvider;
  source: MetadataSource;
  status: string;
  rawRevision: string | null;
  summary: MetadataSummary;
};
export type MetadataRevision = {
  id: string; name?: string; createdAt: string; summary: MetadataSummary;
  batchId: string; provider: MetadataProvider;
};
export type MetadataGroupSummary = {
  groupCount: number;
  selectedGroupCount: number;
  selectedImageCount: number;
  missingDateCount: number;
  unpairedGroupCount: number;
  acceptedPairCount: number;
};
export type MetadataSelectionGroup = {
  groupId: string;
  center: { lat: number; lng: number } | null;
  selectedIds: string[];
  status: string;
  reasons: string[];
  members: { id: string; coordinates: { lat: number; lng: number } | null; selected?: boolean; capture: { key: string } | null; reasons: string[] }[];
  membersTruncated?: boolean;
  previewCounts?: Record<string, number>;
};
export type AcquisitionExecutionMode = "local" | "p4";

export type SessionDownload = {
  id: string;
  name: string;
  revision: string;
  provider: MetadataProvider;
  batchId: string;
  inputPath: string;
  metadataDir?: string;
  metadataFile?: string;
  imageDir?: string;
  imageSubdir?: string;
  outputDir: string;
  mode?: "local" | "distributed";
  engine?: "acquisition";
  acquisitionExecution?: AcquisitionExecutionMode;
  serverUrl?: string;
  jobId?: string;
  state?: string;
  config?: JobConfig;
  snapshot?: Record<string, unknown>;
  manifestPath?: string;
  createdAt?: string;
};
export type MetadataWorkspaceData = {
  workspaceDir: string;
  revision: string;
  provider: MetadataProvider | null;
  batchId: string | null;
  source: MetadataSource | null;
  summary: MetadataSummary;
  fields?: MetadataField[];
  mapillaryAcquisitionReady?: boolean;
  page: number;
  pageSize: number;
  manifest: {
    id: string;
    name: string;
    status: string;
    batches: MetadataBatch[];
    activeBatchId: string | null;
    createdAt?: string;
    updatedAt?: string;
    rawRevisions?: MetadataRevision[];
    revisions: MetadataRevision[];
    downloads?: SessionDownload[];
  };
  rows: Record<string, unknown>[];
  points: [number, number][];
  pointCount: number;
  files: Record<string, string>;
  recipe: MetadataStep[];
  report: {
    name: string;
    before: number;
    after: number;
    removed: number;
    filtered?: number;
    filteredCount?: number;
    unsupported?: number;
    unsupportedCount?: number;
    unsupportedReasons?: Record<string, number>;
    missingFields?: Record<string, number>;
  }[];
  operations: MetadataOperation[];
  operationModules?: string[];
  extensions?: string[];
  extensionsDir?: string;
  extensionPython?: string;
  groupSummary?: MetadataGroupSummary;
  groups?: MetadataSelectionGroup[];
  groupsTruncated?: boolean;
  download?: SessionDownload;
};

export function validateMetadataCoordinates(value: unknown): MetadataCoordinate[] {
  if (!Array.isArray(value) || value.length < 3 || value.some((point) => !Array.isArray(point)
    || point.length !== 2 || !point.every((item) => typeof item === "number" && Number.isFinite(item))
    || Math.abs(point[0]) > 180 || Math.abs(point[1]) > 90)) {
    throw new Error("范围需要至少三个有效的 [longitude, latitude] 坐标，使用 WGS84。");
  }
  const points = value as MetadataCoordinate[];
  const last = points[points.length - 1];
  const ring = points.length > 3 && last[0] === points[0][0] && last[1] === points[0][1] ? points.slice(0, -1) : points;
  if (new Set(ring.map((point) => point.join(","))).size < 3) throw new Error("范围需要至少三个不同的坐标。");
  return ring;
}

export type MetadataStepIssue = { position: number; key: string; message: string };

function inspectMetadataSteps(steps: MetadataStep[], operations: MetadataOperation[], language: string) {
  const index = ({ zh: 0, en: 1, es: 2, ja: 3 })[language.split(/[-_]/)[0] as "zh" | "en" | "es" | "ja"] ?? 1;
  const text = (zh: string, en: string, es: string, ja: string) => [zh, en, es, ja][index];
  const issues: MetadataStepIssue[] = [];
  const prepared = normalizeMetadataSteps(steps).map((step, position) => {
    const operation = operations.find((item) => item.name === step.name);
    const issue = (key: string, message: string) => issues.push({ position, key, message });
    if (!operation) {
      issue("name", text(`当前来源不支持处理操作：${step.name}`, `This source does not support the operation: ${step.name}`,
        `Esta fuente no admite la operación: ${step.name}`, `このソースは処理操作 ${step.name} に対応していません。`));
      return { ...step };
    }
    const result = { ...operation.defaults, ...step };
    const effective = { ...result };
    for (const field of operation.fields) {
      if (!metadataFieldVisible(field, effective)) { delete result[field.key]; continue; }
      const label = metadataFieldLabel(field.key, language, field.label);
      let value = result[field.key];
      if (field.type === "list" || field.type === "json") {
        const example = metadataListExample(field);
        const invalid = () => issue(field.key, field.type === "list"
          ? text(`${label}需要数组，例如 ${example}。`, `${label} requires an array, for example ${example}.`,
            `${label} requiere una lista, por ejemplo ${example}.`, `${label}には ${example} のような配列を入力してください。`)
          : text(`${label}需要有效的 JSON 对象或数组。`, `${label} requires a valid JSON object or array.`,
            `${label} requiere un objeto o una lista JSON válidos.`, `${label}には有効な JSON オブジェクトまたは配列を入力してください。`));
        if (typeof value === "string") {
          try { value = JSON.parse(value); }
          catch { invalid(); continue; }
        }
        if (field.type === "list" ? !Array.isArray(value) : value === null || typeof value !== "object") {
          invalid(); continue;
        }
        result[field.key] = value;
        if (field.type === "list" && field.itemType && !(step.name === "filter_year" && field.key === "years") && Array.isArray(value) && value.some((item) => field.itemType === "integer"
          ? typeof item !== "number" || !Number.isInteger(item)
          : field.itemType === "number" ? typeof item !== "number" || !Number.isFinite(item) : typeof item !== field.itemType)) {
          issue(field.key, text(`${label}的数组元素类型无效。`, `${label} contains an invalid item type.`,
            `${label} contiene un elemento de tipo no válido.`, `${label}の配列要素の型が正しくありません。`));
        }
      }
      if (field.type === "number") {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          issue(field.key, text(`${label}需要有效数字。`, `${label} requires a finite number.`, `${label} requiere un número finito.`, `${label}には有効な数値を入力してください。`));
        } else if (field.integer && !Number.isInteger(value)) {
          issue(field.key, text(`${label}需要整数。`, `${label} requires a whole number.`, `${label} requiere un número entero.`, `${label}には整数を入力してください。`));
        } else if (field.min !== undefined && value < field.min) {
          issue(field.key, text(`${label}不能小于 ${field.min}。`, `${label} must be at least ${field.min}.`, `${label} debe ser como mínimo ${field.min}.`, `${label}は ${field.min} 以上にしてください。`));
        } else if (field.max !== undefined && value > field.max) {
          issue(field.key, text(`${label}不能大于 ${field.max}。`, `${label} must be at most ${field.max}.`, `${label} debe ser como máximo ${field.max}.`, `${label}は ${field.max} 以下にしてください。`));
        }
      }
      if (field.type === "choice" && field.choices && !field.choices.includes(value as string)) {
        issue(field.key, text(`请为${label}选择有效选项。`, `Choose a valid option for ${label}.`, `Seleccione una opción válida para ${label}.`, `${label}の有効な選択肢を選んでください。`));
      }
      if (field.type === "boolean" && typeof value !== "boolean") issue(field.key, text(
        `${label}需要是或否。`, `${label} requires true or false.`, `${label} requiere verdadero o falso.`, `${label}には true または false を指定してください。`));
    }
    const hasIssue = (key: string) => issues.some((item) => item.position === position && item.key === key);
    if (step.name === "filter_year" && !hasIssue("years")) {
      const years = result.years;
      if (!Array.isArray(years) || !years.length || years.some((year) => typeof year !== "number" || !Number.isInteger(year) || year < 1 || year > 9999)) {
        issue("years", text("拍摄年份需要非空整数数组，范围为 1 至 9999，例如 [2024, 2025]。",
          "Capture years requires a nonempty array of whole numbers from 1 to 9999, for example [2024, 2025].",
          "Años de captura requiere una lista no vacía de enteros del 1 al 9999, por ejemplo [2024, 2025].",
          "撮影年には 1～9999 の整数を含む空でない配列を入力してください。例: [2024, 2025]。"));
      }
    }
    if (step.name === "filter_by_keyvalue" && !hasIssue("conditions")) {
      const conditions = result.conditions;
      if (!Array.isArray(conditions) || !conditions.length || conditions.some((condition) => !condition || typeof condition !== "object" || Array.isArray(condition)
        || typeof condition.key !== "string" || !condition.key.trim() || !isKeyvalueOp(condition.op)
        || (keyvalueValueVisible(condition.op) && (condition.value === null || condition.value === undefined)))) {
        issue("conditions", text("请添加筛选条件，并指定字段、有效比较方式和比较值（可为空字符串）；空值判断无需比较值。",
          "Add a condition with a field, valid operator and comparison value (an empty string is allowed). Empty-value checks need no comparison value.",
          "Añada una condición con campo, operador válido y valor de comparación (se permite una cadena vacía). Los filtros de valores vacíos no necesitan valor de comparación.",
          "フィールド、有効な演算子、比較値を含む条件を追加してください。比較値には空文字列も指定できます。空の値の判定には比較値は不要です。"));
      }
    }
    if (step.name === "filter_by_shape" && !hasIssue("shape_path") && (typeof result.shape_path !== "string" || !result.shape_path.trim())) {
      issue("shape_path", text("请选择用于筛选的形状 GeoJSON 文件。", "Choose a shape GeoJSON file to filter with.",
        "Seleccione un archivo GeoJSON para el filtro por forma.", "絞り込みに使用するシェイプ GeoJSON ファイルを選んでください。"));
    }
    return result;
  });
  return { prepared, issues };
}

/** Local, field-addressable checks; the processing engine remains authoritative. */
/** One example for a list field, shared by its hint and its error so both show the same shape. */
export function metadataListExample(field: Pick<MetadataOperation["fields"][number], "key" | "itemType">): string {
  if (field.key === "years") return "[2024, 2025]";
  if (field.key === "required_fields") return '["latitude", "longitude"]';
  if (field.itemType === "integer" || field.itemType === "number") return "[1, 2]";
  if (field.itemType === "boolean") return "[true, false]";
  return '["a", "b"]';
}

export function metadataStepIssues(steps: MetadataStep[], operations: MetadataOperation[], language = "zh"): MetadataStepIssue[] {
  return inspectMetadataSteps(steps, operations, language).issues;
}

export function prepareMetadataSteps(steps: MetadataStep[], operations: MetadataOperation[], language = "zh"): MetadataStep[] {
  const { prepared, issues } = inspectMetadataSteps(steps, operations, language);
  if (issues.length) throw new Error(issues[0].message);
  return prepared;
}

export function metadataFieldVisible(field: MetadataOperation["fields"][number], step: MetadataStep): boolean {
  return !field.visibleWhen || Object.entries(field.visibleWhen).every(([key, value]) => step[key] === value);
}

export function normalizeMetadataSteps(steps: MetadataStep[]): MetadataStep[] {
  return steps.map((step) => {
    if (step.name === "only_pano" || step.name === "only_perspective") {
      return { ...step, name: "filter_image_type", image_type: step.name === "only_pano" ? "panorama" : "perspective" };
    }
    if (step.name === "sample_count") return { ...step, name: "random_sample", mode: "count" };
    if (step.name === "sample_by_frac") {
      const { frac = 0.3, ...rest } = step;
      return typeof frac === "number" && frac > 1 && Number.isInteger(frac)
        ? { ...rest, name: "random_sample", mode: "count", count: frac }
        : { ...rest, name: "random_sample", mode: "fraction", frac };
    }
    return { ...step };
  });
}
