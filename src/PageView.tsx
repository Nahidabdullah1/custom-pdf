import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  INK_COLOR,
  buildPenPath,
  drawShapeStroke,
  eraserRadiusNorm,
  mappingFor,
  pointFromEvent,
  recognizeStroke,
  shapeEndpoints,
  strokeBounds,
  type InkChangeBus,
  type AnnotationTool,
  type EraserOptions,
  type HighlightOptions,
  type PageMapping,
  type PagePoint,
  type PenOptions,
  type ShapeKind,
  type ShapeOptions,
  type Stroke,
  type Tool,
  clearCanvas,
  compositeHighlight,
} from "./ink";
import { createTextAnalysis, type PageText } from "./textLayout";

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

/** A clickable link box: internal page target or external URL. */
export type PageLinkBox = {
  rect: [number, number, number, number];
  page: number | null;
  url: string | null;
};

// Ink canvases are resized to the page in device pixels, which gets very large
// at high zoom (a 600% page is ~39M pixels per layer). Strokes are stored as
// vectors, so the backing store can be capped: the default limit keeps 100%
// and 300% untouched and only shrinks the raster scale at extreme zoom.
const INK_MAX_CANVAS_PIXELS = 24_000_000;

/** A sharp, partially rendered rectangle of the page (high-zoom region). */
export type PageRegion = {
  key: string;
  /** [x, y, width, height] in unrotated page space, 0..1. */
  rect: [number, number, number, number];
  url: string;
};

type RefLike<T> = { current: T };

type SelectionDrag = { mode: "char" | "word" | "sentence" };

type StrokeRun = { tool: Tool; strokes: Stroke[] };

