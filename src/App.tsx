import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { getStroke, type StrokeOptions } from "perfect-freehand";
import "./App.css";

type RenderedPage = {
  data_url: string;
  width: number;
  height: number;
  render_ms: number;
  total_ms: number;
};

/** Point in page coordinates, normalized by the displayed page width. */
type PagePoint = [number, number];

const INK_COLOR = "#111111";

// Black ballpoint: ~2.5px effective width. With no real pressure (mouse),
// perfect-freehand simulates light pressure from velocity so the line
// thickens slightly on slow strokes and thins on fast ones.
const PEN_OPTIONS: StrokeOptions = {
  size: 3.2,
  thinning: 0.4,
  smoothing: 0.5,
  streamline: 0.5,
  simulatePressure: true,
  easing: (t) => t,
  start: { cap: true, taper: 0 },
  end: { cap: true, taper: 0 },
  last: true,
};

function getSvgPathFromStroke(points: number[][]): string {
  if (points.length === 0) return "";
  const first = points[0];
  let d = `M ${first[0]} ${first[1]} Q`;
  for (let i = 0; i < points.length; i++) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[(i + 1) % points.length];
    d += ` ${x0} ${y0} ${(x0 + x1) / 2} ${(y0 + y1) / 2}`;
  }
  return `${d} Z`;
}

function buildStrokePath(stroke: PagePoint[], pageWidthCss: number): Path2D | null {
  if (stroke.length === 0 || pageWidthCss <= 0) return null;
  const points = stroke.map(([nx, ny]) => [nx * pageWidthCss, ny * pageWidthCss]);
  const outline = getStroke(points, PEN_OPTIONS);
  if (outline.length === 0) return null;
  return new Path2D(getSvgPathFromStroke(outline));
}

function pointFromEvent(
  ev: { clientX: number; clientY: number },
  rect: DOMRect,
): PagePoint {
  return [(ev.clientX - rect.left) / rect.width, (ev.clientY - rect.top) / rect.width];
}

