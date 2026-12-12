import type { MetadataField, MetadataStep, MetadataGroupSummary, MetadataSelectionGroup } from "../models/metadataSession";
import type { GeoJsonGeometry } from "./shapeFilter";

export type KeyvalueOp = "==" | "!=" | ">" | ">=" | "<" | "<=" | "contains" | "not_contains" | "empty" | "not_empty";

export const KEYVALUE_OPS: readonly KeyvalueOp[] = [
  "==", "!=", ">", ">=", "<", "<=", "contains", "not_contains", "empty", "not_empty",
];

export type KeyvalueCondition = { key: string; op: string; value?: unknown };

export type SessionPreviewResult = {
  after: number;
  report: unknown[];
  hitPoints: [number, number][];
  bufferGeometry?: GeoJsonGeometry | null;
  elapsedMs: number;
  groupSummary?: MetadataGroupSummary;
  groups?: MetadataSelectionGroup[];
  groupsTruncated?: boolean;
};

export type FieldKind = "number" | "boolean" | "text";

export function isKeyvalueOp(value: unknown): value is KeyvalueOp {
  return typeof value === "string" && (KEYVALUE_OPS as readonly string[]).includes(value);
}

export function keyvalueValueVisible(op: string): boolean {
  return op !== "empty" && op !== "not_empty";
}

/** 从步骤参数（JSON 数组或字符串）解析条件清单，无法解析时返回空数组。 */
export function parseKeyvalueConditions(value: unknown): KeyvalueCondition[] {
  let source = value;
  if (typeof source === "string") {
    try {
      source = JSON.parse(source);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(source)) return [];
  return source.flatMap((item): KeyvalueCondition[] => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    const condition: KeyvalueCondition = {
      key: typeof record.key === "string" ? record.key : "",
      op: typeof record.op === "string" ? record.op : "==",
    };
    if (keyvalueValueVisible(condition.op) && record.value !== undefined) condition.value = record.value;
    return [condition];
  });
}

/** 条件可以安全预览/执行：字段、已知操作符与非 null 比较值；允许显式空字符串。 */
export function keyvalueConditionsReady(conditions: KeyvalueCondition[]): boolean {
  return conditions.length > 0 && conditions.every((condition) => condition.key.trim() !== ""
    && isKeyvalueOp(condition.op)
    && (!keyvalueValueVisible(condition.op)
      || (condition.value !== undefined && condition.value !== null)));
}

/** 处理链中最后一个 filter_by_keyvalue 步骤的位置。 */
export function lastKeyvaluePosition(steps: MetadataStep[]): number | null {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (steps[index].name === "filter_by_keyvalue") return index;
  }
  return null;
}

export function fieldKind(field: MetadataField | undefined): FieldKind {
  if (field?.declaredType === "boolean") return "boolean";
  if (field?.declaredType === "integer" || field?.declaredType === "number") return "number";
  if (field?.declaredType === "string") return "text";
  const types = field?.types ?? {};
  const numeric = types.number ?? 0;
  const text = types.string ?? 0;
  if ((types.boolean ?? 0) > numeric && (types.boolean ?? 0) > text) return "boolean";
  return numeric > 0 && numeric >= text ? "number" : "text";
}

/** 非 null 类型占比之和；types 缺失时回退为 0。 */
export function fieldCoverage(field: MetadataField): number {
  return Object.entries(field.types ?? {}).reduce((total, [name, ratio]) => (name === "null" ? total : total + ratio), 0);
}
