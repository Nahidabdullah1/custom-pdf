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
  SELECT_COLORS,
  affineAround,
  buildPenPath,
  drawShapeStroke,
  eraserRadiusNorm,
  mappingFor,
  newStrokeId,
  pointFromEvent,
  recognizeStroke,
  rectInsidePolygon,
  shapeEndpoints,
  strokeBounds,
  strokeHalfWidthNorm,
  strokeInsidePolygon,
  strokeTouchesEraser,
  transformRect,
  transformStroke,
  unionBounds,
  wavyPoints,
  WAVE_LENGTH_RATIO,
  type Affine,
  type InkChangeBus,
  type AnnotationTool,
  type HighlightOptions,
  type PageMapping,
  type PagePoint,
  type PenOptions,
  type ShapeKind,
  type SelectOptions,
  type ShapeOptions,
  type Stroke,
  type Tool,
  clearCanvas,
  compositeHighlight,
} from "./ink";
import { createTextAnalysis, type PageText } from "./textLayout";
import { ColorPicker } from "./ColorPicker";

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
const INK_MAX_CANVAS_PIXELS = 16_000_000;

// Ink only has to be sharp where it can be seen, so each layer rasterises the
// visible part of its page at the full device ratio plus a margin. Scrolling
// inside the margin reuses the bitmap; past it the layer repositions and
// repaints in the same frame. At 100% the whole page is visible, so this is
// exactly the old full-page layer.
const INK_REGION_MARGIN = 260;
const INK_REGION_MIN_EDGE = 60;

/** Rendered part of a page, in CSS pixels of the unrotated page. */
type InkRegion = { x: number; y: number; w: number; h: number };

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

/** A text-snapped highlight or underline: boxes over the selected text. */
export type TextMark = {
  id: number;
  page: number;
  /** Normalized [x, y, width, height] boxes on that page. */
  rects: [number, number, number, number][];
  color: string;
  /** Missing means the pastel highlight the popup started with. */
  kind?: "highlight" | "underline" | "wavy";
};

/** Red rule colour shared by both underline marks. */
export const UNDERLINE_COLOR = "#e02b2b";