function App() {
  const [page, setPage] = useState<RenderedPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [penEnabled, setPenEnabled] = useState(true);

  const frameRef = useRef<HTMLDivElement | null>(null);
  const dryCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const wetCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const dryCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const wetCtxRef = useRef<CanvasRenderingContext2D | null>(null);

  // Canvas size in CSS pixels (the canvas backing store is scaled by DPR).
  const sizeRef = useRef({ width: 0, height: 0 });

  // Finished strokes and the stroke currently being drawn, in page coordinates.
  const strokesRef = useRef<PagePoint[][]>([]);
  const currentStrokeRef = useRef<PagePoint[]>([]);
  const drawingRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const rectRef = useRef<DOMRect | null>(null);
  const penEnabledRef = useRef(true);

  const clearLayer = useCallback((ctx: CanvasRenderingContext2D | null) => {
    if (!ctx) return;
    const { width, height } = sizeRef.current;
    if (width <= 0 || height <= 0) return;
    ctx.clearRect(0, 0, width, height);
  }, []);

  // Redraw the dry layer only (finished strokes). Never called while moving the pen.
  const redrawDry = useCallback(() => {
    const ctx = dryCtxRef.current;
    if (!ctx) return;
    const { width, height } = sizeRef.current;
    if (width <= 0 || height <= 0) return;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = INK_COLOR;
    for (const stroke of strokesRef.current) {
      const path = buildStrokePath(stroke, width);
      if (path) ctx.fill(path);
    }
  }, []);

  // Redraw the wet layer only (stroke in progress). One call per animation frame.
  const drawWetFrame = useCallback(() => {
    rafRef.current = null;
    const ctx = wetCtxRef.current;
    if (!ctx) return;
    const { width, height } = sizeRef.current;
    if (width <= 0 || height <= 0) return;
    ctx.clearRect(0, 0, width, height);
    const stroke = currentStrokeRef.current;
    if (stroke.length === 0) return;
    const path = buildStrokePath(stroke, width);
    if (!path) return;
    ctx.fillStyle = INK_COLOR;
    ctx.fill(path);
  }, []);

  const scheduleWetDraw = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(drawWetFrame);
  }, [drawWetFrame]);

  // Size the two canvases to the rendered page and keep them in sync with resizes.
  useEffect(() => {
    if (!page) return;
    const frame = frameRef.current;
    if (!frame) return;

    const syncCanvasSize = () => {
      const rect = frame.getBoundingClientRect();
      const width = rect.width;
      const height = rect.height;
      if (width <= 0 || height <= 0) return;

      const dpr = window.devicePixelRatio || 1;
      sizeRef.current = { width, height };

      for (const canvas of [dryCanvasRef.current, wetCanvasRef.current]) {
        if (!canvas) continue;
        const pixelWidth = Math.max(1, Math.round(width * dpr));
        const pixelHeight = Math.max(1, Math.round(height * dpr));
        if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
          canvas.width = pixelWidth;
          canvas.height = pixelHeight;
        }
        const ctx = canvas.getContext("2d");
        if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }

      dryCtxRef.current = dryCanvasRef.current?.getContext("2d") ?? null;
      wetCtxRef.current = wetCanvasRef.current?.getContext("2d") ?? null;
      redrawDry();
      if (!drawingRef.current) clearLayer(wetCtxRef.current);
    };

    syncCanvasSize();
    const observer = new ResizeObserver(syncCanvasSize);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [page, redrawDry, clearLayer]);

  // Esc toggles the pen on/off.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      const next = !penEnabledRef.current;
      penEnabledRef.current = next;
      setPenEnabled(next);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  function handlePointerDown(e: ReactPointerEvent<HTMLCanvasElement>) {
    if (!penEnabledRef.current) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const canvas = wetCanvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    rectRef.current = rect;
    currentStrokeRef.current = [pointFromEvent(e, rect)];
    drawingRef.current = true;
    scheduleWetDraw();
  }

  function handlePointerMove(e: ReactPointerEvent<HTMLCanvasElement>) {
    if (!drawingRef.current || !penEnabledRef.current) return;
    const rect = rectRef.current;
    if (!rect) return;

    const native = e.nativeEvent;
    const coalesced =
      typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
    const events = coalesced.length > 0 ? coalesced : [native];
    const stroke = currentStrokeRef.current;

    for (const ev of events) {
      const point = pointFromEvent(ev, rect);
      const last = stroke[stroke.length - 1];
      if (!last || last[0] !== point[0] || last[1] !== point[1]) {
        stroke.push(point);
      }
    }

    scheduleWetDraw();
  }

  function finishStroke(e: ReactPointerEvent<HTMLCanvasElement>, addFinalPoints: boolean) {
    if (!drawingRef.current) return;

    const rect = rectRef.current;
    if (addFinalPoints && rect) {
      const native = e.nativeEvent;
      const coalesced =
        typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
      const events = coalesced.length > 0 ? coalesced : [native];
      const stroke = currentStrokeRef.current;
      for (const ev of events) {
        const point = pointFromEvent(ev, rect);
        const last = stroke[stroke.length - 1];
        if (!last || last[0] !== point[0] || last[1] !== point[1]) {
          stroke.push(point);
        }
      }
    }

    drawingRef.current = false;
    rectRef.current = null;

    const canvas = wetCanvasRef.current;
    if (canvas && canvas.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    const stroke = currentStrokeRef.current;
    currentStrokeRef.current = [];
    if (stroke.length > 0) {
      strokesRef.current.push(stroke);
    }

    clearLayer(wetCtxRef.current);
    redrawDry();
  }

  function handleClear() {
    if (drawingRef.current) return;
    strokesRef.current = [];
    redrawDry();
  }

  function handleUndo() {
    if (drawingRef.current) return;
    if (strokesRef.current.length === 0) return;
    strokesRef.current.pop();
    redrawDry();
  }

  async function handleOpenPdf() {
    try {
      setError(null);
      const selected = await open({
        multiple: false,
        directory: false,
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });

      if (!selected || Array.isArray(selected)) {
        return;
      }

      setBusy(true);
      const rendered = await invoke<RenderedPage>("render_first_page", {
        path: selected,
      });

      // New page: drop ink from the previous page.
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      drawingRef.current = false;
      rectRef.current = null;
      currentStrokeRef.current = [];
      strokesRef.current = [];

      setPage(rendered);
      console.log(
        `render_first_page: ${rendered.render_ms.toFixed(1)} ms (total ${rendered.total_ms.toFixed(1)} ms), ${rendered.width}x${rendered.height}`,
      );
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="app">
      {!page ? (
        <div className="empty-state">
          <button
            className="open-button"
            onClick={handleOpenPdf}
            disabled={busy}
          >
            {busy ? "Opening…" : "Open PDF"}
          </button>
          {error && <p className="error">{error}</p>}
        </div>
      ) : (
        <>
          <button
            className="open-button open-button--floating"
            onClick={handleOpenPdf}
            disabled={busy}
          >
            {busy ? "Opening…" : "Open PDF"}
          </button>
          {error && <p className="error error--floating">{error}</p>}

          <div className="ink-actions">
            <button className="ink-button" onClick={handleClear} title="Clear all strokes">
              Clear
            </button>
            <button className="ink-button" onClick={handleUndo} title="Undo last stroke">
              Undo
            </button>
          </div>
          <span className="pen-status">{penEnabled ? "Pen: on · Esc" : "Pen: off · Esc"}</span>

          <div className="page-stage">
            <div className="page-frame" ref={frameRef}>
              <img
                className="page-image"
                src={page.data_url}
                alt="PDF first page"
                width={page.width}
                height={page.height}
                draggable={false}
              />
              <canvas ref={dryCanvasRef} className="ink-layer" />
              <canvas
                ref={wetCanvasRef}
                className="ink-layer ink-layer--wet"
                style={{
                  pointerEvents: penEnabled ? "auto" : "none",
                  cursor: penEnabled ? "crosshair" : "default",
                }}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={(e) => finishStroke(e, true)}
                onPointerCancel={(e) => finishStroke(e, false)}
              />
            </div>
          </div>
        </>
      )}
    </main>
  );
}

export default App;
