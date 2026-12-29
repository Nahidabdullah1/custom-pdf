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

type Tool = "pen" | "highlighter";

/** Point in page coordinates, normalized by the displayed page width. */
type PagePoint = [number, number];

type Stroke = {
  tool: Tool;
  points: PagePoint[];
};

const INK_COLOR = "#111111";

// Black ballpoint: ~2.5px effective width. With no real pressure (mouse),
// perfect-freehand simulates light pressure from velocity so the line
// thickens slightly on slow strokes and thins on fast ones.
const PEN_OPTIONS: StrokeOptions = {
  size: 3.2,
  thinning: 0.4,
  smoothing: 0.5,
  streamline: 0.65,
  simulatePressure: true,
  easing: (t) => t,
  start: { cap: true, taper: 0 },
  end: { cap: true, taper: 0 },
  last: true,
};

// Highlighter: flat yellow chisel, ~18px wide, constant width, flat (butt) ends.
const HIGHLIGHT_COLOR = "#ffe000";
const HIGHLIGHT_WIDTH = 18;
// Target alpha applied once per stroke (via multiply) after flattening the
// whole stroke in an opaque offscreen buffer.
const HIGHLIGHT_ALPHA = 0.45;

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

function buildPenPath(points: PagePoint[], pageWidthCss: number): Path2D | null {
  if (points.length === 0 || pageWidthCss <= 0) return null;
  const scaled = points.map(([nx, ny]) => [nx * pageWidthCss, ny * pageWidthCss]);
  const outline = getStroke(scaled, PEN_OPTIONS);
  if (outline.length === 0) return null;
  return new Path2D(getSvgPathFromStroke(outline));
}

/**
 * Flat chisel ribbon: constant-width polygon around the polyline, with
 * perpendicular flat ends (no round caps/joins) and miter joins clamped so
 * sharp direction changes cannot spike.
 */
function buildChiselPath(
  points: PagePoint[],
  pageWidthCss: number,
  widthCss: number,
): Path2D | null {
  if (points.length === 0 || pageWidthCss <= 0) return null;

  const xs: number[] = [];
  const ys: number[] = [];
  for (const [nx, ny] of points) {
    const x = nx * pageWidthCss;
    const y = ny * pageWidthCss;
    if (xs.length > 0) {
      const dx = x - xs[xs.length - 1];
      const dy = y - ys[ys.length - 1];
      if (dx * dx + dy * dy < 0.01) continue; // skip sub-0.1px duplicates
    }
    xs.push(x);
    ys.push(y);
  }

  const n = xs.length;
  if (n === 0) return null;

  const half = widthCss / 2;
  const path = new Path2D();
  if (n === 1) {
    // Single click: a flat 18x18 dab.
    path.rect(xs[0] - half, ys[0] - half, widthCss, widthCss);
    return path;
  }

  const leftX = new Array<number>(n);
  const leftY = new Array<number>(n);
  const rightX = new Array<number>(n);
  const rightY = new Array<number>(n);

  for (let i = 0; i < n; i++) {
    let dx: number;
    let dy: number;
    let miter = 1;

    if (i === 0) {
      dx = xs[1] - xs[0];
      dy = ys[1] - ys[0];
      const len = Math.hypot(dx, dy) || 1;
      dx /= len;
      dy /= len;
    } else if (i === n - 1) {
      dx = xs[n - 1] - xs[n - 2];
      dy = ys[n - 1] - ys[n - 2];
      const len = Math.hypot(dx, dy) || 1;
      dx /= len;
      dy /= len;
    } else {
      let ax = xs[i] - xs[i - 1];
      let ay = ys[i] - ys[i - 1];
      const al = Math.hypot(ax, ay) || 1;
      ax /= al;
      ay /= al;
      let bx = xs[i + 1] - xs[i];
      let by = ys[i + 1] - ys[i];
      const bl = Math.hypot(bx, by) || 1;
      bx /= bl;
      by /= bl;
      const sx = ax + bx;
      const sy = ay + by;
      const sl = Math.hypot(sx, sy);
      if (sl < 1e-3) {
        // Reversal on the same line: keep the incoming direction.
        dx = ax;
        dy = ay;
      } else {
        dx = sx / sl;
        dy = sy / sl;
        const cosHalf = dx * ax + dy * ay; // 1 on a straight run, smaller on bends
        miter = 1 / Math.max(cosHalf, 0.35);
      }
    }

    const nx = -dy;
    const ny = dx;
    const ox = nx * half * miter;
    const oy = ny * half * miter;
    leftX[i] = xs[i] + ox;
    leftY[i] = ys[i] + oy;
    rightX[i] = xs[i] - ox;
    rightY[i] = ys[i] - oy;
  }

  path.moveTo(leftX[0], leftY[0]);
  for (let i = 1; i < n; i++) path.lineTo(leftX[i], leftY[i]);
  for (let i = n - 1; i >= 0; i--) path.lineTo(rightX[i], rightY[i]);
  path.closePath();
  return path;
}

