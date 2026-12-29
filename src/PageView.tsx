import {
  memo,
  useCallback,
  useLayoutEffect,
  useRef,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  INK_COLOR,
  buildPenPath,
  clearCanvas,
  compositeHighlight,
  pointFromEvent,
  type PagePoint,
  type Stroke,
  type Tool,
} from "./ink";

export type PageInfo = {
  width: number;
  height: number;
};

export type PdfInfo = {
  page_count: number;
  pages: PageInfo[];
};

export type RenderedPage = {
  data_url: string;
  width: number;
  height: number;
  render_ms: number;
  total_ms: number;
};

type RefLike<T> = { current: T };

type PageViewProps = {
  pageIndex: number;
  info: PageInfo;
  widthCss: number;
  rendered: RenderedPage | null;
  mountCanvas: boolean;
  tool: Tool;
  inkEnabled: boolean;
  inkVersion: number;
  strokesByPageRef: RefLike<Map<number, Stroke[]>>;
  drawingRef: RefLike<boolean>;
  onStrokeCommitted: (pageIndex: number, stroke: Stroke) => void;
};

function appendCoalescedPoints(
  points: PagePoint[],
  native: PointerEvent,
  rect: DOMRect,
): void {
  const coalesced =
    typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
  const events = coalesced.length > 0 ? coalesced : [native];
  for (const ev of events) {
    const point = pointFromEvent(ev, rect);
    const last = points[points.length - 1];
    if (!last || last[0] !== point[0] || last[1] !== point[1]) {
      points.push(point);
    }
  }
}

