import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { MapPinned, X } from "lucide-react";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { DeleteButton } from "@/components/ui/delete-button";
import { deleteConfirmLabels } from "@/lib/deleteConfirmLabels";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { createRectangleEditor } from "../lib/rectangleEditor";
import { shapeAnchorCoordinate, shapePointCoordinates, type GeoJsonGeometry, type ShapeLoadResult } from "../lib/shapeFilter";
import type { MetadataCoordinate, MetadataSelectionGroup } from "../models/metadataSession";
import {
  editableRegionPolygons, geometryFromEditablePolygons, regionBounds, regionPolygons,
  regionIsRectangle, regionSelectionForPolygon, removeRegionPart, translateRegionPolygon, updateRegionVertex, type RegionGeometry,
} from "../lib/regionGeometry";
import { centeredRectangle, scaleLatLngs } from "./sessionMapRegion";
import type { Text } from "./sessionWorkspaceText";
import type { GsvCollectionPlanPreview } from "./GsvCollectionPreview";
import { HelpTip } from "./SessionIndicators";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";

/** A point preview stays attached to its button and mounts Leaflet only on demand. */
export function SessionMapPopover({ title, text, open, onOpenChange, children, align = "start", className }: {
  title: string;
  text: Text;
  open: boolean;
  onOpenChange: (value: boolean) => void;
  children: ReactNode;
  align?: "start" | "end";
  className?: string;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  function closeOnEscape(event: KeyboardEvent) {
    if (!open || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onOpenChange(false);
  }
  return <Popover modal={false} open={open} onOpenChange={onOpenChange}>
    <PopoverTrigger asChild>
      <Button ref={trigger} type="button" size="sm" variant="ghost" onKeyDownCapture={closeOnEscape}>
        <MapPinned aria-hidden="true" />{title}
      </Button>
    </PopoverTrigger>
    <PopoverContent className={"session-map-popover " + (className ?? "")} align={align} sideOffset={6} collisionPadding={12}
      hideWhenDetached aria-label={title} onKeyDownCapture={closeOnEscape}
      onOpenAutoFocus={() => {
        // A processing step can request a preview while the table is below the viewport.
        trigger.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
      }}>
      <PopoverClose asChild>
        <Button className="session-map-popover-close" type="button" variant="ghost" size="icon-sm"
          aria-label={text("关闭地图", "Close map", "Cerrar mapa", "地図を閉じる")}><X aria-hidden="true" /></Button>
      </PopoverClose>
      {children}
    </PopoverContent>
  </Popover>;
}

export type MapMode = "rectangle" | "polygon" | null;

export const emptyPoints: [number, number][] = [];

const NEW_YORK: L.LatLngTuple = [40.7128, -74.006];
const INITIAL_ZOOM = 12;

export function SessionMap({ regionGeometry, points, active, editable, mode, onChange, text, shape, bufferGeometry, bufferMeters = 0, onBufferChange, collectionPreview, focusedGroup, rememberView = true }: {
  regionGeometry: RegionGeometry | null; points: [number, number][]; active: boolean; editable: boolean; mode: MapMode;
  onChange: (geometry: RegionGeometry | null) => void; text: Text;
  shape?: ShapeLoadResult | null; bufferGeometry?: GeoJsonGeometry | null; bufferMeters?: number;
  onBufferChange?: (meters: number) => void;
  collectionPreview?: GsvCollectionPlanPreview | null;
  focusedGroup?: MetadataSelectionGroup | null;
  rememberView?: boolean;
}) {
  const element = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map>();
  const regions = useRef<L.LayerGroup>();
  const markers = useRef<L.LayerGroup>();
  const collectionLayer = useRef<L.LayerGroup>();
  const selectionLayer = useRef<L.LayerGroup>();
  const preview = useRef<L.LayerGroup>();
  const rectangleEditor = useRef<ReturnType<typeof createRectangleEditor>>();
  const rectangleLayer = useRef<L.LayerGroup>();
  const rectangleSelectionVersion = useRef(-1);
  const stopPolygonDrag = useRef<(() => void) | null>(null);
  const localGeometryChange = useRef(false);
  const shapes = useRef<L.LayerGroup>();
  const bufferLayer = useRef<L.GeoJSON | null>(null);
  const bufferHandle = useRef<L.Marker | null>(null);
  const bufferCircles = useRef<L.Circle[]>([]);
  const draw = useRef<{ center: L.LatLng | null; corner: L.LatLng | null; points: MetadataCoordinate[]; active: boolean }>({ center: null, corner: null, points: [], active: true });
  const callbacks = useRef({ onChange, editable, regionGeometry });
  callbacks.current = { onChange, editable, regionGeometry };
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const textRef = useRef(text);
  textRef.current = text;
  const shapeCallbacks = useRef({ onBufferChange });
  shapeCallbacks.current = { onBufferChange };
  const [pointCount, setPointCount] = useState(0);
  const [centerSelected, setCenterSelected] = useState(false);
  const [rectangleReady, setRectangleReady] = useState(false);
  const [polygonReady, setPolygonReady] = useState(false);
  const [selection, setSelection] = useState({ polygonIndex: 0, ringIndex: 0 });
  const [selectionVersion, setSelectionVersion] = useState(0);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const [drawingTarget, setDrawingTarget] = useState<"polygon" | "hole" | null>(null);
  const [mapError, setMapError] = useState("");
  const [mapFocused, setMapFocused] = useState(false);
  const mapHelpId = useId();
  const mapContext = useRef({ active });
  mapContext.current = { active };
  function setMapFocus(focused: boolean) {
    const next = focused && mapContext.current.active;
    setMapFocused(next);
    if (next) map.current?.scrollWheelZoom.enable();
    else map.current?.scrollWheelZoom.disable();
  }
  function chooseSelection(value: { polygonIndex: number; ringIndex: number }) {
    setSelection(value);
    setSelectionVersion((current) => current + 1);
  }
  function publishGeometry(geometry: RegionGeometry | null, targetPolygon?: MetadataCoordinate[][], targetRingIndex = 0) {
    if (geometry && targetPolygon) setSelection(regionSelectionForPolygon(geometry, targetPolygon, targetRingIndex));
    localGeometryChange.current = true;
    callbacks.current.onChange(geometry);
  }
  useEffect(() => {
    let savedView: [number, number, number] | null = null;
    try {
      const raw = rememberView ? window.localStorage.getItem("panoon.session-map.view.v1") : null;
      const parsed = raw ? JSON.parse(raw) : null;
      if (Array.isArray(parsed) && parsed.length === 3 && parsed.every((value) => typeof value === "number" && Number.isFinite(value)) && Math.abs(parsed[0]) <= 85 && Math.abs(parsed[1]) <= 180 && parsed[2] >= 0 && parsed[2] <= 19) {
        savedView = [parsed[0], parsed[1], parsed[2]];
      }
    } catch {
      savedView = null;
    }
    // Fresh acquisition maps start in New York; result maps may retain their view.
    const initialView = savedView;
    const instance = L.map(element.current!, { preferCanvas: true, worldCopyJump: true, scrollWheelZoom: false }).setView(initialView ? [initialView[0], initialView[1]] : NEW_YORK, initialView ? initialView[2] : INITIAL_ZOOM);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap contributors" }).addTo(instance);
    instance.on("moveend", () => {
      if (!rememberView) return;
      const viewCenter = instance.getCenter();
      try {
        window.localStorage.setItem("panoon.session-map.view.v1", JSON.stringify([Number(viewCenter.lat.toFixed(6)), Number(viewCenter.lng.toFixed(6)), instance.getZoom()]));
      } catch {
        /* 存储不可用时忽略 */
      }
    });
    map.current = instance;
    const releaseFocus = () => {
      setMapFocus(false);
      if (document.activeElement instanceof HTMLElement && element.current?.contains(document.activeElement)) document.activeElement.blur();
    };
    const outsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !element.current?.contains(event.target)) releaseFocus();
    };
    document.addEventListener("pointerdown", outsidePointer, true);
    window.addEventListener("blur", releaseFocus);
    const observer = new ResizeObserver(() => {
      if (!mapContext.current.active || !element.current?.clientWidth || !element.current?.clientHeight) return;
      instance.invalidateSize({ animate: false });
    });
    observer.observe(element.current!);
    regions.current = L.layerGroup().addTo(instance);
    rectangleLayer.current = L.layerGroup().addTo(instance);
    markers.current = L.layerGroup().addTo(instance);
    collectionLayer.current = L.layerGroup().addTo(instance);
    selectionLayer.current = L.layerGroup().addTo(instance);
    preview.current = L.layerGroup().addTo(instance);
    shapes.current = L.layerGroup().addTo(instance);
    instance.on("click", (event: L.LeafletMouseEvent) => {
      const current = draw.current;
      if (!modeRef.current || !current.active || !callbacks.current.editable) return;
      const selected = event.latlng.wrap();
      if (Math.abs(selected.lat) > 85) { setMapError(textRef.current("纬度需要在 -85° 至 85° 之间。", "Latitude must be between -85° and 85°.", "La latitud debe estar entre -85° y 85°.", "緯度は -85°～85° にしてください。")); return; }
      if (Math.abs(event.latlng.lng - selected.lng) > 180) {
        const view = instance.getCenter();
        instance.setView([view.lat, view.lng + selected.lng - event.latlng.lng], instance.getZoom(), { animate: false });
      }
      if (modeRef.current === "polygon") {
        current.points.push([selected.lng, selected.lat]);
        setPointCount(current.points.length);
        preview.current!.clearLayers();
        L.polyline(current.points.map(([longitude, latitude]) => [latitude, longitude]), { color: "#b86a35", dashArray: "5,5" }).addTo(preview.current!);
        return;
      }
      if (current.center) return;
      current.center = selected;
      setCenterSelected(true);
      setRectangleReady(false);
      setMapError("");
      const size = instance.getSize();
      const offsetX = selected.lng < 0 ? 80 : -80;
      const offsetY = selected.lat < 0 ? -80 : 80;
      const cornerPoint = L.point(
        Math.max(20, Math.min(size.x - 20, event.containerPoint.x + offsetX)),
        Math.max(20, Math.min(size.y - 20, event.containerPoint.y + offsetY)),
      );
      const projected = instance.containerPointToLatLng(cornerPoint).wrap();
      const corner = L.latLng(
        selected.lat + Math.sign(projected.lat - selected.lat) * Math.min(Math.abs(projected.lat - selected.lat), 85 - Math.abs(selected.lat)),
        selected.lng + Math.sign(projected.lng - selected.lng) * Math.min(Math.abs(projected.lng - selected.lng), 180 - Math.abs(selected.lng)),
      );
      current.corner = corner;
      const initial = centeredRectangle(selected, corner);
      if (initial) {
        const polygons = editableRegionPolygons(callbacks.current.regionGeometry);
        try {
          polygons.push([initial]);
          publishGeometry(geometryFromEditablePolygons(polygons), [initial]);
          setRectangleReady(true);
          current.active = false;
          setMapError("");
        } catch (reason) {
          current.center = null;
          setMapError(String(reason instanceof Error ? reason.message : reason));
        }
      }
    });
    return () => {
      document.removeEventListener("pointerdown", outsidePointer, true);
      window.removeEventListener("blur", releaseFocus);
      stopPolygonDrag.current?.(); rectangleEditor.current?.dispose(); rectangleEditor.current = undefined;
      observer.disconnect(); instance.remove(); map.current = undefined;
      hadRegion.current = false;
      hadPoints.current = false;
    };
  }, []);
  useEffect(() => {
    if (element.current) element.current.tabIndex = active ? 0 : -1;
    if (active) return;
    setMapFocus(false);
    if (document.activeElement instanceof HTMLElement && element.current?.contains(document.activeElement)) document.activeElement.blur();
  }, [active]);
  useEffect(() => {
    const zoom = map.current?.zoomControl.getContainer();
    const labels = [[".leaflet-control-zoom-in", text("放大地图", "Zoom in", "Ampliar mapa", "地図を拡大")], [".leaflet-control-zoom-out", text("缩小地图", "Zoom out", "Reducir mapa", "地図を縮小")]];
    for (const [selector, label] of labels) {
      const control = zoom?.querySelector(selector);
      control?.setAttribute("title", label);
      control?.setAttribute("aria-label", label);
    }
  }, [text, active]);
  useEffect(() => {
    // 切换绘制方式时更新编辑状态，保留 Leaflet 地图实例。
    preview.current?.clearLayers();
    draw.current = { center: null, corner: null, points: [], active: !callbacks.current.regionGeometry };
    setPointCount(0);
    setCenterSelected(false);
    setRectangleReady(false);
    setPolygonReady(false);
    setDrawingTarget(mode === "polygon" && !callbacks.current.regionGeometry ? "polygon" : null);
    setMapError("");
  }, [mode]);
  useEffect(() => {
    const polygons = editableRegionPolygons(regionGeometry);
    const selectedGeometry = regionGeometry && regionPolygons(regionGeometry)[selection.polygonIndex];
    const selectedRectangle = selectedGeometry && regionIsRectangle({ type: "Polygon", coordinates: selectedGeometry });
    const editRectangle = editable && mode === "rectangle" && selectedRectangle && !draw.current.active;
    if (editRectangle) {
      draw.current.active = false;
      setCenterSelected(true);
      setRectangleReady(true);
      if (!rectangleEditor.current || rectangleSelectionVersion.current !== selectionVersion) {
        rectangleEditor.current?.dispose();
        rectangleSelectionVersion.current = selectionVersion;
        rectangleEditor.current = createRectangleEditor(map.current!, rectangleLayer.current!, (next) => {
          const updated = editableRegionPolygons(callbacks.current.regionGeometry);
          updated[selectionRef.current.polygonIndex] = [next];
          try {
            publishGeometry(geometryFromEditablePolygons(updated), [next]);
            setMapError("");
            return true;
          } catch (reason) {
            setMapError(String(reason instanceof Error ? reason.message : reason));
            return false;
          }
        });
      }
      const [west, south, east, north] = regionBounds({ type: "Polygon", coordinates: selectedGeometry! });
      rectangleEditor.current.sync([[west, south], [east, south], [east, north], [west, north]]);
    } else {
      rectangleEditor.current?.dispose();
      rectangleEditor.current = undefined;
      rectangleSelectionVersion.current = -1;
    }
    regions.current!.clearLayers();
    if (!regionGeometry) return;
    if (!drawingTarget && mode === "polygon") { draw.current.active = false; setPolygonReady(true); }
    polygons.forEach((polygon, polygonIndex) => {
      const selected = polygonIndex === selection.polygonIndex;
      if (selected && editRectangle) return;
      const regionDraggable = editable && mode === "polygon" && selected && !drawingTarget;
      const latlngs = polygon.map((ring) => ring.map(([longitude, latitude]) => [latitude, longitude] as L.LatLngTuple));
      const regionLayer = L.polygon(latlngs, {
        color: selected && editable ? "#cf7735" : "#b86a35", weight: selected && editable ? 3 : 2,
        fillOpacity: 0.08, className: regionDraggable ? "session-map-region-draggable" : "",
      }).addTo(regions.current!);
      let suppressClick = false;
      regionLayer.on("click", () => {
        if (suppressClick) return;
        if (editable && !draw.current.active) chooseSelection({ polygonIndex, ringIndex: 0 });
      });
      if (regionDraggable) {
      regionLayer.on("mousedown", (event: L.LeafletMouseEvent) => {
        const instance = map.current;
        if (!instance) return;
        if (event.originalEvent) L.DomEvent.stopPropagation(event.originalEvent);
        instance.dragging.disable();
        const start = event.latlng.wrap();
        let delta: [number, number] | null = null;
        const onMove = (moveEvent: L.LeafletMouseEvent) => {
          const moved = moveEvent.latlng.wrap();
          delta = [moved.lng - start.lng, moved.lat - start.lat];
          suppressClick = Math.abs(delta[0]) + Math.abs(delta[1]) > 1e-9;
          regionLayer.setLatLngs(polygon.map((ring) => ring.map(([longitude, latitude]) => [latitude + delta![1], longitude + delta![0]] as L.LatLngTuple)));
        };
        const cleanup = () => {
          instance.off("mousemove", onMove);
          instance.off("mouseup", onUp);
          window.removeEventListener("mouseup", onUp);
          instance.dragging.enable();
          stopPolygonDrag.current = null;
        };
        const onUp = () => {
          cleanup();
          requestAnimationFrame(() => { suppressClick = false; });
          const finalDelta = delta;
          if (!finalDelta) return;
          try {
            const targetPolygon = polygon.map((ring) => ring.map(([longitude, latitude]) => [longitude + finalDelta[0], latitude + finalDelta[1]] as MetadataCoordinate));
            publishGeometry(translateRegionPolygon(regionGeometry, polygonIndex, finalDelta[0], finalDelta[1]), targetPolygon, selection.ringIndex);
            setMapError("");
          } catch (reason) {
            regionLayer.setLatLngs(latlngs);
            setMapError(String(reason instanceof Error ? reason.message : reason));
          }
        };
        instance.on("mousemove", onMove);
        instance.on("mouseup", onUp);
        window.addEventListener("mouseup", onUp);
        stopPolygonDrag.current = cleanup;
      });
      }
      if (editable && mode === "polygon" && selected && !drawingTarget) (polygon[selection.ringIndex] || polygon[0]).forEach(([longitude, latitude], index) => {
      const marker = L.marker([latitude, longitude], { draggable: true, icon: L.divIcon({ className: "session-map-vertex", iconSize: [12, 12], iconAnchor: [6, 6] }) }).addTo(regions.current!);
      marker.on("dragend", () => {
        const point = marker.getLatLng().wrap();
        try {
          const targetPolygon = polygon.map((ring) => ring.map((coordinate) => [...coordinate] as MetadataCoordinate));
          targetPolygon[selection.ringIndex][index] = [point.lng, point.lat];
          publishGeometry(updateRegionVertex(regionGeometry, polygonIndex, selection.ringIndex, index, [point.lng, point.lat]), targetPolygon, selection.ringIndex);
          setMapError("");
        } catch (reason) {
          marker.setLatLng([latitude, longitude]);
          setMapError(String(reason instanceof Error ? reason.message : reason));
        }
      });
      });
    });
    return () => { stopPolygonDrag.current?.(); };
  }, [regionGeometry, editable, mode, centerSelected, polygonReady, selection, selectionVersion, drawingTarget]);
  useEffect(() => {
    const polygons = editableRegionPolygons(regionGeometry);
    if (!localGeometryChange.current) {
      preview.current?.clearLayers();
      draw.current = { center: null, corner: null, points: [], active: !regionGeometry };
      setDrawingTarget(mode === "polygon" && !regionGeometry ? "polygon" : null);
      setPointCount(0);
      setMapError("");
    }
    localGeometryChange.current = false;
    setSelection((current) => {
      const polygonIndex = Math.min(current.polygonIndex, Math.max(0, polygons.length - 1));
      const ringIndex = Math.min(current.ringIndex, Math.max(0, (polygons[polygonIndex]?.length || 1) - 1));
      return current.polygonIndex === polygonIndex && current.ringIndex === ringIndex ? current : { polygonIndex, ringIndex };
    });
  }, [regionGeometry]);
  const hadRegion = useRef(false);
  useEffect(() => {
    const hasRegion = Boolean(regionGeometry);
    if (hasRegion && !hadRegion.current) {
      const [west, south, east, north] = regionBounds(regionGeometry!);
      map.current?.fitBounds([[south, west], [north, east]], { padding: [25, 25], maxZoom: 18, animate: false });
    }
    hadRegion.current = hasRegion;
  }, [regionGeometry]);
  const hadPoints = useRef(false);
  useEffect(() => {
    const layer = selectionLayer.current;
    if (!layer) return;
    layer.clearLayers();
    if (!focusedGroup) return;
    const positions: L.LatLngTuple[] = [];
    for (const member of focusedGroup.members) {
      if (!member.coordinates) continue;
      const point: L.LatLngTuple = [member.coordinates.lat, member.coordinates.lng];
      positions.push(point);
      const label = document.createElement("span");
      label.textContent = `${member.id} · ${member.capture?.key ?? textRef.current("日期未知", "Unknown date", "Fecha desconocida", "日付不明")} · ${member.selected ? textRef.current("已选择", "Selected", "Seleccionada", "選択済み") : textRef.current("候选图片", "Candidate", "Candidata", "候補")}`;
      L.circleMarker(point, { radius: member.selected ? 7 : 5, weight: 2, fillOpacity: 0.8,
        color: member.selected ? "#15803d" : "#64748b" }).bindPopup(label).addTo(layer);
    }
    if (focusedGroup.center) {
      const center: L.LatLngTuple = [focusedGroup.center.lat, focusedGroup.center.lng];
      positions.push(center);
      L.circleMarker(center, { radius: 10, weight: 2, fillOpacity: 0, color: "#d97706" })
        .bindTooltip(textRef.current("分组参考位置", "Group reference location", "Ubicación de referencia del grupo", "グループの基準位置")).addTo(layer);
    }
    if (positions.length) map.current?.fitBounds(L.latLngBounds(positions), { padding: [30, 30], maxZoom: 19, animate: false });
  }, [focusedGroup]);
  useEffect(() => {
    const group = collectionLayer.current;
    if (!group) return;
    group.clearLayers();
    for (const unit of collectionPreview?.previewUnits ?? []) {
      if (unit.bounds) {
        const [west, south, east, north] = unit.bounds;
        L.rectangle([[south, west], [north, east]], { interactive: false, color: "#7c3aed", weight: 1, fillOpacity: 0.05 }).addTo(group);
      } else {
        L.circle([unit.lat, unit.lng], { interactive: false, radius: collectionPreview?.summary.searchRadiusMeters ?? 0,
          color: "#7c3aed", weight: 1, fillOpacity: 0.03 }).addTo(group);
        L.circleMarker([unit.lat, unit.lng], { interactive: false, radius: 2, color: "#7c3aed" }).addTo(group);
      }
    }
  }, [collectionPreview]);
  useEffect(() => {
    const hasPoints = points.length > 0;
    if (hasPoints && !hadPoints.current && !regionGeometry && !focusedGroup) {
      map.current?.fitBounds(L.latLngBounds(points), { padding: [25, 25], maxZoom: 18, animate: false });
    }
    hadPoints.current = hasPoints;
  }, [points, regionGeometry]);
  useEffect(() => {
    if (!shape || regionGeometry || points.length) return;
    const [west, south, east, north] = shape.bbox;
    if (shape.bbox.every(Number.isFinite) && west <= east && south <= north) {
      map.current?.fitBounds([[south, west], [north, east]], { padding: [25, 25], maxZoom: 18, animate: false });
    }
  }, [shape, regionGeometry, points.length]);
  useEffect(() => {
    markers.current!.clearLayers();
    points.forEach((point) => L.circleMarker(point, { radius: 3, weight: 0, fillOpacity: 0.65, color: "#337c96" }).addTo(markers.current!));
  }, [points]);
  useEffect(() => {
    const group = shapes.current;
    if (!group) return;
    group.clearLayers();
    bufferLayer.current = null;
    if (!shape) return;
    L.geoJSON(shape.geometry as unknown as Parameters<typeof L.geoJSON>[0], {
      interactive: false,
      style: { color: "#2563eb", weight: 2, fillOpacity: 0.06 },
      pointToLayer: (_feature, latlng) => L.circleMarker(latlng, { radius: 4, color: "#2563eb", weight: 2, fillOpacity: 0.35, interactive: false }),
    }).addTo(group);
    if (bufferGeometry) {
      bufferLayer.current = L.geoJSON(bufferGeometry as unknown as Parameters<typeof L.geoJSON>[0], {
        interactive: false,
        style: { color: "#2563eb", weight: 1.5, dashArray: "5,4", fillColor: "#2563eb", fillOpacity: 0.05 },
      }).addTo(group);
    }
  }, [shape, bufferGeometry]);
  useEffect(() => {
    const group = shapes.current;
    const instance = map.current;
    if (!group || !instance || !shape) return;
    bufferCircles.current.forEach((circle) => group.removeLayer(circle));
    bufferCircles.current = [];
    if (bufferHandle.current) { group.removeLayer(bufferHandle.current); bufferHandle.current = null; }
    const radius = Math.max(0, bufferMeters);
    const shapePoints = shapePointCoordinates(shape.geometry);
    if (shapePoints.length && radius > 0) {
      bufferCircles.current = shapePoints.map(([latitude, longitude]) => L.circle([latitude, longitude], {
        radius, color: "#2563eb", weight: 1, fillColor: "#2563eb", fillOpacity: 0.08, interactive: false,
      }).addTo(group));
    }
    const anchorCoordinate = shapeAnchorCoordinate(shape.geometry);
    if (!anchorCoordinate || !shapeCallbacks.current.onBufferChange) return;
    const anchor = L.latLng(anchorCoordinate);
    const marker = L.marker(L.latLng(anchor.lat + radius / 111320, anchor.lng), {
      draggable: true,
      icon: L.divIcon({
        className: "",
        html: '<span style="display:block;width:14px;height:14px;box-sizing:border-box;border-radius:50%;background:#2563eb;border:2px solid #ffffff;box-shadow:0 1px 6px rgba(0,0,0,.45);cursor:grab"></span>',
        iconSize: [18, 18], iconAnchor: [9, 9],
      }),
    }).addTo(group);
    bufferHandle.current = marker;
    let bufferBase: [L.Polygon, unknown][] = [];
    marker.on("dragstart", () => {
      instance.dragging.disable();
      bufferBase = [];
      bufferLayer.current?.eachLayer((child) => {
        const polygon = child as L.Polygon;
        if (typeof polygon.getLatLngs === "function") bufferBase.push([polygon, polygon.getLatLngs()]);
      });
    });
    marker.on("drag", () => {
      const meters = Math.max(0, instance.distance(anchor, marker.getLatLng()));
      bufferCircles.current.forEach((circle) => circle.setRadius(meters));
      if (radius > 0) {
        const scale = Math.max(meters, 0.001) / radius;
        bufferBase.forEach(([polygon, latlngs]) => polygon.setLatLngs(scaleLatLngs(latlngs, anchor, scale) as L.LatLngExpression[][]));
      }
    });
    marker.on("dragend", () => {
      instance.dragging.enable();
      const meters = Math.round(Math.max(0, instance.distance(anchor, marker.getLatLng())));
      shapeCallbacks.current.onBufferChange?.(meters);
    });
  }, [shape, bufferGeometry, bufferMeters]);
  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => map.current?.invalidateSize({ animate: false }));
    return () => cancelAnimationFrame(frame);
  }, [active]);
  function finishDrawing() {
    const polygons = editableRegionPolygons(regionGeometry);
    if (drawingTarget === "hole") {
      // Thrown here it never reached the page; say it where the map shows its other errors.
      if (!polygons[selection.polygonIndex]) {
        setMapError(textRef.current("请选择需要添加内部空洞的多边形。", "Select the polygon to add a hole to.", "Selecciona el polígono al que añadir un hueco.", "穴を追加するポリゴンを選択してください。"));
        return;
      }
      polygons[selection.polygonIndex].push(draw.current.points);
    } else polygons.push([draw.current.points]);
    try {
      const next = geometryFromEditablePolygons(polygons);
      draw.current.active = false;
      setDrawingTarget(null);
      preview.current?.clearLayers();
      setPolygonReady(true);
      setMapError("");
      const targetPolygon = drawingTarget === "hole" ? polygons[selection.polygonIndex] : [draw.current.points];
      publishGeometry(next, targetPolygon, drawingTarget === "hole" ? targetPolygon.length - 1 : 0);
    } catch (reason) {
      setMapError(String(reason instanceof Error ? reason.message : reason));
    }
  }
  function startDrawing(target: "polygon" | "hole" | null) {
    preview.current?.clearLayers();
    draw.current = { center: null, corner: null, points: [], active: true };
    setDrawingTarget(target);
    setPointCount(0);
    setCenterSelected(false);
    setRectangleReady(false);
    setPolygonReady(false);
    setMapError("");
  }
  function cancelDrawing() {
    preview.current?.clearLayers();
    draw.current.active = false;
    draw.current.points = [];
    setDrawingTarget(null);
    setPointCount(0);
    setMapError("");
  }
  function deleteSelected() {
    if (!regionGeometry) return;
    try {
      const next = removeRegionPart(regionGeometry, selection.polygonIndex, selection.ringIndex);
      if (selection.ringIndex > 0) {
        const polygon = editableRegionPolygons(regionGeometry)[selection.polygonIndex];
        polygon.splice(selection.ringIndex, 1);
        publishGeometry(next, polygon);
      } else {
        setSelection({ polygonIndex: Math.min(selection.polygonIndex, Math.max(0, editableRegionPolygons(next).length - 1)), ringIndex: 0 });
        publishGeometry(next);
      }
      setMapError("");
    } catch (reason) {
      setMapError(String(reason instanceof Error ? reason.message : reason));
    }
  }
  function fitRange() {
    if (regionGeometry) {
      const [west, south, east, north] = regionBounds(regionGeometry);
      map.current?.fitBounds([[south, west], [north, east]], { padding: [25, 25], maxZoom: 18 });
    } else if (points.length) map.current?.fitBounds(L.latLngBounds(points), { padding: [25, 25], maxZoom: 18 });
  }
  const polygons = editableRegionPolygons(regionGeometry);
  const scrollHelp = mapFocused
    ? text("地图已聚焦，滚轮缩放。点击地图外部或按 Esc 恢复页面滚动。", "The map is focused. Scroll to zoom. Click outside or press Escape to scroll the page.", "Mapa enfocado. Usa la rueda para ampliar. Haz clic fuera o pulsa Escape para desplazar la página.", "地図にフォーカス中。ホイールで拡大縮小できます。外側をクリックするか Esc キーでページのスクロールに戻ります。")
    : text("点击地图后可用滚轮缩放。点击外部恢复页面滚动。", "Click the map to use the scroll wheel to zoom. Click outside to scroll the page.", "Haz clic en el mapa para ampliar con la rueda. Haz clic fuera para desplazar la página.", "地図をクリックするとホイールで拡大縮小できます。外側をクリックするとページをスクロールできます。");
  const pointsHelp = text("点位显示当前所选数据，区域保留任务的采集范围。", "Points show the selected records. The outline marks the collection area.", "Los puntos muestran los datos seleccionados y el contorno conserva el área de la tarea.", "点は選択中のデータ、境界はタスクの取得範囲を示します。");
  const drawingHelp = !editable || !mode ? "" : mode === "rectangle" ? rectangleReady
      ? text("拖动中心点或矩形内部移动范围，拖动角点调整大小。", "Drag the center or rectangle interior to move it; drag corners to resize.", "Arrastra el centro o el interior del rectángulo para moverlo; arrastra las esquinas para cambiar su tamaño.", "中心または矩形の内側をドラッグすると移動し、角をドラッグするとサイズを変更できます。")
      : centerSelected ? text("中心点已标出。拖动橙色角点确定矩形范围。", "The center is marked. Drag the orange corner to set the rectangle.", "Centro marcado. Arrastra la esquina naranja para definir el rectángulo.", "中心を指定しました。オレンジの角をドラッグして矩形を決めます。")
        : text("点击“添加矩形”后，在地图中选择中心点。", "Choose Add rectangle, then click the map to select its center.", "Elige Añadir rectángulo y haz clic en el mapa para elegir el centro.", "「矩形を追加」を選び、地図をクリックして中心を指定します。")
      : drawingTarget
        ? drawingTarget === "hole" ? text("在所选多边形内部依次点击空洞顶点，然后完成绘制。", "Click hole vertices inside the selected polygon, then finish drawing.", "Haz clic en los vértices del hueco dentro del polígono seleccionado y termina el dibujo.", "選択したポリゴンの内側で穴の頂点をクリックし、描画を完了します。")
          : text("依次点击多边形顶点，再选择完成绘制。", "Click polygon vertices, then finish drawing.", "Haz clic en los vértices del polígono y termina el dibujo.", "ポリゴンの頂点を順にクリックし、描画を完了します。")
        : text("选择多边形及其边界后，可以拖动顶点；拖动多边形内部可以移动整个多边形。", "Select a polygon and ring to edit vertices. Drag the polygon interior to move it together with its holes.", "Selecciona un polígono y un contorno para editar sus vértices. Arrastra el interior del polígono para moverlo junto con sus huecos.", "ポリゴンと境界を選ぶと頂点を編集できます。ポリゴンの内側をドラッグすると穴ごと移動します。");
  const mapHelp = [scrollHelp, editable ? drawingHelp : pointsHelp].filter(Boolean).join(" ");
  return <div className="session-steps">
    <div className="session-actions session-map-tools">
      {editable && mode && polygons.length > 0 && <>
        <label><span className="sr-only">{text("当前多边形", "Selected polygon", "Polígono seleccionado", "選択中のポリゴン")}</span><Select value={String(Math.min(selection.polygonIndex, polygons.length - 1))} disabled={Boolean(drawingTarget)} onValueChange={(value) => chooseSelection({ polygonIndex: Number(value), ringIndex: 0 })}><SelectTrigger className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
          {polygons.map((_, index) => <SelectItem key={index} value={String(index)}>{text("多边形", "Polygon", "Polígono", "ポリゴン")} {index + 1}</SelectItem>)}
        </SelectGroup></SelectContent></Select></label>
        <label><span className="sr-only">{text("当前边界", "Selected ring", "Contorno seleccionado", "選択中の境界")}</span><Select value={String(selection.ringIndex)} disabled={Boolean(drawingTarget)} onValueChange={(value) => chooseSelection({ ...selection, ringIndex: Number(value) })}><SelectTrigger className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
          {(polygons[selection.polygonIndex] || polygons[0]).map((_, index) => <SelectItem key={index} value={String(index)}>{index ? `${text("内部空洞", "Hole", "Hueco", "穴")} ${index}` : text("外部边界", "Outer ring", "Contorno exterior", "外側の境界")}</SelectItem>)}
        </SelectGroup></SelectContent></Select></label>
        {/* A drawn polygon or hole is gone in one click otherwise: ask in place first, like the step and filter removals. */}
        <DeleteButton size="sm" disabled={Boolean(drawingTarget)} labels={{
          delete: selection.ringIndex ? text("删除空洞", "Delete hole", "Eliminar hueco", "穴を削除") : text("删除多边形", "Delete polygon", "Eliminar polígono", "ポリゴンを削除"),
          ...deleteConfirmLabels(text),
        }} onConfirm={deleteSelected} />
      </>}
      {editable && mode === "rectangle" && <Button variant="secondary" onClick={() => startDrawing(null)}>{text("添加矩形", "Add rectangle", "Añadir rectángulo", "矩形を追加")}</Button>}
      {editable && mode === "polygon" && !drawingTarget && <>
        <Button variant="secondary" onClick={() => startDrawing("polygon")}>{text("添加多边形", "Add polygon", "Añadir polígono", "ポリゴンを追加")}</Button>
        <Button variant="secondary" disabled={!regionGeometry} onClick={() => startDrawing("hole")}>{text("添加内部空洞", "Add hole", "Añadir hueco", "穴を追加")}</Button>
      </>}
      {editable && mode === "polygon" && drawingTarget && <>
        <Button disabled={pointCount < 3} onClick={finishDrawing}>{text("完成绘制", "Finish polygon", "Terminar polígono", "描画を完了")}</Button>
        <Button variant="ghost" onClick={cancelDrawing}>{text("取消绘制", "Cancel drawing", "Cancelar dibujo", "描画をキャンセル")}</Button>
      </>}
      <div className="session-actions session-map-view">
        <Button variant="ghost" disabled={!regionGeometry && !points.length} onClick={fitRange}><MapPinned size={15} />{text("显示全部范围", "Fit to extent", "Mostrar extensión", "全範囲を表示")}</Button>
        <HelpTip label={mapHelp} />
      </div>
    </div>
    <div className="session-map" ref={element} role="region" tabIndex={active ? 0 : -1} data-focused={mapFocused ? "true" : "false"}
      aria-label={text("元信息区域地图", "Metadata area map", "Mapa de metadatos", "メタデータ範囲地図")} aria-describedby={mapHelpId}
      onPointerDownCapture={() => { if (active) { element.current?.focus({ preventScroll: true }); setMapFocus(true); } }}
      onFocusCapture={() => setMapFocus(true)}
      onBlurCapture={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setMapFocus(false); }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        setMapFocus(false);
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      }} />
    <p id={mapHelpId} className="sr-only">{mapHelp}</p>
    {editable && (drawingTarget || (centerSelected && !rectangleReady)) && <p className="session-description" role="status">{drawingHelp}</p>}
    {mapError && <Alert variant="destructive" className="session-error"><AlertDescription>{mapError}</AlertDescription></Alert>}
  </div>;
}