/**
 * Flatten one highlighter stroke in the opaque scratch buffer, then composite
 * it onto `ctx` once at HIGHLIGHT_ALPHA with multiply. Self-overlap inside the
 * stroke therefore stays flat, while separate strokes multiply/darken.
 */
function compositeHighlight(
  ctx: CanvasRenderingContext2D,
  scratch: HTMLCanvasElement,
  scratchCtx: CanvasRenderingContext2D,
  points: PagePoint[],
  pageWidthCss: number,
  pageHeightCss: number,
): void {
  scratchCtx.clearRect(0, 0, pageWidthCss, pageHeightCss);
  const path = buildChiselPath(points, pageWidthCss, HIGHLIGHT_WIDTH);
  if (!path) return;
  scratchCtx.fillStyle = HIGHLIGHT_COLOR;
  scratchCtx.fill(path); // full alpha: overlapping parts of one stroke stay even

  ctx.save();
  // Identity transform so the buffer copies pixel-for-pixel (both are DPR-scaled).
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = HIGHLIGHT_ALPHA;
  ctx.globalCompositeOperation = "multiply";
  ctx.drawImage(scratch, 0, 0);
  ctx.restore();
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
  const [tool, setTool] = useState<Tool>("pen");
  const [inkEnabled, setInkEnabled] = useState(true);

  const frameRef = useRef<HTMLDivElement | null>(null);
  const dryCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const wetCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const dryCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const wetCtxRef = useRef<CanvasRenderingContext2D | null>(null);

  // Offscreen buffer (not in the DOM) used to flatten highlighter strokes.
  const scratchCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scratchCtxRef = useRef<CanvasRenderingContext2D | null>(null);

  // Canvas size in CSS pixels (the canvas backing store is scaled by DPR).
  const sizeRef = useRef({ width: 0, height: 0 });

  // Finished strokes and the stroke currently being drawn, in page coordinates.
  const strokesRef = useRef<Stroke[]>([]);
  const currentStrokeRef = useRef<Stroke | null>(null);
  const drawingRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const rectRef = useRef<DOMRect | null>(null);
  const toolRef = useRef<Tool>("pen");
  const inkEnabledRef = useRef(true);

  const clearLayer = useCallback((ctx: CanvasRenderingContext2D | null) => {
    if (!ctx) return;
    const { width, height } = sizeRef.current;
    if (width <= 0 || height <= 0) return;
    ctx.clearRect(0, 0, width, height);
  }, []);

  // Redraw the dry layer only (finished strokes). Never called while moving the pen.
  const redrawDry = useCallback(() => {
    const ctx = dryCtxRef.current;
    const scratch = scratchCanvasRef.current;
    const scratchCtx = scratchCtxRef.current;
    if (!ctx) return;
    const { width, height } = sizeRef.current;
    if (width <= 0 || height <= 0) return;

    ctx.clearRect(0, 0, width, height);
    for (const stroke of strokesRef.current) {
      if (stroke.tool === "pen") {
        const path = buildPenPath(stroke.points, width);
        if (path) {
          ctx.fillStyle = INK_COLOR;
          ctx.fill(path);
        }
      } else if (scratch && scratchCtx) {
        compositeHighlight(ctx, scratch, scratchCtx, stroke.points, width, height);
      }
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
    if (!stroke || stroke.points.length === 0) return;

    if (stroke.tool === "pen") {
      const path = buildPenPath(stroke.points, width);
      if (!path) return;
      ctx.fillStyle = INK_COLOR;
      ctx.fill(path);
    } else {
      const scratch = scratchCanvasRef.current;
      const scratchCtx = scratchCtxRef.current;
      if (!scratch || !scratchCtx) return;
      compositeHighlight(ctx, scratch, scratchCtx, stroke.points, width, height);
    }
  }, []);

  const scheduleWetDraw = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(drawWetFrame);
  }, [drawWetFrame]);

  // Size the canvases (and the offscreen buffer) to the rendered page.
  useEffect(() => {
    if (!page) return;
    const frame = frameRef.current;
    if (!frame) return;

    if (!scratchCanvasRef.current) {
      scratchCanvasRef.current = document.createElement("canvas");
    }

    const syncCanvasSize = () => {
      const rect = frame.getBoundingClientRect();
      const width = rect.width;
      const height = rect.height;
      if (width <= 0 || height <= 0) return;

      const dpr = window.devicePixelRatio || 1;
      sizeRef.current = { width, height };
      const pixelWidth = Math.max(1, Math.round(width * dpr));
      const pixelHeight = Math.max(1, Math.round(height * dpr));

      const canvases = [dryCanvasRef.current, wetCanvasRef.current, scratchCanvasRef.current];
      for (const canvas of canvases) {
        if (!canvas) continue;
        if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
          canvas.width = pixelWidth;
          canvas.height = pixelHeight;
        }
        const ctx = canvas.getContext("2d");
        if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }

      dryCtxRef.current = dryCanvasRef.current?.getContext("2d") ?? null;
      wetCtxRef.current = wetCanvasRef.current?.getContext("2d") ?? null;
      scratchCtxRef.current = scratchCanvasRef.current?.getContext("2d") ?? null;
      redrawDry();
      if (!drawingRef.current) clearLayer(wetCtxRef.current);
    };

    syncCanvasSize();
    const observer = new ResizeObserver(syncCanvasSize);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [page, redrawDry, clearLayer]);

  // Esc toggles drawing on/off.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      const next = !inkEnabledRef.current;
      inkEnabledRef.current = next;
      setInkEnabled(next);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  function selectTool(next: Tool) {
    if (drawingRef.current) return;
    toolRef.current = next;
    setTool(next);
  }

  function handlePointerDown(e: ReactPointerEvent<HTMLCanvasElement>) {
    if (!inkEnabledRef.current) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const canvas = wetCanvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    rectRef.current = rect;
    currentStrokeRef.current = {
      tool: toolRef.current,
      points: [pointFromEvent(e, rect)],
    };
    drawingRef.current = true;
    scheduleWetDraw();
  }

  function handlePointerMove(e: ReactPointerEvent<HTMLCanvasElement>) {
    if (!drawingRef.current || !inkEnabledRef.current) return;
    const rect = rectRef.current;
    const stroke = currentStrokeRef.current;
    if (!rect || !stroke) return;

    const native = e.nativeEvent;
    const coalesced =
      typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
    const events = coalesced.length > 0 ? coalesced : [native];
    const points = stroke.points;

    for (const ev of events) {
      const point = pointFromEvent(ev, rect);
      const last = points[points.length - 1];
      if (!last || last[0] !== point[0] || last[1] !== point[1]) {
        points.push(point);
      }
    }

    scheduleWetDraw();
  }

  function finishStroke(e: ReactPointerEvent<HTMLCanvasElement>, addFinalPoints: boolean) {
    if (!drawingRef.current) return;

    const rect = rectRef.current;
    const stroke = currentStrokeRef.current;
    if (addFinalPoints && rect && stroke) {
      const native = e.nativeEvent;
      const coalesced =
        typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
      const events = coalesced.length > 0 ? coalesced : [native];
      const points = stroke.points;
      for (const ev of events) {
        const point = pointFromEvent(ev, rect);
        const last = points[points.length - 1];
        if (!last || last[0] !== point[0] || last[1] !== point[1]) {
          points.push(point);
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

    currentStrokeRef.current = null;
    if (stroke && stroke.points.length > 0) {
      strokesRef.current.push(stroke);
    }

    clearLayer(wetCtxRef.current);
    redrawDry();
  }

  function handleClear() {
    if (drawingRef.current) return;
    strokesRef.current = [];
    clearLayer(wetCtxRef.current);
    redrawDry();
  }

  function handleUndo() {
    if (drawingRef.current) return;
    if (strokesRef.current.length === 0) return;
    strokesRef.current.pop();
    clearLayer(wetCtxRef.current);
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
      currentStrokeRef.current = null;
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
            <button
              className="ink-button ink-tool"
              aria-pressed={tool === "pen"}
              onClick={() => selectTool("pen")}
              title="Pen"
            >
              Pen
            </button>
            <button
              className="ink-button ink-tool"
              aria-pressed={tool === "highlighter"}
              onClick={() => selectTool("highlighter")}
              title="Highlighter"
            >
              Highlighter
            </button>
            <span className="ink-separator" aria-hidden="true" />
            <button className="ink-button" onClick={handleClear} title="Clear all strokes">
              Clear
            </button>
            <button className="ink-button" onClick={handleUndo} title="Undo last stroke">
              Undo
            </button>
          </div>
          <span className="ink-status">
            {inkEnabled ? "Drawing: on · Esc" : "Drawing: off · Esc"}
          </span>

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
              <canvas ref={dryCanvasRef} className="ink-layer" aria-hidden="true" />
              <canvas
                ref={wetCanvasRef}
                className="ink-layer ink-layer--wet"
                aria-hidden="true"
                style={{
                  pointerEvents: inkEnabled ? "auto" : "none",
                  cursor: inkEnabled ? "crosshair" : "default",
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
