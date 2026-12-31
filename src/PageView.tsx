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
  mappingFor,
  pointFromEvent,
  type PageMapping,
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
  url: string;
};

export type FindHighlight = {
  /** Normalized [x, y, width, height] boxes in unrotated page space. */
  rects: [number, number, number, number][];
  current: boolean;
};

/** A sharp, partially rendered rectangle of the page (high-zoom region). */
export type PageRegion = {
  key: string;
  /** [x, y, width, height] in unrotated page space, 0..1. */
  rect: [number, number, number, number];
  url: string;
};

type RefLike<T> = { current: T };

type PageViewProps = {
  pageIndex: number;
  info: PageInfo;
  /** Page width in CSS pixels at the current zoom, before rotation. */
  widthCss: number;
  /** Document rotation in degrees: 0, 90, 180 or 270. */
  rotation: number;
  rendered: RenderedPage | null;
  mountCanvas: boolean;
  /** Sharp high-zoom regions drawn over the (stretched) page preview. */
  regions?: PageRegion[];
  highlights?: FindHighlight[];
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
  mapping: PageMapping,
): void {
  const coalesced =
    typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
  const events = coalesced.length > 0 ? coalesced : [native];
  for (const ev of events) {
    const point = pointFromEvent(ev, mapping);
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
  rotation,
  rendered,
  mountCanvas,
  regions,
  highlights,
  tool,
  inkEnabled,
  inkVersion,
  strokesByPageRef,
  drawingRef,
  onStrokeCommitted,
}: PageViewProps) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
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
  const mappingRef = useRef<PageMapping | null>(null);
  const rafRef = useRef<number | null>(null);

  const pageHeightCss = (widthCss * info.height) / Math.max(1, info.width);
  const quarterTurn = rotation % 180 !== 0;
  // A quarter turn swaps the box the page occupies in the scroll layout while
  // the page surface itself keeps its own size and is rotated with CSS.
  const frameWidth = quarterTurn ? pageHeightCss : widthCss;
  const frameHeight = quarterTurn ? widthCss : pageHeightCss;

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
  // offscreen buffer) to the page surface and redraw stored strokes on mount.
  useLayoutEffect(() => {
    if (!mountCanvas) return;
    const surface = surfaceRef.current;
    const dry = dryCanvasRef.current;
    const wet = wetCanvasRef.current;
    if (!surface || !dry || !wet) return;

    if (!scratchCanvasRef.current) {
      scratchCanvasRef.current = document.createElement("canvas");
    }
    const scratch = scratchCanvasRef.current;

    const sync = () => {
      // clientWidth/clientHeight ignore the CSS rotation, so the canvas keeps
      // the page's own (unrotated) pixel grid.
      const width = surface.clientWidth;
      const height = surface.clientHeight;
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
    observer.observe(surface);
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
    const surface = surfaceRef.current;
    if (!canvas || !surface) return;
    const mapping = mappingFor(surface, rotation);
    if (!mapping) return;

    e.preventDefault();
    mappingRef.current = mapping;
    activePointerIdRef.current = e.pointerId;
    currentStrokeRef.current = {
      tool,
      points: [pointFromEvent(e, mapping)],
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
    const mapping = mappingRef.current;
    const stroke = currentStrokeRef.current;
    if (!mapping || !stroke) return;

    appendCoalescedPoints(stroke.points, e.nativeEvent, mapping);
    scheduleWetDraw();
  }

  function finishStroke(
    pointerId: number,
    native: PointerEvent | null,
    addFinalPoints: boolean,
  ) {
    if (!drawingRef.current || activePointerIdRef.current !== pointerId) return;

    const mapping = mappingRef.current;
    const stroke = currentStrokeRef.current;
    if (addFinalPoints && native && mapping && stroke) {
      appendCoalescedPoints(stroke.points, native, mapping);
    }

    drawingRef.current = false;
    activePointerIdRef.current = null;
    mappingRef.current = null;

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
        width: `${Math.max(1, frameWidth)}px`,
        height: `${Math.max(1, frameHeight)}px`,
      }}
    >
      <div
        ref={surfaceRef}
        className="page-surface"
        style={{
          width: `${Math.max(1, widthCss)}px`,
          height: `${Math.max(1, pageHeightCss)}px`,
          // Centre the unrotated surface on the frame, then rotate around its
          // own centre. After a quarter turn its bounding box is exactly the
          // frame's swapped width/height, so it cannot spill into the gap or
          // overlap a neighbouring page.
          transform: `translate(-50%, -50%) rotate(${rotation}deg)`,
        }}
      >
        {mountCanvas && rendered ? (
          <img
            className="page-image"
            src={rendered.url}
            alt={`Page ${pageIndex + 1}`}
            draggable={false}
          />
        ) : (
          <div className="page-placeholder" aria-label={`Page ${pageIndex + 1} placeholder`} />
        )}
        {regions && regions.length > 0 && (
          <div className="page-regions" aria-hidden="true">
            {regions.map((region) => (
              <img
                key={region.key}
                className="page-region"
                src={region.url}
                alt=""
                draggable={false}
                style={{
                  left: `${region.rect[0] * 100}%`,
                  top: `${region.rect[1] * 100}%`,
                  width: `${region.rect[2] * 100}%`,
                  height: `${region.rect[3] * 100}%`,
                }}
              />
            ))}
          </div>
        )}
        {highlights && highlights.length > 0 && (
          <div className="find-highlights" aria-hidden="true">
            {highlights.map((highlight, matchIndex) =>
              highlight.rects.map((rect, rectIndex) => (
                <div
                  key={`${matchIndex}-${rectIndex}`}
                  className={`find-highlight${highlight.current ? " find-highlight--current" : ""}`}
                  style={{
                    left: `${rect[0] * 100}%`,
                    top: `${rect[1] * 100}%`,
                    width: `${rect[2] * 100}%`,
                    height: `${rect[3] * 100}%`,
                  }}
                />
              )),
            )}
          </div>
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
    </div>
  );
}

export const PageView = memo(PageViewComponent);
