import type { MetadataStep } from "../models/metadataSession";

/** GeoJSON 几何的宽松结构：前端只读取 type/coordinates/geometries。 */
export type GeoJsonGeometry = { type: string; coordinates?: unknown; geometries?: unknown[] };

export type GeoJsonFeature = { type: "Feature"; properties?: Record<string, unknown>; geometry: GeoJsonGeometry | null };
export type GeoJsonFeatureCollection = { type: "FeatureCollection"; features: GeoJsonFeature[] };

/** session_shape_load 返回的加载结果（契约见 docs/guides/session-operations.md）。 */
export type ShapeLoadResult = {
  shapePath: string;
  sha256: string;
  bbox: [number, number, number, number];
  featureCount: number;
  vertexCount: number;
  geometry: GeoJsonFeatureCollection;
};

/** 滑杆的最大缓冲距离（米）；更大的值仍可通过数字输入设置。 */
export const SHAPE_BUFFER_SLIDER_MAX = 1000;

/** 处理链中最后一个支持实时预览的过滤步骤（键值或形状）。 */
export function lastPreviewPosition(steps: MetadataStep[]): number | null {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (["filter_by_keyvalue", "filter_by_shape", "select_group_images"].includes(steps[index].name)) return index;
  }
  return null;
}

/** 处理链中最后一个 filter_by_shape 步骤的位置。 */
export function lastShapePosition(steps: MetadataStep[]): number | null {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (steps[index].name === "filter_by_shape") return index;
  }
  return null;
}

/** 形状步骤可以安全预览/处理：路径非空，且 buffer 为不小于 0 的有限数值。 */
export function shapeStepReady(step: MetadataStep): boolean {
  const path = typeof step.shape_path === "string" ? step.shape_path.trim() : "";
  const buffer = Number(step.buffer ?? 0);
  return path !== "" && Number.isFinite(buffer) && buffer >= 0;
}

/** 形状步骤的缓冲距离（米）；无效时返回 0。 */
export function shapeBufferMeters(step: MetadataStep | undefined): number {
  const buffer = Number(step?.buffer ?? 0);
  return Number.isFinite(buffer) && buffer >= 0 ? buffer : 0;
}

/** 从预览几何提取点要素坐标（[纬度, 经度]），供 Leaflet 米制圆渲染。 */
export function shapePointCoordinates(geometry: unknown): [number, number][] {
  const result: [number, number][] = [];
  const push = (candidate: unknown) => {
    if (!Array.isArray(candidate) || candidate.length < 2) return;
    const longitude = Number(candidate[0]);
    const latitude = Number(candidate[1]);
    if (Number.isFinite(latitude) && Number.isFinite(longitude)) result.push([latitude, longitude]);
  };
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (record.type === "FeatureCollection" && Array.isArray(record.features)) {
      record.features.forEach(visit);
      return;
    }
    if (record.type === "Feature") {
      visit(record.geometry);
      return;
    }
    if (record.type === "Point") {
      push(record.coordinates);
      return;
    }
    if (record.type === "MultiPoint" && Array.isArray(record.coordinates)) {
      record.coordinates.forEach(push);
      return;
    }
    if (Array.isArray(record.geometries)) record.geometries.forEach(visit);
  };
  visit(geometry);
  return result;
}

/** 预览几何中的第一个坐标（[纬度, 经度]），作为 buffer 拖拽手柄的锚点。 */
export function shapeAnchorCoordinate(geometry: unknown): [number, number] | null {
  const found: number[] = [];
  const visit = (value: unknown): boolean => {
    if (found.length >= 2) return true;
    if (Array.isArray(value)) {
      if (value.length >= 2 && value.slice(0, 2).every((item) => typeof item === "number" && Number.isFinite(item))) {
        found.push(value[0] as number, value[1] as number);
        return true;
      }
      for (const item of value) {
        if (visit(item)) return true;
      }
      return false;
    }
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      return visit(record.coordinates) || visit(record.geometry) || visit(record.features) || visit(record.geometries);
    }
    return false;
  };
  if (!visit(geometry) || found.length < 2) return null;
  const longitude = found[0];
  const latitude = found[1];
  return Number.isFinite(latitude) && Number.isFinite(longitude) ? [latitude, longitude] : null;
}