function PageViewComponent({
  pageIndex,
  info,
  widthCss,
  rendered,
  mountCanvas,
  tool,
  inkEnabled,
  inkVersion,
  strokesByPageRef,
  drawingRef,
  onStrokeCommitted,
}: PageViewProps) {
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

  const currentStrokeRef = useRef<Stroke | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const rectRef = useRef<DOMRect | null>(null);
  const rafRef = useRef<number | null>(null);

  // Redraw the dry layer only (finished strokes on this page).
  const redrawDry = useCallback(() => {
    const ctx = dryCtxRef.current;
    if (!ctx) return;
    const { width, height } = sizeRef.current;
    if (width <= 0 || height <= 0) return;

    clearCanvas(ctx);
    const strokes = strokesByPageRef.current.get(pageIndex);
    if (!strokes || strokes.length === 0) return;

    const scratch = scratchCanvasRef.current;
    const scratchCtx = scratchCtxRef.current;
    for (const stroke of strokes) {
      if (stroke.tool === "pen") {
        const path = buildPenPath(stroke.points, width);
        if (path) {
          ctx.fillStyle = INK_COLOR;
          ctx.fill(path);
        }
      } else if (scratch && scratchCtx) {
        compositeHighlight(ctx, scratch, scratchCtx, stroke.points, width);
      }
    }
  }, [pageIndex, strokesByPageRef]);

  // Redraw the wet layer only (stroke in progress). One call per animation frame.
  const drawWetFrame = useCallback(() => {
    rafRef.current = null;
    const ctx = wetCtxRef.current;
    if (!ctx) return;
    const { width, height } = sizeRef.current;
    if (width <= 0 || height <= 0) return;

    clearCanvas(ctx);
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
      compositeHighlight(ctx, scratch, scratchCtx, stroke.points, width);
    }
  }, []);

  const scheduleWetDraw = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(drawWetFrame);
  }, [drawWetFrame]);

  // Mount canvases only while this page is visible. Size them (and the
  // offscreen buffer) to the page frame and redraw stored strokes on mount.
  useLayoutEffect(() => {
    if (!mountCanvas) return;
    const frame = frameRef.current;
    const dry = dryCanvasRef.current;
    const wet = wetCanvasRef.current;
    if (!frame || !dry || !wet) return;

    if (!scratchCanvasRef.current) {
      scratchCanvasRef.current = document.createElement("canvas");
    }
    const scratch = scratchCanvasRef.current;

    const sync = () => {
      const rect = frame.getBoundingClientRect();
      const width = rect.width;
      const height = rect.height;
      if (width <= 0 || height <= 0) return;

      const dpr = window.devicePixelRatio || 1;
      const pixelWidth = Math.max(1, Math.round(width * dpr));
      const pixelHeight = Math.max(1, Math.round(height * dpr));
      sizeRef.current = { width, height };

      for (const canvas of [dry, wet, scratch]) {
        if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
          canvas.width = pixelWidth;
          canvas.height = pixelHeight;
        }
        const ctx = canvas.getContext("2d");
        if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }

      dryCtxRef.current = dry.getContext("2d");
      wetCtxRef.current = wet.getContext("2d");
      scratchCtxRef.current = scratch.getContext("2d");

      redrawDry();
      if (drawingRef.current && currentStrokeRef.current) {
        scheduleWetDraw();
      } else if (wetCtxRef.current) {
        clearCanvas(wetCtxRef.current);
      }
    };

    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(frame);
    return () => {
      observer.disconnect();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (activePointerIdRef.current !== null) {
        // Canvas is being removed mid-stroke; abort that stroke cleanly.
        drawingRef.current = false;
        activePointerIdRef.current = null;
        currentStrokeRef.current = null;
      }
      dryCtxRef.current = null;
      wetCtxRef.current = null;
      scratchCtxRef.current = null;
      scratchCanvasRef.current = null;
      sizeRef.current = { width: 0, height: 0 };
    };
  }, [mountCanvas, redrawDry, scheduleWetDraw, drawingRef]);

  // Clear/Undo changes the stroke list; redraw this page if its canvas is mounted.
  useLayoutEffect(() => {
    if (!dryCtxRef.current) return;
    redrawDry();
    if (!(drawingRef.current && currentStrokeRef.current) && wetCtxRef.current) {
      clearCanvas(wetCtxRef.current);
    }
  }, [inkVersion, redrawDry, drawingRef]);

  function handlePointerDown(e: ReactPointerEvent<HTMLCanvasElement>) {
    if (!inkEnabled) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (drawingRef.current) return;

    const canvas = wetCanvasRef.current;
    const frame = frameRef.current;
    if (!canvas || !frame) return;
    const rect = frame.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    e.preventDefault();
    rectRef.current = rect;
    activePointerIdRef.current = e.pointerId;
    currentStrokeRef.current = {
      tool,
      points: [pointFromEvent(e, rect)],
    };
    drawingRef.current = true;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // Pointer capture is best-effort; drawing still works inside the canvas.
    }
    scheduleWetDraw();
  }

  function handlePointerMove(e: ReactPointerEvent<HTMLCanvasElement>) {
    if (!drawingRef.current || activePointerIdRef.current !== e.pointerId) return;
    if (!inkEnabled) return;
    const rect = rectRef.current;
    const stroke = currentStrokeRef.current;
    if (!rect || !stroke) return;

    appendCoalescedPoints(stroke.points, e.nativeEvent, rect);
    scheduleWetDraw();
  }

  function finishStroke(
    pointerId: number,
    native: PointerEvent | null,
    addFinalPoints: boolean,
  ) {
    if (!drawingRef.current || activePointerIdRef.current !== pointerId) return;

    const rect = rectRef.current;
    const stroke = currentStrokeRef.current;
    if (addFinalPoints && native && rect && stroke) {
      appendCoalescedPoints(stroke.points, native, rect);
    }

    drawingRef.current = false;
    activePointerIdRef.current = null;
    rectRef.current = null;

    const canvas = wetCanvasRef.current;
    if (canvas && canvas.hasPointerCapture(pointerId)) {
      canvas.releasePointerCapture(pointerId);
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    currentStrokeRef.current = null;
    if (stroke && stroke.points.length > 0) {
      onStrokeCommitted(pageIndex, stroke);
    }

    if (wetCtxRef.current) clearCanvas(wetCtxRef.current);
    redrawDry();
  }

  return (
    <div
      ref={frameRef}
      className="page-frame"
      data-page-index={pageIndex}
      style={{
        width: `${Math.max(1, widthCss)}px`,
        aspectRatio: `${info.width} / ${info.height}`,
      }}
    >
      {mountCanvas && rendered ? (
        <img
          className="page-image"
          src={rendered.data_url}
          alt={`Page ${pageIndex + 1}`}
          draggable={false}
        />
      ) : (
        <div className="page-placeholder" aria-label={`Page ${pageIndex + 1} placeholder`} />
      )}
      {mountCanvas && (
        <canvas ref={dryCanvasRef} className="ink-layer" aria-hidden="true" />
      )}
      {mountCanvas && (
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
          onPointerUp={(e) => finishStroke(e.pointerId, e.nativeEvent, true)}
          onPointerCancel={(e) => finishStroke(e.pointerId, e.nativeEvent, false)}
          onLostPointerCapture={(e) => finishStroke(e.pointerId, null, false)}
        />
      )}
    </div>
  );
}

export const PageView = memo(PageViewComponent);