/** A wavy rule as a repeating SVG background, so it scales with the page. */
function wavyRule(color: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 4" preserveAspectRatio="none"><path d="M0 3.2 Q2 1.9 4 3.2 T8 3.2" fill="none" stroke="${color}" stroke-width="1.2" stroke-linecap="round"/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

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
  /** Shape kind and snap used by the shape tool. */
  shapeOptions: ShapeOptions;
  /** Select tool mode. */
  selectOptions: SelectOptions;
  /** Stroke ids selected on this page, if any. */
  selectionIds: string[] | null;
  /** Text-highlight ids selected on this page, if any. */
  selectionMarkIds: number[] | null;
  onInkSelect: (page: number, ids: string[], markIds: number[]) => void;
  onInkSelectionClear: () => void;
  /** One undo step is recorded when a transform starts. */
  onInkSelectionStart: () => void;
  /** A transform finished: these replace the selected items. */
  onInkSelectionCommit: (
    page: number,
    strokes: Stroke[],
    marks: TextMark[],
  ) => void;
  onInkSelectionDelete: (page: number, ids: string[], markIds: number[]) => void;
  onInkSelectionDuplicate: (page: number, ids: string[], markIds: number[]) => void;
  onInkSelectionRecolor: (
    page: number,
    ids: string[],
    markIds: number[],
    color: string,
  ) => void;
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

/** Is the page point inside a selection box (a little padding helps)? */
function pointInBox(
  point: PagePoint,
  box: [number, number, number, number],
): boolean {
  const pad = 0.006;
  return (
    point[0] >= box[0] - pad &&
    point[0] <= box[0] + box[2] + pad &&
    point[1] >= box[1] - pad &&
    point[1] <= box[1] + box[3] + pad
  );
}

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
  shapeOptions,
  selectOptions,
  selectionIds,
  selectionMarkIds,
  onInkSelect,
  onInkSelectionClear,
  onInkSelectionStart,
  onInkSelectionCommit,
  onInkSelectionDelete,
  onInkSelectionDuplicate,
  onInkSelectionRecolor,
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
  // Which inkVersion the run list in runsRef was built from (see the render body).
  const runsVersionRef = useRef(-1);
  const ratioRef = useRef(1);
  // Part of the page the ink layers currently rasterise (see InkRegion).
  const regionRef = useRef<InkRegion | null>(null);
  const rotationRef = useRef(rotation);
  rotationRef.current = rotation;
  const regionRafRef = useRef<number | null>(null);
  const wetCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const wetCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  // Repaints the wet stroke immediately (set to drawWetFrame below), so a region
  // change can resize the wet layer and refill it in the same frame.
  const wetRepaintRef = useRef<(() => void) | null>(null);

  // Offscreen buffer (not in the DOM) used to flatten highlighter strokes.
  const scratchCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scratchCtxRef = useRef<CanvasRenderingContext2D | null>(null);

  // Canvas size in CSS pixels (the canvas backing store is scaled by DPR).
  const sizeRef = useRef({ width: 0, height: 0 });

  const currentStrokeRef = useRef<Stroke | null>(null);
  // Region of the wet layer painted last frame, so a growing stroke only
  // repaints its own bounds instead of clearing the whole page canvas.
  const wetBoxRef = useRef<[number, number, number, number] | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const mappingRef = useRef<PageMapping | null>(null);
  const rafRef = useRef<number | null>(null);

  // Eraser gesture: the swept page points. The visible ring lives at the
  // viewer root (EraserCursor), so no page layer can clip it.
  const erasingRef = useRef(false);
  const eraserPointsRef = useRef<PagePoint[]>([]);

  // ---- Select tool -------------------------------------------------------
  // The live selection is mirrored into refs so a gesture can read it without
  // waiting for a render, and so a transform can repaint the page with the
  // transformed copies while the pointer is still down.
  const activeSelectionIdsRef = useRef<string[] | null>(selectionIds);
  activeSelectionIdsRef.current = selectionIds;
  const activeSelectionMarksRef = useRef<number[] | null>(selectionMarkIds);
  activeSelectionMarksRef.current = selectionMarkIds;
  // Affine applied to the selected items during one transform gesture.
  const selAffineRef = useRef<Affine | null>(null);
  const selGestureRef = useRef<{
    mode: "marquee" | "lasso" | "move" | "resize" | "rotate";
    handle: string;
    start: PagePoint;
    startAngle: number;
    box: [number, number, number, number];
    strokes: Stroke[];
    marks: TextMark[];
    /** A pick started with Shift adds to the existing selection. */
    additive: boolean;
  } | null>(null);
  const selPathRef = useRef<PagePoint[]>([]);
  const selOverlayRef = useRef<HTMLDivElement | null>(null);
  /** Live rotation readout, 0-359 degrees. */
  const selAngleRef = useRef<HTMLDivElement | null>(null);
  /** The selected ink lifted onto its own canvas for a composited preview. */
  const selPreviewRef = useRef<HTMLCanvasElement | null>(null);
  const selMarqueeRef = useRef<HTMLDivElement | null>(null);
  const selLassoRef = useRef<SVGSVGElement | null>(null);
  const selLassoPathRef = useRef<SVGPolylineElement | null>(null);
  const selHandlerRef = useRef<{
    move: (event: PointerEvent) => void;
    up: (event: PointerEvent) => void;
  } | null>(null);

  // Hold-to-convert: after about 600 ms of stillness a rough freehand stroke
  // becomes a clean shape; moving again restores the freehand stroke.
  const holdTimerRef = useRef<number | null>(null);
  const lastHoldRef = useRef<PagePoint | null>(null);
  const convertedRef = useRef<{
    kind: ShapeKind;
    from: PagePoint;
    to: PagePoint;
    anchor: PagePoint;
    points?: PagePoint[];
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
    const source = strokesByPageRef.current.get(pageIndex) ?? [];
    const affine = selAffineRef.current;
    const picked = activeSelectionIdsRef.current;
    // While a transform is in flight the selected strokes are painted at their
    // transformed position; nothing is committed until the pointer is released.
    const strokes =
      affine && picked && picked.length > 0
        ? (() => {
            const ids = new Set(picked);
            return source.map((stroke) =>
              stroke.id && ids.has(stroke.id)
                ? transformStroke(stroke, affine)
                : stroke,
            );
          })()
        : source;
    const list: StrokeRun[] = [];
    for (const stroke of strokes) {
      const last = list[list.length - 1];
      if (last && last.tool === stroke.tool) last.strokes.push(stroke);
      else list.push({ tool: stroke.tool, strokes: [stroke] });
    }
    return list;
  }, [pageIndex, strokesByPageRef]);

  const runs = useMemo(() => recomputeRuns(), [inkVersion, recomputeRuns]);
  // The erase repaint replaces runsRef with the live stroke list without a React
  // render, so this memo is stale after an erase: only publish it for the version
  // it was built from, otherwise the next render would put erased strokes back and
  // the next scroll would repaint them.
  if (runsVersionRef.current !== inkVersion) {
    runsRef.current = runs;
    runsVersionRef.current = inkVersion;
  }

  // ---- Select tool geometry ----------------------------------------------
  // Marks keep their boxes per axis; the selection works in page-width units,
  // so a mark box is scaled by the page aspect on the way in and back on the
  // way out.
  const aspect = info.width > 0 ? info.height / info.width : 1;
  const toWidthRect = (
    rect: [number, number, number, number],
  ): [number, number, number, number] => [
    rect[0],
    rect[1] * aspect,
    rect[2],
    rect[3] * aspect,
  ];
  const fromWidthRect = (
    rect: [number, number, number, number],
  ): [number, number, number, number] => [
    rect[0],
    rect[1] / aspect,
    rect[2],
    rect[3] / aspect,
  ];

  const pageMarks = useMemo(
    () => (textMarks ?? []).filter((mark) => mark.page === pageIndex),
    [textMarks, pageIndex],
  );

  const selectedStrokes = useMemo(() => {
    const ids = selectionIds;
    if (!ids || ids.length === 0) return [];
    const picked = new Set(ids);
    return (strokesByPageRef.current.get(pageIndex) ?? []).filter(
      (stroke) => stroke.id && picked.has(stroke.id),
    );
  }, [selectionIds, inkVersion, pageIndex, strokesByPageRef]);

  const selectedMarks = useMemo(() => {
    const ids = selectionMarkIds;
    if (!ids || ids.length === 0) return [];
    const picked = new Set(ids);
    return pageMarks.filter((mark) => picked.has(mark.id));
  }, [selectionMarkIds, pageMarks]);

  /** Normalized box around everything selected, in page-width units. */
  const selectionBox = useMemo(() => {
    if (selectedStrokes.length === 0 && selectedMarks.length === 0) return null;
    const boxes: ([number, number, number, number] | null)[] = [];
    for (const stroke of selectedStrokes) {
      const bounds = strokeBounds(stroke);
      // Bounds are the centreline, so the box has to include the painted half
      // width; a straight line would otherwise get a zero-height frame with no
      // usable handles.
      const pad = strokeHalfWidthNorm(stroke);
      boxes.push(
        bounds
          ? [
              bounds[0] - pad,
              bounds[1] - pad,
              bounds[2] - bounds[0] + pad * 2,
              bounds[3] - bounds[1] + pad * 2,
            ]
          : null,
      );
    }
    for (const mark of selectedMarks) {
      boxes.push(unionBounds(mark.rects.map(toWidthRect)));
    }
    const union = unionBounds(boxes);
    if (!union) return null;
    // A thin selection still needs a grabbable frame.
    const min = 0.008;
    const box: [number, number, number, number] = [
      union[0],
      union[1],
      Math.max(union[2], min),
      Math.max(union[3], min),
    ];
    return box;
  }, [selectedStrokes, selectedMarks]);

  const selectionBoxRef = useRef(selectionBox);
  selectionBoxRef.current = selectionBox;
  // Custom colour card in the selection bar, and the colour it previews.
  const [selPickerOpen, setSelPickerOpen] = useState(false);
  const [selPickerColor, setSelPickerColor] = useState("#111111");
  // The bar sits above the selection, so near the top of the window the card
  // would be clipped. Flip it under the bar when there is no room above.
  const selPickerRef = useRef<HTMLDivElement | null>(null);
  const [selPickerBelow, setSelPickerBelow] = useState(false);
  useEffect(() => {
    if (!selectionBox) setSelPickerOpen(false);
  }, [selectionBox]);
  useEffect(() => {
    if (!selPickerOpen) {
      setSelPickerBelow(false);
      return;
    }
    const el = selPickerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.top < 8) setSelPickerBelow(true);
  }, [selPickerOpen]);

  function attachSelectionHandlers(
    move: (event: PointerEvent) => void,
    up: (event: PointerEvent) => void,
  ): void {
    selHandlerRef.current = { move, up };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
  }

  function detachSelectionHandlers(): void {
    const handlers = selHandlerRef.current;
    if (!handlers) return;
    window.removeEventListener("pointermove", handlers.move, true);
    window.removeEventListener("pointerup", handlers.up, true);
    window.removeEventListener("pointercancel", handlers.up, true);
    selHandlerRef.current = null;
  }

  useEffect(() => () => detachSelectionHandlers(), []);

  /** Position the handle box (and its live rotation) without a React render. */
  function applyOverlayBox(
    box: [number, number, number, number],
    angle: number,
  ): void {
    const el = selOverlayRef.current;
    if (!el) return;
    el.style.left = `${box[0] * 100}%`;
    el.style.top = `${(box[1] / aspect) * 100}%`;
    el.style.width = `${box[2] * 100}%`;
    el.style.height = `${(box[3] / aspect) * 100}%`;
    el.style.transform = angle ? `rotate(${(angle * 180) / Math.PI}deg)` : "none";
    // The readout lives outside the rotating overlay, so it always stays upright.
    const label = selAngleRef.current;
    if (label) {
      const degrees = ((Math.round((angle * 180) / Math.PI) % 360) + 360) % 360;
      label.style.display = angle ? "block" : "none";
      if (angle) {
        label.textContent = `${degrees}\u00b0`;
        label.style.left = `${(box[0] + box[2] / 2) * 100}%`;
        label.style.top = `${(box[1] / aspect) * 100}%`;
      }
    }
  }

  /**
   * The selected ink is lifted onto its own canvas for the duration of a drag.
   * The originals are removed from the dry layers once (one repaint at press),
   * then every pointer move only writes a CSS matrix on the lifted canvas: one
   * compositor update per move, no React state, no canvas repaint.
   */
  function liftSelection(strokes: Stroke[]): void {
    const canvas = selPreviewRef.current;
    const surface = surfaceRef.current;
    const region = regionRef.current;
    if (!canvas || !surface || !region) return;
    const width = surface.clientWidth;
    const height = surface.clientHeight;
    if (width <= 0 || height <= 0) return;
    const ratio = ratioRef.current;
    const pixelWidth = Math.max(1, Math.round(region.w * ratio));
    const pixelHeight = Math.max(1, Math.round(region.h * ratio));
    placeLayer(canvas, region, width, height);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(ratio, 0, 0, ratio, -region.x * ratio, -region.y * ratio);
    clearCanvas(ctx);
    for (const stroke of strokes) {
      paintStroke(
        ctx,
        stroke,
        width,
        scratchCanvasRef.current,
        scratchCtxRef.current,
        null,
        region,
        ratio,
      );
    }
    canvas.style.display = "block";
    canvas.style.transformOrigin = "0 0";
    canvas.style.transform = "none";
    canvas.style.willChange = "transform";
  }

  /** Move the lifted selection with the compositor; null clears and hides it. */
  function applyInkTransform(m: Affine | null): void {
    const canvas = selPreviewRef.current;
    if (!canvas) return;
    if (!m) {
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        clearCanvas(ctx);
        ctx.restore();
      }
      canvas.style.display = "none";
      canvas.style.transform = "";
      canvas.style.willChange = "";
      return;
    }
    const surface = surfaceRef.current;
    const region = regionRef.current;
    if (!surface || !region) return;
    const width = surface.clientWidth;
    if (width <= 0) return;
    // The layer starts at the region origin, so the translation has to be
    // expressed in the layer's own box: A * origin + t - origin.
    const tx = m[0] * region.x + m[2] * region.y + m[4] * width - region.x;
    const ty = m[1] * region.x + m[3] * region.y + m[5] * width - region.y;
    canvas.style.transform = `matrix(${m[0]}, ${m[1]}, ${m[2]}, ${m[3]}, ${tx}, ${ty})`;
  }

  /** Text highlights in the selection are skewed by the same transform. */
  function applyMarkTransforms(m: Affine | null): void {
    const surface = surfaceRef.current;
    if (!surface) return;
    const width = surface.clientWidth;
    const height = surface.clientHeight;
    const picked = new Set(activeSelectionMarksRef.current ?? []);
    const value =
      m && width > 0 && height > 0
        ? `matrix(${m[0]}, ${m[1] * (height / width)}, ${m[2] * (width / height)}, ${m[3]}, ${m[4] * width}px, ${m[5] * width}px)`
        : "";
    for (const el of surface.querySelectorAll<HTMLElement>("[data-mark-id]")) {
      if (!picked.has(Number(el.dataset.markId))) continue;
      el.style.transform = value;
    }
  }

  function showPickPreview(
    a: PagePoint,
    b: PagePoint,
    mode: "marquee" | "lasso",
  ): void {
    if (mode === "marquee") {
      const el = selMarqueeRef.current;
      if (!el) return;
      el.style.display = "block";
      el.style.left = `${Math.min(a[0], b[0]) * 100}%`;
      el.style.top = `${(Math.min(a[1], b[1]) / aspect) * 100}%`;
      el.style.width = `${Math.abs(a[0] - b[0]) * 100}%`;
      el.style.height = `${(Math.abs(a[1] - b[1]) / aspect) * 100}%`;
      return;
    }
    const el = selLassoRef.current;
    const path = selLassoPathRef.current;
    if (!el || !path) return;
    el.style.display = "block";
    path.setAttribute(
      "points",
      selPathRef.current
        .map(([x, y]) => `${x * 100},${(y / aspect) * 100}`)
        .join(" "),
    );
  }

  function hidePickPreview(): void {
    if (selMarqueeRef.current) selMarqueeRef.current.style.display = "none";
    if (selLassoRef.current) selLassoRef.current.style.display = "none";
  }

  /** Copy the selected ink to the clipboard as a PNG cut from the painted layers. */
  function copySelection(): void {
    const surface = surfaceRef.current;
    const box = selectionBox;
    const region = regionRef.current;
    if (!surface || !box || !region) return;
    const width = surface.clientWidth;
    if (width <= 0 || region.w <= 0) return;
    const layers = [
      ...surface.querySelectorAll<HTMLCanvasElement>("canvas.ink-layer"),
    ].filter((layer) => layer.width > 1 && layer.height > 1);
    if (layers.length === 0) return;
    const scale = layers[0].width / region.w;
    const sourceX = (box[0] * width - region.x) * scale;
    const sourceY = (box[1] * width - region.y) * scale;
    const sourceW = Math.max(1, box[2] * width * scale);
    const sourceH = Math.max(1, box[3] * width * scale);
    const out = document.createElement("canvas");
    out.width = Math.round(sourceW);
    out.height = Math.round(sourceH);
    const ctx = out.getContext("2d");
    if (!ctx) return;
    for (const layer of layers) {
      ctx.drawImage(layer, sourceX, sourceY, sourceW, sourceH, 0, 0, out.width, out.height);
    }
    try {
      out.toBlob((blob) => {
        if (!blob) return;
        const item = new ClipboardItem({ "image/png": blob });
        void navigator.clipboard.write([item]).catch(() => {});
      }, "image/png");
    } catch {
      // A clipboard that refuses images changes nothing else in the app.
    }
  }

  /** Start a marquee or lasso pick. */
  function beginPick(native: PointerEvent): void {
    const surface = surfaceRef.current;
    const mapping = surface ? mappingFor(surface, rotation) : null;
    const start = mapping
      ? pointFromEvent({ clientX: native.clientX, clientY: native.clientY }, mapping)
      : null;
    if (!start || !mapping) return;
    const mode = selectOptions.mode;
    selPathRef.current = [start];
    selGestureRef.current = {
      mode,
      handle: "",
      start,
      startAngle: 0,
      box: [0, 0, 0, 0],
      strokes: [],
      marks: [],
      additive: native.shiftKey,
    };
    showPickPreview(start, start, mode);
    // One preview per frame at most: pointer events arrive faster than the
    // compositor and every preview write was forcing a layout.
    let frame = 0;
    let latest: PagePoint = start;
    const paint = () => {
      frame = 0;
      const first = selPathRef.current[0];
      if (first) showPickPreview(first, latest, mode);
    };
    const move = (event: PointerEvent) => {
      const point = pointFromEvent(
        { clientX: event.clientX, clientY: event.clientY },
        mapping,
      );
      if (!point) return;
      const path = selPathRef.current;
      const last = path[path.length - 1];
      if (!last || Math.hypot(point[0] - last[0], point[1] - last[1]) > 0.002) {
        path.push(point);
      }
      latest = point;
      if (frame === 0) frame = window.requestAnimationFrame(paint);
    };
    const up = () => {
      detachSelectionHandlers();
      if (frame !== 0) window.cancelAnimationFrame(frame);
      hidePickPreview();
      finishPick(mode);
    };
    attachSelectionHandlers(move, up);
  }

  /** A press that never dragged: select or toggle the item under the pointer. */
  function pickAtPoint(point: PagePoint | null, additive: boolean): void {
    const ids = new Set(selectionIds ?? []);
    const markIds = new Set(selectionMarkIds ?? []);
    let hit: Stroke | null = null;
    if (point) {
      for (const stroke of strokesByPageRef.current.get(pageIndex) ?? []) {
        // Reach is the painted half width, so a click on a thick band works too.
        if (strokeTouchesEraser(stroke, [point], 0)) hit = stroke;
      }
    }
    let hitMark: number | null = null;
    if (!hit && point) {
      for (const mark of pageMarks) {
        const inside = mark.rects.some((rect) => {
          const r = toWidthRect(rect);
          return (
            point[0] >= r[0] &&
            point[0] <= r[0] + r[2] &&
            point[1] >= r[1] &&
            point[1] <= r[1] + r[3]
          );
        });
        if (inside) hitMark = mark.id;
      }
    }
    if (hit) {
      if (!hit.id) hit.id = newStrokeId();
      const id = hit.id;
      if (additive) {
        if (ids.has(id)) ids.delete(id);
        else ids.add(id);
        onInkSelect(pageIndex, [...ids], [...markIds]);
      } else {
        onInkSelect(pageIndex, [id], []);
      }
      return;
    }
    if (hitMark !== null) {
      if (additive) {
        if (markIds.has(hitMark)) markIds.delete(hitMark);
        else markIds.add(hitMark);
        onInkSelect(pageIndex, [...ids], [...markIds]);
      } else {
        onInkSelect(pageIndex, [], [hitMark]);
      }
      return;
    }
    if (!additive) onInkSelectionClear();
  }

  /** Pick every stroke, shape and highlight fully inside the dragged region. */
  function finishPick(mode: "marquee" | "lasso"): void {
    const path = selPathRef.current;
    const gesture = selGestureRef.current;
    const additive = gesture?.additive ?? false;
    selGestureRef.current = null;
    if (path.length < 2) {
      pickAtPoint(path[0] ?? null, additive);
      return;
    }
    let polygon: PagePoint[];
    if (mode === "marquee") {
      // The rect comes from every sample, so a fast or curved drag still
      // covers the whole area the pointer swept.
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const [x, y] of path) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      // A drag that barely moved is a click, not an empty marquee: pick what
      // is under the pointer instead of silently clearing the selection.
      if (x1 - x0 < 0.005 && y1 - y0 < 0.005) {
        pickAtPoint(path[path.length - 1], additive);
        return;
      }
      polygon = [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
      ];
    } else {
      polygon = path;
    }
    const ids: string[] = [];
    for (const stroke of strokesByPageRef.current.get(pageIndex) ?? []) {
      const inside =
        mode === "marquee"
          ? (() => {
              const bounds = strokeBounds(stroke);
              return bounds
                ? rectInsidePolygon(
                    [bounds[0], bounds[1], bounds[2] - bounds[0], bounds[3] - bounds[1]],
                    polygon,
                  )
                : false;
            })()
          : strokeInsidePolygon(stroke, polygon);
      if (!inside) continue;
      if (!stroke.id) stroke.id = newStrokeId();
      ids.push(stroke.id);
    }
    const markIds: number[] = [];
    for (const mark of pageMarks) {
      if (mark.rects.every((rect) => rectInsidePolygon(toWidthRect(rect), polygon))) {
        markIds.push(mark.id);
      }
    }
    onInkSelect(
      pageIndex,
      additive ? [...new Set([...(selectionIds ?? []), ...ids])] : ids,
      additive
        ? [...new Set([...(selectionMarkIds ?? []), ...markIds])]
        : markIds,
    );
  }

  /** Move, resize or rotate the current selection from one pointer gesture. */
  function beginTransform(
    mode: "move" | "resize" | "rotate",
    native: PointerEvent,
    handle = "",
  ): void {
    const surfaceNow = surfaceRef.current;
    const mapping = surfaceNow ? mappingFor(surfaceNow, rotation) : null;
    const start = mapping
      ? pointFromEvent({ clientX: native.clientX, clientY: native.clientY }, mapping)
      : null;
    const box = selectionBoxRef.current;
    if (!start || !box || !mapping) return;
    const picked = new Set(activeSelectionIdsRef.current ?? []);
    const pickedMarks = new Set(activeSelectionMarksRef.current ?? []);
    const strokes = (strokesByPageRef.current.get(pageIndex) ?? []).filter(
      (stroke) => stroke.id && picked.has(stroke.id),
    );
    const marks = (textMarks ?? []).filter(
      (mark) => mark.page === pageIndex && pickedMarks.has(mark.id),
    );
    if (strokes.length === 0 && marks.length === 0) return;

    const cx = box[0] + box[2] / 2;
    const cy = box[1] + box[3] / 2;
    selGestureRef.current = {
      mode,
      handle,
      start,
      startAngle: Math.atan2(start[1] - cy, start[0] - cx),
      box,
      strokes,
      marks,
      additive: false,
    };
    // One undo step covers the whole gesture.
    onInkSelectionStart();
    // Lift the selection out of the dry layers exactly once; the rest of the
    // drag is a compositor transform on that one canvas.
    const pickedIds = new Set(strokes.map((stroke) => stroke.id));
    runsRef.current = recomputeRuns()
      .map((run) => ({
        tool: run.tool,
        strokes: run.strokes.filter(
          (stroke) => !stroke.id || !pickedIds.has(stroke.id),
        ),
      }))
      .filter((run) => run.strokes.length > 0);
    redrawDry();
    liftSelection(strokes);

    const move = (event: PointerEvent) => {
      const point = pointFromEvent(
        { clientX: event.clientX, clientY: event.clientY },
        mapping,
      );
      const gesture = selGestureRef.current;
      if (!point || !gesture) return;
      let affine: Affine;
      let angle = 0;
      if (gesture.mode === "move") {
        affine = [
          1,
          0,
          0,
          1,
          point[0] - gesture.start[0],
          point[1] - gesture.start[1],
        ];
      } else if (gesture.mode === "resize") {
        const b = gesture.box;
        const west = gesture.handle.includes("w");
        const east = gesture.handle.includes("e");
        const north = gesture.handle.includes("n");
        const south = gesture.handle.includes("s");
        const scaleX = west || east;
        const scaleY = north || south;
        const anchorX = west ? b[0] + b[2] : b[0];
        const anchorY = north ? b[1] + b[3] : b[1];
        const cornerX = west ? b[0] : b[0] + b[2];
        const cornerY = north ? b[1] : b[1] + b[3];
        let sx = scaleX ? (point[0] - anchorX) / (cornerX - anchorX || 1e-6) : 1;
        let sy = scaleY ? (point[1] - anchorY) / (cornerY - anchorY || 1e-6) : 1;
        if (event.shiftKey && scaleX && scaleY) {
          const uniform = Math.max(Math.abs(sx), Math.abs(sy));
          sx = Math.sign(sx || 1) * uniform;
          sy = Math.sign(sy || 1) * uniform;
        }
        sx = scaleX
          ? Math.sign(sx || 1) * Math.max(0.02, Math.min(40, Math.abs(sx)))
          : 1;
        sy = scaleY
          ? Math.sign(sy || 1) * Math.max(0.02, Math.min(40, Math.abs(sy)))
          : 1;
        affine = [
          sx,
          0,
          0,
          sy,
          anchorX - sx * anchorX,
          anchorY - sy * anchorY,
        ];
      } else {
        let delta =
          Math.atan2(point[1] - cy, point[0] - cx) - gesture.startAngle;
        // A quarter turn is the common case, so the angle locks onto
        // 0/90/180/270 while the pointer is within 7 degrees of it.
        const quarter = Math.PI / 2;
        const locked = Math.round(delta / quarter) * quarter;
        if (Math.abs(delta - locked) < (7 * Math.PI) / 180) delta = locked;
        else if (event.shiftKey) {
          delta = Math.round(delta / (Math.PI / 12)) * (Math.PI / 12);
        }
        angle = delta;
        affine = affineAround([cx, cy], 1, 1, delta);
      }
      selAffineRef.current = affine;
      // Preview only: a CSS matrix on the painted layers, no repaint at all.
      applyInkTransform(affine);
      applyMarkTransforms(affine);
      applyOverlayBox(
        gesture.mode === "rotate"
          ? gesture.box
          : transformRect(gesture.box, affine),
        angle,
      );
    };

    const up = () => {
      detachSelectionHandlers();
      const gesture = selGestureRef.current;
      const affine = selAffineRef.current;
      selGestureRef.current = null;
      selAffineRef.current = null;
      applyMarkTransforms(null);
      applyInkTransform(null);
      if (selAngleRef.current) selAngleRef.current.style.display = "none";
      // The overlay's rotation was written straight to the DOM during the drag;
      // React never owned that property, so clear it here or the finished box
      // stays visually turned.
      if (selOverlayRef.current) selOverlayRef.current.style.transform = "none";
      // Put the ink back the way it was before the preview; the commit below
      // applies the transform once and repaints through the normal render.
      runsRef.current = recomputeRuns();
      redrawDry();
      if (!gesture || !affine) return;
      const strokes = gesture.strokes.map((stroke) =>
        transformStroke(stroke, affine),
      );
      const marks = gesture.marks.map((mark) => ({
        ...mark,
        rects: mark.rects.map((rect) =>
          fromWidthRect(transformRect(toWidthRect(rect), affine)),
        ),
      }));
      onInkSelectionCommit(pageIndex, strokes, marks);
    };
    attachSelectionHandlers(move, up);
  }

  // Which slice of the page needs its own pixels: the visible box plus a margin,
  // so a scroll inside the margin keeps the bitmap and needs no repaint.
  const computeRegion = useCallback(
    (width: number, height: number): InkRegion => {
      const full: InkRegion = { x: 0, y: 0, w: width, h: height };
      const surface = surfaceRef.current;
      if (!surface || width <= 0 || height <= 0) return full;
      // A rotated page has an axis-aligned screen box that no longer maps to page
      // space; keep the whole page there (the ratio cap still bounds it).
      if (Math.round(rotationRef.current) % 360 !== 0) return full;
      const viewer = surface.closest(".viewer") as HTMLElement | null;
      if (!viewer) return full;
      const sr = surface.getBoundingClientRect();
      const vr = viewer.getBoundingClientRect();
      const cssScale = sr.width / width;
      const k = cssScale > 0.01 ? cssScale : 1;
      const tightX0 = Math.max(0, (vr.left - sr.left) / k);
      const tightY0 = Math.max(0, (vr.top - sr.top) / k);
      const tightX1 = Math.min(width, (vr.right - sr.left) / k);
      const tightY1 = Math.min(height, (vr.bottom - sr.top) / k);
      if (tightX1 <= tightX0 || tightY1 <= tightY0) return full;
      const current = regionRef.current;
      // A whole-page region is only correct when the whole page really is the
      // best it can do (100% and below, or a rotated page). It is never kept
      // just because the visible box happens to sit inside it, otherwise one
      // transient full-page computation (a zoom step, a turn, a remount) would
      // pin every layer to the full page and make each repaint many times
      // larger than needed.
      const currentIsFullPage =
        !!current && current.w >= width - 1 && current.h >= height - 1;
      if (
        current &&
        !currentIsFullPage &&
        tightX0 >= current.x + INK_REGION_MIN_EDGE &&
        tightY0 >= current.y + INK_REGION_MIN_EDGE &&
        tightX1 <= current.x + current.w - INK_REGION_MIN_EDGE &&
        tightY1 <= current.y + current.h - INK_REGION_MIN_EDGE
      ) {
        return current;
      }
      return {
        x: Math.max(0, tightX0 - INK_REGION_MARGIN),
        y: Math.max(0, tightY0 - INK_REGION_MARGIN),
        w: Math.min(width, tightX1 + INK_REGION_MARGIN) -
          Math.max(0, tightX0 - INK_REGION_MARGIN),
        h: Math.min(height, tightY1 + INK_REGION_MARGIN) -
          Math.max(0, tightY0 - INK_REGION_MARGIN),
      };
    },
    [],
  );

  // Place a layer over its region. Percentages keep the bitmap glued to the same
  // part of the page while a zoom step stretches the page (no jump) and are
  // replaced by the exact pixel geometry on the settled repaint.
  const placeLayer = useCallback(
    (canvas: HTMLCanvasElement, region: InkRegion, width: number, height: number) => {
      canvas.style.left = `${(region.x / width) * 100}%`;
      canvas.style.top = `${(region.y / height) * 100}%`;
      canvas.style.width = `${(region.w / width) * 100}%`;
      canvas.style.height = `${(region.h / height) * 100}%`;
    },
    [],
  );

  // Keep the wet layer's pixel mapping identical to the dry layers' mapping.
  // Every path that changes the region must call this before anything can be
  // drawn: redrawDry does it, so scroll, zoom settle, resize, rotation, page
  // remount and erase repaints all stay in step. Moving the element alone (as
  // this code used to do) left the wet canvas on the previous region's backing
  // store and transform, which drew live ink away from the pointer.
  const syncWetLayer = useCallback(
    (region: InkRegion, ratio: number, width: number, height: number) => {
      const wet = wetCanvasRef.current;
      if (!wet || width <= 0 || height <= 0) return;
      placeLayer(wet, region, width, height);
      const pixelWidth = Math.max(1, Math.round(region.w * ratio));
      const pixelHeight = Math.max(1, Math.round(region.h * ratio));
      if (wet.width !== pixelWidth || wet.height !== pixelHeight) {
        wet.width = pixelWidth;
        wet.height = pixelHeight;
      }
      const ctx = wet.getContext("2d");
      wetCtxRef.current = ctx;
      if (ctx) {
        ctx.setTransform(ratio, 0, 0, ratio, -region.x * ratio, -region.y * ratio);
      }
    },
    [placeLayer],
  );

  /** Paint one stroke into a layer context working in page CSS coordinates. */
  const paintStroke = useCallback(
    (
      ctx: CanvasRenderingContext2D,
      stroke: Stroke,
      width: number,
      scratch: HTMLCanvasElement | null,
      scratchCtx: CanvasRenderingContext2D | null,
      clip: readonly [number, number, number, number] | null,
      region: InkRegion,
      ratio: number,
    ) => {
      if (stroke.tool === "shape") {
        drawShapeStroke(ctx, stroke, width);
      } else if (stroke.tool === "pen") {
        const path = buildPenPath(stroke.points, width, stroke.penType, stroke.size);
        if (path) {
          ctx.save();
          ctx.globalAlpha = Math.min(1, Math.max(0.02, stroke.alpha ?? 1));
          ctx.fillStyle = stroke.color ?? INK_COLOR;
          ctx.fill(path);
          ctx.restore();
        }
      } else if (scratch && scratchCtx) {
        compositeHighlight(
          ctx,
          scratch,
          scratchCtx,
          stroke.points,
          width,
          stroke.color,
          stroke.size,
          stroke.edge,
          clip ?? undefined,
          {
            offsetX: region.x * ratio,
            offsetY: region.y * ratio,
            scale: ratio,
          },
          stroke.shape,
          stroke.alpha,
        );
      }
    },
    [],
  );

  // Redraw every finished-stroke layer, stacked in drawing order.
  const redrawDry = useCallback((clipNorm?: [number, number, number, number]) => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const width = surface.clientWidth;
    const height = surface.clientHeight;
    if (width <= 0 || height <= 0) return;

    const dpr = window.devicePixelRatio || 1;
    const region = computeRegion(width, height);
    regionRef.current = region;
    // The visible region is small, so it is normally rastered at the exact device
    // ratio; the cap is only a safety net for an absurdly large viewport and can
    // never drop below one device pixel per CSS pixel.
    const capScale = Math.sqrt(
      INK_MAX_CANVAS_PIXELS / Math.max(1, region.w * region.h),
    );
    const ratio = Math.min(dpr, Math.max(1, capScale));
    const pixelWidth = Math.max(1, Math.round(region.w * ratio));
    const pixelHeight = Math.max(1, Math.round(region.h * ratio));
    // Page CSS coordinates -> region pixel coordinates.
    const offsetX = -region.x * ratio;
    const offsetY = -region.y * ratio;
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
    if (scratchCtx) scratchCtx.setTransform(ratio, 0, 0, ratio, offsetX, offsetY);
    scratchCtxRef.current = scratchCtx;

    const list = runsRef.current;
    for (const [index, canvas] of runCanvasesRef.current) {
      if (index < list.length) continue;
      const ctx = canvas.getContext("2d");
      if (ctx) clearCanvas(ctx);
    }
    const wet = wetCanvasRef.current;
    if (wet) placeLayer(wet, region, width, height);
    for (let i = 0; i < list.length; i++) {
      const canvas = runCanvasesRef.current.get(i);
      if (!canvas) continue;
      placeLayer(canvas, region, width, height);
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) continue;
      ctx.setTransform(ratio, 0, 0, ratio, offsetX, offsetY);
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
      const regionX1 = region.x + region.w;
      const regionY1 = region.y + region.h;
      for (const stroke of list[i].strokes) {
        const bounds = strokeBounds(stroke);
        // Bounds are the centreline, so half the painted width lies outside
        // them: without this the clipped erase repaint would clear part of a
        // stroke it then refuses to paint, leaving a notch in a neighbour.
        const pad = strokeHalfWidthNorm(stroke) * width;
        if (
          bounds &&
          (bounds[0] * width - pad > regionX1 ||
            bounds[2] * width + pad < region.x ||
            bounds[1] * width - pad > regionY1 ||
            bounds[3] * width + pad < region.y ||
            (clip !== null &&
              (bounds[0] * width - pad > clip[0] + clip[2] ||
                bounds[2] * width + pad < clip[0] ||
                bounds[1] * width - pad > clip[1] + clip[3] ||
                bounds[3] * width + pad < clip[1])))
        ) {
          continue;
        }
        paintStroke(
          ctx,
          stroke,
          width,
          scratch,
          scratchCtx,
          clip,
          region,
          ratio,
        );
      }
      if (clip) ctx.restore();
    }
    // The wet layer follows the dry layers in the same frame: same element box,
    // same backing store, same transform. Resizing a canvas clears it, so a
    // stroke that is still being drawn is refilled before this call returns.
    syncWetLayer(region, ratio, width, height);
    if (wetRepaintRef.current && drawingRef.current && currentStrokeRef.current) {
      wetRepaintRef.current();
    }
  }, [syncWetLayer, drawingRef]);

  // Redraw the wet layer only (stroke in progress). One call per animation frame.
  const drawWetFrame = useCallback(() => {
    rafRef.current = null;
    const ctx = wetCtxRef.current;
    if (!ctx) return;
    const { width, height } = sizeRef.current;
    if (width <= 0 || height <= 0) return;

    const stroke = currentStrokeRef.current;
    const previous = wetBoxRef.current;
    if (previous) {
      ctx.clearRect(previous[0], previous[1], previous[2], previous[3]);
      wetBoxRef.current = null;
    }
    if (!stroke || stroke.points.length === 0) return;

    // Only the box this frame paints is cleared and clipped, so growing a
    // stroke at high zoom costs its own area, not the whole page bitmap.
    const convertedNow = convertedRef.current;
    const points =
      convertedNow && stroke.tool !== "shape"
        ? (convertedNow.points ?? [convertedNow.from, convertedNow.to])
        : stroke.points;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of points) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const half = ((stroke.size ?? 20) * 1.5) / 680 + 0.02;
    const box: [number, number, number, number] = [
      (minX - half) * width,
      (minY - half) * width,
      (maxX - minX + half * 2) * width,
      (maxY - minY + half * 2) * width,
    ];
    wetBoxRef.current = box;
    ctx.save();
    try {
      ctx.beginPath();
      ctx.rect(box[0], box[1], box[2], box[3]);
      ctx.clip();
      const converted = convertedRef.current;
      if (converted && stroke.tool === "highlighter") {
        // A held highlighter previews its clean form and keeps the highlighter
        // look: same colour, same flattened multiply at the same alpha.
        const scratch = scratchCanvasRef.current;
        const scratchCtx = scratchCtxRef.current;
        if (scratch && scratchCtx) {
          compositeHighlight(
            ctx,
            scratch,
            scratchCtx,
            converted.points ?? [converted.from, converted.to],
            width,
            stroke.color,
            stroke.size,
            stroke.edge,
            box,
            {
              offsetX: (regionRef.current?.x ?? 0) * ratioRef.current,
              offsetY: (regionRef.current?.y ?? 0) * ratioRef.current,
              scale: ratioRef.current,
            },
            converted.kind,
            stroke.alpha,
          );
        }
      } else if (converted) {
        // The freehand stroke is still kept; only the preview shows the shape.
        drawShapeStroke(
          ctx,
          {
            ...stroke,
            tool: "shape",
            shape: converted.kind,
            points: converted.points ?? [converted.from, converted.to],
          },
          width,
        );
      } else if (stroke.tool === "shape") {
        drawShapeStroke(ctx, stroke, width);
      } else if (stroke.tool === "pen") {
        const path = buildPenPath(stroke.points, width, stroke.penType, stroke.size);
        if (path) {
          ctx.save();
          ctx.globalAlpha = Math.min(1, Math.max(0.02, stroke.alpha ?? 1));
          ctx.fillStyle = stroke.color ?? INK_COLOR;
          ctx.fill(path);
          ctx.restore();
        }
      } else {
        const scratch = scratchCanvasRef.current;
        const scratchCtx = scratchCtxRef.current;
        if (scratch && scratchCtx) {
          compositeHighlight(
            ctx,
            scratch,
            scratchCtx,
            stroke.points,
            width,
            stroke.color,
            stroke.size,
            stroke.edge,
            box,
            {
              offsetX: (regionRef.current?.x ?? 0) * ratioRef.current,
              offsetY: (regionRef.current?.y ?? 0) * ratioRef.current,
              scale: ratioRef.current,
            },
            stroke.shape,
            stroke.alpha,
          );
        }
      }
    } finally {
      ctx.restore();
    }
  }, []);

  const clearWet = useCallback(() => {
    wetBoxRef.current = null;
    if (wetCtxRef.current) clearCanvas(wetCtxRef.current);
  }, []);

  const scheduleWetDraw = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(drawWetFrame);
  }, [drawWetFrame]);

  // redrawDry refills an in-flight wet stroke through this ref, so the wet layer
  // is never left blank or stale after its backing store is replaced.
  wetRepaintRef.current = drawWetFrame;

  // Mount canvases only while this page is visible. Size them (and the
  // offscreen buffer) to the page surface and redraw stored strokes on mount.
  useLayoutEffect(() => {
    if (!mountCanvas) return;
    const surface = surfaceRef.current;
    const wet = wetCanvasRef.current;
    if (!surface || !wet) return;

    let resizeTimer: number | null = null;
    const sync = () => {
      const el = surfaceRef.current;
      if (!el) return;
      const width = el.clientWidth;
      const height = el.clientHeight;
      const known = sizeRef.current.width;
      const resized =
        Math.abs(width - sizeRef.current.width) > 0.5 ||
        Math.abs(height - sizeRef.current.height) > 0.5;
      if (resized && known > 0) {
        // A zoom step only stretches the page: keep the existing bitmap (CSS
        // scales it with the page) and repaint once, sharply, when the zoom
        // settles. Reallocating and repainting every ink canvas per zoom step
        // was the slow part of pinch and wheel zoom.
        if (resizeTimer !== null) window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => {
          resizeTimer = null;
          redrawDry();
        }, 180);
        return;
      }
      redrawDry();
    };

    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(surface);
    const viewer = surface.closest(".viewer") as HTMLElement | null;
    const onScroll = () => {
      if (regionRafRef.current !== null) return;
      regionRafRef.current = window.requestAnimationFrame(() => {
        regionRafRef.current = null;
        const el = surfaceRef.current;
        const current = regionRef.current;
        if (!el || !current || sizeRef.current.width <= 0) return;
        const next = computeRegion(sizeRef.current.width, sizeRef.current.height);
        if (
          next.x !== current.x ||
          next.y !== current.y ||
          next.w !== current.w ||
          next.h !== current.h
        ) {
          redrawDry();
          if (!(drawingRef.current && currentStrokeRef.current)) clearWet();
        }
      });
    };
    viewer?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      viewer?.removeEventListener("scroll", onScroll);
      if (regionRafRef.current !== null) {
        window.cancelAnimationFrame(regionRafRef.current);
        regionRafRef.current = null;
      }
      observer.disconnect();
      if (resizeTimer !== null) {
        window.clearTimeout(resizeTimer);
        resizeTimer = null;
      }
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
  }, [mountCanvas, redrawDry, placeLayer, drawingRef]);

  // Clear/Undo changes the stroke list; redraw this page if its canvas is mounted.
  useLayoutEffect(() => {
    if (!sizeRef.current.width) return;
    redrawDry();
    if (!(drawingRef.current && currentStrokeRef.current) && wetCtxRef.current) {
      clearCanvas(wetCtxRef.current);
    }
  }, [inkVersion, redrawDry, drawingRef]);

  // A turn changes the on-screen box of the page without resizing it, so the ink
  // region has to be recomputed (and the wet layer resized with it) even though
  // no ResizeObserver or scroll event fires. A zoom step and a page-view change
  // both resize the surface, so the ResizeObserver path already covers them.
  useLayoutEffect(() => {
    if (!sizeRef.current.width) return;
    redrawDry();
  }, [rotation, redrawDry]);

  // Erase repaints: the bus fires outside React, so a drag costs one clipped
  // canvas repaint per frame and no component render at all.
  useEffect(() => {
    // An erase drag can fire several dirty boxes per frame; repaint once per
    // frame over their union so the cost stays one clipped repaint per frame.
    let frame = 0;
    let pending: [number, number, number, number] | null = null;
    const flush = () => {
      frame = 0;
      const rect = pending;
      pending = null;
      if (sizeRef.current.width <= 0) return;
      runsRef.current = recomputeRuns();
      redrawDry(rect ?? undefined);
    };
    const unsubscribe = inkBusRef.current.subscribe(pageIndex, (rect) => {
      if (rect) {
        pending = pending
          ? [
              Math.min(pending[0], rect[0]),
              Math.min(pending[1], rect[1]),
              Math.max(pending[0] + pending[2], rect[0] + rect[2]) - Math.min(pending[0], rect[0]),
              Math.max(pending[1] + pending[3], rect[1] + rect[3]) - Math.min(pending[1], rect[1]),
            ]
          : rect;
      }
      if (frame === 0) frame = window.requestAnimationFrame(flush);
    });
    return () => {
      unsubscribe();
      if (frame !== 0) window.cancelAnimationFrame(frame);
    };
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

  /** The text mark whose box contains the point, if any. */
  function markAtPoint(point: PagePoint | null): TextMark | null {
    if (!point || !textMarks) return null;
    return (
      textMarks.find(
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
    );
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
    // A text mark behaves like a button: the hand cursor, never the I-beam.
    const mark = markAtPoint(point);
    if (mark) {
      if (e.currentTarget.style.cursor !== "pointer") {
        e.currentTarget.style.cursor = "pointer";
      }
      if (hoverRef.current) {
        hoverRef.current = null;
        setLinkTip(null);
      }
      return;
    }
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
    const mark = markAtPoint(point);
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
    // A ruled or wavy pen line is a construction, not a sketch to recognise.
    if (stroke.tool === "pen" && (penOptions.straight || penOptions.wavy)) return;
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
    if (tool === "select") {
      // Inside the selection box the drag moves it; anywhere else the drag
      // draws a new marquee or lasso (and picks a new set of items).
      const picked = pointFromEvent(e, mapping);
      const box = selectionBoxRef.current;
      // Shift turns the press into an add/toggle pick, even inside the box.
      if (!e.shiftKey && box && pointInBox(picked, box)) {
        beginTransform("move", e.nativeEvent);
      } else {
        beginPick(e.nativeEvent);
      }
      return;
    }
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
      onEraseSegment(pageIndex, [point], eraserRadiusNorm(mapping.width));
      return;
    }
    if (tool === "read") return;
    if (activeSelectionIdsRef.current || activeSelectionMarksRef.current) {
      onInkSelectionClear();
    }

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
        alpha: penOptions.alpha,
      };
      scheduleWetDraw();
      return;
    }

    currentStrokeRef.current = {
      tool,
      points: [point],
      ...(tool === "pen"
        ? {
            penType: penOptions.type,
            color: penOptions.color,
            size: penOptions.size,
            alpha: penOptions.alpha,
          }
        : {
            color: highlightOptions.color,
            size: highlightOptions.size,
            edge: highlightOptions.edge,
            alpha: highlightOptions.alpha,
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
          eraserRadiusNorm(mapping.width),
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

    // Pen ruled line: the same dominant-axis lock as the straight highlighter.
    if (stroke.tool === "pen" && (penOptions.straight || penOptions.wavy)) {
      const start = stroke.points[0] as PagePoint;
      const live = pointFromEvent(e, mapping);
      let end: PagePoint = live;
      if (penOptions.straight) {
        const horizontal =
          Math.abs(live[0] - start[0]) >= Math.abs(live[1] - start[1]);
        end = horizontal ? [live[0], start[1]] : [start[0], live[1]];
      }
      stroke.points = penOptions.wavy
        ? wavyPoints(start, end, mapping.width)
        : [start, end];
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
      if (stroke.tool === "pen" && (penOptions.straight || penOptions.wavy)) {
        const start = stroke.points[0] as PagePoint;
        const live = stroke.points[stroke.points.length - 1];
        let end: PagePoint = live;
        if (penOptions.straight) {
          const horizontal =
            Math.abs(live[0] - start[0]) >= Math.abs(live[1] - start[1]);
          end = horizontal ? [live[0], start[1]] : [start[0], live[1]];
        }
        stroke.points = penOptions.wavy
          ? wavyPoints(start, end, mapping?.width ?? 0)
          : [start, end];
      } else if (stroke.tool === "highlighter" && highlightOptions.straight && stroke.points.length > 1) {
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
      if (converted && stroke.tool === "pen") {
        // The held pen stroke commits as the recognised vector shape.
        onStrokeCommitted(pageIndex, {
          ...stroke,
          tool: "shape",
          shape: converted.kind,
          points: converted.points ?? [converted.from, converted.to],
          edge: undefined,
        });
      } else if (converted && stroke.tool === "highlighter") {
        // A held highlighter keeps every highlighter property (colour, size,
        // opacity, multiply compositing) and only takes the clean form.
        onStrokeCommitted(pageIndex, {
          ...stroke,
          shape: converted.kind,
          points: converted.points ?? [converted.from, converted.to],
        });
      } else {
        onStrokeCommitted(pageIndex, stroke);
      }
    }

    clearWet();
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
          .map((mark) => {
            const rule = mark.kind === "underline" || mark.kind === "wavy";
            // Same density as the wavy pen: one period per WAVE_LENGTH_RATIO
            // page widths, so it scales with the page and the zoom.
            const waveW = Math.max(4, widthCss * WAVE_LENGTH_RATIO);
            const thick = Math.max(1.4, widthCss * 0.0026);
            return mark.rects.map((rect, index) => (
              <div
                key={`${mark.id}-${index}`}
                className={`text-mark${rule ? " text-mark--line" : ""}${
                  mark.kind === "wavy" ? " text-mark--wavy" : ""
                }`}
                data-mark-id={mark.id}
                aria-hidden="true"
                style={{
                  left: `${rect[0] * 100}%`,
                  top: `${rect[1] * 100}%`,
                  width: `${rect[2] * 100}%`,
                  height: `${rect[3] * 100}%`,
                  backgroundColor: rule ? "transparent" : mark.color,
                  backgroundImage: !rule
                    ? undefined
                    : mark.kind === "wavy"
                      ? wavyRule(mark.color)
                      : `linear-gradient(${mark.color}, ${mark.color})`,
                  backgroundSize: !rule
                    ? undefined
                    : mark.kind === "wavy"
                      ? `${waveW}px ${waveW * 0.34}px`
                      : `100% ${thick}px`,
                  backgroundPosition: rule ? "left bottom" : undefined,
                }}
              />
            ));
          })}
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
            ref={selPreviewRef}
            className="ink-layer ink-layer--select-preview"
            aria-hidden="true"
            style={{
              display: "none",
              pointerEvents: "none",
              zIndex: 10 + runs.length,
            }}
          />
        )}
        {mountCanvas && (
          <canvas
            ref={wetCanvasRef}
            className="ink-layer ink-layer--wet"
            aria-hidden="true"
            style={{
              pointerEvents: inkEnabled ? "auto" : "none",
              cursor: inkEnabled
                ? tool === "eraser" || tool === "highlighter"
                  ? "none"
                  : tool === "select"
                    ? "default"
                    : "crosshair"
                : "default",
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
        {mountCanvas && (
          <>
            <div ref={selMarqueeRef} className="ink-marquee" aria-hidden="true" />
            <svg
              ref={selLassoRef}
              className="ink-lasso"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <polyline ref={selLassoPathRef} points="" />
            </svg>
          </>
        )}
        {selectionBox && (
          <div
            ref={selAngleRef}
            className="ink-select-angle"
            aria-hidden="true"
            style={{ display: "none" }}
          />
        )}
        {selectionBox && (
          <div
            className="ink-select-bar"
            role="toolbar"
            aria-label="Selection actions"
            style={{
              left: `clamp(245px, ${(selectionBox[0] + selectionBox[2] / 2) * 100}%, calc(100% - 245px))`,
              top: `${(selectionBox[1] / aspect) * 100}%`,
              zIndex: 10 + runs.length + 3,
            }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            {SELECT_COLORS.map((entry) => (
              <button
                key={entry.value}
                type="button"
                className="ink-select-swatch"
                aria-label={`Recolour ${entry.name}`}
                title={entry.name}
                style={{ backgroundColor: entry.value }}
                onClick={() =>
                  onInkSelectionRecolor(
                    pageIndex,
                    selectionIds ?? [],
                    selectionMarkIds ?? [],
                    entry.value,
                  )
                }
              />
            ))}
            <button
              type="button"
              className="ink-select-swatch ink-select-swatch--add"
              aria-label="Custom selection colour"
              title="Custom colour"
              aria-pressed={selPickerOpen}
              style={{ backgroundColor: selPickerColor }}
              onClick={() => setSelPickerOpen((open) => !open)}
            >
              +
            </button>
            {selPickerOpen && (
              <div
                className={`ink-select-picker${selPickerBelow ? " ink-select-picker--below" : ""}`}
                ref={selPickerRef}
              >
                <ColorPicker
                  color={selPickerColor}
                  alpha={1}
                  label="Selection colour"
                  onChange={({ color }) => setSelPickerColor(color)}
                  onCommit={({ color }) =>
                    onInkSelectionRecolor(
                      pageIndex,
                      selectionIds ?? [],
                      selectionMarkIds ?? [],
                      color,
                    )
                  }
                  onClose={() => setSelPickerOpen(false)}
                />
              </div>
            )}
            <span className="ink-select-divider" aria-hidden="true" />
            <button
              type="button"
              className="ink-select-action"
              aria-label="Copy selection"
              title="Copy"
              onClick={() => copySelection()}
            >
              Copy
            </button>
            <button
              type="button"
              className="ink-select-action"
              aria-label="Duplicate selection"
              title="Duplicate"
              onClick={() =>
                onInkSelectionDuplicate(
                  pageIndex,
                  selectionIds ?? [],
                  selectionMarkIds ?? [],
                )
              }
            >
              Duplicate
            </button>
            <button
              type="button"
              className="ink-select-action ink-select-action--danger"
              aria-label="Delete selection"
              title="Delete"
              onClick={() =>
                onInkSelectionDelete(
                  pageIndex,
                  selectionIds ?? [],
                  selectionMarkIds ?? [],
                )
              }
            >
              Delete
            </button>
          </div>
        )}
        {selectionBox && (
          <div
            ref={selOverlayRef}
            // Handles follow the selection in every annotation tool: a shape
            // arrives selected while the pen is still active, so gating them on
            // the select tool left them dead right after a conversion.
            className={`ink-select${inkEnabled ? " ink-select--live" : ""}`}
            style={{
              left: `${selectionBox[0] * 100}%`,
              top: `${(selectionBox[1] / aspect) * 100}%`,
              width: `${selectionBox[2] * 100}%`,
              height: `${(selectionBox[3] / aspect) * 100}%`,
              zIndex: 10 + runs.length + 2,
            }}
          >
            <div className="ink-select-frame" aria-hidden="true" />
            {(["n", "e", "s", "w"] as const).map((edge) => (
              <div
                key={edge}
                className={`ink-select-move ink-select-move--${edge}`}
                aria-hidden="true"
                onPointerDown={(e) => {
                  if (e.pointerType === "mouse" && e.button !== 0) return;
                  e.preventDefault();
                  e.stopPropagation();
                  beginTransform("move", e.nativeEvent);
                }}
              />
            ))}
            {(["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const).map(
              (handle) => (
                <button
                  key={handle}
                  type="button"
                  className={`ink-select-handle ink-select-handle--${handle}`}
                  aria-label={`Resize from ${handle}`}
                  data-tooltip="Resize"
                  onPointerDown={(e) => {
                    if (e.pointerType === "mouse" && e.button !== 0) return;
                    e.preventDefault();
                    e.stopPropagation();
                    beginTransform("resize", e.nativeEvent, handle);
                  }}
                />
              ),
            )}
            <button
              type="button"
              className="ink-select-handle ink-select-handle--rotate"
              aria-label="Rotate selection"
              data-tooltip="Rotate"
              onPointerDown={(e) => {
                if (e.pointerType === "mouse" && e.button !== 0) return;
                e.preventDefault();
                e.stopPropagation();
                beginTransform("rotate", e.nativeEvent);
              }}
            />
          </div>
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
