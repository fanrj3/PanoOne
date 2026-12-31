import { RotateCcw, X } from "lucide-react";
import { invoke, isTauri } from "../lib/invoke";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { getI18nResource, type I18nResource } from "../i18n";
import { createRetryableModuleLoader } from "../lib/retryableModuleLoader";
import "./PanoramaViewer.css";

const loadPanoramaThreeModule = createRetryableModuleLoader(() => import("./panoramaThree"));

export async function preloadPanoramaViewerRuntime() {
  await loadPanoramaThreeModule();
}

export type PanoramaViewerLabels = I18nResource["panoramaViewer"] & {
  close: string;
  retry?: string;
  openFolder?: string;
};

export type PanoramaViewerProps = {
  path: string;
  src: string;
  labels: PanoramaViewerLabels;
  onClose: () => void;
};

function formatDimensionPair(width: number | string, height: number | string) {
  return `${width} \u00d7 ${height}`;
}

export function PanoramaViewer({ path, src, labels, onClose }: PanoramaViewerProps) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const pathRef = useRef(path);
  pathRef.current = path;
  const [projection, setProjection] = useState("panorama");
  const hintId = useId();
  const sceneRef = useRef<{
    three: typeof import("./panoramaThree");
    scene: import("three").Scene;
    camera: import("three").PerspectiveCamera;
    renderer: import("three").WebGLRenderer;
    yaw: number;
    pitch: number;
    fov: number;
  } | null>(null);
  const [viewerState, setViewerState] = useState<{
    loading: boolean;
    error: string;
    width: number;
    height: number;
    textureWidth: number;
    textureHeight: number;
    lowRes: boolean;
  }>({ loading: false, error: "", width: 0, height: 0, textureWidth: 0, textureHeight: 0, lowRes: false });

  function renderCurrentScene() {
    const state = sceneRef.current;
    if (!state) return;
    const THREE = state.three;
    state.pitch = Math.max(-85, Math.min(85, state.pitch));
    state.fov = Math.max(35, Math.min(95, state.fov));
    state.camera.fov = state.fov;
    state.camera.updateProjectionMatrix();
    const phi = THREE.MathUtils.degToRad(90 - state.pitch);
    const theta = THREE.MathUtils.degToRad(state.yaw);
    state.camera.lookAt(
      Math.sin(phi) * Math.cos(theta),
      Math.cos(phi),
      Math.sin(phi) * Math.sin(theta),
    );
    state.renderer.render(state.scene, state.camera);
  }

  useEffect(() => {
    if (!src || !container) return;
    let disposed = false;
    let cleanupViewer: (() => void) | null = null;
    container.textContent = "";
    setViewerState({ loading: true, error: "", width: 0, height: 0, textureWidth: 0, textureHeight: 0, lowRes: false });

    const bootViewer = async () => {
      try {
        const projection = isTauri() ? await invoke<string>("get_image_projection", { path }) : "panorama";
        if (disposed || !container.isConnected) return;
        setProjection(projection);
        // Dataset rows provide convertFileSrc URLs, but this application does
        // not enable Tauri's asset protocol. Read the selected file through the
        // same bounded native command as other previews; reuse an existing
        // download data/blob URL without fetching its pixels a second time.
        const imageSrc = isTauri() && path && !/^(?:data:|blob:)/i.test(src)
          ? await invoke<string>("read_preview_image", { path })
          : src;
        if (disposed || !container.isConnected) return;
        if (projection === "perspective") {
          const image = new Image();
          image.alt = path;
          image.style.cssText = "width:100%;height:100%;object-fit:contain";
          image.onload = () => {
            if (!disposed) setViewerState({ loading: false, error: "", width: image.naturalWidth, height: image.naturalHeight,
              textureWidth: image.naturalWidth, textureHeight: image.naturalHeight, lowRes: false });
          };
          image.onerror = () => { if (!disposed) setViewerState((current) => ({ ...current, loading: false, error: labels.error })); };
          container.appendChild(image);
          image.src = imageSrc;
          cleanupViewer = () => { image.onload = null; image.onerror = null; image.remove(); };
          return;
        }
        const THREE = await loadPanoramaThreeModule();
        if (disposed || !container.isConnected) return;
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(70, 1, 0.1, 1100);
        const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "high-performance" });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.setClearColor(0x101510, 1);
        container.appendChild(renderer.domElement);
        sceneRef.current = { three: THREE, scene, camera, renderer, yaw: 0, pitch: 0, fov: 70 };

        const resize = () => {
          if (!container.isConnected || !sceneRef.current) return;
          const rect = container.getBoundingClientRect();
          const width = Math.max(320, Math.floor(rect.width));
          const height = Math.max(260, Math.floor(rect.height));
          sceneRef.current.camera.aspect = width / height;
          sceneRef.current.camera.updateProjectionMatrix();
          sceneRef.current.renderer.setSize(width, height, false);
          renderCurrentScene();
        };

        const image = new Image();
        image.onload = () => {
          if (disposed) return;
          const maxTextureWidth = 4096;
          const lowRes = image.naturalWidth > maxTextureWidth;
          const scale = lowRes ? maxTextureWidth / image.naturalWidth : 1;
          const textureWidth = Math.max(1, Math.round(image.naturalWidth * scale));
          const textureHeight = Math.max(1, Math.round(image.naturalHeight * scale));
          const textureSource: HTMLImageElement | HTMLCanvasElement = lowRes
            ? (() => {
              const canvas = document.createElement("canvas");
              canvas.width = textureWidth;
              canvas.height = textureHeight;
              const ctx = canvas.getContext("2d");
              ctx?.drawImage(image, 0, 0, textureWidth, textureHeight);
              return canvas;
            })()
            : image;
          const texture = new THREE.CanvasTexture(textureSource);
          texture.colorSpace = THREE.SRGBColorSpace;
          texture.minFilter = THREE.LinearFilter;
          texture.magFilter = THREE.LinearFilter;
          const geometry = new THREE.SphereGeometry(500, 64, 32);
          geometry.scale(-1, 1, 1);
          const material = new THREE.MeshBasicMaterial({ map: texture });
          const mesh = new THREE.Mesh(geometry, material);
          scene.add(mesh);
          resize();
          renderCurrentScene();
          setViewerState({
            loading: false,
            error: "",
            width: image.naturalWidth,
            height: image.naturalHeight,
            textureWidth,
            textureHeight,
            lowRes,
          });
        };
        image.onerror = () => {
          if (!disposed) {
            setViewerState((current) => ({ ...current, loading: false, error: labels.error }));
          }
        };
        image.src = imageSrc;

        let dragging = false;
        let lastX = 0;
        let lastY = 0;
        const onPointerDown = (event: PointerEvent) => {
          dragging = true;
          lastX = event.clientX;
          lastY = event.clientY;
          renderer.domElement.setPointerCapture(event.pointerId);
        };
        const onPointerMove = (event: PointerEvent) => {
          if (!dragging || !sceneRef.current) return;
          const dx = event.clientX - lastX;
          const dy = event.clientY - lastY;
          lastX = event.clientX;
          lastY = event.clientY;
          sceneRef.current.yaw -= dx * 0.12;
          sceneRef.current.pitch += dy * 0.12;
          renderCurrentScene();
        };
        const onPointerUp = (event: PointerEvent) => {
          dragging = false;
          if (renderer.domElement.hasPointerCapture(event.pointerId)) {
            renderer.domElement.releasePointerCapture(event.pointerId);
          }
        };
        const onWheel = (event: WheelEvent) => {
          event.preventDefault();
          if (!sceneRef.current) return;
          sceneRef.current.fov += event.deltaY * 0.035;
          renderCurrentScene();
        };
        cleanupViewer = () => {
          window.removeEventListener("resize", resize);
          renderer.domElement.removeEventListener("pointerdown", onPointerDown);
          renderer.domElement.removeEventListener("pointermove", onPointerMove);
          renderer.domElement.removeEventListener("pointerup", onPointerUp);
          renderer.domElement.removeEventListener("pointercancel", onPointerUp);
          renderer.domElement.removeEventListener("wheel", onWheel);
          scene.traverse((object) => {
            if (object instanceof THREE.Mesh) {
              object.geometry.dispose();
              const material = object.material;
              if (material instanceof THREE.MeshBasicMaterial) {
                material.map?.dispose();
                material.dispose();
              }
            }
          });
          renderer.dispose();
          container.textContent = "";
          sceneRef.current = null;
        };
        renderer.domElement.addEventListener("pointerdown", onPointerDown);
        renderer.domElement.addEventListener("pointermove", onPointerMove);
        renderer.domElement.addEventListener("pointerup", onPointerUp);
        renderer.domElement.addEventListener("pointercancel", onPointerUp);
        renderer.domElement.addEventListener("wheel", onWheel, { passive: false });
        window.addEventListener("resize", resize);
        resize();
      } catch (reason) {
        cleanupViewer?.();
        cleanupViewer = null;
        if (!disposed) {
          setViewerState((current) => ({ ...current, loading: false, error: String(reason instanceof Error ? reason.message : reason) || labels.error }));
        }
      }
    };

    void bootViewer();

    return () => {
      disposed = true;
      cleanupViewer?.();
      container.textContent = "";
      sceneRef.current = null;
    };
  }, [src, path, labels.error, container, loadAttempt]);

  async function showFileInFolder() {
    const selectedPath = path;
    try {
      await invoke("open_path", { path: selectedPath });
    } catch (reason) {
      if (pathRef.current === selectedPath) {
        setViewerState((current) => ({ ...current, error: String(reason instanceof Error ? reason.message : reason) || labels.error }));
      }
    }
  }

  // Keyboard rotation and zoom match one drag or wheel step: arrows turn 10°, + and − change the field of view by 5°.
  const onViewerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const state = sceneRef.current;
    if (!state || event.altKey || event.ctrlKey || event.metaKey) return;
    switch (event.key) {
      case "ArrowLeft": state.yaw -= 10; break;
      case "ArrowRight": state.yaw += 10; break;
      case "ArrowUp": state.pitch += 10; break;
      case "ArrowDown": state.pitch -= 10; break;
      case "+": case "=": state.fov -= 5; break;
      case "-": case "_": state.fov += 5; break;
      default: return;
    }
    event.preventDefault();
    renderCurrentScene();
  };

  const resetView = () => {
    if (!sceneRef.current) return;
    sceneRef.current.yaw = 0;
    sceneRef.current.pitch = 0;
    sceneRef.current.fov = 70;
    renderCurrentScene();
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="viewer-panel" showCloseButton={false}>
        <div className="viewer-head">
          <DialogHeader>
            <DialogTitle>{labels.title}</DialogTitle>
            <DialogDescription title={path}><span className="sr-only">{labels.path} </span><code>{path.split(/[\\/]/).pop() || path}</code></DialogDescription>
          </DialogHeader>
          <div className="viewer-actions">
            {projection === "panorama" && <Button type="button" variant="outline" onClick={resetView}><RotateCcw size={16} /> {labels.reset}</Button>}
            <Button type="button" variant="outline" onClick={onClose}><X size={16} /> {labels.close}</Button>
          </div>
        </div>
        <div className="viewer-canvas-wrap" aria-busy={!src || viewerState.loading}>
          <div
            ref={setContainer}
            className="viewer-canvas"
            tabIndex={projection === "panorama" ? 0 : undefined}
            role={projection === "panorama" ? "application" : undefined}
            aria-label={projection === "panorama" ? labels.title : undefined}
            aria-describedby={projection === "panorama" ? hintId : undefined}
            onKeyDown={projection === "panorama" ? onViewerKeyDown : undefined}
          />
          {/* Always mounted, so the loading message is announced when it appears. */}
          <div role="status">{!src || viewerState.loading ? <div className="viewer-state"><Alert role="none"><AlertTitle>{labels.loading}</AlertTitle></Alert></div> : null}</div>
          {viewerState.error ? <div className="viewer-state"><Alert><AlertTitle>{labels.error}</AlertTitle>{viewerState.error !== labels.error ? <AlertDescription className="whitespace-pre-wrap break-words">{viewerState.error}</AlertDescription> : null}<div className="viewer-state-actions">{labels.retry ? <Button type="button" variant="outline" onClick={() => setLoadAttempt((current) => current + 1)}>{labels.retry}</Button> : null}{labels.openFolder && isTauri() && path ? <Button type="button" variant="outline" onClick={() => void showFileInFolder()}>{labels.openFolder}</Button> : null}</div></Alert></div> : null}
        </div>
        <div className="viewer-meta">
          <Badge variant="outline">{labels.dimensions}: {viewerState.width ? formatDimensionPair(viewerState.width, viewerState.height) : "—"}</Badge>
          {viewerState.lowRes && <Badge variant="outline">{labels.texture}: {viewerState.textureWidth ? formatDimensionPair(viewerState.textureWidth, viewerState.textureHeight) : "—"}</Badge>}
          {viewerState.lowRes ? <Badge variant="secondary">{labels.lowRes}</Badge> : null}
          {projection === "panorama" && <p id={hintId} className="viewer-hint">{labels.hint}</p>}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function createQaPanoramaDataUrl(width = 5000, height = 2500) {
  const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#7ec8ff"/>
      <stop offset=".52" stop-color="#dff6ff"/>
      <stop offset=".53" stop-color="#f3e2b6"/>
      <stop offset="1" stop-color="#a97c50"/>
    </linearGradient>
    <pattern id="grid" width="250" height="250" patternUnits="userSpaceOnUse">
      <path d="M250 0H0V250" fill="none" stroke="#10281d" stroke-opacity=".22" stroke-width="5"/>
    </pattern>
  </defs>
  <rect width="100%" height="100%" fill="url(#sky)"/>
  <rect width="100%" height="100%" fill="url(#grid)"/>
  <path d="M0 1320 C600 1120 1050 1420 1550 1250 C2150 1040 2700 1360 3300 1180 C3900 1000 4350 1280 5000 1110 L5000 2500 L0 2500 Z" fill="#5ea65d" opacity=".72"/>
  <path d="M0 1750 C620 1670 1130 1810 1700 1710 C2550 1560 3350 1860 5000 1650 L5000 2500 L0 2500 Z" fill="#315f43" opacity=".76"/>
  <g opacity=".75">
    <circle cx="420" cy="500" r="120" fill="#f5b84b"/>
    <rect x="2360" y="380" width="280" height="240" rx="34" fill="#4f82e8"/>
    <path d="M4320 620 L4580 380 L4840 620 Z" fill="#eb6b5f"/>
    <path d="M2240 2140 L2500 1880 L2760 2140 Z" fill="#10281d"/>
  </g>
</svg>`;
  return `data:image/svg+xml;base64,${window.btoa(svg)}`;
}

export function PanoramaViewerQaFixture() {
  const query = new URLSearchParams(window.location.search);
  const mode = query.get("qaMode") === "corrupt" ? "corrupt" : "normal";
  const qaText = getI18nResource("en");
  const labels: PanoramaViewerLabels = {
    ...qaText.panoramaViewer,
    close: qaText.common.close,
    retry: qaText.common.retry,
    openFolder: qaText.common.openFolder,
  };
  const src = mode === "corrupt"
    ? "data:image/png;base64,not-a-valid-image"
    : createQaPanoramaDataUrl();

  return (
    <main className="viewer-qa-page">
      <PanoramaViewer
        path={`qa/${mode === "corrupt" ? "corrupt-image.jpg" : "synthetic-equirectangular-5000x2500.jpg"}`}
        src={src}
        labels={labels}
        onClose={() => {}}
      />
    </main>
  );
}