/** A text-snapped highlight: pastel boxes over the selected text. */
export type TextMark = {
  id: number;
  page: number;
  /** Normalized [x, y, width, height] boxes on that page. */
  rects: [number, number, number, number][];
  color: string;
};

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
  /** Text of this page (null while loading or when the page has no text). */
  text?: PageText | null;
  /** Links of this page. */
  links?: PageLinkBox[];
  /** Character indexes selected on this page (visual reading order), if any. */
  selection?: readonly number[] | null;
  /** True when any page has a selection (for Shift+click extension). */
  hasSelection?: boolean;
  onSelectionStart?: (
    pageIndex: number,
    index: number,
    mode: "char" | "word" | "sentence",
  ) => void;
  onSelectionDrag?: (clientX: number, clientY: number) => void;
  onSelectionDragEnd?: () => void;
  onSelectionExtend?: (pageIndex: number, index: number) => void;
  onSelectionClear?: () => void;
  onOpenLink?: (link: PageLinkBox) => void;
  /** Plain text of the current selection, used for drag-and-drop out of the app. */
  selectionText?: string;
  tool: AnnotationTool;
  /** Pen type, colour and size used by new strokes. */
  penOptions: PenOptions;
  /** Highlighter colour and size used by new strokes. */
  highlightOptions: HighlightOptions;
  /** Eraser mode, size and filters. */
  eraserOptions: EraserOptions;
  /** Shape kind and snap used by the shape tool. */
  shapeOptions: ShapeOptions;
  /** Erase repaint signal: pages redraw themselves without a React render. */
  inkBusRef: RefLike<InkChangeBus>;
  /** A new eraser gesture begins: the viewer records one undo step for it. */
  onEraseStart: (pageIndex: number) => void;
  /** The eraser swept over these page points (first point is the previous one). */
  onEraseSegment: (
    pageIndex: number,
    points: PagePoint[],
    radiusNorm: number,
  ) => void;
  /** Text-snapped highlights for this page, drawn under the text. */
  textMarks?: TextMark[];
  onTextMarkClick?: (mark: TextMark, clientX: number, clientY: number) => void;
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
  text,
  links,
  selection,
  hasSelection,
  onSelectionStart,
  onSelectionDrag,
  onSelectionDragEnd,
  onSelectionExtend,
  onSelectionClear,
  onOpenLink,
  selectionText,
  tool,
  penOptions,
  highlightOptions,
  eraserOptions,
  shapeOptions,
  inkBusRef,
  onEraseStart,
  onEraseSegment,
  textMarks,
  onTextMarkClick,
  inkEnabled,
  inkVersion,
  strokesByPageRef,
  drawingRef,
  onStrokeCommitted,
}: PageViewProps) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  // Finished ink is split into runs of consecutive strokes with the same tool.
  // The runs are stacked in drawing order, so a later highlighter multiplies
  // over an earlier pen stroke and a later pen stays solid on top, while every
  // highlighter still multiplies with the page (black text stays black) and
  // every pen stroke is still opaque over the text.
  const runCanvasesRef = useRef<Map<number, HTMLCanvasElement>>(new Map());
  const runsRef = useRef<StrokeRun[]>([]);
  const ratioRef = useRef(1);
  const wetCanvasRef = useRef<HTMLCanvasElement | null>(null);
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

  // Eraser gesture: the swept page points. The visible ring lives at the
  // viewer root (EraserCursor), so no page layer can clip it.
  const erasingRef = useRef(false);
  const eraserPointsRef = useRef<PagePoint[]>([]);

  // Hold-to-convert: after about 600 ms of stillness a rough freehand stroke
  // becomes a clean shape; moving again restores the freehand stroke.
  const holdTimerRef = useRef<number | null>(null);
  const lastHoldRef = useRef<PagePoint | null>(null);
  const convertedRef = useRef<{
    kind: ShapeKind;
    from: PagePoint;
    to: PagePoint;
    anchor: PagePoint;
  } | null>(null);

  const pageHeightCss = (widthCss * info.height) / Math.max(1, info.width);
  const quarterTurn = rotation % 180 !== 0;
  // A quarter turn swaps the box the page occupies in the scroll layout while
  // the page surface itself keeps its own size and is rotated with CSS.
  const frameWidth = quarterTurn ? pageHeightCss : widthCss;
  const frameHeight = quarterTurn ? widthCss : pageHeightCss;

  // Strokes drawn with the same tool form one run; a tool change starts a new
  // run so the layers follow the real drawing order.
  const recomputeRuns = useCallback((): StrokeRun[] => {
    const strokes = strokesByPageRef.current.get(pageIndex) ?? [];
    const list: StrokeRun[] = [];
    for (const stroke of strokes) {
      const last = list[list.length - 1];
      if (last && last.tool === stroke.tool) last.strokes.push(stroke);
      else list.push({ tool: stroke.tool, strokes: [stroke] });
    }
    return list;
  }, [pageIndex, strokesByPageRef]);

  const runs = useMemo(() => recomputeRuns(), [inkVersion, recomputeRuns]);
  runsRef.current = runs;

  // Redraw every finished-stroke layer, stacked in drawing order.
  const redrawDry = useCallback((clipNorm?: [number, number, number, number]) => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const width = surface.clientWidth;
    const height = surface.clientHeight;
    if (width <= 0 || height <= 0) return;

    const dpr = window.devicePixelRatio || 1;
    const capScale = Math.sqrt(INK_MAX_CANVAS_PIXELS / Math.max(1, width * height));
    const ratio = Math.max(0.25, Math.min(dpr, capScale));
    const pixelWidth = Math.max(1, Math.round(width * ratio));
    const pixelHeight = Math.max(1, Math.round(height * ratio));
    sizeRef.current = { width, height };
    ratioRef.current = ratio;

    if (!scratchCanvasRef.current) {
      scratchCanvasRef.current = document.createElement("canvas");
    }
    const scratch = scratchCanvasRef.current;
    if (scratch.width !== pixelWidth || scratch.height !== pixelHeight) {
      scratch.width = pixelWidth;
      scratch.height = pixelHeight;
    }
    const scratchCtx = scratch.getContext("2d");
    if (scratchCtx) scratchCtx.setTransform(ratio, 0, 0, ratio, 0, 0);
    scratchCtxRef.current = scratchCtx;

    const list = runsRef.current;
    for (const [index, canvas] of runCanvasesRef.current) {
      if (index < list.length) continue;
      const ctx = canvas.getContext("2d");
      if (ctx) clearCanvas(ctx);
    }
    for (let i = 0; i < list.length; i++) {
      const canvas = runCanvasesRef.current.get(i);
      if (!canvas) continue;
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) continue;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      // A clipped redraw touches only the erased region, which keeps an eraser
      // drag cheap even at high zoom with many strokes on the page.
      const clip = clipNorm
        ? ([
            clipNorm[0] * width,
            clipNorm[1] * width,
            clipNorm[2] * width,
            clipNorm[3] * width,
          ] as const)
        : null;
      if (clip) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(clip[0], clip[1], clip[2], clip[3]);
        ctx.clip();
      }
      clearCanvas(ctx);
      for (const stroke of list[i].strokes) {
        if (clip) {
          const box = strokeBounds(stroke);
          if (
            !box ||
            box[0] * width > clip[0] + clip[2] ||
            box[2] * width < clip[0] ||
            box[1] * width > clip[1] + clip[3] ||
            box[3] * width < clip[1]
          ) {
            continue;
          }
        }
        if (stroke.tool === "shape") {
          drawShapeStroke(ctx, stroke, width);
        } else if (stroke.tool === "pen") {
          const path = buildPenPath(stroke.points, width, stroke.penType, stroke.size);
          if (path) {
            ctx.fillStyle = stroke.color ?? INK_COLOR;
            ctx.fill(path);
          }
        } else if (scratchCtx) {
          compositeHighlight(
            ctx,
            scratch,
            scratchCtx,
            stroke.points,
            width,
            stroke.color,
            stroke.size,
            stroke.edge,
          );
        }
      }
      if (clip) ctx.restore();
    }
  }, []);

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

    const converted = convertedRef.current;
    if (converted) {
      // The freehand stroke is still kept; only the preview shows the shape.
      drawShapeStroke(
        ctx,
        {
          ...stroke,
          tool: "shape",
          shape: converted.kind,
          points: [converted.from, converted.to],
        },
        width,
      );
      return;
    }
    if (stroke.tool === "shape") {
      drawShapeStroke(ctx, stroke, width);
    } else if (stroke.tool === "pen") {
      const path = buildPenPath(stroke.points, width, stroke.penType, stroke.size);
      if (!path) return;
      ctx.fillStyle = stroke.color ?? INK_COLOR;
      ctx.fill(path);
    } else {
      const scratch = scratchCanvasRef.current;
      const scratchCtx = scratchCtxRef.current;
      if (!scratch || !scratchCtx) return;
      compositeHighlight(
        ctx,
        scratch,
        scratchCtx,
        stroke.points,
        width,
        stroke.color,
        stroke.size,
        stroke.edge,
      );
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
    const wet = wetCanvasRef.current;
    if (!surface || !wet) return;

    const sync = () => {
      redrawDry();
      const { width, height } = sizeRef.current;
      const ratio = ratioRef.current;
      if (width <= 0 || height <= 0) return;
      const pixelWidth = Math.max(1, Math.round(width * ratio));
      const pixelHeight = Math.max(1, Math.round(height * ratio));
      if (wet.width !== pixelWidth || wet.height !== pixelHeight) {
        wet.width = pixelWidth;
        wet.height = pixelHeight;
      }
      wetCtxRef.current = wet.getContext("2d");
      if (wetCtxRef.current) wetCtxRef.current.setTransform(ratio, 0, 0, ratio, 0, 0);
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
      wetCtxRef.current = null;
      scratchCtxRef.current = null;
      scratchCanvasRef.current = null;
      runCanvasesRef.current.clear();
      sizeRef.current = { width: 0, height: 0 };
    };
  }, [mountCanvas, redrawDry, scheduleWetDraw, drawingRef]);

  // Clear/Undo changes the stroke list; redraw this page if its canvas is mounted.
  useLayoutEffect(() => {
    if (!sizeRef.current.width) return;
    redrawDry();
    if (!(drawingRef.current && currentStrokeRef.current) && wetCtxRef.current) {
      clearCanvas(wetCtxRef.current);
    }
  }, [inkVersion, redrawDry, drawingRef]);

  // Erase repaints: the bus fires outside React, so a drag costs one clipped
  // canvas repaint per frame and no component render at all.
  useEffect(() => {
    return inkBusRef.current.subscribe(pageIndex, (rect) => {
      if (sizeRef.current.width <= 0) return;
      runsRef.current = recomputeRuns();
      redrawDry(rect ?? undefined);
    });
  }, [inkBusRef, pageIndex, redrawDry, recomputeRuns]);

  // ---- Text selection and links -------------------------------------------
  // Selection works on PDFium text boxes, so it stays exact at any zoom,
  // rotation and page view: the boxes are normalized page coordinates, exactly
  // like the find highlights. Only active while annotation is off.
  const chars = text?.chars ?? [];
  const dragRef = useRef<SelectionDrag | null>(null);
  /** A single press that has not moved yet: it selects nothing until it drags. */
  const pendingRef = useRef<{ x: number; y: number; index: number } | null>(null);
  /** Where the current text-layer/selection press started, to tell a click from a drag. */
  const downPointRef = useRef<{ x: number; y: number } | null>(null);
  /** True while the selection is being dragged out, so the trailing click is ignored. */
  const dragOutRef = useRef(false);
  const shiftClickRef = useRef(false);
  const suppressHighlightClickRef = useRef(false);
  const updateSelectionAtClientRef = useRef<(clientX: number, clientY: number) => void>(
    () => {},
  );
  const [linkTip, setLinkTip] = useState<{ x: number; y: number } | null>(null);
  /** Read-only blank-area press: the page is panned like a hand tool. */
  const panRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    scroll: HTMLElement;
    target: HTMLElement;
  } | null>(null);
  const hoverRef = useRef<{
    el: HTMLElement;
    link: PageLinkBox;
    baseCursor: "text" | "default";
  } | null>(null);

  /** Distance the pointer must travel before a press becomes a drag. */
  const MOVE_SLOP = 4;

  // The text layer sits above the link boxes (so dragging over a TOC line
  // selects text), which means link clicks are resolved here: a press that
  // does not move is a link click, anything longer is a text selection.
  // Only real destinations count as links; PDFs also contain annotation boxes
  // with no usable target, and those should behave like plain page text.
  const activeLinks = useMemo(
    () => (links ?? []).filter((link) => !!link.url || typeof link.page === "number"),
    [links],
  );
  const linkAt = useCallback(
    (nx: number, ny: number): PageLinkBox | null => {
      for (const link of activeLinks) {
        const [x, y, w, h] = link.rect;
        if (nx >= x && nx <= x + w && ny >= y && ny <= y + h) return link;
      }
      return null;
    },
    [activeLinks],
  );

  const pagePointFrom = useCallback(
    (ev: { clientX: number; clientY: number }): [number, number] | null => {
      const surface = surfaceRef.current;
      if (!surface) return null;
      const mapping = mappingFor(surface, rotation);
      if (!mapping) return null;
      const dx = ev.clientX - mapping.centerX;
      const dy = ev.clientY - mapping.centerY;
      const localX = dx * mapping.cos + dy * mapping.sin + mapping.width / 2;
      const localY = -dx * mapping.sin + dy * mapping.cos + mapping.height / 2;
      return [localX / mapping.width, localY / mapping.height];
    },
    [rotation],
  );

  const textAnalysis = useMemo(
    () => createTextAnalysis(chars, info),
    [chars, info],
  );
  const { charIndexAt } = textAnalysis;

  // Our own multi-click counter. WebView2 does not reliably report detail >= 2
  // on pointerdown for a real mouse, so the count comes from timing and
  // position: the next press must land within 350 ms and within 4 px of the
  // previous one. Any press that moves (a drag) resets the chain, and so does
  // the click that completes a triple click.
  const clickRef = useRef({ at: Number.NEGATIVE_INFINITY, x: 0, y: 0, count: 0 });
  const clickCountRef = useRef(1);

  function resetClickSequence(): void {
    clickRef.current = { at: Number.NEGATIVE_INFINITY, x: 0, y: 0, count: 0 };
    clickCountRef.current = 1;
  }

  function trackClick(e: ReactPointerEvent<HTMLDivElement>): void {
    if (inkEnabled) {
      resetClickSequence();
      return;
    }
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const now = performance.now();
    const last = clickRef.current;
    const samePlace = Math.hypot(e.clientX - last.x, e.clientY - last.y) <= 4;
    const soon = now - last.at <= 350;
    const count = soon && samePlace ? Math.min(last.count + 1, 3) : 1;
    clickRef.current = { at: now, x: e.clientX, y: e.clientY, count };
    clickCountRef.current = count;
  }

  function capturePointer(target: HTMLElement, pointerId: number): void {
    try {
      target.setPointerCapture(pointerId);
    } catch {
      // Selection still works while the pointer stays on this page.
    }
  }

  function startBlockSelection(mode: "word" | "sentence", index: number): void {
    onSelectionStart?.(pageIndex, index, mode);
    dragRef.current = { mode };
  }

  updateSelectionAtClientRef.current = (clientX: number, clientY: number) => {
    if (!dragRef.current) return;
    onSelectionDrag?.(clientX, clientY);
  };

  function updateLinkHover(
    e: { clientX: number; clientY: number; ctrlKey: boolean; metaKey: boolean },
    link: PageLinkBox | null,
    el: HTMLElement,
    baseCursor: "text" | "default",
  ): void {
    const withCtrl = e.ctrlKey || e.metaKey;
    const cursor = link ? (withCtrl ? "pointer" : "text") : baseCursor;
    if (el.style.cursor !== cursor) el.style.cursor = cursor;
    if (!link) {
      if (hoverRef.current) {
        hoverRef.current = null;
        setLinkTip(null);
      }
      return;
    }
    const previous = hoverRef.current;
    if (previous && previous.el === el && previous.link === link) return;
    hoverRef.current = { el, link, baseCursor };
    const frame = frameRef.current;
    if (!frame) return;
    const rect = frame.getBoundingClientRect();
    const maxX = Math.max(4, rect.width - 210);
    setLinkTip({
      x: Math.min(Math.max(4, e.clientX - rect.left + 14), maxX),
      y: e.clientY - rect.top + 18,
    });
  }

  function clearLinkHover(el: HTMLElement, baseCursor: "text" | "default"): void {
    el.style.cursor = baseCursor;
    if (hoverRef.current) {
      hoverRef.current = null;
      setLinkTip(null);
    }
  }

  // ---- Hand tool (Read-only blank area) ------------------------------------
  // A press on empty page space grabs the page and pans the viewer; a press on
  // text keeps the normal selection drag. The two never run at the same time.
  function startPan(e: ReactPointerEvent<HTMLElement>): boolean {
    if (e.pointerType === "mouse" && e.button !== 0) return false;
    const scroll = surfaceRef.current?.closest(".viewer") as HTMLElement | null;
    if (!scroll) return false;
    const target = e.currentTarget;
    panRef.current = {
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      scroll,
      target,
    };
    target.style.cursor = "grabbing";
    capturePointer(target, e.pointerId);
    return true;
  }

  function movePan(e: ReactPointerEvent<HTMLElement>): boolean {
    const pan = panRef.current;
    if (!pan || pan.pointerId !== e.pointerId) return false;
    pan.scroll.scrollTop -= e.clientY - pan.y;
    pan.scroll.scrollLeft -= e.clientX - pan.x;
    pan.x = e.clientX;
    pan.y = e.clientY;
    return true;
  }

  function endPan(e: ReactPointerEvent<HTMLElement>): boolean {
    const pan = panRef.current;
    if (!pan || pan.pointerId !== e.pointerId) return false;
    panRef.current = null;
    pan.target.style.cursor = "";
    try {
      if (pan.target.hasPointerCapture(e.pointerId)) {
        pan.target.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore a capture that was already released.
    }
    return true;
  }

  function handleTextPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (inkEnabled || chars.length === 0) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    downPointRef.current = { x: e.clientX, y: e.clientY };
    const point = pagePointFrom(e);
    const index = point ? charIndexAt(point[0], point[1]) : -1;
    const count = clickCountRef.current;

    // Ctrl+click is reserved for links (resolved on pointer up).
    if (e.ctrlKey || e.metaKey) {
      dragRef.current = null;
      pendingRef.current = null;
      return;
    }

    // Shift+click extends an existing selection from its anchor.
    if (e.shiftKey && hasSelection && index >= 0) {
      onSelectionExtend?.(pageIndex, index);
      dragRef.current = null;
      pendingRef.current = null;
      shiftClickRef.current = true;
      capturePointer(e.currentTarget, e.pointerId);
      return;
    }

    if (count >= 2) {
      if (index < 0) return;
      startBlockSelection(count >= 3 ? "sentence" : "word", index);
      capturePointer(e.currentTarget, e.pointerId);
      return;
    }

    // Single press: select nothing until the pointer actually moves, so a
    // plain click never leaves a stray character selected.
    dragRef.current = null;
    if (index >= 0) {
      pendingRef.current = { x: e.clientX, y: e.clientY, index };
      capturePointer(e.currentTarget, e.pointerId);
    } else {
      pendingRef.current = null;
      onSelectionClear?.();
      // Empty page space: grab the page and pan it instead of selecting.
      startPan(e);
    }
  }

  function handleTextPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    if (movePan(e)) return;
    const down = downPointRef.current;
    if (down) {
      if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > MOVE_SLOP) {
        // Moving the press turns it into a drag, which ends the click chain.
        resetClickSequence();
        const pending = pendingRef.current;
        if (pending) {
          pendingRef.current = null;
          dragRef.current = { mode: "char" };
          onSelectionStart?.(pageIndex, pending.index, "char");
        }
      }
    }
    const drag = dragRef.current;
    if (down && drag) {
      updateSelectionAtClientRef.current(e.clientX, e.clientY);
      return;
    }
    if (down) return;
    // Hover: the text layer sits above the link boxes, so it resolves the link
    // under the pointer itself for the cursor and tooltip.
    const point = pagePointFrom(e);
    if (!point) return;
    // The I-beam only appears over real text; the rest of the page is blank
    // space where the arrow (and the hand tool) applies.
    const index = charIndexAt(point[0], point[1]);
    updateLinkHover(e, linkAt(point[0], point[1]), e.currentTarget, index >= 0 ? "text" : "default");
  }

  function handleTextPointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    if (endPan(e)) {
      downPointRef.current = null;
      resetClickSequence();
      return;
    }
    const down = downPointRef.current;
    downPointRef.current = null;
    const drag = dragRef.current;
    dragRef.current = null;
    pendingRef.current = null;
    if (drag) onSelectionDragEnd?.();
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore a capture that was already released.
    }
    if (suppressHighlightClickRef.current) {
      // The click event fires right after pointerup; clear the guard after it.
      window.setTimeout(() => {
        suppressHighlightClickRef.current = false;
      }, 0);
    }
    if (shiftClickRef.current) {
      shiftClickRef.current = false;
      resetClickSequence();
      return;
    }
    const moved = down ? Math.hypot(e.clientX - down.x, e.clientY - down.y) : 0;
    if (moved > MOVE_SLOP) {
      resetClickSequence();
      return;
    }
    const point = pagePointFrom(e);
    const mark =
      point && textMarks
        ? textMarks.find(
            (item) =>
              item.page === pageIndex &&
              item.rects.some(
                ([rx, ry, rw, rh]) =>
                  point[0] >= rx &&
                  point[0] <= rx + rw &&
                  point[1] >= ry &&
                  point[1] <= ry + rh,
              ),
          ) ?? null
        : null;
    if (mark) {
      resetClickSequence();
      suppressHighlightClickRef.current = true;
      onTextMarkClick?.(mark, e.clientX, e.clientY);
      return;
    }
    const link = point ? linkAt(point[0], point[1]) : null;
    // Links only open with Ctrl held; a plain click never follows a link.
    if ((e.ctrlKey || e.metaKey) && link) {
      resetClickSequence();
      onSelectionClear?.();
      onOpenLink?.(link);
      return;
    }
    // The click that completes a triple click ends the chain.
    if (clickCountRef.current >= 3) {
      resetClickSequence();
      return;
    }
    if (drag !== null) {
      // A word or sentence press with fewer than three clicks keeps its
      // selection so the next click can still complete a triple click.
      return;
    }
    // A plain single click selects nothing and clears an old selection.
    if (clickCountRef.current === 1) {
      onSelectionClear?.();
    }
  }

  function handleTextPointerCancel(e: ReactPointerEvent<HTMLDivElement>) {
    endPan(e);
    downPointRef.current = null;
    const drag = dragRef.current;
    dragRef.current = null;
    pendingRef.current = null;
    if (drag) onSelectionDragEnd?.();
    shiftClickRef.current = false;
    suppressHighlightClickRef.current = false;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore a capture that was already released.
    }
    resetClickSequence();
  }

  // Ctrl key pressed or released while the pointer rests on a link: switch
  // between the I-beam and the hand without waiting for the next mouse move.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Control" && event.key !== "Meta") return;
      const hover = hoverRef.current;
      if (!hover) return;
      hover.el.style.cursor =
        event.type === "keydown" ? "pointer" : hover.baseCursor;
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKey, true);
    };
  }, []);

  useEffect(() => {
    if (!inkEnabled) return;
    hoverRef.current = null;
    setLinkTip(null);
  }, [inkEnabled]);

  // Merge selected characters into one box per visual line run so highlighting
  // is cheap even for a whole page. Lines come from visual order, so headings
  // and captions extracted out of sequence are highlighted where they appear.
  const selectionRects: [number, number, number, number][] = [];
  if (selection && selection.length > 0 && chars.length > 0) {
    const chosen = new Set(selection);
    for (const line of textAnalysis.lines) {
      let current: [number, number, number, number] | null = null;
      for (const index of line.indices) {
        if (!chosen.has(index)) continue;
        const [x, y, w, h] = chars[index].rect;
        const gap = current ? x - (current[0] + current[2]) : 0;
        if (current && gap <= h * 0.6) {
          const right = Math.max(current[0] + current[2], x + w);
          const top = Math.min(current[1], y);
          const bottom = Math.max(current[1] + current[3], y + h);
          current = [current[0], top, right - current[0], bottom - top];
        } else {
          if (current) selectionRects.push(current);
          current = [x, y, w, h];
        }
      }
      if (current) selectionRects.push(current);
    }
  }

  function armHoldTimer(): void {
    const stroke = currentStrokeRef.current;
    if (!stroke) return;
    if (stroke.tool !== "pen" && stroke.tool !== "highlighter") return;
    if (stroke.tool === "highlighter" && highlightOptions.straight) return;
    const last = stroke.points[stroke.points.length - 1];
    const hold = lastHoldRef.current;
    if (hold && Math.hypot(last[0] - hold[0], last[1] - hold[1]) <= 0.004) return;
    lastHoldRef.current = last;
    if (holdTimerRef.current !== null) window.clearTimeout(holdTimerRef.current);
    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null;
      convertHeldStroke();
    }, 600);
  }

  // Hold-to-convert: the stroke itself is untouched, only the preview and the
  // committed annotation become a shape.
  function convertHeldStroke(): void {
    const stroke = currentStrokeRef.current;
    if (!stroke || convertedRef.current) return;
    if (stroke.tool !== "pen" && stroke.tool !== "highlighter") return;
    const recognized = recognizeStroke(stroke.points);
    if (!recognized) return;
    const anchor = stroke.points[stroke.points.length - 1];
    convertedRef.current = { ...recognized, anchor };
    scheduleWetDraw();
  }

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
    const point = pointFromEvent(e, mapping);
    drawingRef.current = true;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // Pointer capture is best-effort; drawing still works inside the canvas.
    }

    if (tool === "eraser") {
      erasingRef.current = true;
      eraserPointsRef.current = [point];
      // One undo step per eraser gesture, recorded before the first change.
      onEraseStart(pageIndex);
      onEraseSegment(pageIndex, [point], eraserRadiusNorm(eraserOptions.size));
      return;
    }
    if (tool === "read") return;

    convertedRef.current = null;
    lastHoldRef.current = null;
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }

    if (tool === "shape") {
      const kind = shapeOptions.kind;
      const ends = shapeEndpoints(
        kind,
        point,
        point,
        e.shiftKey,
        shapeOptions.snap,
        mapping.width,
      );
      currentStrokeRef.current = {
        tool: "shape",
        shape: kind,
        points: [ends.from, ends.to],
        color: penOptions.color,
        size: penOptions.size,
      };
      scheduleWetDraw();
      return;
    }

    currentStrokeRef.current = {
      tool,
      points: [point],
      ...(tool === "pen"
        ? { penType: penOptions.type, color: penOptions.color, size: penOptions.size }
        : {
            color: highlightOptions.color,
            size: highlightOptions.size,
            edge: highlightOptions.edge,
          }),
    };
    armHoldTimer();
    scheduleWetDraw();
  }

  function handlePointerMove(e: ReactPointerEvent<HTMLCanvasElement>) {
    if (!drawingRef.current || activePointerIdRef.current !== e.pointerId) return;
    if (!inkEnabled) return;
    const mapping = mappingRef.current;
    if (!mapping) return;

    if (erasingRef.current) {
      const points = eraserPointsRef.current;
      const before = points.length;
      appendCoalescedPoints(points, e.nativeEvent, mapping);
      const fresh = points.slice(before);
      if (fresh.length > 0) {
        // Include the previous sample so a fast move sweeps a continuous path.
        const start = points[before - 1] ?? fresh[0];
        onEraseSegment(
          pageIndex,
          [start, ...fresh],
          eraserRadiusNorm(eraserOptions.size),
        );
      }
      return;
    }

    const stroke = currentStrokeRef.current;
    if (!stroke) return;

    if (stroke.tool === "shape") {
      const live = pointFromEvent(e, mapping);
      const ends = shapeEndpoints(
        stroke.shape ?? shapeOptions.kind,
        stroke.points[0],
        live,
        e.shiftKey,
        shapeOptions.snap,
        mapping.width,
      );
      stroke.points = [ends.from, ends.to];
      scheduleWetDraw();
      return;
    }

    appendCoalescedPoints(stroke.points, e.nativeEvent, mapping);

    // A converted shape stays while the pointer rests; moving again brings the
    // freehand stroke back, exactly as it was drawn.
    if (convertedRef.current) {
      const anchor = convertedRef.current.anchor;
      const last = stroke.points[stroke.points.length - 1];
      if (Math.hypot(last[0] - anchor[0], last[1] - anchor[1]) > 0.006) {
        convertedRef.current = null;
        lastHoldRef.current = null;
        armHoldTimer();
      }
      scheduleWetDraw();
      return;
    }

    // Straight-line highlighter: the stroke is locked to the dominant axis of
    // its first direction, so it stays perfectly horizontal or vertical.
    if (stroke.tool === "highlighter" && highlightOptions.straight) {
      const start = stroke.points[0];
      const last = stroke.points[stroke.points.length - 1];
      const horizontal =
        Math.abs(last[0] - start[0]) >= Math.abs(last[1] - start[1]);
      stroke.points = horizontal
        ? [start, [last[0], start[1]]]
        : [start, [start[0], last[1]]];
      scheduleWetDraw();
      return;
    }

    armHoldTimer();
    scheduleWetDraw();
  }

  function finishStroke(
    pointerId: number,
    native: PointerEvent | null,
    addFinalPoints: boolean,
  ) {
    if (!drawingRef.current || activePointerIdRef.current !== pointerId) return;

    const mapping = mappingRef.current;
    const erasing = erasingRef.current;
    const stroke = currentStrokeRef.current;
    if (!erasing && addFinalPoints && native && mapping && stroke) {
      appendCoalescedPoints(stroke.points, native, mapping);
      // The release sample must follow the same lock, or a straight highlighter
      // would grow a diagonal tail at the very end.
      if (stroke.tool === "highlighter" && highlightOptions.straight && stroke.points.length > 1) {
        const start = stroke.points[0];
        const last = stroke.points[stroke.points.length - 1];
        const horizontal =
          Math.abs(last[0] - start[0]) >= Math.abs(last[1] - start[1]);
        stroke.points = horizontal
          ? [start, [last[0], start[1]]]
          : [start, [start[0], last[1]]];
      }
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

    if (erasing) {
      erasingRef.current = false;
      eraserPointsRef.current = [];
      return;
    }

    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    lastHoldRef.current = null;
    const converted = convertedRef.current;
    convertedRef.current = null;

    currentStrokeRef.current = null;
    if (stroke && stroke.points.length > 0) {
      if (converted && (stroke.tool === "pen" || stroke.tool === "highlighter")) {
        // The held stroke commits as the recognised vector shape.
        onStrokeCommitted(pageIndex, {
          ...stroke,
          tool: "shape",
          shape: converted.kind,
          points: [converted.from, converted.to],
          edge: undefined,
        });
      } else {
        onStrokeCommitted(pageIndex, stroke);
      }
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
        // Click count is tracked here so a press on a selection highlight and a
        // press on the text layer take part in the same double/triple click.
        onPointerDownCapture={trackClick}
        // Pages without a text layer (scanned pages) get the same hand tool
        // directly on the surface; the text layer handles text pages.
        onPointerDown={(e) => {
          if (e.target !== e.currentTarget || inkEnabled) return;
          e.preventDefault();
          startPan(e);
        }}
        onPointerMove={(e) => {
          if (e.target === e.currentTarget) movePan(e);
        }}
        onPointerUp={(e) => {
          if (e.target === e.currentTarget) endPan(e);
        }}
        onPointerCancel={(e) => {
          if (e.target === e.currentTarget) endPan(e);
        }}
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
        {textMarks
          ?.filter((mark) => mark.page === pageIndex)
          .map((mark) =>
            mark.rects.map((rect, index) => (
              <div
                key={`${mark.id}-${index}`}
                className="text-mark"
                aria-hidden="true"
                style={{
                  left: `${rect[0] * 100}%`,
                  top: `${rect[1] * 100}%`,
                  width: `${rect[2] * 100}%`,
                  height: `${rect[3] * 100}%`,
                  backgroundColor: mark.color,
                }}
              />
            )),
          )}
        {mountCanvas &&
          runs.map((run, index) => (
            <canvas
              key={index}
              ref={(el) => {
                if (el) runCanvasesRef.current.set(index, el);
                else runCanvasesRef.current.delete(index);
              }}
              className={`ink-layer ink-layer--${
                run.tool === "highlighter"
                  ? "highlight"
                  : run.tool === "shape"
                    ? "shape"
                    : "pen"
              }`}
              aria-hidden="true"
              // Stack the runs in drawing order, above the page and its text.
              style={{ zIndex: 10 + index }}
            />
          ))}
        {mountCanvas && (
          <canvas
            ref={wetCanvasRef}
            className="ink-layer ink-layer--wet"
            aria-hidden="true"
            style={{
              pointerEvents: inkEnabled ? "auto" : "none",
              cursor: inkEnabled ? (tool === "eraser" ? "none" : "crosshair") : "default",
              // The wet stroke is always the newest one: a pen stays solid on
              // top, a highlighter previews the multiply it will get on commit.
              mixBlendMode: tool === "highlighter" ? "multiply" : "normal",
              zIndex: 10 + runs.length + 1,
            }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={(e) => finishStroke(e.pointerId, e.nativeEvent, true)}
            onPointerCancel={(e) => finishStroke(e.pointerId, e.nativeEvent, false)}
            onLostPointerCapture={(e) => finishStroke(e.pointerId, null, false)}
          />
        )}
        {selectionRects.length > 0 && (
          <div className="text-selection-layer" aria-hidden="true">
            {selectionRects.map((rect, index) => (
              <div
                key={index}
                className="text-selection"
                // The selected text can be dragged out of the app like normal
                // text: the highlight boxes are draggable and carry the plain
                // text, while a click without movement clears the selection.
                draggable={!!selectionText}
                onPointerDown={(e) => {
                  if (e.pointerType === "mouse" && e.button !== 0) return;
                  // Shift+click on the highlight extends the selection too.
                  if (e.shiftKey && selection) {
                    e.preventDefault();
                    e.stopPropagation();
                    const point = pagePointFrom(e);
                    const index = point ? charIndexAt(point[0], point[1]) : -1;
                    if (index >= 0) {
                      onSelectionExtend?.(pageIndex, index);
                      suppressHighlightClickRef.current = true;
                      shiftClickRef.current = true;
                      capturePointer(e.currentTarget, e.pointerId);
                    }
                    return;
                  }
                  // A second/third press on a highlight is a word or sentence
                  // press (which can turn into a word/sentence drag), not the
                  // start of dragging the text out.
                  if (clickCountRef.current < 2) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const point = pagePointFrom(e);
                  const index = point ? charIndexAt(point[0], point[1]) : -1;
                  if (index < 0) return;
                  suppressHighlightClickRef.current = true;
                  downPointRef.current = { x: e.clientX, y: e.clientY };
                  startBlockSelection(
                    clickCountRef.current >= 3 ? "sentence" : "word",
                    index,
                  );
                  capturePointer(e.currentTarget, e.pointerId);
                }}
                onPointerMove={(e) => {
                  if (dragRef.current) handleTextPointerMove(e);
                }}
                onPointerUp={(e) => {
                  if (dragRef.current || downPointRef.current || shiftClickRef.current) {
                    handleTextPointerUp(e);
                  }
                }}
                onPointerCancel={(e) => {
                  if (dragRef.current || downPointRef.current || shiftClickRef.current) {
                    handleTextPointerCancel(e);
                  }
                }}
                onDragStart={(e) => {
                  if (!selectionText) return;
                  resetClickSequence();
                  e.dataTransfer.setData("text/plain", selectionText);
                  e.dataTransfer.effectAllowed = "copy";
                  dragOutRef.current = true;
                  const ghost = document.createElement("div");
                  ghost.textContent = selectionText.slice(0, 400);
                  ghost.style.cssText =
                    "position:fixed;top:-1000px;left:0;max-width:420px;padding:4px 6px;" +
                    "background:#fff;color:#111;font:13px/1.35 sans-serif;border-radius:3px;" +
                    "box-shadow:0 2px 8px rgba(0,0,0,.35);white-space:pre-wrap;";
                  document.body.appendChild(ghost);
                  e.dataTransfer.setDragImage(ghost, 8, 8);
                  window.setTimeout(() => ghost.remove(), 0);
                }}
                onDragEnd={() => {
                  window.setTimeout(() => {
                    dragOutRef.current = false;
                  }, 0);
                }}
                onClick={() => {
                  // A plain click clears the selection; the click that ends a
                  // word/sentence press handled above must not clear it.
                  if (suppressHighlightClickRef.current) {
                    suppressHighlightClickRef.current = false;
                    return;
                  }
                  if (dragOutRef.current) return;
                  onSelectionClear?.();
                }}
                style={{
                  left: `${rect[0] * 100}%`,
                  top: `${rect[1] * 100}%`,
                  width: `${rect[2] * 100}%`,
                  height: `${rect[3] * 100}%`,
                }}
              />
            ))}
          </div>
        )}
        {chars.length > 0 ? (
          // Text layer: only takes the pointer while annotation is off. It stays
          // mounted for every live text page (not only visible ones) so a
          // cross-page drag keeps its pointer capture when the start page
          // scrolls out of view.
          <div
            className="text-layer"
            aria-hidden="true"
            style={{
              pointerEvents: inkEnabled ? "none" : "auto",
            }}
            onPointerDown={handleTextPointerDown}
            onPointerMove={handleTextPointerMove}
            onPointerUp={handleTextPointerUp}
            onPointerCancel={handleTextPointerCancel}
            onPointerLeave={(e) => {
              if (!dragRef.current) clearLinkHover(e.currentTarget, "default");
            }}
          />
        ) : null}
        {activeLinks.length > 0 && (
          <div
            className="link-layer"
            // Invisible link boxes only take the pointer where there is no
            // text layer above them (scanned pages with links). With text the
            // layer below is a click/drag target instead, so the whole page
            // stays selectable.
            style={{
              pointerEvents: inkEnabled || chars.length > 0 ? "none" : "auto",
            }}
            onPointerMove={(e) => {
              const point = pagePointFrom(e);
              const link = point ? linkAt(point[0], point[1]) : null;
              updateLinkHover(e, link, e.currentTarget, "default");
            }}
            onPointerLeave={(e) => clearLinkHover(e.currentTarget, "default")}
          >
            {activeLinks.map((link, index) => (
              <div
                key={index}
                className="page-link"
                role="link"
                tabIndex={-1}
                aria-label={link.url ?? `Go to page ${(link.page ?? 0) + 1}`}
                style={{
                  left: `${link.rect[0] * 100}%`,
                  top: `${link.rect[1] * 100}%`,
                  width: `${link.rect[2] * 100}%`,
                  height: `${link.rect[3] * 100}%`,
                }}
                onClick={(e) => {
                  e.preventDefault();
                  if (e.ctrlKey || e.metaKey) onOpenLink?.(link);
                }}
              />
            ))}
          </div>
        )}
      </div>
      {linkTip && (
        <div
          className="link-tooltip"
          role="tooltip"
          style={{ left: `${linkTip.x}px`, top: `${linkTip.y}px` }}
        >
          Ctrl+click to enter the link
        </div>
      )}
    </div>
  );
}

export const PageView = memo(PageViewComponent);
