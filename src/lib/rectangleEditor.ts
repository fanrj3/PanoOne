import L from "leaflet";

type Coordinate = [number, number];

export function createRectangleEditor(map: L.Map, layer: L.LayerGroup, onChange: (points: Coordinate[]) => boolean | void) {
  let points: Coordinate[] = [];
  let dragging = false;
  let stopDrag: (() => void) | undefined;
  const rectangle = L.rectangle([[0, 0], [0, 0]], {
    color: "#b86a35", weight: 2, fillOpacity: 0.12, className: "session-map-region-draggable",
  }).addTo(layer);
  const corners = Array.from({ length: 4 }, () => L.marker([0, 0], {
    draggable: true, icon: L.divIcon({ className: "session-map-corner", iconSize: [18, 18], iconAnchor: [9, 9] }),
  }).addTo(layer));
  const center = L.marker([0, 0], {
    draggable: true, icon: L.divIcon({ className: "session-map-center", iconSize: [18, 18], iconAnchor: [9, 9] }),
  }).addTo(layer);

  function render(next: Coordinate[]) {
    points = next;
    rectangle.setBounds(next.map(([longitude, latitude]) => [latitude, longitude]));
    corners.forEach((marker, index) => marker.setLatLng([next[index][1], next[index][0]]));
    center.setLatLng([(next[0][1] + next[2][1]) / 2, (next[0][0] + next[2][0]) / 2]);
  }
  function publish(next: Coordinate[]) {
    if (next.some(([longitude, latitude]) => Math.abs(longitude) > 180 || Math.abs(latitude) > 85)) return;
    if (Math.abs(next[2][0] - next[0][0]) < 1e-9 || Math.abs(next[2][1] - next[0][1]) < 1e-9) return;
    if (onChange(next) === false) return;
    render(next);
  }
  function translate(base: Coordinate[], longitude: number, latitude: number) {
    const dx = Math.max(-180 - base[0][0], Math.min(180 - base[2][0], longitude));
    const dy = Math.max(-85 - base[0][1], Math.min(85 - base[2][1], latitude));
    publish(base.map(([lng, lat]) => [lng + dx, lat + dy]));
  }
  corners.forEach((marker, index) => {
    let opposite: Coordinate;
    marker.on("dragstart", () => { dragging = true; opposite = [...points[(index + 2) % 4]]; map.dragging.disable(); });
    marker.on("drag", () => {
      const candidate = marker.getLatLng();
      const west = Math.min(opposite[0], candidate.lng), east = Math.max(opposite[0], candidate.lng);
      const south = Math.min(opposite[1], candidate.lat), north = Math.max(opposite[1], candidate.lat);
      publish([[west, south], [east, south], [east, north], [west, north]]);
    });
    marker.on("dragend", () => { dragging = false; render(points); map.dragging.enable(); });
  });
  let base: Coordinate[] = [], anchor: L.LatLng;
  center.on("dragstart", () => { dragging = true; base = points.map((point) => [...point]); anchor = rectangle.getBounds().getCenter(); map.dragging.disable(); });
  center.on("drag", () => { const candidate = center.getLatLng(); translate(base, candidate.lng - anchor.lng, candidate.lat - anchor.lat); });
  center.on("dragend", () => { dragging = false; map.dragging.enable(); });
  rectangle.on("mousedown", (event: L.LeafletMouseEvent) => {
    L.DomEvent.stop(event.originalEvent);
    dragging = true;
    map.dragging.disable();
    const initial = points.map((point) => [...point] as Coordinate), start = event.latlng;
    const move = (next: L.LeafletMouseEvent) => translate(initial, next.latlng.lng - start.lng, next.latlng.lat - start.lat);
    const finish = () => {
      dragging = false;
      map.off("mousemove", move);
      map.off("mouseup", finish);
      window.removeEventListener("mouseup", finish);
      map.dragging.enable();
      stopDrag = undefined;
    };
    stopDrag = finish;
    map.on("mousemove", move);
    map.on("mouseup", finish);
    window.addEventListener("mouseup", finish);
  });
  return {
    sync(next: Coordinate[]) { if (!dragging) render(next); },
    dispose() { stopDrag?.(); rectangle.remove(); corners.forEach((marker) => marker.remove()); center.remove(); map.dragging.enable(); },
  };
}
