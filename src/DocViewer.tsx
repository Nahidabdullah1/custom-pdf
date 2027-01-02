import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { PageView, UNDERLINE_COLOR } from "./PageView";
import type {
  FindHighlight,
  PageLinkBox,
  PageRegion,
  PdfInfo,
  RenderedPage,
  TextMark,
} from "./PageView";
import {
  compareTextPoints,
  createTextAnalysis,
  normalizeTextRange,
  pageSelectionIndices,
  selectedPageText,
  type PageText,
  type TextAnalysis,
  type TextPoint,
  type TextSelection,
} from "./textLayout";
import {
  HIGHLIGHT_COLORS,
  mappingFor,
  newStrokeId,
  createInkBus,
  strokeBounds,
  strokeHalfWidthNorm,
  strokeTouchesEraser,
  type AnnotationTool,
  type HighlightOptions,
  type PagePoint,
  type PenOptions,
  type SelectOptions,
  type ShapeOptions,
  type Stroke,
} from "./ink";
import { InkPill } from "./InkPill";
import { EraserCursor } from "./EraserCursor";
import { MarkerCursor } from "./MarkerCursor";
import { ColorPicker } from "./ColorPicker";
import {
  loadHighlightOptions,
  loadPenOptions,
  loadSelectOptions,
  loadShapeOptions,
  readLastPage,
  saveHighlightOptions,
  savePenOptions,
  saveSelectOptions,
  saveShapeOptions,
  writeLastPage,
} from "./settings";
import "./App.css";

const MAX_CACHED_PAGES = 20;
/** Popup order asked for by the design: pink, orange, yellow, green, cyan. */
const MARK_POPUP_COLORS = ["Pink", "Orange", "Yellow", "Green", "Cyan"]
  .map((name) => HIGHLIGHT_COLORS.find((entry) => entry.name === name))
  .filter((entry): entry is { name: string; value: string } => !!entry);
const ZOOM_STEPS = [25, 50, 75, 100, 125, 150, 200, 300, 400, 600] as const;
const MIN_ZOOM = ZOOM_STEPS[0];
const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1];
// Low zooms rasterize a page at only ~1.4 device pixels per PDF point, which
// looks soft next to Edge. Rendering above the displayed size and letting the
// browser downscale it brings the crispness back, but only whole multiples
// downsample cleanly: a fractional factor (the old 1.5) makes the browser
// resample every glyph and the text looks softer than the page bitmap really is.
// So the factor is a whole number of bitmap pixels per *device* pixel (1 or 2),
// capped by a bitmap budget; at high zoom the region renderer already paints at
// full device resolution and none is used.
// Measured in docs/PROGRESS.md Step 14: 2x device pixels gave the highest edge
// contrast (124 vs 98 at 1.5x and 90 at 1x) for ~1 ms more per scrolled frame.
const SUPERSAMPLE_MAX_FACTOR = 2;
const SUPERSAMPLE_PIXEL_BUDGET = 6_000_000;
const ZOOM_RENDER_DEBOUNCE_MS = 220;
const RENDER_AHEAD_PAGES = 2;
// Two-page view: the gap between the two pages of a row.
const PAGE_ROW_GAP = 18;
// Chromium/Edge PDF viewer page margins in CSS pixels at 96 dpi: 5 left/right,
// 3 top and 7 bottom around each page. Page sizes here use PDF points (72 per
// inch), so scale those margins by 72/96 to get the same on-screen fit.
const EDGE_PAGE_INSET = 0.75;
const PAGE_SHADOW_X = (5 + 5) * EDGE_PAGE_INSET;
const PAGE_SHADOW_Y = (3 + 7) * EDGE_PAGE_INSET;
// Edge's vertical gap between two pages: 7 bottom shadow + 4 separator +
// 3 top shadow, in the same page units and scaled with zoom like the page.
const PAGE_GAP_UNITS = (7 + 4 + 3) * EDGE_PAGE_INSET;
// Page box jump: leave a little air above the page that is scrolled to.
const PAGE_VIEW_TOP_MARGIN = 24;
// Contents pane thumbnails: renders only for pages near the pane viewport,
// kept in a bounded cache. The preview width is the size the user picks
// (small/medium/large); widening the pane only adds columns. A card is first
// shown from a cheap capped-width render, then upgraded in place to a
// device-pixel-sharp render (cssWidth x devicePixelRatio), so large previews
// at 150% display scaling stay crisp without slowing the first paint.
const THUMB_SIZES = { small: 76, medium: 118, large: 232 } as const;
type ThumbSize = keyof typeof THUMB_SIZES;
const THUMB_SIZE_LABELS: Record<ThumbSize, string> = {
  small: "Small",
  medium: "Medium",
  large: "Large",
};
const THUMB_SIZE_TITLES: Record<ThumbSize, string> = {
  small: "Small thumbnails",
  medium: "Medium thumbnails",
  large: "Large thumbnails (readable text)",
};
const THUMB_SIZE_STORAGE_KEY = "cpdf.thumbSize";
const THUMB_PREVIEW_RENDER_WIDTH = 190;
const MAX_CACHED_THUMBS = 160;
// Full-screen presentation renders are large; keep only a few pages around.
const PRESENTATION_CACHE_MAX = 8;
// A page whose full bitmap would exceed this many device pixels is rendered as
// a sharp viewport-sized region plus background tiles instead of one huge
// image: the region is bounded by the screen size, so high zoom stays fast.
const REGION_MODE_PIXEL_THRESHOLD = 2_500_000;
// Extra page area (CSS px) rendered around the viewport so small scrolls are
// already sharp.
const REGION_MARGIN_CSS = 80;
// Background tiles that complete the rest of the page, after the visible area.
const REGION_REST_TILES = 8;
const REGION_TILE_TARGET_PX = 1100;
const MAX_CACHED_REGIONS = 12;
// Pages this far from the viewport are plain sized boxes instead of full page
// views. A 1000-page document then only keeps a handful of complex frames in
// the DOM, which keeps zoom re-layout in the tens of milliseconds instead of
// hundreds.
const LIVE_PAGE_WINDOW = 4;
// Drag-selection auto-scroll: inside this zone the viewport scrolls, with the
// speed growing with how far the pointer is into the zone.
const EDGE_SCROLL_ZONE_PX = 64;
const EDGE_SCROLL_MIN_SPEED = 90;
const EDGE_SCROLL_MAX_SPEED = 1100;

function storedThumbSize(): ThumbSize {
  try {
    const saved = window.localStorage.getItem(THUMB_SIZE_STORAGE_KEY);
    if (saved === "small" || saved === "medium" || saved === "large") {
      return saved;
    }
  } catch {
    // Storage unavailable (private mode etc.): fall back to medium.
  }
  return "medium";
}
const THUMB_ROOT_MARGIN = "0px";
// Sidebar width: remembered while the pane is closed; drag the right edge.
const CONTENTS_DEFAULT_WIDTH = 280;
const CONTENTS_MIN_WIDTH = 200;
const CONTENTS_MAX_WIDTH = 560;
// Smooth Ctrl+wheel / touchpad-pinch zoom. One 100 px wheel notch changes
// zoom by about 16%; pinch sends many tiny deltas and accumulates smoothly.
const WHEEL_ZOOM_RATE = 0.0015;
// A Windows precision-touchpad pinch reaches the page as a long stream of tiny
// Ctrl+wheel deltas: Chromium fits a whole pinch into 100 px of delta per
// e-fold of the finger scale (a measured 2x pinch is about 69 px). The wheel
// rate would make that 1.11x, so pinch-shaped deltas use 1 / 100 instead and
// the page then follows the fingers, the way Edge zooms.
const PINCH_ZOOM_RATE = 0.01;
// Pinch deltas are fractional and only a few pixels each; a mouse wheel sends
// one integer notch (100 px, or 40 px for a three-line notch).
const PINCH_MAX_DELTA_PX = 20;
// How long after the last pinch delta the preview is committed to a real
// zoom (and a sharp re-render). Short enough to feel immediate, long enough
// to cover a slow two-finger lift.
const PINCH_SETTLE_MS = 160;

type FitMode = "page" | "width" | null;

/** One page per row, or two pages side by side (1-2, 3-4, ...). */
type PageViewMode = "single" | "two";

type ContentsTab = "contents" | "pages";

type CachedEntry = {
  data: RenderedPage;
  lastUsed: number;
  pageIndex: number;
  scaleKey: string;
  scale: number;
};

/** One sharp rectangle of a page, positioned inside the unrotated page surface. */
type RegionEntry = {
  parts: { url: string; rect: [number, number, number, number] }[];
  pageIndex: number;
  scaleKey: string;
  /** The whole rectangle this entry covers (union of its strips). */
  rect: [number, number, number, number];
};

type RegionTask = {
  key: string;
  pageIndex: number;
  rect: [number, number, number, number];
  scale: number;
  scaleKey: string;
  priority: 0 | 1;
};

type InkSnapshot = {
  strokes: Map<number, Stroke[]>;
  marks: TextMark[];
};

/** Sample a swept eraser path densely enough that fast moves leave no gaps. */
function sampleErasePath(points: PagePoint[], radiusNorm: number): PagePoint[] {
  if (points.length <= 1) return points;
  const step = Math.max(radiusNorm / 2, 1e-6);
  const out: PagePoint[] = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1];
    const [x1, y1] = points[i];
    const count = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / step));
    for (let s = 1; s <= count; s++) {
      out.push([x0 + ((x1 - x0) * s) / count, y0 + ((y1 - y0) * s) / count]);
    }
  }
  return out;
}

function pointRectDistance(
  px: number,
  py: number,
  rect: [number, number, number, number],
): number {
  const dx = Math.max(rect[0] - px, 0, px - (rect[0] + rect[2]));
  const dy = Math.max(rect[1] - py, 0, py - (rect[1] + rect[3]));
  return Math.hypot(dx, dy);
}

type PdfDocState = {
  key: number;
  info: PdfInfo;
};

type PendingAnchor = {
  pageIndex: number;
  /** Anchor a single page frame (zoom), or the whole row (Fit page/width). */
  box?: "page" | "row";
  relX: number;
  relY: number;
  viewX: number;
  viewY: number;
};

type OutlineItem = {
  title: string;
  page: number | null;
  children: OutlineItem[];
};

type SearchRect = [number, number, number, number];

type SearchMatchResult = {
  rects: SearchRect[];
};

type PageSearchResult = {
  page: number;
  has_text: boolean;
  matches: SearchMatchResult[];
};

type FindMatch = {
  page: number;
  rects: SearchRect[];
};

type FindPhase = "idle" | "searching" | "done";

function OutlineList({
  items,
  depth,
  onSelect,
}: {
  items: OutlineItem[];
  depth: number;
  onSelect: (page: number) => void;
}) {
  return (
    <>
      {items.map((item, index) => (
        <div className="contents-node" key={`${depth}-${index}-${item.title}`}>
          <button
            type="button"
            className="contents-item"
            style={{ paddingLeft: `${12 + depth * 14}px` }}
            disabled={item.page === null}
            title={item.title || "(No title)"}
            onClick={() => {
              if (item.page !== null) onSelect(item.page);
            }}
          >
            {item.title || "(No title)"}
          </button>
          {item.children.length > 0 && (
            <OutlineList items={item.children} depth={depth + 1} onSelect={onSelect} />
          )}
        </div>
      ))}
    </>
  );
}

/**
 * One page card in the Contents > Pages tab. The image is rendered lazily by
 * the pane's IntersectionObserver; until then only a page-shaped placeholder
 * is shown, so a 900-page document still opens instantly.
 */
const PageThumb = memo(function PageThumb({
  pageIndex,
  info,
  rotation,
  url,
  active,
  onSelect,
}: {
  pageIndex: number;
  info: { width: number; height: number };
  rotation: number;
  url: string | null;
  active: boolean;
  onSelect: (pageIndex: number) => void;
}) {
  const label = pageIndex + 1;
  const width = Math.max(1, info.width);
  const height = Math.max(1, info.height);
  const quarterTurn = rotation % 180 !== 0;
  // The preview box uses the page's displayed (rotated) aspect. For a quarter
  // turn the unrotated image is made taller than the box, then rotated around
  // its centre so it exactly fills the box without clipping.
  const displayWidth = quarterTurn ? height : width;
  const displayHeight = quarterTurn ? width : height;
  return (
    <button
      type="button"
      className={`thumb-card${active ? " thumb-card--active" : ""}`}
      data-thumb-index={pageIndex}
      aria-current={active ? "page" : undefined}
      aria-label={`Page ${label}`}
      title={`Page ${label}`}
      onClick={() => onSelect(pageIndex)}
    >
      <span
        className="thumb-preview"
        style={{
          aspectRatio: `${displayWidth} / ${displayHeight}`,
        }}
      >
        {url ? (
          <img
            className="thumb-image"
            src={url}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            style={{
              width: quarterTurn ? `${(width / height) * 100}%` : "100%",
              height: quarterTurn ? `${(height / width) * 100}%` : "100%",
              transform: `translate(-50%, -50%) rotate(${rotation}deg)`,
            }}
          />
        ) : (
          <span className="thumb-placeholder" aria-hidden="true" />
        )}
      </span>
      <span className="thumb-number">{label}</span>
    </button>
  );
});

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function deviceScaleForZoom(zoom: number): number {
  return (zoom / 100) * (window.devicePixelRatio || 1);
}

/** Largest page area in PDF points; supersampling is budgeted against it. */
function maxPageArea(info: PdfInfo): number {
  let max = 0;
  for (const page of info.pages) {
    if (page.width > 0 && page.height > 0) {
      max = Math.max(max, page.width * page.height);
    }
  }
  return max;
}

/**
 * Extra render scale on top of the displayed size at low zoom (1 = none).
 * Pages that the region renderer already draws at full device resolution are
 * left alone, and the bitmap size is kept inside SUPERSAMPLE_PIXEL_BUDGET so
 * page turns and scrolling do not get slower.
 */
function supersampleFactorFor(pageArea: number, displayScale: number): number {
  if (!(pageArea > 0) || !(displayScale > 0)) return 1;
  const displayPixels = pageArea * displayScale * displayScale;
  if (displayPixels >= REGION_MODE_PIXEL_THRESHOLD) return 1;
  // Whole multiples only, so the browser's downscale is 1:1 or 2:1 on the
  // device pixel grid and never a fractional resample.
  const byBudget = Math.floor(Math.sqrt(SUPERSAMPLE_PIXEL_BUDGET / displayPixels));
  return clamp(byBudget, 1, SUPERSAMPLE_MAX_FACTOR);
}

function formatScale(scale: number): string {
  return scale.toFixed(3);
}

function pageCacheKey(scaleKey: string, pageIndex: number): string {
  return `${scaleKey}:${pageIndex}`;
}

function presentationCacheKey(scale: number, pageIndex: number): string {
  return `${formatScale(scale)}:${pageIndex}`;
}

function regionCacheKey(
  scaleKey: string,
  pageIndex: number,
  rect: [number, number, number, number],
): string {
  return `${scaleKey}:${pageIndex}:${rect.map((value) => value.toFixed(4)).join(",")}`;
}

/** Binary render_page response: byte 0 is the format code, the rest is image. */
function imageUrlFromResponse(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const formatCode = bytes[0] ?? 2;
  const mime =
    formatCode === 0 ? "image/png" : formatCode === 1 ? "image/jpeg" : "image/webp";
  const blob = new Blob([bytes.subarray(1)], { type: mime });
  return URL.createObjectURL(blob);
}

/**
 * render_page_region sends one image per encoder strip: byte 0 is the format,
 * byte 1 the strip count, then a (width, height, length) triple per strip,
 * then the encoded bytes. The strips are positioned back into one rectangle,
 * so the page can show them in a single update.
 */
function regionImagesFromResponse(
  buffer: ArrayBuffer,
  rect: [number, number, number, number],
): { url: string; rect: [number, number, number, number] }[] {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const formatCode = view.getUint8(0);
  const count = view.getUint8(1);
  const mime =
    formatCode === 0 ? "image/png" : formatCode === 1 ? "image/jpeg" : "image/webp";

  const strips: { height: number; length: number }[] = [];
  let totalHeight = 0;
  for (let index = 0; index < count; index++) {
    const base = 2 + index * 12;
    const height = view.getUint32(base + 4, true);
    const length = view.getUint32(base + 8, true);
    strips.push({ height, length });
    totalHeight += height;
  }

  const parts: { url: string; rect: [number, number, number, number] }[] = [];
  let offset = 2 + count * 12;
  let top = 0;
  for (const strip of strips) {
    const slice = bytes.subarray(offset, offset + strip.length);
    offset += strip.length;
    const url = URL.createObjectURL(new Blob([slice], { type: mime }));
    const topFraction = totalHeight > 0 ? top / totalHeight : 0;
    const heightFraction = totalHeight > 0 ? strip.height / totalHeight : 1;
    parts.push({
      url,
      rect: [rect[0], rect[1] + topFraction * rect[3], rect[2], heightFraction * rect[3]],
    });
    top += strip.height;
  }
  return parts;
}

function nextZoomStep(current: number, direction: 1 | -1): number {
  if (direction > 0) {
    return ZOOM_STEPS.find((step) => step > current + 0.01) ?? MAX_ZOOM;
  }
  return [...ZOOM_STEPS].reverse().find((step) => step < current - 0.01) ?? MIN_ZOOM;
}

/** A page box on screen after rotation: a quarter turn swaps width/height. */
function displaySize(
  page: { width: number; height: number },
  rotation: number,
): { width: number; height: number } {
  return rotation % 180 === 0
    ? { width: page.width, height: page.height }
    : { width: page.height, height: page.width };
}

export type DocViewerProps = {
  /** Backend document handle from open_pdf. */
  docId: number;
  /** Tab id, so presentation callbacks stay stable across re-renders. */
  tabId: number;
  info: PdfInfo;
  /** Full path, used as the key for "remember the last page". */
  filePath: string;
  /** Settings that control how this document opens. */
  settings: { openMode: "fit-page" | "fit-width" | "zoom"; openZoom: number; rememberPage: boolean };
  theme: "light" | "dark";
  onToggleTheme: () => void;
  onOpenSettings: () => void;
  /** Only the tab on screen reacts to keyboard input and pumps renders. */
  active: boolean;
  /** True while the window is in F11 fullscreen (chrome is a hover overlay). */
  fullscreen: boolean;
  /** True while fullscreen chrome (tab strip + toolbar) is revealed on hover. */
  chromeRevealed: boolean;
  /** Toggle the same window fullscreen state as F11. */
  onToggleFullscreen: () => void;
  /** Reports pill drag start/end so F11 hover-reveal pauses while dragging. */
  onPillDragChange: (dragging: boolean, pointer?: { x: number; y: number }) => void;
  /** True while this tab is presenting (single page, read-only). */
  presenting: boolean;
  onPresent: (tabId: number) => void;
  onPresentEnd: () => void;
  /** The toolbar's "Open PDF" always opens another tab (never replaces this one). */
  onOpenNew: () => void;
  /** Reports the active tool so the window can time the F11 hover reveal. */
  onToolChange?: (tool: AnnotationTool) => void;
};

/**
 * One open document. Every open tab keeps its own DocViewer mounted, so page,
 * zoom, rotation, page view, scroll position and ink strokes survive a tab
 * switch without any extra bookkeeping.
 */
function DocViewerComponent({
  docId,
  tabId,
  info,
  filePath,
  settings,
  theme,
  onToggleTheme,
  onOpenSettings,
  active,
  fullscreen,
  chromeRevealed,
  onToggleFullscreen,
  onPillDragChange,
  presenting,
  onPresent,
  onPresentEnd,
  onOpenNew,
  onToolChange,
}: DocViewerProps) {
  const doc = useMemo<PdfDocState>(() => ({ key: docId, info }), [docId, info]);
  const [error, setError] = useState<string | null>(null);
  const [activeTool, setActiveTool] = useState<AnnotationTool>("read");
  const [pillCollapsed, setPillCollapsed] = useState(true);
  const [penOptions, setPenOptions] = useState<PenOptions>(loadPenOptions);
  // Pen options popover: owned here so Esc closes it before any other action.
  const [penOpen, setPenOpen] = useState(false);
  const penOpenRef = useRef(false);
  penOpenRef.current = penOpen;
  const [highlightOptions, setHighlightOptions] =
    useState<HighlightOptions>(loadHighlightOptions);
  const [highlightOpen, setHighlightOpen] = useState(false);
  const highlightOpenRef = useRef(false);
  highlightOpenRef.current = highlightOpen;
  const [selectOptions, setSelectOptions] =
    useState<SelectOptions>(loadSelectOptions);
  const [selectOpen, setSelectOpen] = useState(false);
  const selectOpenRef = useRef(false);
  selectOpenRef.current = selectOpen;
  // Items picked with the select tool: stroke ids plus text-mark ids on one page.
  const [inkSelection, setInkSelection] = useState<{
    page: number;
    ids: string[];
    markIds: number[];
  } | null>(null);
  const inkSelectionRef = useRef(inkSelection);
  inkSelectionRef.current = inkSelection;
  const [shapeOptions, setShapeOptions] = useState<ShapeOptions>(loadShapeOptions);
  const [shapeOpen, setShapeOpen] = useState(false);
  const shapeOpenRef = useRef(false);
  shapeOpenRef.current = shapeOpen;
  const inkEnabled = activeTool !== "read";
  const [visiblePages, setVisiblePages] = useState<number[]>([]);
  const [currentPage, setCurrentPage] = useState(1);
  const [inkVersion, setInkVersion] = useState(0);
  const initialZoomRef = useRef(clamp(settings.openZoom, MIN_ZOOM, MAX_ZOOM));
  const [zoom, setZoom] = useState(initialZoomRef.current);
  const [anchorTick, setAnchorTick] = useState(0);
  const [fitMode, setFitMode] = useState<FitMode>(null);
  // Supersampling is part of the render scale, so the first paint already uses
  // it. The factor is stored so region planning can take it back out.
  const [renderScale, setRenderScale] = useState(() => {
    const display = deviceScaleForZoom(100);
    return display * supersampleFactorFor(maxPageArea(info), display);
  });
  const [rotation, setRotation] = useState(0);
  const [pageView, setPageView] = useState<PageViewMode>("single");
  const [toolbarPinned, setToolbarPinned] = useState(false);
  const [toolbarOpen, setToolbarOpen] = useState(true);
  const [pageInput, setPageInput] = useState("1");
  const [zoomInput, setZoomInput] = useState(() => String(initialZoomRef.current));
  const [, setCacheVersion] = useState(0);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [contentsOpen, setContentsOpen] = useState(false);
  const [contentsTab, setContentsTab] = useState<ContentsTab>("contents");
  const [contentsWidth, setContentsWidth] = useState(CONTENTS_DEFAULT_WIDTH);
  const [thumbSize, setThumbSize] = useState<ThumbSize>(storedThumbSize);
  const [, setThumbVersion] = useState(0);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatches, setFindMatches] = useState<FindMatch[]>([]);
  const [findCurrent, setFindCurrent] = useState(-1);
  const [findPhase, setFindPhase] = useState<FindPhase>("idle");
  const [findNoText, setFindNoText] = useState(false);
  // Presentation mode: its own page index, so leaving it returns to the exact
  // page/zoom/scroll the viewer had before. Rendered at screen resolution.
  const [presPage, setPresPage] = useState(0);
  const [presViewport, setPresViewport] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  const [, setPresVersion] = useState(0);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stackRef = useRef<HTMLDivElement | null>(null);
  const pageElsRef = useRef<HTMLElement[]>([]);
  const observerRef = useRef<IntersectionObserver | null>(null);
  const intersectingRef = useRef<Set<number>>(new Set());
  const observedElsRef = useRef<Set<HTMLElement>>(new Set());
  const scrollRafRef = useRef<number | null>(null);

  const zoomRef = useRef(100);
  const fitModeRef = useRef<FitMode>(null);
  const renderScaleRef = useRef(renderScale);
  const rotationRef = useRef(0);
  const pageViewRef = useRef<PageViewMode>("single");
  const currentPageRef = useRef(1);
  const toolbarPinnedRef = useRef(false);
  const toolbarZoneRef = useRef<HTMLDivElement | null>(null);
  const pageInputFocusedRef = useRef(false);
  const zoomInputElRef = useRef<HTMLInputElement | null>(null);
  const zoomInputFocusedRef = useRef(false);
  const zoomTimerRef = useRef<number | null>(null);
  const zoomSettlingRef = useRef(false);
  const pendingAnchorRef = useRef<PendingAnchor | null>(null);
  const wheelAnchorRef = useRef<PendingAnchor | null>(null);
  const wheelAnchorAtRef = useRef(0);
  const wheelZoomRef = useRef(0);
  const wheelRafRef = useRef<number | null>(null);
  // Pinch preview: the finger position, the transform origin in stack space,
  // the accumulated log scale and the zoom the gesture started from. The page
  // image is scaled with a CSS transform during the gesture (no layout, no
  // re-render) and the real zoom/raster happens once when it settles.
  const pinchPointerRef = useRef<{ x: number; y: number } | null>(null);
  const pinchOriginRef = useRef<{ x: number; y: number } | null>(null);
  const pinchPageAnchorRef = useRef<PendingAnchor | null>(null);
  const pinchLogRef = useRef(0);
  const pinchBaseZoomRef = useRef<number | null>(null);
  const pinchRafRef = useRef<number | null>(null);
  const pinchSettleRef = useRef<number | null>(null);
  // Scale currently painted on the stack; the preview lerps this towards the
  // finger target every frame so zoom glides instead of stepping.
  const pinchScaleRef = useRef(1);

  // Rendered images are keyed by render scale + page. The cache is shared
  // across zoom levels but still capped at MAX_CACHED_PAGES entries.
  const cacheRef = useRef<Map<string, CachedEntry>>(new Map());
  const touchSeqRef = useRef(0);
  const wantedRef = useRef<number[]>([]);
  const failedRef = useRef<Set<string>>(new Set());
  const inFlightRef = useRef(false);
  const docIdRef = useRef(docId);
  const pumpRef = useRef<() => void>(() => {});
  // Last scroll position of this tab, saved while it is on screen and restored
  // when its tab is selected again (a hidden panel has no scroll position).
  const savedScrollRef = useRef({ top: 0, left: 0 });
  // Read inside window-level handlers that must ignore hidden tabs.
  const activeRef = useRef(active);
  activeRef.current = active;
  const fullscreenRef = useRef(fullscreen);
  fullscreenRef.current = fullscreen;
  const presentingRef = useRef(presenting);
  presentingRef.current = presenting;

  // Presentation images are full-screen renders kept by scale + page; the next
  // and previous pages are prefetched so arrow keys feel instant.
  const presCacheRef = useRef<Map<string, string>>(new Map());
  const presTasksRef = useRef<{ index: number; scale: number }[]>([]);
  const presInFlightRef = useRef(false);
  const presFailedRef = useRef<Set<string>>(new Set());
  const presPumpRef = useRef<() => void>(() => {});

  // Contents > Pages tab: one small render at a time, only for cards near the
  // pane viewport. The cache is separate from the page-image cache.
  const pagesBodyRef = useRef<HTMLDivElement | null>(null);
  // Widest render so far per page: an upgrade replaces it (revoking the old
  // URL), and a cache entry is "fresh" when its render width already covers
  // the pixels on screen (css width x devicePixelRatio, DPR capped at 2).
  const thumbCacheRef = useRef<
    Map<number, { url: string; renderWidth: number }>
  >(new Map());
  const thumbSizeRef = useRef<ThumbSize>(thumbSize);
  const thumbVisibleRef = useRef<Set<number>>(new Set());
  const thumbQueueRef = useRef<number[]>([]);
  const thumbFailedRef = useRef<Set<string>>(new Set());
  const thumbInFlightRef = useRef(false);
  const thumbScrollingRef = useRef(false);
  const thumbScrollTimerRef = useRef<number | null>(null);
  const thumbPumpRef = useRef<() => void>(() => {});
  const paneResizeRef = useRef<{ startX: number; startWidth: number } | null>(null);

  // Ink strokes live on the page as normalized vectors, indexed by 0-based page.
  const strokesByPageRef = useRef<Map<number, Stroke[]>>(new Map());
  // Undo/redo keep whole-document snapshots, so drawing, erasing, clearing and
  // text highlights all undo with one step per action.
  const undoStackRef = useRef<InkSnapshot[]>([]);
  const redoStackRef = useRef<InkSnapshot[]>([]);
  // Snapshot captured when an eraser gesture starts; pushed only on first hit.
  const pendingEraseSnapshotRef = useRef<InkSnapshot | null>(null);
  // Erasing mutates the stroke refs directly and asks for at most one redraw
  // per animation frame, so a fast drag never queues React renders.
  const inkBumpRafRef = useRef<number | null>(null);
  // Region of each page that an erase changed since the last frame, plus the
  // bus that tells the pages to repaint it without re-rendering the viewer.
  const inkDirtyRef = useRef<Map<number, [number, number, number, number]>>(new Map());
  const inkBusRef = useRef(createInkBus());
  const drawingRef = useRef(false);
  const inkEnabledRef = useRef(false);

  const findInputRef = useRef<HTMLInputElement | null>(null);
  const findMatchesRef = useRef<FindMatch[]>([]);
  const findCurrentRef = useRef(-1);
  const searchGenRef = useRef(0);
  // Per-open-document knowledge of which pages contain extractable text.
  const pageHasTextRef = useRef<Map<number, boolean>>(new Map());

  const pageCount = doc.info.page_count;

  // This tab's own bookmark outline (loaded once for the document).
  useEffect(() => {
    let cancelled = false;
    invoke<OutlineItem[]>("get_outline", { docId })
      .then((items) => {
        if (!cancelled) setOutline(items);
      })
      .catch((outlineErr) => {
        if (!cancelled) console.error("get_outline failed:", outlineErr);
      });
    return () => {
      cancelled = true;
    };
  }, [docId]);

  // Closing this tab frees its rendered image blobs.
  useEffect(
    () => () => {
      for (const entry of cacheRef.current.values()) {
        URL.revokeObjectURL(entry.data.url);
      }
      cacheRef.current.clear();
    },
    [],
  );

  // A page can sit inside a row (two-page view), so offsetTop alone is not the
  // position inside the scrolling stack. Sum the offsets up the tree.
  const topInStack = useCallback((el: HTMLElement): number => {
    let top = 0;
    let node: HTMLElement | null = el;
    const stack = stackRef.current;
    while (node && node !== stack) {
      top += node.offsetTop;
      node = node.offsetParent as HTMLElement | null;
    }
    return top;
  }, []);

  const computeCurrentPage = useCallback(() => {
    const root = scrollRef.current;
    const els = pageElsRef.current;
    if (!root || els.length === 0) return 1;
    const center = root.scrollTop + root.clientHeight / 2;
    let lo = 0;
    let hi = els.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const el = els[mid];
      if (topInStack(el) + el.offsetHeight < center) lo = mid + 1;
      else hi = mid;
    }
    const index = Number(els[lo].dataset.pageIndex ?? lo);
    return index + 1;
  }, [topInStack]);

  const handleScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const next = computeCurrentPage();
      currentPageRef.current = next;
      setCurrentPage((prev) => (prev === next ? prev : next));
      regionRefreshRef.current();
    });
  }, [computeCurrentPage]);

  // Scrolling the viewer (never a toolbar button) tucks the toolbar away.
  const toolbarHasTextFocus = useCallback((): boolean => {
    const active = document.activeElement as HTMLElement | null;
    return !!active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA");
  }, []);

  const handleViewerScroll = useCallback(() => {
    if (!activeRef.current) return;
    const root = scrollRef.current;
    if (root) {
      savedScrollRef.current = { top: root.scrollTop, left: root.scrollLeft };
    }
    handleScroll();
    if (toolbarPinnedRef.current) return;
    // Do not yank the toolbar away while the page box is being typed into.
    if (toolbarHasTextFocus()) return;
    setToolbarOpen(false);
  }, [handleScroll, toolbarHasTextFocus]);

  useEffect(
    () => () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    },
    [],
  );

  useEffect(
    () => () => {
      if (zoomTimerRef.current !== null) {
        window.clearTimeout(zoomTimerRef.current);
        zoomTimerRef.current = null;
      }
      if (wheelRafRef.current !== null) {
        cancelAnimationFrame(wheelRafRef.current);
        wheelRafRef.current = null;
      }
    },
    [],
  );

  const cancelPendingWheelZoom = useCallback(() => {
    if (wheelRafRef.current !== null) {
      cancelAnimationFrame(wheelRafRef.current);
      wheelRafRef.current = null;
    }
    if (pinchRafRef.current !== null) {
      cancelAnimationFrame(pinchRafRef.current);
      pinchRafRef.current = null;
    }
    if (pinchSettleRef.current !== null) {
      window.clearTimeout(pinchSettleRef.current);
      pinchSettleRef.current = null;
    }
    if (stackRef.current && pinchBaseZoomRef.current !== null) {
      stackRef.current.style.transform = "translateX(0px)";
      stackRef.current.style.transformOrigin = "";
    }
    pinchPointerRef.current = null;
    pinchOriginRef.current = null;
    pinchPageAnchorRef.current = null;
    pinchLogRef.current = 0;
    pinchBaseZoomRef.current = null;
    pinchScaleRef.current = 1;
    wheelZoomRef.current = 0;
  }, []);

  // Capture the page point under a screen position before changing zoom.
  const captureAnchorAt = useCallback(
    (clientX: number, clientY: number, pageIndex?: number): PendingAnchor | null => {
      const root = scrollRef.current;
      const els = pageElsRef.current;
      if (!root || els.length === 0) return null;

      let el: HTMLElement | null =
        pageIndex !== undefined ? (els[pageIndex] ?? null) : null;
      if (!el) {
        for (const candidate of els) {
          const rect = candidate.getBoundingClientRect();
          if (
            clientX >= rect.left &&
            clientX <= rect.right &&
            clientY >= rect.top &&
            clientY <= rect.bottom
          ) {
            el = candidate;
            break;
          }
        }
      }
      if (!el) {
        const centerIndex = Math.min(els.length - 1, computeCurrentPage() - 1);
        el = els[centerIndex] ?? els[0];
      }
      if (!el) return null;

      const rootRect = root.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;

      return {
        pageIndex: Number(el.dataset.pageIndex ?? 0),
        relX: clamp((clientX - rect.left) / rect.width, 0, 1),
        relY: clamp((clientY - rect.top) / rect.height, 0, 1),
        viewX: clientX - rootRect.left,
        viewY: clientY - rootRect.top,
      };
    },
    [computeCurrentPage],
  );

  const captureViewportCenterAnchor = useCallback(
    (pageIndex?: number): PendingAnchor | null => {
      const root = scrollRef.current;
      if (!root) return null;
      const rect = root.getBoundingClientRect();
      return captureAnchorAt(
        rect.left + root.clientWidth / 2,
        rect.top + root.clientHeight / 2,
        pageIndex,
      );
    },
    [captureAnchorAt],
  );

  // Used by Fit page: after zooming, centre the whole row (both pages in
  // two-page view) in the viewport, not just one page of the row.
  const capturePageCenterAnchor = useCallback(
    (pageIndex: number): PendingAnchor | null => {
      const root = scrollRef.current;
      const el = pageElsRef.current[pageIndex];
      if (!root || !el) return null;
      const row = (el.closest(".page-row") as HTMLElement | null) ?? el;
      const rect = row.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      return {
        pageIndex,
        box: "row",
        relX: 0.5,
        relY: 0.5,
        viewX: root.clientWidth / 2,
        viewY: root.clientHeight / 2,
      };
    },
    [],
  );

  // Used by Fit width: keep the whole row horizontally centred while keeping
  // the reading point at the viewport centre vertically.
  const captureFitWidthAnchor = useCallback(
    (pageIndex: number): PendingAnchor | null => {
      const root = scrollRef.current;
      const el = pageElsRef.current[pageIndex];
      if (!root || !el) return null;
      const row = (el.closest(".page-row") as HTMLElement | null) ?? el;
      const rect = row.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const rootRect = root.getBoundingClientRect();
      const viewX = root.clientWidth / 2;
      const viewY = root.clientHeight / 2;
      return {
        pageIndex,
        box: "row",
        relX: clamp((rootRect.left + viewX - rect.left) / rect.width, 0, 1),
        relY: clamp((rootRect.top + viewY - rect.top) / rect.height, 0, 1),
        viewX,
        viewY,
      };
    },
    [],
  );

  // Pages nearest the viewport centre are requested first, regardless of
  // whether they are above or below the current scroll position.
  const prioritizeWanted = useCallback(
    (indices: number[]): number[] => {
      const root = scrollRef.current;
      const els = pageElsRef.current;
      if (!root || els.length === 0) return [...indices].sort((a, b) => a - b);
      const center = root.scrollTop + root.clientHeight / 2;
      const distance = (index: number) => {
        const el = els[index];
        if (!el) return Number.POSITIVE_INFINITY;
        return Math.abs(topInStack(el) + el.offsetHeight / 2 - center);
      };
      return [...indices].sort((a, b) => {
        const da = distance(a);
        const db = distance(b);
        if (da !== db) return da - db;
        return a - b;
      });
    },
    [topInStack],
  );

  // Visible pages plus two pages on each side. pump() re-reads this before
  // every request, so a fast scroll replaces the old queue instead of growing it.
  const rebuildWanted = useCallback(() => {
    const count = pageElsRef.current.length;
    if (count === 0) {
      wantedRef.current = [];
      return;
    }
    const visible = Array.from(intersectingRef.current)
      .filter((index) => index >= 0 && index < count)
      .sort((a, b) => a - b);
    const anchor = visible.length
      ? visible
      : [Math.min(count - 1, Math.max(0, computeCurrentPage() - 1))];
    const first = Math.max(0, anchor[0] - RENDER_AHEAD_PAGES);
    const last = Math.min(count - 1, anchor[anchor.length - 1] + RENDER_AHEAD_PAGES);
    const wanted: number[] = [];
    for (let index = first; index <= last; index++) wanted.push(index);
    wantedRef.current = prioritizeWanted(wanted);
  }, [computeCurrentPage, prioritizeWanted]);

  // ---- High-zoom sharpening -------------------------------------------------
  // Above REGION_MODE_PIXEL_THRESHOLD a page is never rendered as one huge
  // bitmap. Instead the part of the page that is on screen is rendered at full
  // resolution (one image, so the page goes from stretched preview to sharp in
  // a single step), then the rest of the page follows as background tiles.
  // Results are keyed by scale + rectangle and dropped when the zoom changes.
  const [regionVersion, setRegionVersion] = useState(0);
  const regionCacheRef = useRef<Map<string, RegionEntry>>(new Map());
  const regionTasksRef = useRef<RegionTask[]>([]);
  const regionInFlightRef = useRef(false);
  const regionFailedRef = useRef<Set<string>>(new Set());
  const regionPumpRef = useRef<() => void>(() => {});
  const regionRefreshRef = useRef<() => void>(() => {});

  const regionModeForPage = useCallback(
    (pageIndex: number): boolean => {
      const page = doc.info.pages[pageIndex];
      if (!page || page.width <= 0 || page.height <= 0) return false;
      // Decided on the displayed device pixels, so a supersampled low zoom
      // stays a normal full-page render even though its bitmap is larger.
      const display = deviceScaleForZoom(zoomRef.current);
      return page.width * display * page.height * display > REGION_MODE_PIXEL_THRESHOLD;
    },
    [doc],
  );

  // The visible part of a page frame, expressed in unrotated page coordinates
  // (0..1). Rotation is undone around the frame centre, so the rectangle lines
  // up with the page surface that the CSS rotation later puts on screen.
  const visiblePageRegion = useCallback(
    (el: HTMLElement): [number, number, number, number] | null => {
      const root = scrollRef.current;
      const surface = el.querySelector<HTMLElement>(".page-surface");
      if (!root || !surface) return null;
      const rootRect = root.getBoundingClientRect();
      const frameRect = el.getBoundingClientRect();
      const surfaceWidth = surface.clientWidth;
      const surfaceHeight = surface.clientHeight;
      if (
        frameRect.width <= 0 ||
        frameRect.height <= 0 ||
        surfaceWidth <= 0 ||
        surfaceHeight <= 0
      ) {
        return null;
      }

      const left = Math.max(frameRect.left, rootRect.left);
      const top = Math.max(frameRect.top, rootRect.top);
      const right = Math.min(frameRect.right, rootRect.left + root.clientWidth);
      const bottom = Math.min(frameRect.bottom, rootRect.top + root.clientHeight);
      if (right <= left || bottom <= top) return null;

      const centerX = frameRect.left + frameRect.width / 2;
      const centerY = frameRect.top + frameRect.height / 2;
      const radians = (-rotationRef.current * Math.PI) / 180;
      const cos = Math.cos(radians);
      const sin = Math.sin(radians);
      const toPage = (clientX: number, clientY: number): [number, number] => {
        const dx = clientX - centerX;
        const dy = clientY - centerY;
        return [
          (dx * cos - dy * sin) / surfaceWidth + 0.5,
          (dx * sin + dy * cos) / surfaceHeight + 0.5,
        ];
      };

      let minX = 1;
      let minY = 1;
      let maxX = 0;
      let maxY = 0;
      for (const [x, y] of [
        toPage(left, top),
        toPage(right, top),
        toPage(right, bottom),
        toPage(left, bottom),
      ]) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }

      const marginX = REGION_MARGIN_CSS / surfaceWidth;
      const marginY = REGION_MARGIN_CSS / surfaceHeight;
      minX = clamp(minX - marginX, 0, 1);
      minY = clamp(minY - marginY, 0, 1);
      maxX = clamp(maxX + marginX, 0, 1);
      maxY = clamp(maxY + marginY, 0, 1);
      if (maxX - minX < 0.002 || maxY - minY < 0.002) return null;
      return [minX, minY, maxX - minX, maxY - minY];
    },
    [],
  );

  // A cached region at the same scale that already contains the wanted
  // rectangle makes a new render unnecessary (idea borrowed from OharaPDF's
  // viewport region "covers" check; no code copied).
  const regionCoversViewport = useCallback(
    (
      pageIndex: number,
      scaleKey: string,
      rect: [number, number, number, number],
    ): boolean => {
      const epsilon = 0.0005;
      for (const entry of regionCacheRef.current.values()) {
        if (entry.pageIndex !== pageIndex || entry.scaleKey !== scaleKey) continue;
        if (
          rect[0] >= entry.rect[0] - epsilon &&
          rect[1] >= entry.rect[1] - epsilon &&
          rect[0] + rect[2] <= entry.rect[0] + entry.rect[2] + epsilon &&
          rect[1] + rect[3] <= entry.rect[1] + entry.rect[3] + epsilon
        ) {
          return true;
        }
      }
      return false;
    },
    [],
  );

  // In region mode a page may never have a full-page image (for example after
  // jumping straight to a page at high zoom). A small, cheap full-page render
  // gives it an instant preview instead of a white placeholder while the sharp
  // region is being prepared.
  const previewRequestedRef = useRef<Set<string>>(new Set());
  const previewCandidatesRef = useRef<number[]>([]);
  const ensurePagePreview = useCallback(
    (pageIndex: number): boolean => {
      const key = `${docId}:${pageIndex}`;
      if (previewRequestedRef.current.has(key)) return false;
      for (const entry of cacheRef.current.values()) {
        if (entry.pageIndex === pageIndex) return false;
      }
      const page = doc.info.pages[pageIndex];
      if (!page) return false;
      previewRequestedRef.current.add(key);
      const previewScale = clamp(520 / Math.max(1, page.width, page.height), 0.05, 1);
      const previewKey = formatScale(previewScale);
      const generation = docIdRef.current;
      invoke<ArrayBuffer>("render_page", {
        docId,
        index: pageIndex,
        scale: previewScale,
        format: "webp",
      })
        .then((buffer) => {
          if (docIdRef.current !== generation) return;
          const url = imageUrlFromResponse(buffer);
          cacheRef.current.set(pageCacheKey(previewKey, pageIndex), {
            data: { url },
            lastUsed: ++touchSeqRef.current,
            pageIndex,
            scaleKey: previewKey,
            scale: previewScale,
          });
          setCacheVersion((version) => version + 1);
        })
        .catch((err) => {
          if (docIdRef.current !== generation) return;
          console.error(`preview page ${pageIndex + 1} failed:`, err);
        })
        .finally(() => {
          regionPumpRef.current();
        });
      return true;
    },
    [doc, docId],
  );

  const rebuildRegionWanted = useCallback(() => {
    const scale = renderScaleRef.current;
    const scaleKey = formatScale(scale);
    const count = pageElsRef.current.length;
    const tasks: RegionTask[] = [];

    if (count > 0) {
      const roundRect = (
        rect: [number, number, number, number],
      ): [number, number, number, number] =>
        rect.map((value) => Math.round(value * 10000) / 10000) as [
          number,
          number,
          number,
          number,
        ];

      const visible = Array.from(intersectingRef.current)
        .filter((index) => index >= 0 && index < count)
        .sort((a, b) => a - b);
      const targets = visible.length
        ? visible
        : [Math.min(count - 1, Math.max(0, currentPageRef.current - 1))];
      const covered = new Map<number, [number, number, number, number]>();

      // Visible pages first: one sharp region per page, covering the viewport.
      for (const pageIndex of targets.slice(0, 3)) {
        if (!regionModeForPage(pageIndex)) continue;
        previewCandidatesRef.current.push(pageIndex);
        const el = pageElsRef.current[pageIndex];
        if (!el) continue;
        const region = visiblePageRegion(el);
        if (!region) continue;
        const rect = roundRect(region);
        covered.set(pageIndex, rect);
        if (regionCoversViewport(pageIndex, scaleKey, rect)) continue;
        tasks.push({
          key: regionCacheKey(scaleKey, pageIndex, rect),
          pageIndex,
          rect,
          scale,
          scaleKey,
          priority: 0,
        });
      }

      // The rest of the page being read, as tiles, so scrolling inside it is
      // sharp without another visible refinement step.
      const current = clamp(currentPageRef.current - 1, 0, count - 1);
      if (regionModeForPage(current)) {
        const page = doc.info.pages[current];
        const widthCss = page.width * scale;
        const heightCss = page.height * scale;
        const cols = Math.max(1, Math.ceil(widthCss / REGION_TILE_TARGET_PX));
        const rows = Math.max(1, Math.ceil(heightCss / REGION_TILE_TARGET_PX));
        const currentEl = pageElsRef.current[current];
        const visibleRect =
          covered.get(current) ?? (currentEl ? visiblePageRegion(currentEl) : null);
        const coveredByViewport = (
          rect: [number, number, number, number],
        ): boolean =>
          !!visibleRect &&
          rect[0] >= visibleRect[0] - 0.0005 &&
          rect[1] >= visibleRect[1] - 0.0005 &&
          rect[0] + rect[2] <= visibleRect[0] + visibleRect[2] + 0.0005 &&
          rect[1] + rect[3] <= visibleRect[1] + visibleRect[3] + 0.0005;

        let added = 0;
        for (let row = 0; row < rows && added < REGION_REST_TILES; row++) {
          for (let col = 0; col < cols && added < REGION_REST_TILES; col++) {
            const rect = roundRect([col / cols, row / rows, 1 / cols, 1 / rows]);
            if (coveredByViewport(rect)) continue;
            tasks.push({
              key: regionCacheKey(scaleKey, current, rect),
              pageIndex: current,
              rect,
              scale,
              scaleKey,
              priority: 1,
            });
            added++;
          }
        }
      }
    }

    regionTasksRef.current = tasks.sort((a, b) => a.priority - b.priority);
  }, [doc, regionCoversViewport, regionModeForPage, visiblePageRegion]);

  // One region render at a time, visible area before background tiles.
  const pumpRegions = useCallback(() => {
    if (regionInFlightRef.current) return;
    const scaleKey = formatScale(renderScaleRef.current);
    const cache = regionCacheRef.current;
    const task = regionTasksRef.current.find(
      (candidate) =>
        candidate.scaleKey === scaleKey &&
        !cache.has(candidate.key) &&
        !regionFailedRef.current.has(candidate.key),
    );
    if (!task) {
      // Sharp regions always go first; a small preview for a page that has no
      // image at all is only requested once the queue is empty.
      while (previewCandidatesRef.current.length > 0) {
        const candidate = previewCandidatesRef.current.shift() as number;
        if (ensurePagePreview(candidate)) break;
      }
      return;
    }

    const generation = docIdRef.current;
    regionInFlightRef.current = true;
    invoke<ArrayBuffer>("render_page_region", {
      docId,
      index: task.pageIndex,
      scale: task.scale,
      x: task.rect[0],
      y: task.rect[1],
      width: task.rect[2],
      height: task.rect[3],
      format: "webp",
    })
      .then((buffer) => {
        if (docIdRef.current !== generation) return;
        // Zoom changed while PDFium was rendering: drop the result instead of
        // showing a picture at the wrong scale.
        if (formatScale(renderScaleRef.current) !== task.scaleKey) return;

        const parts = regionImagesFromResponse(buffer, task.rect);
        cache.set(task.key, {
          parts,
          pageIndex: task.pageIndex,
          scaleKey: task.scaleKey,
          rect: task.rect,
        });

        // Evict the oldest region that is not part of the current plan.
        const wantedKeys = new Set(
          regionTasksRef.current.map((candidate) => candidate.key),
        );
        while (cache.size > MAX_CACHED_REGIONS) {
          let victim: string | null = null;
          for (const key of cache.keys()) {
            if (!wantedKeys.has(key)) {
              victim = key;
              break;
            }
          }
          if (victim === null) break;
          const entry = cache.get(victim);
          cache.delete(victim);
          if (entry) for (const part of entry.parts) URL.revokeObjectURL(part.url);
        }
        setRegionVersion((version) => version + 1);
      })
      .catch((err) => {
        if (docIdRef.current !== generation) return;
        if (formatScale(renderScaleRef.current) !== task.scaleKey) return;
        regionFailedRef.current.add(task.key);
        console.error(`render_page_region page ${task.pageIndex + 1} failed:`, err);
      })
      .finally(() => {
        regionInFlightRef.current = false;
        regionPumpRef.current();
      });
  }, [docId, ensurePagePreview]);

  useEffect(() => {
    regionPumpRef.current = pumpRegions;
  }, [pumpRegions]);

  useEffect(() => {
    regionRefreshRef.current = () => {
      rebuildRegionWanted();
      regionPumpRef.current();
    };
  }, [rebuildRegionWanted]);

  const clearRegions = useCallback(() => {
    for (const entry of regionCacheRef.current.values()) {
      for (const part of entry.parts) URL.revokeObjectURL(part.url);
    }
    regionCacheRef.current.clear();
    regionFailedRef.current.clear();
    regionTasksRef.current = [];
    setRegionVersion((version) => version + 1);
  }, []);

  // Region images die with the tab.
  useEffect(
    () => () => {
      for (const entry of regionCacheRef.current.values()) {
        for (const part of entry.parts) URL.revokeObjectURL(part.url);
      }
      regionCacheRef.current.clear();
    },
    [],
  );

  // Window size changes move the page under the viewport; re-plan regions.
  useEffect(() => {
    const onResize = () => regionRefreshRef.current();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Largest page area of this document, used to budget the low-zoom supersample.
  const pageAreaRef = useRef(maxPageArea(info));
  // Render scale for a zoom: displayed device pixels plus the low-zoom
  // supersample factor. Every render and cache key goes through this.
  const renderScaleForZoom = useCallback((value: number): number => {
    const display = deviceScaleForZoom(value);
    return display * supersampleFactorFor(pageAreaRef.current, display);
  }, []);

  const settleZoomRender = useCallback(() => {
    zoomSettlingRef.current = false;
    wheelAnchorRef.current = null;
    wheelAnchorAtRef.current = 0;
    const scale = renderScaleForZoom(zoomRef.current);
    const scaleChanged =
      formatScale(renderScaleRef.current) !== formatScale(scale);
    renderScaleRef.current = scale;
    failedRef.current.clear();
    // Regions belong to one scale only; at a new scale they would be blurry.
    if (scaleChanged) clearRegions();
    setRenderScale(scale);
    rebuildWanted();
    pumpRef.current();
    // Regions need the re-flowed page geometry; plan them after the DOM has
    // the new page size (the zoom anchor effect also refreshes them).
    window.requestAnimationFrame(() => {
      rebuildRegionWanted();
      regionPumpRef.current();
    });
  }, [clearRegions, rebuildRegionWanted, rebuildWanted, renderScaleForZoom]);

  const changeZoom = useCallback(
    (
      requestedZoom: number,
      options?: { fit?: FitMode; anchor?: PendingAnchor | null; immediate?: boolean },
    ) => {
      const nextZoom = clamp(requestedZoom, MIN_ZOOM, MAX_ZOOM);
      const fitWasProvided = options !== undefined && "fit" in options;
      const nextFit = fitWasProvided ? (options?.fit ?? null) : fitModeRef.current;

      if (fitWasProvided) {
        fitModeRef.current = nextFit;
        setFitMode(nextFit);
      }

      const zoomChanged = Math.abs(nextZoom - zoomRef.current) >= 0.001;

      if (!zoomChanged) {
        // Fit page/width can be clicked again at the same zoom (for example
        // after scrolling); still re-apply its anchor to bring the current
        // row back into view. The layout effect listens to anchorTick.
        if (options?.anchor) {
          pendingAnchorRef.current = options.anchor;
          setAnchorTick((tick) => tick + 1);
        }
        return;
      }

      if (options?.anchor) pendingAnchorRef.current = options.anchor;
      zoomRef.current = nextZoom;
      setZoom(nextZoom);

      if (zoomTimerRef.current !== null) {
        window.clearTimeout(zoomTimerRef.current);
        zoomTimerRef.current = null;
      }

      if (options?.immediate) {
        settleZoomRender();
        return;
      }

      zoomSettlingRef.current = true;
      zoomTimerRef.current = window.setTimeout(() => {
        zoomTimerRef.current = null;
        settleZoomRender();
      }, ZOOM_RENDER_DEBOUNCE_MS);
    },
    [settleZoomRender],
  );

  // One render_page request at a time. Rendering is paused while a zoom
  // gesture is still settling, so wheel zoom sends only one request at the end.
  const pump = useCallback(() => {
    if (inFlightRef.current || zoomSettlingRef.current) return;
    const generation = docIdRef.current;
    if (generation === 0) return;

    rebuildWanted();
    const cache = cacheRef.current;
    const failed = failedRef.current;
    const scale = renderScaleRef.current;
    const scaleKey = formatScale(scale);
    const index = wantedRef.current.find((i) => {
      const key = pageCacheKey(scaleKey, i);
      return (
        !cache.has(key) &&
        !failed.has(key) &&
        !regionModeForPage(i)
      );
    });
    if (index === undefined) return;

    const requestKey = pageCacheKey(scaleKey, index);
    inFlightRef.current = true;
    const ipcStart = performance.now();
    invoke<ArrayBuffer>("render_page", { docId, index, scale, format: "webp" })
      .then((buffer) => {
        if (docIdRef.current !== generation) return;

        const rendered: RenderedPage = { url: imageUrlFromResponse(buffer) };
        console.log(
          `render_page[${index}] at ${scaleKey}x: ${(performance.now() - ipcStart).toFixed(1)} ms (render+encode+IPC)`,
        );

        // A fast scroll or a zoom change may have made this request obsolete
        // while PDFium was rendering it. Drop the result rather than filling
        // the cache with pages that are no longer near the viewport.
        rebuildWanted();
        const currentScaleKey = formatScale(renderScaleRef.current);
        if (
          currentScaleKey !== scaleKey ||
          !wantedRef.current.includes(index)
        ) {
          URL.revokeObjectURL(rendered.url);
          console.log(
            `render_page[${index}] at ${scaleKey}x dropped (stale, current ${currentScaleKey}x)`,
          );
          return;
        }

        cache.set(requestKey, {
          data: rendered,
          lastUsed: ++touchSeqRef.current,
          pageIndex: index,
          scaleKey,
          scale,
        });

        // Keep at most 20 rendered pages across all zoom levels; drop the
        // least-recently-used entry that is not wanted at the current scale.
        while (cache.size > MAX_CACHED_PAGES) {
          const wantedKeys = new Set(
            wantedRef.current.map((i) =>
              pageCacheKey(formatScale(renderScaleRef.current), i),
            ),
          );
          // While a new zoom is still rendering, the visible pages may be
          // showing their newest old-scale image. Protect that one too so the
          // temporary scaled image does not blink away.
          for (const pageIndex of intersectingRef.current) {
            let newestKey: string | null = null;
            let newestUsed = -1;
            for (const [key, entry] of cache) {
              if (entry.pageIndex === pageIndex && entry.lastUsed > newestUsed) {
                newestUsed = entry.lastUsed;
                newestKey = key;
              }
            }
            if (newestKey) wantedKeys.add(newestKey);
          }

          let victimKey: string | null = null;
          let victimUsed = Infinity;
          for (const [key, entry] of cache) {
            if (!wantedKeys.has(key) && entry.lastUsed < victimUsed) {
              victimUsed = entry.lastUsed;
              victimKey = key;
            }
          }
          if (victimKey === null) break;
          const victim = cache.get(victimKey);
          cache.delete(victimKey);
          if (victim) URL.revokeObjectURL(victim.data.url);
          console.log(
            `page cache: evicted page ${(victim?.pageIndex ?? 0) + 1} at ${victim?.scaleKey ?? "?"}x`,
          );
        }

        setCacheVersion((v) => v + 1);
      })
      .catch((err) => {
        if (docIdRef.current !== generation) return;
        rebuildWanted();
        const currentScaleKey = formatScale(renderScaleRef.current);
        if (
          currentScaleKey !== scaleKey ||
          !wantedRef.current.includes(index)
        ) {
          return;
        }
        failed.add(requestKey);
        console.error(`render_page[${index}] at ${scaleKey}x failed:`, err);
        setError(`Page ${index + 1}: ${String(err)}`);
      })
      .finally(() => {
        inFlightRef.current = false;
        pumpRef.current();
      });
  }, [rebuildWanted, regionModeForPage]);

  useEffect(() => {
    pumpRef.current = pump;
  }, [pump]);

  // Visible pages define a +/- RENDER_AHEAD_PAGES window, ordered nearest-first.
  useEffect(() => {
    rebuildWanted();

    const displayScaleKey = formatScale(renderScaleForZoom(zoomRef.current));
    for (const index of visiblePages) {
      const entry =
        cacheRef.current.get(pageCacheKey(displayScaleKey, index)) ??
        Array.from(cacheRef.current.values())
          .filter((candidate) => candidate.pageIndex === index)
          .sort((a, b) => b.lastUsed - a.lastUsed)[0];
      if (entry) entry.lastUsed = ++touchSeqRef.current;
    }

    pumpRef.current();
    regionRefreshRef.current();
  }, [doc, visiblePages, rebuildWanted]);

  // Pages that keep a real PageView mounted (visible pages plus a margin).
  const livePages = useMemo(() => {
    const count = doc.info.pages.length;
    const set = new Set<number>();
    if (count === 0) return set;
    const first = visiblePages.length > 0 ? visiblePages[0] : currentPage - 1;
    const last =
      visiblePages.length > 0 ? visiblePages[visiblePages.length - 1] : currentPage - 1;
    for (
      let index = Math.max(0, first - LIVE_PAGE_WINDOW);
      index <= Math.min(count - 1, last + LIVE_PAGE_WINDOW);
      index++
    ) {
      set.add(index);
    }
    return set;
  }, [doc, visiblePages, currentPage]);

  // ---- Text selection and links -------------------------------------------
  // Text boxes and link boxes come from PDFium per page (normalized page
  // coordinates), so selection and links are exact at any zoom, rotation and
  // page view. Only live pages are fetched; a scanned page simply reports
  // has_text = false and gets no text layer.
  const textCacheRef = useRef<Map<number, PageText>>(new Map());
  const linkCacheRef = useRef<Map<number, PageLinkBox[]>>(new Map());
  const textRequestedRef = useRef<Set<number>>(new Set());
  const [, setPageTextVersion] = useState(0);
  const [selection, setSelection] = useState<TextSelection | null>(null);
  const selectionRef = useRef<TextSelection | null>(null);
  const [copiedToast, setCopiedToast] = useState(false);

  useEffect(() => {
    if (!active) return;
    for (const index of livePages) {
      if (textRequestedRef.current.has(index)) continue;
      textRequestedRef.current.add(index);
      const generation = docIdRef.current;
      invoke<PageText>("get_page_text", { docId, index })
        .then((result) => {
          if (docIdRef.current !== generation) return;
          textCacheRef.current.set(index, result);
          setPageTextVersion((version) => version + 1);
        })
        .catch((error) => {
          console.error(`get_page_text(${index + 1}) failed:`, error);
        });
      invoke<PageLinkBox[]>("get_page_links", { docId, index })
        .then((result) => {
          if (docIdRef.current !== generation) return;
          linkCacheRef.current.set(index, result);
          setPageTextVersion((version) => version + 1);
        })
        .catch((error) => {
          console.error(`get_page_links(${index + 1}) failed:`, error);
        });
    }
  }, [active, docId, livePages]);

  const analysisCacheRef = useRef<WeakMap<PageText, TextAnalysis>>(new WeakMap());
  const textDragRef = useRef<{
    mode: "char" | "word" | "sentence";
    anchorPage: number;
    anchorFrom: number;
    anchorTo: number;
    anchorPoint: TextPoint;
  } | null>(null);
  // Edge auto-scroll is owned here, not by a PageView, so it keeps running
  // while the start page scrolls out of view and can always be stopped by the
  // document-level pointerup/blur/Esc guards.
  const autoScrollPointerRef = useRef<{ x: number; y: number } | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const autoScrollLastRef = useRef(0);
  const updateSelectionDragRef = useRef<(clientX: number, clientY: number) => void>(
    () => {},
  );
  const autoScrollTickRef = useRef<(now: number) => void>(() => {});

  const analysisForPage = useCallback(
    (page: number): TextAnalysis | null => {
      const pageText = textCacheRef.current.get(page);
      const info = doc.info.pages[page];
      if (!pageText || !info || pageText.chars.length === 0) return null;
      let analysis = analysisCacheRef.current.get(pageText);
      if (!analysis) {
        analysis = createTextAnalysis(pageText.chars, info);
        analysisCacheRef.current.set(pageText, analysis);
      }
      return analysis;
    },
    [doc],
  );

  const commitSelection = useCallback((next: TextSelection) => {
    selectionRef.current = next;
    setSelection(next);
  }, []);

  const stopAutoScroll = useCallback(() => {
    if (autoScrollRafRef.current !== null) {
      window.cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
    autoScrollPointerRef.current = null;
  }, []);

  const clearSelection = useCallback(() => {
    stopAutoScroll();
    textDragRef.current = null;
    if (!selectionRef.current) return;
    selectionRef.current = null;
    setSelection(null);
  }, [stopAutoScroll]);

  // ---- Text-snapped highlights and their floating colour popup ------------
  const [textMarks, setTextMarks] = useState<TextMark[]>([]);
  const [markPopup, setMarkPopup] = useState<{
    /** Mark group being recoloured, or null for a fresh selection. */
    id: number | null;
    color: string;
    /** Which kind the popup is offering; the two red rules are their own kinds. */
    kind: "highlight" | "underline" | "wavy";
    x: number;
    y: number;
    boxes: { page: number; rects: [number, number, number, number][] }[];
  } | null>(null);
  const markPopupRef = useRef(markPopup);
  markPopupRef.current = markPopup;
  // Custom colour card under the text-mark popup, closed with the popup.
  const [markPicker, setMarkPicker] = useState(false);
  useEffect(() => {
    if (!markPopup) setMarkPicker(false);
  }, [markPopup]);
  const markIdRef = useRef(1);
  const textMarksRef = useRef<TextMark[]>(textMarks);
  textMarksRef.current = textMarks;

  // ---- Undo / redo snapshots ---------------------------------------------
  // Every action pushes the state it started from, so one undo reverts exactly
  // one draw, erase, clear, highlight add/remove or colour change.
  const snapshotNow = useCallback(
    (): InkSnapshot => ({
      strokes: new Map(
        [...strokesByPageRef.current].map(([page, list]) => [page, list.slice()]),
      ),
      marks: textMarksRef.current.slice(),
    }),
    [],
  );

  const applySnapshot = useCallback((snap: InkSnapshot) => {
    strokesByPageRef.current.clear();
    for (const [page, list] of snap.strokes) {
      strokesByPageRef.current.set(page, list.slice());
    }
    const marks = snap.marks.slice();
    textMarksRef.current = marks;
    setTextMarks(marks);
    setMarkPopup(null);
    setInkVersion((version) => version + 1);
  }, []);

  const pushUndo = useCallback((snap: InkSnapshot) => {
    const stack = undoStackRef.current;
    stack.push(snap);
    if (stack.length > 100) stack.shift();
    redoStackRef.current = [];
  }, []);

  const handleUndo = useCallback(() => {
    if (drawingRef.current) return;
    const snap = undoStackRef.current.pop();
    if (!snap) return;
    redoStackRef.current.push(snapshotNow());
    applySnapshot(snap);
    // Snapshots restore whole arrays, so item handles would point at objects
    // that are no longer on the page.
    setInkSelection(null);
  }, [applySnapshot, snapshotNow]);

  const handleRedo = useCallback(() => {
    if (drawingRef.current) return;
    const snap = redoStackRef.current.pop();
    if (!snap) return;
    undoStackRef.current.push(snapshotNow());
    applySnapshot(snap);
    setInkSelection(null);
  }, [applySnapshot, snapshotNow]);

  // ---- Eraser -------------------------------------------------------------
  const bumpInk = useCallback(() => {
    if (inkBumpRafRef.current !== null) return;
    inkBumpRafRef.current = window.requestAnimationFrame(() => {
      inkBumpRafRef.current = null;
      for (const [page, rect] of inkDirtyRef.current) {
        // Stored as a min/max box; the pages expect [x, y, width, height].
        inkBusRef.current.emit(page, [
          rect[0],
          rect[1],
          Math.max(0.001, rect[2] - rect[0]),
          Math.max(0.001, rect[3] - rect[1]),
        ]);
      }
      inkDirtyRef.current.clear();
    });
  }, []);

  const beginErase = useCallback(() => {
    pendingEraseSnapshotRef.current = snapshotNow();
  }, [snapshotNow]);

  const eraseSegment = useCallback(
    (pageIndex: number, points: PagePoint[], radiusNorm: number) => {
      let changed = false;
      // Dense samples make one gesture a continuous sweep instead of dots at
      // the mouse events.
      const samples = sampleErasePath(points, radiusNorm);

      const list = strokesByPageRef.current.get(pageIndex);
      // Bounds of the whole swept path, so far-away strokes are rejected with
      // four comparisons instead of a full distance test.
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const [x, y] of samples) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      // A stroke's bounds are its centreline, so the pad has to include half the
      // painted width: a sweep that only touches the outer half of a wide
      // highlighter still has to reach the distance test below.
      const near = (
        box: [number, number, number, number] | null,
        pad = radiusNorm,
      ): boolean => {
        if (!box) return false;
        return !(
          box[0] > maxX + pad ||
          box[2] < minX - pad ||
          box[1] > maxY + pad ||
          box[3] < minY - pad
        );
      };
      let dirtyBox: [number, number, number, number] | null = null;
      const grow = (box: [number, number, number, number] | null): void => {
        if (!box) return;
        if (!dirtyBox) {
          dirtyBox = [box[0], box[1], box[2], box[3]];
          return;
        }
        dirtyBox[0] = Math.min(dirtyBox[0], box[0]);
        dirtyBox[1] = Math.min(dirtyBox[1], box[1]);
        dirtyBox[2] = Math.max(dirtyBox[2], box[2]);
        dirtyBox[3] = Math.max(dirtyBox[3], box[3]);
      };
      // The swept path itself always needs repainting.
      grow([minX - radiusNorm, minY - radiusNorm, maxX + radiusNorm, maxY + radiusNorm]);

      // One rule for every item: the moment the contact path touches it, the
      // whole item goes. Nothing is split, so nothing can leave a fragment.
      if (list) {
        const next: Stroke[] = [];
        for (const stroke of list) {
          if (!near(strokeBounds(stroke), radiusNorm + strokeHalfWidthNorm(stroke))) {
            next.push(stroke);
            continue;
          }
          if (strokeTouchesEraser(stroke, samples, radiusNorm)) {
            changed = true;
            // The bounds are the centreline; the repaint has to cover the
            // painted half-width too, or the stroke's edges stay on the layer.
            const bounds = strokeBounds(stroke);
            if (bounds) {
              const pad = strokeHalfWidthNorm(stroke);
              grow([bounds[0] - pad, bounds[1] - pad, bounds[2] + pad, bounds[3] + pad]);
            }
            continue;
          }
          next.push(stroke);
        }
        if (changed) {
          if (next.length > 0) strokesByPageRef.current.set(pageIndex, next);
          else strokesByPageRef.current.delete(pageIndex);
        }
      }

      // Text-snapped highlights count as highlighter ink. A mark stores its
      // boxes per axis (each 0..1 of its own axis) while the eraser path is
      // normalized by page width, so y and h are scaled by the page ratio
      // before any distance test; otherwise a mark below the top of the page
      // is never hit and text highlights cannot be erased.
      if (textMarksRef.current.length > 0) {
        const pageInfo = doc?.info.pages[pageIndex];
        const quarterTurn = rotation % 180 !== 0;
        const aspect =
          pageInfo && pageInfo.width > 0 && pageInfo.height > 0
            ? quarterTurn
              ? pageInfo.width / pageInfo.height
              : pageInfo.height / pageInfo.width
            : 1;
        const toWidth = (
          rect: [number, number, number, number],
        ): [number, number, number, number] => [
          rect[0],
          rect[1] * aspect,
          rect[2],
          rect[3] * aspect,
        ];
        {
          const hitIds = new Set<number>();
          for (const mark of textMarksRef.current) {
            if (mark.page !== pageIndex) continue;
            const touches = mark.rects.some((axisRect) => {
              const rect = toWidth(axisRect);
              if (!near([rect[0], rect[1], rect[0] + rect[2], rect[1] + rect[3]])) {
                return false;
              }
              grow([rect[0], rect[1], rect[0] + rect[2], rect[1] + rect[3]]);
              return samples.some(
                ([sx, sy]) => pointRectDistance(sx, sy, rect) <= radiusNorm,
              );
            });
            if (touches) hitIds.add(mark.id);
          }
          if (hitIds.size > 0) {
            const next = textMarksRef.current.filter((mark) => !hitIds.has(mark.id));
            textMarksRef.current = next;
            setTextMarks(next);
            changed = true;
          }
        }
      }

      if (changed) {
        const snap = pendingEraseSnapshotRef.current;
        pendingEraseSnapshotRef.current = null;
        if (snap) pushUndo(snap);
        const box = dirtyBox as [number, number, number, number] | null;
        if (box) {
          const pad = 0.01;
          const previous = inkDirtyRef.current.get(pageIndex);
          inkDirtyRef.current.set(
            pageIndex,
            previous
              ? [
                  Math.min(previous[0], box[0]) - pad,
                  Math.min(previous[1], box[1]) - pad,
                  Math.max(previous[2], box[2]) + pad,
                  Math.max(previous[3], box[3]) + pad,
                ]
              : [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad],
          );
        }
        bumpInk();
      }
    },
    [pushUndo, bumpInk, doc, rotation],
  );

  const openSelectionPopup = useCallback(() => {
    if (inkEnabledRef.current || !selectionRef.current) return;
    const panel = document.querySelector(".tab-panel--active");
    if (!panel) return;
    const byPage = new Map<number, [number, number, number, number][]>();
    let last: DOMRect | null = null;
    for (const box of panel.querySelectorAll<HTMLElement>(".text-selection")) {
      const frame = box.closest<HTMLElement>(".page-frame[data-page-index]");
      const page = frame ? Number(frame.dataset.pageIndex) : NaN;
      if (!frame || Number.isNaN(page)) continue;
      const left = parseFloat(box.style.left);
      const top = parseFloat(box.style.top);
      const width = parseFloat(box.style.width);
      const height = parseFloat(box.style.height);
      if (![left, top, width, height].every(Number.isFinite)) continue;
      const list = byPage.get(page);
      const rect: [number, number, number, number] = [
        left / 100,
        top / 100,
        width / 100,
        height / 100,
      ];
      if (list) list.push(rect);
      else byPage.set(page, [rect]);
      const rectNow = box.getBoundingClientRect();
      if (!last || rectNow.bottom > last.bottom || rectNow.right > last.right) {
        last = rectNow;
      }
    }
    if (byPage.size === 0) return;
    const anchor = last;
    const popW = 320;
    const x = anchor
      ? Math.max(8, Math.min(anchor.right + 10, window.innerWidth - popW - 8))
      : 8;
    const y = anchor
      ? Math.max(8, Math.min(anchor.top - 6, window.innerHeight - 64))
      : 8;
    setMarkPopup({
      id: null,
      color: HIGHLIGHT_COLORS[0].value,
      kind: "highlight",
      x,
      y,
      boxes: [...byPage].map(([page, rects]) => ({ page, rects })),
    });
  }, []);

  const applyMarkColor = useCallback(
    (color: string) => {
      const popup = markPopupRef.current;
      if (!popup) return;
      if (popup.id !== null) {
        const current = textMarksRef.current.find((mark) => mark.id === popup.id);
        if (current?.color === color && (current.kind ?? "highlight") === "highlight") {
          setMarkPopup(null);
          return;
        }
        pushUndo(snapshotNow());
        const next = textMarksRef.current.map((mark) =>
          mark.id === popup.id
            ? { ...mark, kind: "highlight" as const, color }
            : mark,
        );
        textMarksRef.current = next;
        setTextMarks(next);
      } else {
        const id = markIdRef.current++;
        pushUndo(snapshotNow());
        const next: TextMark[] = [
          ...textMarksRef.current,
          ...popup.boxes.map((box) => ({
            id,
            page: box.page,
            rects: box.rects,
            color,
            kind: "highlight" as const,
          })),
        ];
        textMarksRef.current = next;
        setTextMarks(next);
        clearSelection();
      }
      setMarkPopup(null);
    },
    [clearSelection, pushUndo, snapshotNow],
  );

  /** Apply a red rule (underline or wavy underline) to the whole selection. */
  const applyMarkKind = useCallback(
    (kind: "underline" | "wavy") => {
      const popup = markPopupRef.current;
      if (!popup) return;
      if (popup.id !== null) {
        const current = textMarksRef.current.find((mark) => mark.id === popup.id);
        if ((current?.kind ?? "highlight") === kind) {
          setMarkPopup(null);
          return;
        }
        pushUndo(snapshotNow());
        const next = textMarksRef.current.map((mark) =>
          mark.id === popup.id
            ? { ...mark, kind, color: UNDERLINE_COLOR }
            : mark,
        );
        textMarksRef.current = next;
        setTextMarks(next);
      } else {
        const id = markIdRef.current++;
        pushUndo(snapshotNow());
        const next: TextMark[] = [
          ...textMarksRef.current,
          ...popup.boxes.map((box) => ({
            id,
            page: box.page,
            rects: box.rects,
            color: UNDERLINE_COLOR,
            kind,
          })),
        ];
        textMarksRef.current = next;
        setTextMarks(next);
        clearSelection();
      }
      setMarkPopup(null);
    },
    [clearSelection, pushUndo, snapshotNow],
  );

  const removeMark = useCallback(() => {
    const popup = markPopupRef.current;
    if (!popup || popup.id === null) return;
    pushUndo(snapshotNow());
    const next = textMarksRef.current.filter((mark) => mark.id !== popup.id);
    textMarksRef.current = next;
    setTextMarks(next);
    setMarkPopup(null);
  }, [pushUndo, snapshotNow]);

  const showExistingMarkPopup = useCallback(
    (mark: TextMark, clientX: number, clientY: number) => {
      const x = Math.max(8, Math.min(clientX + 14, window.innerWidth - 328));
      const y = Math.max(8, Math.min(clientY + 14, window.innerHeight - 64));
      setMarkPopup({
        id: mark.id,
        color: mark.color,
        kind: mark.kind ?? "highlight",
        x,
        y,
        boxes: [],
      });
    },
    [],
  );

  // A popup is dismissed by pressing anywhere outside it.
  useEffect(() => {
    if (!markPopup) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest(".text-mark-popup")) return;
      setMarkPopup(null);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [markPopup]);

  /**
   * Resolve the character or word/sentence block under a viewport point on any
   * live page, so a drag can continue across page boundaries and gaps.
   */
  const hitTestText = useCallback(
    (
      clientX: number,
      clientY: number,
      mode: "char" | "word" | "sentence",
    ): { page: number; index: number; from: number; to: number } | null => {
      const root = scrollRef.current;
      if (!root) return null;
      const frames = root.querySelectorAll<HTMLElement>(".page-frame[data-page-index]");
      let bestSurface: HTMLElement | null = null;
      let bestPage = -1;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const frame of frames) {
        const page = Number(frame.dataset.pageIndex);
        if (Number.isNaN(page)) continue;
        const pageText = textCacheRef.current.get(page);
        if (!pageText || pageText.chars.length === 0) continue;
        const surface = frame.querySelector<HTMLElement>(".page-surface");
        if (!surface) continue;
        const rect = frame.getBoundingClientRect();
        const dx =
          clientX < rect.left
            ? rect.left - clientX
            : clientX > rect.right
              ? clientX - rect.right
              : 0;
        const dy =
          clientY < rect.top
            ? rect.top - clientY
            : clientY > rect.bottom
              ? clientY - rect.bottom
              : 0;
        const distance = Math.hypot(dx, dy);
        if (distance < bestDistance) {
          bestDistance = distance;
          bestSurface = surface;
          bestPage = page;
          if (distance === 0) break;
        }
      }
      if (!bestSurface || bestPage < 0) return null;
      const mapping = mappingFor(bestSurface, rotation);
      if (!mapping) return null;
      const dx = clientX - mapping.centerX;
      const dy = clientY - mapping.centerY;
      const localX = dx * mapping.cos + dy * mapping.sin + mapping.width / 2;
      const localY = -dx * mapping.sin + dy * mapping.cos + mapping.height / 2;
      const analysis = analysisForPage(bestPage);
      if (!analysis) return null;
      const index = analysis.charIndexAt(localX / mapping.width, localY / mapping.height);
      if (index < 0) return null;
      if (mode === "char") return { page: bestPage, index, from: index, to: index };
      const [from, to] =
        mode === "sentence" ? analysis.sentenceRange(index) : analysis.wordRangeNear(index);
      return { page: bestPage, index, from, to };
    },
    [analysisForPage, rotation],
  );

  const beginTextSelection = useCallback(
    (page: number, index: number, mode: "char" | "word" | "sentence") => {
      stopAutoScroll();
      const analysis = analysisForPage(page);
      const pageText = textCacheRef.current.get(page);
      if (!analysis || !pageText || index < 0 || index >= pageText.chars.length) {
        textDragRef.current = null;
        return;
      }
      let from = index;
      let to = index;
      if (mode !== "char") {
        const range =
          mode === "sentence" ? analysis.sentenceRange(index) : analysis.wordRangeNear(index);
        from = range[0];
        to = range[1];
      }
      const anchorPoint: TextPoint =
        mode === "char" ? { page, index } : { page, index: from };
      textDragRef.current = {
        mode,
        anchorPage: page,
        anchorFrom: from,
        anchorTo: to,
        anchorPoint,
      };
      commitSelection({
        start: { page, index: from },
        end: { page, index: to },
        anchor: anchorPoint,
      });
    },
    [analysisForPage, commitSelection, stopAutoScroll],
  );

  const updateAutoScroll = useCallback(
    (clientX: number, clientY: number) => {
      if (!textDragRef.current) {
        stopAutoScroll();
        return;
      }
      const root = scrollRef.current;
      if (!root) {
        stopAutoScroll();
        return;
      }
      const rect = root.getBoundingClientRect();
      const zone = Math.min(EDGE_SCROLL_ZONE_PX, Math.max(1, rect.height * 0.25));
      if (clientY < rect.top + zone || clientY > rect.bottom - zone) {
        autoScrollPointerRef.current = { x: clientX, y: clientY };
        if (autoScrollRafRef.current === null) {
          autoScrollLastRef.current = performance.now();
          autoScrollRafRef.current = window.requestAnimationFrame((time) =>
            autoScrollTickRef.current(time),
          );
        }
      } else {
        stopAutoScroll();
      }
    },
    [stopAutoScroll],
  );

  const updateTextSelectionDrag = useCallback(
    (clientX: number, clientY: number) => {
      const drag = textDragRef.current;
      if (!drag) return;
      // Keep scrolling even while the pointer is over a blank margin or gutter
      // where no character can be hit; the next page will reach the pointer.
      updateAutoScroll(clientX, clientY);
      const hit = hitTestText(clientX, clientY, drag.mode);
      if (!hit) return;
      if (drag.mode === "char") {
        const { start, end } = normalizeTextRange(drag.anchorPoint, {
          page: hit.page,
          index: hit.index,
        });
        commitSelection({ start, end, anchor: drag.anchorPoint });
        return;
      }
      const anchorStart: TextPoint = { page: drag.anchorPage, index: drag.anchorFrom };
      const anchorEnd: TextPoint = { page: drag.anchorPage, index: drag.anchorTo };
      const hitStart: TextPoint = { page: hit.page, index: hit.from };
      const hitEnd: TextPoint = { page: hit.page, index: hit.to };
      const start = compareTextPoints(anchorStart, hitStart) <= 0 ? anchorStart : hitStart;
      const end = compareTextPoints(anchorEnd, hitEnd) >= 0 ? anchorEnd : hitEnd;
      commitSelection({ start, end, anchor: drag.anchorPoint });
    },
    [commitSelection, hitTestText, updateAutoScroll],
  );
  updateSelectionDragRef.current = updateTextSelectionDrag;

  autoScrollTickRef.current = (now: number) => {
    autoScrollRafRef.current = null;
    const pointer = autoScrollPointerRef.current;
    if (!pointer || !textDragRef.current) {
      autoScrollPointerRef.current = null;
      return;
    }
    const root = scrollRef.current;
    if (!root) {
      autoScrollPointerRef.current = null;
      return;
    }
    const rect = root.getBoundingClientRect();
    const zone = Math.min(EDGE_SCROLL_ZONE_PX, Math.max(1, rect.height * 0.25));
    let direction = 0;
    let depth = 0;
    if (pointer.y < rect.top + zone) {
      direction = -1;
      depth = (rect.top + zone - pointer.y) / zone;
    } else if (pointer.y > rect.bottom - zone) {
      direction = 1;
      depth = (pointer.y - (rect.bottom - zone)) / zone;
    }
    if (direction === 0) {
      autoScrollPointerRef.current = null;
      return;
    }
    depth = Math.max(0, Math.min(1, depth));
    const elapsed = Math.min(
      0.05,
      Math.max(0.001, (now - autoScrollLastRef.current) / 1000),
    );
    autoScrollLastRef.current = now;
    const speed =
      EDGE_SCROLL_MIN_SPEED +
      (EDGE_SCROLL_MAX_SPEED - EDGE_SCROLL_MIN_SPEED) * depth * depth;
    const maxTop = Math.max(0, root.scrollHeight - root.clientHeight);
    const before = root.scrollTop;
    const next = Math.max(0, Math.min(maxTop, before + direction * speed * elapsed));
    if (next !== before) root.scrollTop = next;
    // The page moved under the fixed pointer; extend the selection again.
    updateSelectionDragRef.current(pointer.x, pointer.y);
    if (
      textDragRef.current &&
      autoScrollPointerRef.current &&
      autoScrollRafRef.current === null
    ) {
      autoScrollRafRef.current = window.requestAnimationFrame((time) =>
        autoScrollTickRef.current(time),
      );
    }
  };

  const endTextSelectionDrag = useCallback(() => {
    stopAutoScroll();
    textDragRef.current = null;
    // Let the selection boxes paint, then offer the colour popup beside them.
    window.setTimeout(() => openSelectionPopup(), 0);
  }, [stopAutoScroll, openSelectionPopup]);

  const extendSelectionTo = useCallback(
    (page: number, index: number) => {
      stopAutoScroll();
      const current = selectionRef.current;
      if (!current) return;
      const anchor = current.anchor;
      const { start, end } = normalizeTextRange(anchor, { page, index });
      commitSelection({ start, end, anchor });
    },
    [commitSelection, stopAutoScroll],
  );

  // A pointerup/cancel/blur anywhere (even outside the app or on another page
  // after focus changes) must stop the drag and its auto-scroll immediately.
  useEffect(() => {
    const stop = () => {
      stopAutoScroll();
      textDragRef.current = null;
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") stop();
    };
    window.addEventListener("pointerup", stop, true);
    window.addEventListener("pointercancel", stop, true);
    window.addEventListener("blur", stop);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerup", stop, true);
      window.removeEventListener("pointercancel", stop, true);
      window.removeEventListener("blur", stop);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [stopAutoScroll]);

  useEffect(() => () => stopAutoScroll(), [stopAutoScroll]);

  // Pen choices apply to the next stroke only; finished strokes keep the
  // values they were drawn with.
  useEffect(() => {
    savePenOptions(penOptions);
  }, [penOptions]);
  useEffect(() => {
    saveHighlightOptions(highlightOptions);
  }, [highlightOptions]);

  useEffect(() => {
    saveShapeOptions(shapeOptions);
  }, [shapeOptions]);

  useEffect(() => {
    saveSelectOptions(selectOptions);
  }, [selectOptions]);

  // Any full ink change (draw, undo, clear) repaints every page through the
  // normal prop path; the erase bus only carries the clipped regions.
  useEffect(() => {
    if (inkDirtyRef.current.size > 0) inkDirtyRef.current.clear();
  }, [inkVersion]);

  // The window needs the active tab's tool to time the F11 hover reveal
  // (drawing tools wait longer than Read-only).
  useEffect(() => {
    if (active) onToolChange?.(activeTool);
  }, [active, activeTool, onToolChange]);

  // Switching tools from the floating pill (and Esc returning to Read-only).
  // Read-only keeps a text selection; drawing tools clear it so the ink canvas
  // is never blocked by selection highlight boxes.
  const applyTool = useCallback(
    (next: AnnotationTool) => {
      if (drawingRef.current) return;
      if (next !== "read") clearSelection();
      if (next !== "pen") setPenOpen(false);
      if (next !== "highlighter") setHighlightOpen(false);
      if (next !== "shape") setShapeOpen(false);
      if (next !== "select") {
        setSelectOpen(false);
        setInkSelection(null);
      }
      inkEnabledRef.current = next !== "read";
      setActiveTool(next);
      setPillCollapsed(next === "read");
    },
    [clearSelection],
  );

  /** Selected text across pages, with newlines at line and page breaks. */
  const selectionText = useCallback((): string | null => {
    const current = selectionRef.current;
    if (!current) return null;
    const parts: string[] = [];
    for (let page = current.start.page; page <= current.end.page; page++) {
      const pageText = textCacheRef.current.get(page);
      if (!pageText || pageText.chars.length === 0) continue;
      const analysis = analysisForPage(page);
      if (!analysis) continue;
      // Visual order, not extraction order: headings and captions that PDFium
      // reports out of sequence still copy where they appear on the page.
      const text = selectedPageText(
        pageText.chars,
        analysis,
        page === current.start.page ? current.start.index : null,
        page === current.end.page ? current.end.index : null,
      );
      if (text) parts.push(text);
    }
    return parts.length > 0 ? parts.join("\n") : null;
  }, [analysisForPage]);

  const copySelection = useCallback(() => {
    const text = selectionText();
    if (!text) return;
    // A hidden textarea + execCommand works inside WebView2 without a clipboard
    // permission prompt and keeps Ctrl+C behaviour familiar.
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    document.body.removeChild(area);
    if (ok) {
      setCopiedToast(true);
      window.setTimeout(() => setCopiedToast(false), 900);
    }
    console.log(`copy: ${text.length} chars, ok=${ok}`);
  }, [selectionText]);

  const handleOpenLinkRef = useRef<(link: PageLinkBox) => void>(() => {});
  const handleOpenLink = useCallback((link: PageLinkBox) => {
    handleOpenLinkRef.current(link);
  }, []);

  // Observe which page frames are on screen (root = the scroll container).
  useEffect(() => {
    const root = scrollRef.current;
    const stack = stackRef.current;
    if (!root || !stack) return;

    const els = Array.from(stack.querySelectorAll<HTMLElement>("[data-page-index]"));
    pageElsRef.current = els;

    const initialPage = computeCurrentPage();
    setCurrentPage((prev) => (prev === initialPage ? prev : initialPage));

    intersectingRef.current = new Set();
    const observer = new IntersectionObserver(
      (entries) => {
        if (observerRef.current !== observer) return;
        const set = intersectingRef.current;
        let changed = false;
        for (const entry of entries) {
          const target = entry.target as HTMLElement;
          const index = Number(target.dataset.pageIndex);
          if (Number.isNaN(index)) continue;
          if (entry.isIntersecting) {
            if (!set.has(index)) {
              set.add(index);
              changed = true;
            }
          } else if (set.has(index)) {
            set.delete(index);
            changed = true;
          }
        }
        if (!changed) return;
        setVisiblePages(Array.from(set).sort((a, b) => a - b));
      },
      { root, threshold: 0.01 },
    );
    observerRef.current = observer;
    observedElsRef.current = new Set(els);
    for (const el of els) observer.observe(el);

    return () => {
      observer.disconnect();
      if (observerRef.current === observer) {
        observerRef.current = null;
        observedElsRef.current = new Set();
      }
    };
  }, [doc, pageView, computeCurrentPage]);

  // Pages enter and leave the live window while scrolling, which replaces
  // placeholder boxes with real page views. Subscribe the new elements to the
  // existing observer so they become visible without rebuilding it.
  const livePagesRef = useRef(livePages);
  livePagesRef.current = livePages;
  useEffect(() => {
    const observer = observerRef.current;
    const stack = stackRef.current;
    if (!observer || !stack) return;
    const els = Array.from(stack.querySelectorAll<HTMLElement>("[data-page-index]"));
    pageElsRef.current = els;
    const present = new Set(els);
    for (const el of observedElsRef.current) {
      if (!present.has(el)) {
        observer.unobserve(el);
        observedElsRef.current.delete(el);
      }
    }
    for (const el of els) {
      if (!observedElsRef.current.has(el)) {
        observedElsRef.current.add(el);
        observer.observe(el);
      }
    }
  }, [livePages]);

  // Selecting a tab restores the page it was left on. A hidden panel has no
  // layout of its own, so the scroll offset is restored explicitly and the
  // render queue is rebuilt (the intersection observer may not re-fire).
  const wasActiveRef = useRef(active);
  useLayoutEffect(() => {
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = active;
    if (!active || wasActive) return;

    const root = scrollRef.current;
    const stack = stackRef.current;
    if (!root || !stack) return;

    const els = Array.from(stack.querySelectorAll<HTMLElement>("[data-page-index]"));
    if (els.length > 0) pageElsRef.current = els;
    stack.style.transform = "translateX(0px)";
    root.scrollTop = savedScrollRef.current.top;
    root.scrollLeft = savedScrollRef.current.left;

    const page = computeCurrentPage();
    currentPageRef.current = page;
    setCurrentPage(page);
    // Moving focus here also stops typing (page box, Find) from landing in the
    // tab that is now hidden.
    root.focus({ preventScroll: true });
    rebuildWanted();
    pumpRef.current();
    regionRefreshRef.current();
  }, [active, computeCurrentPage, rebuildWanted]);

  // One thumbnail render at a time. Only cards near the pane viewport are
  // queued, and a fast scroll replaces the queue instead of growing it.
  // Each visible card is first served by a cheap capped-width render, then
  // upgraded in place to a full device-pixel render (css width x DPR).
  // Device pixels a preview needs: its live on-screen width (so a pane
  // wider than the chosen column still gets a sharp render) x DPR (capped
  // at 2), falling back to the chosen size before the card is laid out.
  const thumbNeededWidth = useCallback((index: number): number => {
    const el = pagesBodyRef.current?.querySelector<HTMLElement>(
      `[data-thumb-index="${index}"] .thumb-preview`,
    );
    const cssWidth =
      el && el.clientWidth > 0 ? el.clientWidth : THUMB_SIZES[thumbSizeRef.current];
    const dpr = clamp(window.devicePixelRatio || 1, 1, 2);
    return Math.round(cssWidth * dpr);
  }, []);

  const pumpThumbs = useCallback(() => {
    if (!doc || thumbInFlightRef.current || thumbScrollingRef.current) return;
    const generation = docIdRef.current;
    const index = thumbQueueRef.current.find((candidate) => {
      if (thumbFailedRef.current.has(`${generation}:${candidate}`)) return false;
      const cached = thumbCacheRef.current.get(candidate);
      return !cached || cached.renderWidth < thumbNeededWidth(candidate);
    });
    if (index === undefined) return;
    const info = doc.info.pages[index];
    if (!info) return;

    const cached = thumbCacheRef.current.get(index);
    const neededWidth = thumbNeededWidth(index);
    const preview = !cached;
    const targetWidth = preview
      ? Math.min(THUMB_PREVIEW_RENDER_WIDTH, neededWidth)
      : neededWidth;
    // render_page scale is relative to the page's size in points: at scale 1
    // the bitmap is info.width px wide. For a quarter turn the preview shows
    // the page height across, so cover the widest side.
    const quarterTurn = rotationRef.current % 180 !== 0;
    const acrossPt = quarterTurn
      ? Math.max(info.width, info.height)
      : info.width;
    const scale = clamp(targetWidth / Math.max(1, acrossPt), 0.05, 12);
    thumbInFlightRef.current = true;
    invoke<ArrayBuffer>("render_page", { docId, index, scale, format: "webp" })
      .then((buffer) => {
        if (docIdRef.current !== generation) return;
        const url = imageUrlFromResponse(buffer);
        const previous = thumbCacheRef.current.get(index);
        if (previous) URL.revokeObjectURL(previous.url);
        thumbCacheRef.current.set(index, { url, renderWidth: targetWidth });

        // Keep the newest thumbnails; never evict one that is on screen.
        while (thumbCacheRef.current.size > MAX_CACHED_THUMBS) {
          let victim: number | null = null;
          for (const key of thumbCacheRef.current.keys()) {
            if (!thumbVisibleRef.current.has(key)) {
              victim = key;
              break;
            }
          }
          if (victim === null) break;
          const oldEntry = thumbCacheRef.current.get(victim);
          if (oldEntry) URL.revokeObjectURL(oldEntry.url);
          thumbCacheRef.current.delete(victim);
        }
        setThumbVersion((version) => version + 1);
        // A fresh preview is followed by its sharp upgrade, right away.
        if (preview && targetWidth < neededWidth) {
          thumbPumpRef.current();
        }
      })
      .catch((err) => {
        if (docIdRef.current !== generation) return;
        thumbFailedRef.current.add(`${generation}:${index}`);
        // A failed upgrade keeps the cheap preview on screen.
        if (!preview) console.error(`thumbnail[${index}] sharp upgrade failed:`, err);
        else console.error(`thumbnail[${index}] failed:`, err);
      })
      .finally(() => {
        thumbInFlightRef.current = false;
        thumbPumpRef.current();
      });
  }, [doc, docId, thumbNeededWidth]);

  useEffect(() => {
    thumbPumpRef.current = pumpThumbs;
  }, [pumpThumbs]);

  // A bigger chosen size (or dragging the pane wider than the grid, moving
  // to another display) needs sharper renders for what is on screen; the
  // cached previews stay visible while the sharp versions load. The choice
  // itself is remembered across restarts.
  useEffect(() => {
    thumbSizeRef.current = thumbSize;
    try {
      window.localStorage.setItem(THUMB_SIZE_STORAGE_KEY, thumbSize);
    } catch {
      // Storage unavailable: the choice still applies to this session.
    }
    thumbQueueRef.current = Array.from(thumbVisibleRef.current).sort((a, b) => a - b);
    setThumbVersion((version) => version + 1);
    thumbPumpRef.current();
  }, [thumbSize]);

  // Pane resize / display change: requeue whatever is on screen so previews
  // that no longer cover their (possibly wider) box get a sharp render.
  useEffect(() => {
    if (!contentsOpen || contentsTab !== "pages") return;
    const wanted = Array.from(thumbVisibleRef.current).sort((a, b) => a - b);
    const stale = wanted.some((index) => {
      const cached = thumbCacheRef.current.get(index);
      return !cached || cached.renderWidth < thumbNeededWidth(index);
    });
    if (!stale) return;
    thumbQueueRef.current = wanted;
    thumbPumpRef.current();
  }, [contentsWidth, contentsOpen, contentsTab, thumbNeededWidth]);

  // Render thumbnails only for cards that are actually visible inside the
  // sidebar's own scroll container.
  useEffect(() => {
    if (!doc || !contentsOpen || contentsTab !== "pages") return;
    const root = pagesBodyRef.current;
    if (!root) return;
    const cards = Array.from(
      root.querySelectorAll<HTMLElement>("[data-thumb-index]"),
    );
    thumbVisibleRef.current = new Set();
    thumbQueueRef.current = [];

    const rebuildQueue = () => {
      const current = currentPageRef.current - 1;
      thumbQueueRef.current = Array.from(thumbVisibleRef.current).sort((a, b) => {
        if (a === current) return -1;
        if (b === current) return 1;
        return a - b;
      });
      thumbPumpRef.current();
    };

    const observer = new IntersectionObserver(
      (entries) => {
        const set = thumbVisibleRef.current;
        let changed = false;
        for (const entry of entries) {
          const target = entry.target as HTMLElement;
          const index = Number(target.dataset.thumbIndex);
          if (Number.isNaN(index)) continue;
          if (entry.isIntersecting) {
            if (!set.has(index)) {
              set.add(index);
              changed = true;
            }
          } else if (set.has(index)) {
            set.delete(index);
            changed = true;
          }
        }
        if (changed) rebuildQueue();
      },
      { root, rootMargin: THUMB_ROOT_MARGIN, threshold: 0.01 },
    );
    for (const card of cards) observer.observe(card);

    // While the thumbnail list is moving, only update the queue; start
    // rendering after the scroll settles. This keeps slow PDFium renders from
    // competing with the scroll and filling the cache with pages skipped past.
    const onScroll = () => {
      thumbScrollingRef.current = true;
      if (thumbScrollTimerRef.current !== null) {
        window.clearTimeout(thumbScrollTimerRef.current);
      }
      thumbScrollTimerRef.current = window.setTimeout(() => {
        thumbScrollTimerRef.current = null;
        thumbScrollingRef.current = false;
        rebuildQueue();
      }, 180);
    };
    root.addEventListener("scroll", onScroll, { passive: true });

    return () => {
      observer.disconnect();
      root.removeEventListener("scroll", onScroll);
      if (thumbScrollTimerRef.current !== null) {
        window.clearTimeout(thumbScrollTimerRef.current);
        thumbScrollTimerRef.current = null;
      }
      thumbScrollingRef.current = false;
      thumbVisibleRef.current = new Set();
      thumbQueueRef.current = [];
    };
  }, [doc, contentsOpen, contentsTab, thumbSize, contentsWidth]);

  // Opening the Pages tab jumps to the thumbnail of the page being read.
  useLayoutEffect(() => {
    if (!doc || !contentsOpen || contentsTab !== "pages") return;
    const root = pagesBodyRef.current;
    if (!root) return;
    const card = root.querySelector<HTMLElement>(
      `[data-thumb-index="${currentPageRef.current - 1}"]`,
    );
    if (!card) return;
    const rootRect = root.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    const margin = 10;
    if (cardRect.top < rootRect.top + margin) {
      root.scrollTop += cardRect.top - rootRect.top - margin;
    } else if (cardRect.bottom > rootRect.bottom - margin) {
      root.scrollTop += cardRect.bottom - rootRect.bottom + margin;
    }
  }, [doc, contentsOpen, contentsTab, thumbSize]);

  useEffect(
    () => () => {
      for (const entry of thumbCacheRef.current.values()) {
        URL.revokeObjectURL(entry.url);
      }
      thumbCacheRef.current.clear();
    },
    [],
  );

  // Apply a pending zoom anchor after the new page sizes are laid out. This is
  // what keeps the cursor point (or the page at viewport centre) fixed.
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    if (!anchor) return;
    pendingAnchorRef.current = null;

    const root = scrollRef.current;
    const stack = stackRef.current;
    if (!root || !stack) return;
    const page = stack.querySelector<HTMLElement>(
      `[data-page-index="${anchor.pageIndex}"]`,
    );
    if (!page) return;
    const target =
      anchor.box === "row"
        ? ((page.closest(".page-row") as HTMLElement | null) ?? page)
        : page;

    // Clear any previous horizontal nudge before measuring the natural,
    // centred layout.
    stack.style.transform = "translateX(0px)";

    const rootRect = root.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    if (targetRect.width <= 0 || targetRect.height <= 0) return;

    const row = (page.closest(".page-row") as HTMLElement | null) ?? page;
    const rowWidth = row.getBoundingClientRect().width;
    const targetTop = targetRect.top - rootRect.top + root.scrollTop;
    const maxTop = Math.max(0, root.scrollHeight - root.clientHeight);

    if (rowWidth <= root.clientWidth) {
      // The whole row fits the viewer: always keep it exactly centred and
      // leave no horizontal scroll range, even when zooming around the cursor.
      root.scrollLeft = 0;
    } else {
      // The row is wider than the viewer: normal horizontal scrolling keeps
      // the cursor point anchored, as before.
      const targetLeft = targetRect.left - rootRect.left + root.scrollLeft;
      const desiredLeft = anchor.viewX - anchor.relX * targetRect.width;
      const maxLeft = Math.max(0, root.scrollWidth - root.clientWidth);
      root.scrollLeft = clamp(targetLeft - desiredLeft, 0, maxLeft);
    }

    root.scrollTop = clamp(
      targetTop + anchor.relY * targetRect.height - anchor.viewY,
      0,
      maxTop,
    );
    handleScroll();
  }, [zoom, anchorTick, handleScroll]);

  // A freshly mounted tab starts at the top of its own document.
  useLayoutEffect(() => {
    const root = scrollRef.current;
    const stack = stackRef.current;
    if (stack) stack.style.transform = "translateX(0px)";
    if (root) root.focus({ preventScroll: true });
  }, []);

  // Rotating the document or switching the page view re-flows every page, so
  // bring the page that was being read back to the middle of the viewport.
  const layoutModeRef = useRef({ rotation, pageView });
  useLayoutEffect(() => {
    const previous = layoutModeRef.current;
    const changed = previous.rotation !== rotation || previous.pageView !== pageView;
    layoutModeRef.current = { rotation, pageView };
    if (!changed || !doc) return;

    const root = scrollRef.current;
    const stack = stackRef.current;
    if (!root || !stack) return;
    const els = Array.from(stack.querySelectorAll<HTMLElement>("[data-page-index]"));
    pageElsRef.current = els;
    if (els.length === 0) return;

    stack.style.transform = "translateX(0px)";
    const index = Math.min(els.length - 1, Math.max(0, currentPageRef.current - 1));
    const el = els[index];
    if (!el) return;
    const maxTop = Math.max(0, root.scrollHeight - root.clientHeight);
    root.scrollTop = clamp(
      topInStack(el) + el.offsetHeight / 2 - root.clientHeight / 2,
      0,
      maxTop,
    );
    handleScroll();
  }, [doc, rotation, pageView, topInStack, handleScroll]);

  const fitZoomFor = useCallback(
    (mode: FitMode, pageIndex: number, infoOverride?: PdfInfo): number | null => {
      if (!mode) return null;
      const root = scrollRef.current;
      const info = infoOverride ?? doc?.info;
      if (!root || !info || info.page_count <= 0) return null;
      if (root.clientWidth <= 0 || root.clientHeight <= 0) return null;

      // Match Edge's PDF fit: the viewport width is used edge to edge, with
      // only the page shadow margins (and the two-page gap) kept free. Every
      // row must fit horizontally so no row can overflow or add a horizontal
      // scrollbar, even in a mixed-size PDF.
      const twoPage = pageViewRef.current === "two";
      const rotationNow = rotationRef.current;
      const viewWidth = root.clientWidth;
      const viewHeight = root.clientHeight;

      let widthZoom = Number.POSITIVE_INFINITY;
      for (let index = 0; index < info.page_count; index += twoPage ? 2 : 1) {
        const first = info.pages[index];
        if (!first || first.width <= 0 || first.height <= 0) continue;
        const firstBox = displaySize(first, rotationNow);
        let rowPagesWidth = firstBox.width;
        let rowGap = 0;
        if (twoPage) {
          const second = info.pages[index + 1];
          if (second && second.width > 0 && second.height > 0) {
            rowPagesWidth += displaySize(second, rotationNow).width;
            rowGap = PAGE_ROW_GAP;
          }
        }
        if (rowPagesWidth <= 0) continue;
        // Page widths and shadow margins scale with zoom; rowGap is fixed.
        // viewWidth = (rowPagesWidth + PAGE_SHADOW_X) * zoom/100 + rowGap
        widthZoom = Math.min(
          widthZoom,
          (Math.max(1, viewWidth - rowGap) / (rowPagesWidth + PAGE_SHADOW_X)) * 100,
        );
      }
      if (!Number.isFinite(widthZoom)) return null;
      if (mode === "width") return clamp(widthZoom, MIN_ZOOM, MAX_ZOOM);

      // Fit page: like Edge, fit the current page height (plus the page's top
      // and bottom shadow) within the viewport, and keep the widest page row
      // within the width as well.
      const currentIndex = clamp(pageIndex, 0, info.page_count - 1);
      const current = info.pages[currentIndex] ?? info.pages[0];
      if (!current || current.width <= 0 || current.height <= 0) return null;
      const currentBox = displaySize(current, rotationNow);
      const heightZoom = (viewHeight / (currentBox.height + PAGE_SHADOW_Y)) * 100;
      return clamp(Math.min(widthZoom, heightZoom), MIN_ZOOM, MAX_ZOOM);
    },
    [doc],
  );

  const handleFit = useCallback(
    (mode: Exclude<FitMode, null>) => {
      cancelPendingWheelZoom();
      wheelAnchorRef.current = null;
      wheelAnchorAtRef.current = 0;

      const apply = (): boolean => {
        const pageIndex = Math.max(0, computeCurrentPage() - 1);
        const nextZoom = fitZoomFor(mode, pageIndex);
        if (nextZoom === null) return false;
        const anchor =
          mode === "page"
            ? capturePageCenterAnchor(pageIndex)
            : captureFitWidthAnchor(pageIndex);
        changeZoom(nextZoom, { fit: mode, anchor, immediate: true });
        return true;
      };

      if (apply()) return;

      // The viewer or the page sizes are not laid out yet (for example the
      // first click right after opening a PDF). Remember the mode, so the fit
      // is applied as soon as the layout exists instead of being dropped.
      fitModeRef.current = mode;
      setFitMode(mode);
      let tries = 0;
      const retry = () => {
        if (apply()) return;
        tries += 1;
        if (tries < 30) window.requestAnimationFrame(retry);
      };
      window.requestAnimationFrame(retry);
    },
    [
      changeZoom,
      cancelPendingWheelZoom,
      capturePageCenterAnchor,
      captureFitWidthAnchor,
      computeCurrentPage,
      fitZoomFor,
    ],
  );

  const stepZoomBy = useCallback(
    (direction: 1 | -1) => {
      const next = nextZoomStep(zoomRef.current, direction);
      if (Math.abs(next - zoomRef.current) < 0.001) return;
      cancelPendingWheelZoom();

      // Rapid +/- clicks are one gesture, same as a Ctrl+wheel burst.
      const now = performance.now();
      if (
        !wheelAnchorRef.current ||
        now - wheelAnchorAtRef.current > ZOOM_RENDER_DEBOUNCE_MS + 250
      ) {
        wheelAnchorRef.current = captureViewportCenterAnchor();
      }
      wheelAnchorAtRef.current = now;
      const anchor = wheelAnchorRef.current;
      changeZoom(next, { fit: null, anchor, immediate: true });
    },
    [changeZoom, cancelPendingWheelZoom, captureViewportCenterAnchor],
  );

  // Rotate the whole document by 90 degrees (page view and ink rotate with it).
  const rotateDocument = useCallback(() => {
    const next = (rotationRef.current + 90) % 360;
    rotationRef.current = next;
    setRotation(next);
  }, []);

  const togglePageView = useCallback(() => {
    const next: PageViewMode = pageViewRef.current === "single" ? "two" : "single";
    pageViewRef.current = next;
    setPageView(next);
  }, []);

  const toggleToolbarPin = useCallback(() => {
    const next = !toolbarPinnedRef.current;
    toolbarPinnedRef.current = next;
    setToolbarPinned(next);
    if (next) setToolbarOpen(true);
  }, []);

  const handleToolbarPointerLeave = useCallback(() => {
    if (toolbarPinnedRef.current) return;
    // Keep the page box from sliding away while it is being typed into.
    if (toolbarHasTextFocus()) return;
    setToolbarOpen(false);
  }, [toolbarHasTextFocus]);

  // Page box: jump to a page number typed by the user.
  const scrollToPage = useCallback(
    (page: number) => {
      const root = scrollRef.current;
      const els = pageElsRef.current;
      if (!root || els.length === 0) return;
      const el = els[clamp(page, 1, els.length) - 1];
      if (!el) return;
      const maxTop = Math.max(0, root.scrollHeight - root.clientHeight);
      root.scrollTop = clamp(topInStack(el) - PAGE_VIEW_TOP_MARGIN, 0, maxTop);
      handleScroll();
    },
    [handleScroll, topInStack],
  );

  // Links: external URLs open in the system browser, internal links jump to
  // their target page. Kept in a ref because this needs scrollToPage.
  useEffect(() => {
    handleOpenLinkRef.current = (link: PageLinkBox) => {
      if (link.url) {
        openUrl(link.url).catch((error) => {
          console.error("openUrl failed:", error);
        });
        return;
      }
      if (typeof link.page === "number") {
        scrollToPage(clamp(link.page + 1, 1, Math.max(1, pageCount)));
      }
    };
  }, [pageCount, scrollToPage]);

  // Bring a search match into view. The page surface is rotated around its
  // centre, so rotate the match's centre offset into frame space first.
  const scrollToMatch = useCallback(
    (match: FindMatch) => {
      const root = scrollRef.current;
      const el = pageElsRef.current[match.page];
      if (!root || !el) return;
      const surface = el.querySelector<HTMLElement>(".page-surface");
      const rect = match.rects[0];
      if (!surface || !rect) {
        scrollToPage(match.page + 1);
        return;
      }

      const surfaceWidth = surface.clientWidth;
      const surfaceHeight = surface.clientHeight;
      if (surfaceWidth <= 0 || surfaceHeight <= 0) {
        scrollToPage(match.page + 1);
        return;
      }
      const centerX = rect[0] + rect[2] / 2;
      const centerY = rect[1] + rect[3] / 2;
      const dx = (centerX - 0.5) * surfaceWidth;
      const dy = (centerY - 0.5) * surfaceHeight;
      const radians = (rotationRef.current * Math.PI) / 180;
      const rotatedX = dx * Math.cos(radians) - dy * Math.sin(radians);
      const rotatedY = dx * Math.sin(radians) + dy * Math.cos(radians);

      const rootRect = root.getBoundingClientRect();
      const frameRect = el.getBoundingClientRect();
      const pointClientX = frameRect.left + frameRect.width / 2 + rotatedX;
      const pointClientY = frameRect.top + frameRect.height / 2 + rotatedY;

      const maxTop = Math.max(0, root.scrollHeight - root.clientHeight);
      const desiredY = rootRect.top + root.clientHeight * 0.38;
      root.scrollTop = clamp(
        root.scrollTop + (pointClientY - desiredY),
        0,
        maxTop,
      );

      const maxLeft = Math.max(0, root.scrollWidth - root.clientWidth);
      const desiredX = rootRect.left + root.clientWidth / 2;
      root.scrollLeft = clamp(
        root.scrollLeft + (pointClientX - desiredX),
        0,
        maxLeft,
      );
      handleScroll();
    },
    [handleScroll, scrollToPage],
  );

  const commitPageInput = useCallback(() => {
    const parsed = Number.parseInt(pageInput, 10);
    const page = clamp(
      Number.isFinite(parsed) ? parsed : currentPageRef.current,
      1,
      Math.max(1, pageCount),
    );
    setPageInput(String(page));
    scrollToPage(page);
  }, [pageCount, pageInput, scrollToPage]);

  // Keep the page box in step with the page at the middle of the viewport,
  // unless the user is typing in it.
  useEffect(() => {
    if (!pageInputFocusedRef.current) setPageInput(String(currentPage));
  }, [currentPage]);

  // Zoom box: type a percentage and press Enter. Clamped to the zoom range;
  // Esc restores the current value. Like the page box, the displayed number
  // follows the real zoom unless the user is typing in it.
  const commitZoomInput = useCallback(() => {
    const parsed = Number.parseInt(zoomInput, 10);
    const value = Number.isFinite(parsed) ? parsed : Math.round(zoomRef.current);
    const next = clamp(value, MIN_ZOOM, MAX_ZOOM);
    // Committing hands focus back to the viewer, so the box follows the zoom
    // again (for example after Fit page) instead of keeping the typed text.
    zoomInputFocusedRef.current = false;
    zoomInputElRef.current?.blur();
    setZoomInput(String(Math.round(next)));
    if (Math.abs(next - zoomRef.current) < 0.001) return;
    cancelPendingWheelZoom();
    const anchor = captureViewportCenterAnchor();
    changeZoom(next, { fit: null, anchor, immediate: true });
  }, [cancelPendingWheelZoom, captureViewportCenterAnchor, changeZoom, zoomInput]);

  useEffect(() => {
    if (!zoomInputFocusedRef.current) setZoomInput(String(Math.round(zoom)));
  }, [zoom]);

  const closeFind = useCallback(() => {
    searchGenRef.current += 1;
    findMatchesRef.current = [];
    findCurrentRef.current = -1;
    setFindOpen(false);
    setFindQuery("");
    setFindMatches([]);
    setFindCurrent(-1);
    setFindPhase("idle");
    setFindNoText(false);
  }, []);

  const handleOpenFind = useCallback(() => {
    setToolbarOpen(true);
    setFindOpen(true);
    window.requestAnimationFrame(() => {
      const input = findInputRef.current;
      if (input) {
        input.focus();
        input.select();
      }
    });
  }, []);

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      const matches = findMatchesRef.current;
      if (matches.length === 0) return;
      const current = findCurrentRef.current;
      const next =
        current < 0
          ? delta > 0
            ? 0
            : matches.length - 1
          : (current + delta + matches.length) % matches.length;
      findCurrentRef.current = next;
      setFindCurrent(next);
      scrollToMatch(matches[next]);
    },
    [scrollToMatch],
  );

  // Search runs page by page in the background, yielding between pages so
  // rendering and UI input stay responsive on large documents. Results from
  // an older query (or an older document) are discarded.
  useEffect(() => {
    const generation = ++searchGenRef.current;
    const query = findQuery.trim();
    const pageCountNow = doc?.info.page_count ?? 0;

    if (!doc || !findOpen || query.length === 0 || pageCountNow === 0) {
      findMatchesRef.current = [];
      findCurrentRef.current = -1;
      setFindMatches((prev) => (prev.length === 0 ? prev : []));
      setFindCurrent(-1);
      setFindPhase("idle");
      setFindNoText(false);
      return;
    }

    const docGeneration = doc.key;
    const pageText = pageHasTextRef.current;
    let allKnownTextless = pageText.size >= pageCountNow;
    if (allKnownTextless) {
      for (let index = 0; index < pageCountNow; index++) {
        if (pageText.get(index) !== false) {
          allKnownTextless = false;
          break;
        }
      }
    }
    if (allKnownTextless) {
      findMatchesRef.current = [];
      findCurrentRef.current = -1;
      setFindMatches([]);
      setFindCurrent(-1);
      setFindNoText(true);
      setFindPhase("done");
      return;
    }

    findMatchesRef.current = [];
    findCurrentRef.current = -1;
    setFindMatches([]);
    setFindCurrent(-1);
    setFindNoText(false);
    setFindPhase("searching");

    const collected: FindMatch[] = [];
    let cancelled = false;
    let firstFound = false;
    let lastFlush = 0;

    const flush = () => {
      if (cancelled || searchGenRef.current !== generation) return;
      const snapshot = collected.slice();
      findMatchesRef.current = snapshot;
      setFindMatches(snapshot);
    };

    // Start at the page the reader is looking at, then continue forward and
    // wrap around; the first match appears quickly even in the middle of a
    // large document. All pages are still searched for the total count.
    const startIndex = clamp(currentPageRef.current - 1, 0, pageCountNow - 1);

    void (async () => {
      for (let step = 0; step < pageCountNow; step++) {
        const index = (startIndex + step) % pageCountNow;
        if (cancelled || searchGenRef.current !== generation) return;
        if (pageText.get(index) === false) continue;

        let result: PageSearchResult;
        try {
          result = await invoke<PageSearchResult>("search_page", { docId, index, query });
        } catch (err) {
          if (cancelled || searchGenRef.current !== generation) return;
          console.error(`search_page[${index}] failed:`, err);
          continue;
        }
        if (
          cancelled ||
          searchGenRef.current !== generation ||
          docIdRef.current !== docGeneration
        ) {
          return;
        }

        pageText.set(index, result.has_text);
        if (result.matches.length === 0) continue;

        for (const match of result.matches) {
          collected.push({ page: index, rects: match.rects });
        }
        const now = performance.now();
        if (!firstFound) {
          firstFound = true;
          lastFlush = now;
          findCurrentRef.current = 0;
          setFindCurrent(0);
          flush();
          scrollToMatch(collected[0]);
        } else if (now - lastFlush >= 100) {
          lastFlush = now;
          flush();
        }
      }
      if (
        cancelled ||
        searchGenRef.current !== generation ||
        docIdRef.current !== docGeneration
      ) {
        return;
      }

      if (findMatchesRef.current.length !== collected.length) flush();
      let hasAnyText = false;
      for (let index = 0; index < pageCountNow; index++) {
        if (pageText.get(index) !== false) {
          hasAnyText = true;
          break;
        }
      }
      setFindNoText(!hasAnyText);
      setFindPhase("done");
      if (collected.length > 0 && findCurrentRef.current < 0) {
        findCurrentRef.current = 0;
        setFindCurrent(0);
        scrollToMatch(collected[0]);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [doc, docId, findOpen, findQuery, scrollToMatch]);

  const handleOutlineSelect = useCallback(
    (page: number) => {
      scrollToPage(page + 1);
    },
    [scrollToPage],
  );

  const toggleContents = useCallback(() => {
    setContentsOpen((open) => !open);
  }, []);

  const handleThumbSelect = useCallback(
    (pageIndex: number) => {
      scrollToPage(pageIndex + 1);
    },
    [scrollToPage],
  );

  // Drag the pane's right edge. The pane is an overlay, so this never reflows
  // the pages; contentsWidth lives in App state, so close/reopen remembers it.
  const handlePaneResizeStart = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      paneResizeRef.current = { startX: e.clientX, startWidth: contentsWidth };
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [contentsWidth],
  );

  const handlePaneResizeMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = paneResizeRef.current;
    if (!drag) return;
    const maxWidth = Math.min(
      CONTENTS_MAX_WIDTH,
      Math.max(CONTENTS_MIN_WIDTH, window.innerWidth * 0.78),
    );
    setContentsWidth(
      clamp(drag.startWidth + e.clientX - drag.startX, CONTENTS_MIN_WIDTH, maxWidth),
    );
  }, []);

  const handlePaneResizeEnd = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    paneResizeRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, []);

  // Recalculate Fit page/Fit width whenever the viewer or the page layout
  // changes (window resize, rotation, page view).
  useEffect(() => {
    if (!doc || !fitMode) return;
    const root = scrollRef.current;
    if (!root) return;

    let raf = 0;
    const refit = () => {
      const mode = fitModeRef.current;
      if (!mode) return;
      // A hidden tab has no layout; skip instead of fitting to zero size.
      if (root.clientWidth <= 0 || root.clientHeight <= 0) return;
      const pageIndex = Math.max(0, computeCurrentPage() - 1);
      const nextZoom = fitZoomFor(mode, pageIndex);
      if (nextZoom === null || Math.abs(nextZoom - zoomRef.current) < 0.01) {
        return;
      }
      const anchor =
        mode === "page"
          ? capturePageCenterAnchor(pageIndex)
          : captureFitWidthAnchor(pageIndex);
      changeZoom(nextZoom, { fit: mode, anchor });
    };
    const observer = new ResizeObserver(() => {
      if (raf !== 0) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        raf = 0;
        refit();
      });
    });
    observer.observe(root);

    if (raf !== 0) cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      raf = 0;
      refit();
    });

    return () => {
      if (raf !== 0) cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [
    doc,
    fitMode,
    rotation,
    pageView,
    changeZoom,
    capturePageCenterAnchor,
    captureFitWidthAnchor,
    computeCurrentPage,
    fitZoomFor,
  ]);

  // Opening view: the settings decide whether a document starts at Fit page,
  // Fit width or a fixed zoom, and whether it returns to the last page. Both run
  // once per opened document, after the first layout exists.
  const openedOnceRef = useRef(false);
  useEffect(() => {
    if (openedOnceRef.current) return;
    openedOnceRef.current = true;
    const mode = settings.openMode;
    if (mode === "fit-page" || mode === "fit-width") {
      window.requestAnimationFrame(() => {
        handleFit(mode === "fit-page" ? "page" : "width");
      });
    }
    if (settings.rememberPage) {
      const saved = readLastPage(filePath);
      if (saved && saved > 1) {
        let tries = 0;
        const restore = () => {
          if (pageElsRef.current.length > 0) {
            scrollToPage(Math.min(saved, pageElsRef.current.length));
            return;
          }
          tries += 1;
          if (tries < 20) window.setTimeout(restore, 250);
        };
        window.setTimeout(restore, 300);
      }
    }
    // Deliberately mount-only: settings changes apply to documents opened later.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Remember the page this file was left on (only when the setting is on).
  useEffect(() => {
    if (!settings.rememberPage) return;
    if (currentPage < 1) return;
    writeLastPage(filePath, currentPage);
  }, [currentPage, filePath, settings.rememberPage]);

  // Ctrl + wheel zooms smoothly around the cursor. A touchpad pinch arrives on
  // the same path: Chromium turns it into a stream of small Ctrl+wheel deltas
  // (and a preventDefault here also stops the browser's own page-scale zoom).
  // rAF coalescing keeps that stream cheap. Plain wheel keeps native scrolling.
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;

    // Scale the page stack around the finger for the whole gesture, then hand
    // the final scale to the normal zoom path once it settles.
    const applyPinchPreview = () => {
      pinchRafRef.current = null;
      const stack = stackRef.current;
      const origin = pinchOriginRef.current;
      const base = pinchBaseZoomRef.current;
      if (!stack || !origin || base === null) return;
      const next = clamp(base * Math.exp(pinchLogRef.current), MIN_ZOOM, MAX_ZOOM);
      const target = next / zoomRef.current;
      const current = pinchScaleRef.current;
      const eased = current + (target - current) * 0.32;
      pinchScaleRef.current = Math.abs(target - eased) < 0.0015 ? target : eased;
      stack.style.transformOrigin = `${origin.x}px ${origin.y}px`;
      stack.style.transform = `translateX(0px) scale(${pinchScaleRef.current})`;
      if (pinchScaleRef.current !== target) {
        pinchRafRef.current = window.requestAnimationFrame(applyPinchPreview);
      }
    };

    const commitPinch = () => {
      pinchSettleRef.current = null;
      const stack = stackRef.current;
      const base = pinchBaseZoomRef.current;
      const anchor = pinchPageAnchorRef.current;
      const target =
        base === null ? null : clamp(base * Math.exp(pinchLogRef.current), MIN_ZOOM, MAX_ZOOM);
      pinchPointerRef.current = null;
      pinchOriginRef.current = null;
      pinchPageAnchorRef.current = null;
      pinchLogRef.current = 0;
      pinchBaseZoomRef.current = null;
      pinchScaleRef.current = 1;
      if (pinchRafRef.current !== null) {
        cancelAnimationFrame(pinchRafRef.current);
        pinchRafRef.current = null;
      }
      if (stack) {
        stack.style.transform = "translateX(0px)";
        stack.style.transformOrigin = "";
      }
      if (target !== null && anchor && Math.abs(target - zoomRef.current) > 0.01) {
        changeZoom(target, { fit: null, anchor });
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey || e.deltaY === 0) return;
      e.preventDefault();

      const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 800 : 1;
      const isPinch =
        e.deltaMode === 0 &&
        (!Number.isInteger(e.deltaY) || Math.abs(e.deltaY) < PINCH_MAX_DELTA_PX);

      if (isPinch) {
        const stack = stackRef.current;
        if (!stack) return;
        if (pinchBaseZoomRef.current === null) {
          const rect = stack.getBoundingClientRect();
          pinchPointerRef.current = { x: e.clientX, y: e.clientY };
          pinchOriginRef.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
          pinchPageAnchorRef.current = captureAnchorAt(e.clientX, e.clientY);
          pinchBaseZoomRef.current = zoomRef.current;
          pinchScaleRef.current = 1;
          pinchLogRef.current = 0;
        }
        // 1:1 with the finger: Chromium reports ln(scale) x 100 as deltaY.
        pinchLogRef.current += -e.deltaY * unit * PINCH_ZOOM_RATE;
        if (pinchRafRef.current === null) {
          pinchRafRef.current = window.requestAnimationFrame(applyPinchPreview);
        }
        if (pinchSettleRef.current !== null) window.clearTimeout(pinchSettleRef.current);
        pinchSettleRef.current = window.setTimeout(commitPinch, PINCH_SETTLE_MS);
        return;
      }

      const rate = WHEEL_ZOOM_RATE;
      // Accumulate how much the zoom should change (in log units), because one
      // gesture can mix pinch-sized and wheel-sized deltas.
      wheelZoomRef.current -= e.deltaY * unit * rate;

      // One gesture keeps the page point that was under the cursor when the
      // first delta arrived.
      const now = performance.now();
      if (
        !wheelAnchorRef.current ||
        now - wheelAnchorAtRef.current > ZOOM_RENDER_DEBOUNCE_MS + 250
      ) {
        wheelAnchorRef.current = captureAnchorAt(e.clientX, e.clientY);
      }
      wheelAnchorAtRef.current = now;

      if (wheelRafRef.current !== null) return;
      wheelRafRef.current = window.requestAnimationFrame(() => {
        wheelRafRef.current = null;
        const zoomLog = wheelZoomRef.current;
        wheelZoomRef.current = 0;
        if (zoomLog === 0) return;

        const current = zoomRef.current;
        const factor = Math.exp(zoomLog);
        const next = clamp(current * factor, MIN_ZOOM, MAX_ZOOM);
        if (Math.abs(next - current) < 0.001) {
          wheelAnchorRef.current = null;
          return;
        }
        const anchor = wheelAnchorRef.current;
        if (!anchor) return;
        changeZoom(next, { fit: null, anchor });
      });
    };

    root.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      root.removeEventListener("wheel", onWheel);
      cancelPendingWheelZoom();
    };
  }, [doc, captureAnchorAt, changeZoom, cancelPendingWheelZoom]);

  // Presentation mode: one page, fit to the whole screen, rendered at device
  // resolution. It keeps its own page index and never touches the viewer's
  // page, zoom or scroll, so leaving it returns exactly where the reader was.
  const presLayout = useMemo(() => {
    if (!presenting) return null;
    const page = doc.info.pages[presPage];
    if (!page || page.width <= 0 || page.height <= 0) return null;
    const quarterTurn = rotation % 180 !== 0;
    const boxWidth = quarterTurn ? page.height : page.width;
    const boxHeight = quarterTurn ? page.width : page.height;
    const availWidth = Math.max(1, presViewport.width);
    const availHeight = Math.max(1, presViewport.height);
    const fit = Math.min(availWidth / boxWidth, availHeight / boxHeight);
    const dpr = window.devicePixelRatio || 1;
    return {
      widthCss: page.width * fit,
      heightCss: page.height * fit,
      boxWidthCss: boxWidth * fit,
      boxHeightCss: boxHeight * fit,
      scale: clamp(fit * dpr, 0.05, 12),
    };
  }, [presenting, presPage, presViewport, rotation, doc]);

  // One presentation render at a time; the current page is always first.
  const pumpPresentation = useCallback(() => {
    if (!presentingRef.current || presInFlightRef.current) return;
    const cache = presCacheRef.current;
    const task = presTasksRef.current.find((candidate) => {
      const key = presentationCacheKey(candidate.scale, candidate.index);
      return !cache.has(key) && !presFailedRef.current.has(key);
    });
    if (!task) return;

    const key = presentationCacheKey(task.scale, task.index);
    const generation = docIdRef.current;
    presInFlightRef.current = true;
    invoke<ArrayBuffer>("render_page", {
      docId,
      index: task.index,
      scale: task.scale,
      format: "webp",
    })
      .then((buffer) => {
        if (docIdRef.current !== generation) return;
        const url = imageUrlFromResponse(buffer);
        presCacheRef.current.set(key, url);
        while (presCacheRef.current.size > PRESENTATION_CACHE_MAX) {
          const oldest = presCacheRef.current.keys().next().value as string | undefined;
          if (oldest === undefined) break;
          const oldUrl = presCacheRef.current.get(oldest);
          presCacheRef.current.delete(oldest);
          if (oldUrl) URL.revokeObjectURL(oldUrl);
        }
        setPresVersion((version) => version + 1);
      })
      .catch((err) => {
        if (docIdRef.current !== generation) return;
        presFailedRef.current.add(key);
        console.error(`presentation page ${task.index + 1} render failed:`, err);
      })
      .finally(() => {
        presInFlightRef.current = false;
        presPumpRef.current();
      });
  }, [docId]);

  useEffect(() => {
    presPumpRef.current = pumpPresentation;
  }, [pumpPresentation]);

  // Entering presentation starts on the page being read; App switches the
  // window itself to fullscreen. Layout effect so the first painted frame is
  // already the right page.
  useLayoutEffect(() => {
    if (!presenting) {
      presTasksRef.current = [];
      return;
    }
    setPresPage(clamp(currentPageRef.current - 1, 0, Math.max(0, pageCount - 1)));
    setPresViewport({ width: window.innerWidth, height: window.innerHeight });
  }, [presenting, pageCount]);

  // The window changes size when it goes fullscreen; fit the page again.
  useEffect(() => {
    if (!presenting) return;
    const onResize = () => {
      setPresViewport({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [presenting]);

  // Current page first, then the next and previous page as prefetch.
  useEffect(() => {
    if (!presenting || !presLayout) {
      presTasksRef.current = [];
      return;
    }
    const tasks = [
      { index: presPage, scale: presLayout.scale },
      { index: Math.min(pageCount - 1, presPage + 1), scale: presLayout.scale },
      { index: Math.max(0, presPage - 1), scale: presLayout.scale },
    ];
    presTasksRef.current = tasks.filter(
      (task, index) => tasks.findIndex((other) => other.index === task.index) === index,
    );
    presPumpRef.current();
  }, [presenting, presPage, presLayout, pageCount]);

  const presKey = presLayout ? presentationCacheKey(presLayout.scale, presPage) : null;
  const presImageUrl = presKey ? (presCacheRef.current.get(presKey) ?? null) : null;

  // Exploring the presentation: Space / arrows / click move forward, Left or
  // Shift+Space move back, Esc returns to the viewer untouched.
  useEffect(() => {
    if (!presenting || !active) return;
    const go = (delta: 1 | -1) => {
      setPresPage((prev) => clamp(prev + delta, 0, Math.max(0, pageCount - 1)));
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onPresentEnd();
        return;
      }
      if (e.key === " " || e.code === "Space") {
        e.preventDefault();
        e.stopPropagation();
        go(e.shiftKey ? -1 : 1);
        return;
      }
      switch (e.key) {
        case "ArrowRight":
        case "ArrowDown":
        case "PageDown":
          e.preventDefault();
          e.stopPropagation();
          go(1);
          return;
        case "ArrowLeft":
        case "ArrowUp":
        case "PageUp":
          e.preventDefault();
          e.stopPropagation();
          go(-1);
          return;
        default:
          return;
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [presenting, active, pageCount, onPresentEnd]);

  // Presentation image blobs die with the tab.
  useEffect(
    () => () => {
      for (const url of presCacheRef.current.values()) URL.revokeObjectURL(url);
      presCacheRef.current.clear();
    },
    [],
  );

  // Esc closes Find first, otherwise toggles drawing on/off; Ctrl+F opens
  // Find; Ctrl+0 resets zoom; PageUp/PageDown/arrows scroll the viewer.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Only the visible tab reacts to keys; hidden tabs stay unchanged.
      if (!activeRef.current) return;
      // Presentation mode owns the keyboard while it is on.
      if (presentingRef.current) return;
      // The select-to-highlight popup takes the first Esc, anywhere.
      if (e.key === "Escape" && markPopupRef.current) {
        e.preventDefault();
        setMarkPopup(null);
        return;
      }
      // The pen options popover takes the next Esc, in fullscreen too.
      if (e.key === "Escape" && penOpenRef.current) {
        e.preventDefault();
        setPenOpen(false);
        return;
      }
      if (e.key === "Escape" && highlightOpenRef.current) {
        e.preventDefault();
        setHighlightOpen(false);
        return;
      }
      if (e.key === "Escape" && shapeOpenRef.current) {
      e.preventDefault();
      setShapeOpen(false);
      return;
    }
    if (e.key === "Escape" && selectOpenRef.current) {
      e.preventDefault();
      setSelectOpen(false);
      return;
    }
      // Ctrl+Z undo, Ctrl+Y and Ctrl+Shift+Z redo, one action per press.
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        (e.key === "z" || e.key === "Z")
      ) {
        const target = e.target as HTMLElement | null;
        const inField =
          !!target &&
          (target.isContentEditable ||
            /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
        if (!inField) {
          e.preventDefault();
          if (e.shiftKey) handleRedo();
          else handleUndo();
          return;
        }
      }
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        (e.key === "y" || e.key === "Y")
      ) {
        const target = e.target as HTMLElement | null;
        const inField =
          !!target &&
          (target.isContentEditable ||
            /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
        if (!inField) {
          e.preventDefault();
          handleRedo();
          return;
        }
      }
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        e.key.toLowerCase() === "f"
      ) {
        e.preventDefault();
        handleOpenFind();
        return;
      }

      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        (e.key === "0" || e.code === "Numpad0")
      ) {
        e.preventDefault();
        cancelPendingWheelZoom();
        wheelAnchorRef.current = null;
        wheelAnchorAtRef.current = 0;
        const anchor = captureViewportCenterAnchor();
        changeZoom(100, { fit: null, anchor, immediate: true });
        return;
      }

      if (e.key === "Escape") {
        e.preventDefault();
        if (findOpen) {
          closeFind();
          return;
        }
        // A drawing tool takes only this Esc: back to the cursor. Fullscreen,
        // selection and everything else stay unchanged.
        if (inkEnabledRef.current) {
          applyTool("read");
          return;
        }
        // Read-only: Esc clears the selection only. The window exits
        // fullscreen on its own when no tool is active.
        if (selectionRef.current) {
          clearSelection();
          return;
        }
        return;
      }

      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        e.key.toLowerCase() === "c" &&
        selectionRef.current
      ) {
        const target = e.target as HTMLElement | null;
        const inField =
          !!target &&
          (target.isContentEditable ||
            /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
        if (!inField) {
          e.preventDefault();
          copySelection();
          return;
        }
      }

      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
      ) {
        return;
      }

      const root = scrollRef.current;
      if (!root) return;

      let delta = 0;
      switch (e.key) {
        case "PageDown":
          delta = root.clientHeight * 0.9;
          break;
        case "PageUp":
          delta = -root.clientHeight * 0.9;
          break;
        case "ArrowDown":
          delta = 72;
          break;
        case "ArrowUp":
          delta = -72;
          break;
        default:
          return;
      }
      e.preventDefault();
      root.scrollBy({ top: delta, behavior: "auto" });
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    applyTool,
    cancelPendingWheelZoom,
    captureViewportCenterAnchor,
    changeZoom,
    clearSelection,
    closeFind,
    copySelection,
    doc,
    findOpen,
    handleOpenFind,
    handleRedo,
    handleUndo,
  ]);

  const handleStrokeCommitted = useCallback(
    (pageIndex: number, stroke: Stroke) => {
      // One undo step per finished stroke.
      pushUndo(snapshotNow());
      // Every committed stroke carries an identity, so the select tool can pick
      // it and a transform can keep pointing at the same item.
      const committed: Stroke = { ...stroke, id: stroke.id ?? newStrokeId() };
      const list = strokesByPageRef.current.get(pageIndex);
      if (list) list.push(committed);
      else strokesByPageRef.current.set(pageIndex, [committed]);
      // Re-render the page so the finished stroke gets its own layer in drawing
      // order (a tool change starts a new run, a repeat joins the last one).
      setInkVersion((version) => version + 1);
      // A freshly created shape arrives selected, with its handles ready. A
      // highlighter that was held into a clean form does the same, even though
      // it stays a highlighter.
      if (committed.tool === "shape" || committed.shape) {
        setInkSelection({ page: pageIndex, ids: [committed.id as string], markIds: [] });
      }
    },
    [pushUndo, snapshotNow],
  );

  // ---- Ink selection ------------------------------------------------------
  const handleSelectIds = useCallback(
    (page: number, ids: string[], markIds: number[]) => {
      setInkSelection(
        ids.length > 0 || markIds.length > 0 ? { page, ids, markIds } : null,
      );
    },
    [],
  );

  const handleSelectionClear = useCallback(() => setInkSelection(null), []);

  /** One undo step for a whole transform, recolour, duplicate or delete. */
  const handleSelectionStart = useCallback(() => {
    if (drawingRef.current) return;
    pushUndo(snapshotNow());
  }, [pushUndo, snapshotNow]);

  // A transform finished: swap the originals for their transformed copies.
  const handleSelectionCommit = useCallback(
    (page: number, strokes: Stroke[], marks: TextMark[]) => {
      const list = strokesByPageRef.current.get(page);
      if (list && strokes.length > 0) {
        const byId = new Map<string, Stroke>();
        for (const stroke of strokes) if (stroke.id) byId.set(stroke.id, stroke);
        strokesByPageRef.current.set(
          page,
          list.map((stroke) =>
            stroke.id && byId.has(stroke.id)
              ? (byId.get(stroke.id) as Stroke)
              : stroke,
          ),
        );
      }
      if (marks.length > 0) {
        const byId = new Map<number, TextMark>();
        for (const mark of marks) byId.set(mark.id, mark);
        const next = textMarksRef.current.map((mark) => byId.get(mark.id) ?? mark);
        textMarksRef.current = next;
        setTextMarks(next);
      }
      setInkVersion((version) => version + 1);
    },
    [],
  );

  const handleSelectionDelete = useCallback(
    (page: number, ids: string[], markIds: number[]) => {
      if (ids.length === 0 && markIds.length === 0) return;
      pushUndo(snapshotNow());
      const gone = new Set(ids);
      const list = strokesByPageRef.current.get(page);
      if (list && ids.length > 0) {
        const next = list.filter((stroke) => !stroke.id || !gone.has(stroke.id));
        if (next.length > 0) strokesByPageRef.current.set(page, next);
        else strokesByPageRef.current.delete(page);
      }
      if (markIds.length > 0) {
        const goneMarks = new Set(markIds);
        const next = textMarksRef.current.filter((mark) => !goneMarks.has(mark.id));
        textMarksRef.current = next;
        setTextMarks(next);
      }
      setInkSelection(null);
      setInkVersion((version) => version + 1);
    },
    [pushUndo, snapshotNow],
  );

  // Delete (or Backspace) removes the current ink selection as one undo step.
  // Typing in a field keeps its own Delete behaviour.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (
          target.isContentEditable ||
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT"
        ) {
          return;
        }
      }
      const selection = inkSelectionRef.current;
      if (!selection) return;
      if (selection.ids.length === 0 && selection.markIds.length === 0) return;
      event.preventDefault();
      handleSelectionDelete(selection.page, selection.ids, selection.markIds);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSelectionDelete]);

  const handleSelectionDuplicate = useCallback(
    (page: number, ids: string[], markIds: number[]) => {
      if (ids.length === 0 && markIds.length === 0) return;
      pushUndo(snapshotNow());
      const offset = 0.03;
      const shift = (value: number): number => value + offset;
      const gone = new Set(ids);
      const list = strokesByPageRef.current.get(page) ?? [];
      const clones: Stroke[] = [];
      for (const stroke of list) {
        if (!stroke.id || !gone.has(stroke.id)) continue;
        clones.push({
          ...stroke,
          id: newStrokeId(),
          points: stroke.points.map(([x, y]) => [shift(x), shift(y)] as PagePoint),
        });
      }
      if (clones.length > 0) {
        strokesByPageRef.current.set(page, [...list, ...clones]);
      }
      const newMarks: TextMark[] = [];
      if (markIds.length > 0) {
        const goneMarks = new Set(markIds);
        for (const mark of textMarksRef.current) {
          if (!goneMarks.has(mark.id)) continue;
          newMarks.push({
            ...mark,
            id: markIdRef.current++,
            rects: mark.rects.map(([x, y, w, h]) => [shift(x), shift(y), w, h]),
          });
        }
        const next = [...textMarksRef.current, ...newMarks];
        textMarksRef.current = next;
        setTextMarks(next);
      }
      setInkSelection({
        page,
        ids: clones.map((stroke) => stroke.id as string),
        markIds: newMarks.map((mark) => mark.id),
      });
      setInkVersion((version) => version + 1);
    },
    [pushUndo, snapshotNow],
  );

  const handleSelectionRecolor = useCallback(
    (page: number, ids: string[], markIds: number[], color: string) => {
      if (ids.length === 0 && markIds.length === 0) return;
      pushUndo(snapshotNow());
      const picked = new Set(ids);
      const list = strokesByPageRef.current.get(page);
      if (list && ids.length > 0) {
        strokesByPageRef.current.set(
          page,
          list.map((stroke) =>
            stroke.id && picked.has(stroke.id) ? { ...stroke, color } : stroke,
          ),
        );
      }
      if (markIds.length > 0) {
        const pickedMarks = new Set(markIds);
        const next = textMarksRef.current.map((mark) =>
          pickedMarks.has(mark.id) ? { ...mark, color } : mark,
        );
        textMarksRef.current = next;
        setTextMarks(next);
      }
      setInkVersion((version) => version + 1);
    },
    [pushUndo, snapshotNow],
  );

  // Trash clears every annotation on the page on screen, text highlights too.
  function handleClear() {
    if (drawingRef.current) return;
    const page = currentPage - 1;
    const hasStrokes = strokesByPageRef.current.has(page);
    const hasMarks = textMarksRef.current.some((mark) => mark.page === page);
    if (!hasStrokes && !hasMarks) return;
    pushUndo(snapshotNow());
    strokesByPageRef.current.delete(page);
    if (hasMarks) {
      const next = textMarksRef.current.filter((mark) => mark.page !== page);
      textMarksRef.current = next;
      setTextMarks(next);
    }
    setMarkPopup(null);
    setInkVersion((version) => version + 1);
  }

  const visibleSet = new Set(visiblePages);
  const toolbarVisible = toolbarPinned || toolbarOpen;

  // Rows of the scroll stack: one page each, or two pages side by side.
  const rows = useMemo(() => {
    const pages = doc?.info.pages ?? [];
    const result: number[][] = [];
    if (pageView === "single") {
      for (let index = 0; index < pages.length; index++) result.push([index]);
    } else {
      for (let index = 0; index < pages.length; index += 2) {
        result.push(index + 1 < pages.length ? [index, index + 1] : [index]);
      }
    }
    return result;
  }, [doc, pageView]);

  const findHighlightsByPage = useMemo(() => {
    const map = new Map<number, FindHighlight[]>();
    if (!findOpen) return map;
    findMatches.forEach((match, index) => {
      const highlight: FindHighlight = {
        rects: match.rects,
        current: index === findCurrent,
      };
      const list = map.get(match.page);
      if (list) list.push(highlight);
      else map.set(match.page, [highlight]);
    });
    return map;
  }, [findOpen, findMatches, findCurrent]);

  let findStatusText = "";
  if (findQuery.trim().length > 0) {
    if (findNoText) {
      findStatusText = "no text found";
    } else if (findPhase === "searching") {
      // The counter itself stays clean; a spinner marks the running search, so
      // no ellipsis looks like a truncated match count.
      findStatusText =
        findMatches.length > 0
          ? `${findCurrent + 1} / ${findMatches.length}`
          : "Searching";
    } else if (findPhase === "done") {
      findStatusText =
        findMatches.length > 0
          ? `${findCurrent + 1} / ${findMatches.length}`
          : "No matches";
    }
  }

  // Fall back to the newest cached image of the same page while the sharp
  // image for the new zoom is being rendered. Old images stretch temporarily.
  const displayScaleKey = formatScale(renderScaleForZoom(zoom));
  const latestByPage = new Map<number, CachedEntry>();
  for (const entry of cacheRef.current.values()) {
    const previous = latestByPage.get(entry.pageIndex);
    if (!previous || entry.lastUsed > previous.lastUsed) {
      latestByPage.set(entry.pageIndex, entry);
    }
  }
  const renderedForPage = (index: number): RenderedPage | null => {
    const exact = cacheRef.current.get(pageCacheKey(displayScaleKey, index));
    if (exact) return exact.data;
    return latestByPage.get(index)?.data ?? null;
  };

  // Sharp regions that belong to the zoom currently on screen. Anything from
  // another scale is ignored, so a stale render can never flash on the page.
  const regionImagesByPage = new Map<number, PageRegion[]>();
  for (const [key, entry] of regionCacheRef.current) {
    if (entry.scaleKey !== displayScaleKey) continue;
    let list = regionImagesByPage.get(entry.pageIndex);
    if (!list) {
      list = [];
      regionImagesByPage.set(entry.pageIndex, list);
    }
    entry.parts.forEach((part, index) => {
      list.push({
        key: `${key}#${index}`,
        rect: part.rect,
        url: part.url,
      });
    });
  }
  void regionVersion;

  const selectedPlainText = selection ? selectionText() ?? undefined : undefined;
  const selectionForPage = (page: number): number[] | null => {
    const current = selection;
    if (!current) return null;
    if (page < current.start.page || page > current.end.page) return null;
    const pageText = textCacheRef.current.get(page);
    if (!pageText || pageText.chars.length === 0) return null;
    const analysis = analysisForPage(page);
    if (!analysis) return null;
    const indices = pageSelectionIndices(
      pageText.chars,
      analysis,
      page === current.start.page ? current.start.index : null,
      page === current.end.page ? current.end.index : null,
    );
    return indices.length > 0 ? indices : null;
  };

  return (
    <>
      {/* Overlay toolbar: it never takes layout space, so showing or hiding
          it cannot move the pages. */}
      <div
        ref={toolbarZoneRef}
        className={`toolbar-zone${toolbarVisible ? " toolbar-zone--open" : ""}`}
        onPointerEnter={() => setToolbarOpen(true)}
        onPointerMove={() => {
          // Coming back to the top edge after a scroll re-opens it even if
          // the pointer never left the thin strip.
          if (!toolbarOpen && !toolbarPinnedRef.current) setToolbarOpen(true);
        }}
        onPointerLeave={handleToolbarPointerLeave}
      >
        <div
          className="toolbar"
          role="toolbar"
          aria-label="Document toolbar"
          aria-hidden={!toolbarVisible}
        >
          <div className="toolbar-group toolbar-group--left">
            <button
              className="toolbar-button toolbar-button--strong"
              onClick={onOpenNew}
              title="Open a PDF in a new tab"
            >
              Open PDF
            </button>
            <button
              className="toolbar-button"
              aria-pressed={contentsOpen}
              onClick={toggleContents}
              title="Show document contents"
            >
              Contents
            </button>
            <button
              className="toolbar-button"
              aria-pressed={findOpen}
              onClick={handleOpenFind}
              title="Find in PDF (Ctrl+F)"
            >
              Find
            </button>
          </div>

          <div className="toolbar-group toolbar-group--center">
            <form
              className="page-box"
              onSubmit={(e) => {
                e.preventDefault();
                commitPageInput();
              }}
            >
              <input
                className="page-box-input"
                value={pageInput}
                inputMode="numeric"
                aria-label="Current page"
                title="Type a page number and press Enter"
                onChange={(e) => setPageInput(e.target.value.replace(/[^0-9]/g, ""))}
                onFocus={() => {
                  pageInputFocusedRef.current = true;
                }}
                onBlur={() => {
                  pageInputFocusedRef.current = false;
                  setPageInput(String(currentPageRef.current));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setPageInput(String(currentPageRef.current));
                    e.currentTarget.blur();
                  }
                }}
              />
              <span className="page-box-total">/ {pageCount}</span>
            </form>
          </div>

          <div className="toolbar-group toolbar-group--right">
            <button
              className="toolbar-icon"
              onClick={() => stepZoomBy(-1)}
              disabled={zoom <= MIN_ZOOM}
              aria-label="Zoom out"
              title="Zoom out"
            >
              −
            </button>
            <form
              className="zoom-box"
              onSubmit={(e) => {
                e.preventDefault();
                commitZoomInput();
              }}
            >
              <input
                ref={zoomInputElRef}
                className="zoom-value zoom-value--input"
                value={zoomInput}
                inputMode="numeric"
                aria-label="Zoom percentage"
                title={`Type a zoom percentage (${MIN_ZOOM}-${MAX_ZOOM}) and press Enter`}
                onChange={(e) => setZoomInput(e.target.value.replace(/[^0-9]/g, ""))}
                onFocus={() => {
                  zoomInputFocusedRef.current = true;
                }}
                onBlur={() => {
                  zoomInputFocusedRef.current = false;
                  setZoomInput(String(Math.round(zoomRef.current)));
                }}
                onKeyDown={(e) => {
                  // Typing in this box must not reach the viewer shortcuts
                  // (Esc would otherwise also toggle drawing).
                  e.stopPropagation();
                  if (e.key === "Escape") {
                    setZoomInput(String(Math.round(zoomRef.current)));
                    e.currentTarget.blur();
                  }
                }}
              />
              <span className="zoom-box-suffix" aria-hidden="true">
                %
              </span>
            </form>
            <button
              className="toolbar-icon"
              onClick={() => stepZoomBy(1)}
              disabled={zoom >= MAX_ZOOM}
              aria-label="Zoom in"
              title="Zoom in"
            >
              +
            </button>
            <button
              className="toolbar-button"
              aria-pressed={fitMode === "page"}
              onClick={() => handleFit("page")}
              title="Fit the current page in the window"
            >
              Fit page
            </button>
            <button
              className="toolbar-button"
              aria-pressed={fitMode === "width"}
              onClick={() => handleFit("width")}
              title="Fit the page width in the window"
            >
              Fit width
            </button>
            <span className="toolbar-separator" aria-hidden="true" />
            <button
              className="toolbar-icon"
              onClick={rotateDocument}
              aria-label="Rotate document 90 degrees"
              title="Rotate 90°"
            >
              ⟳
            </button>
            <button
              className="toolbar-button"
              aria-pressed={pageView === "two"}
              onClick={togglePageView}
              title={
                pageView === "two"
                  ? "Show one page at a time"
                  : "Show two pages side by side"
              }
            >
              {pageView === "two" ? "2 pages" : "1 page"}
            </button>
            <button
              className="toolbar-button"
              aria-pressed={presenting}
              onClick={() => onPresent(tabId)}
              title="Presentation mode: one page full screen (Esc to exit)"
            >
              Present
            </button>
            <button
              className="toolbar-button"
              aria-pressed={toolbarPinned}
              onClick={toggleToolbarPin}
              title={toolbarPinned ? "Unpin the toolbar" : "Keep the toolbar visible"}
            >
              {toolbarPinned ? "Pinned" : "Pin"}
            </button>
            <span className="toolbar-separator" aria-hidden="true" />
            <button
              className="toolbar-icon"
              onClick={onToggleTheme}
              aria-pressed={theme === "dark"}
              aria-label="Toggle dark theme"
              title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            >
              {theme === "dark" ? "☾" : "☀"}
            </button>
            <button
              className="toolbar-icon"
              onClick={onOpenSettings}
              aria-label="Settings"
              title="Settings"
            >
              ⚙
            </button>
            <button
              className="toolbar-icon toolbar-icon--svg"
              onClick={onToggleFullscreen}
              aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
              aria-pressed={fullscreen}
              title="Fullscreen (F11)"
            >
              <svg
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                {fullscreen ? (
                  <>
                    <path d="M9 4v5H4" />
                    <path d="M15 4v5h5" />
                    <path d="M9 20v-5H4" />
                    <path d="M15 20v-5h5" />
                  </>
                ) : (
                  <>
                    <path d="M9 4H4v5" />
                    <path d="M15 4h5v5" />
                    <path d="M9 20H4v-5" />
                    <path d="M15 20h5v-5" />
                  </>
                )}
              </svg>
            </button>
          </div>
        </div>
      </div>

      {doc && contentsOpen && (
        <aside
          className="contents-pane"
          aria-label="Contents and pages"
          style={{ width: `${contentsWidth}px` }}
        >
          <div className="contents-header">
            <div className="contents-tabs" role="tablist" aria-label="Sidebar tabs">
              <button
                type="button"
                role="tab"
                id="contents-tab-list"
                aria-selected={contentsTab === "contents"}
                aria-controls="contents-panel"
                className={`contents-tab${contentsTab === "contents" ? " contents-tab--active" : ""}`}
                onClick={() => setContentsTab("contents")}
              >
                Contents
              </button>
              <button
                type="button"
                role="tab"
                id="contents-tab-pages"
                aria-selected={contentsTab === "pages"}
                aria-controls="contents-panel"
                className={`contents-tab${contentsTab === "pages" ? " contents-tab--active" : ""}`}
                onClick={() => setContentsTab("pages")}
              >
                Pages
              </button>
            </div>
            <button
              type="button"
              className="contents-close"
              onClick={() => setContentsOpen(false)}
              aria-label="Close sidebar"
              title="Close sidebar"
            >
              ×
            </button>
          </div>
          <div
            ref={pagesBodyRef}
            className={`contents-body${contentsTab === "pages" ? " contents-body--pages" : ""}`}
            role="tabpanel"
            id="contents-panel"
            aria-labelledby={
              contentsTab === "contents" ? "contents-tab-list" : "contents-tab-pages"
            }
          >
            {contentsTab === "contents" ? (
              outline.length === 0 ? (
                <p className="contents-empty">This PDF has no contents</p>
              ) : (
                <OutlineList items={outline} depth={0} onSelect={handleOutlineSelect} />
              )
            ) : (
              <>
                <div
                  className="thumb-size-bar"
                  role="group"
                  aria-label="Thumbnail size"
                >
                  <span className="thumb-size-label">Thumbnail</span>
                  {(Object.keys(THUMB_SIZES) as ThumbSize[]).map((size) => (
                    <button
                      key={size}
                      type="button"
                      className={`contents-tab thumb-size-button${thumbSize === size ? " contents-tab--active" : ""}`}
                      aria-pressed={thumbSize === size}
                      title={THUMB_SIZE_TITLES[size]}
                      onClick={() => setThumbSize(size)}
                    >
                      {THUMB_SIZE_LABELS[size]}
                    </button>
                  ))}
                </div>
                <div
                  className="thumb-grid"
                  style={
                    {
                      "--thumb-col-width": `${THUMB_SIZES[thumbSize]}px`,
                    } as CSSProperties
                  }
                >
                  {doc.info.pages.map((info, index) => (
                    <PageThumb
                      key={index}
                      pageIndex={index}
                      info={info}
                      rotation={rotation}
                      url={thumbCacheRef.current.get(index)?.url ?? null}
                      active={currentPage === index + 1}
                      onSelect={handleThumbSelect}
                    />
                  ))}
                </div>
              </>
            )}
          </div>
          <div
            className="contents-resize-handle"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sidebar"
            title="Drag to resize"
            onPointerDown={handlePaneResizeStart}
            onPointerMove={handlePaneResizeMove}
            onPointerUp={handlePaneResizeEnd}
            onPointerCancel={handlePaneResizeEnd}
            onLostPointerCapture={handlePaneResizeEnd}
          />
        </aside>
      )}

      {doc && findOpen && (
        <div className="find-bar" role="search" aria-label="Find in PDF">
          <input
            ref={findInputRef}
            className="find-input"
            value={findQuery}
            placeholder="Find in PDF"
            aria-label="Find in PDF"
            spellCheck={false}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                stepMatch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          <span
            className={
              findPhase === "searching" && findQuery.trim().length > 0
                ? "find-status find-status--searching"
                : "find-status"
            }
            aria-live="polite"
          >
            {findStatusText}
          </span>
          <button
            type="button"
            className="toolbar-icon find-nav"
            onClick={() => stepMatch(-1)}
            disabled={findMatches.length === 0}
            aria-label="Previous match"
            title="Previous match (Shift+Enter)"
          >
            ↑
          </button>
          <button
            type="button"
            className="toolbar-icon find-nav"
            onClick={() => stepMatch(1)}
            disabled={findMatches.length === 0}
            aria-label="Next match"
            title="Next match (Enter)"
          >
            ↓
          </button>
          <button
            type="button"
            className="toolbar-icon find-close"
            onClick={closeFind}
            aria-label="Close find"
            title="Close (Esc)"
          >
            ×
          </button>
        </div>
      )}

      {error && <p className="error error--floating">{error}</p>}

      <InkPill
        tool={activeTool}
        collapsed={pillCollapsed}
        active={active}
        fullscreen={fullscreen}
        chromeRevealed={chromeRevealed}
        toolbarVisible={toolbarVisible}
        penOptions={penOptions}
        penOpen={penOpen}
        onPenOpenChange={setPenOpen}
        onPenOptionsChange={(patch) =>
          setPenOptions((current) => ({ ...current, ...patch }))
        }
        highlightOptions={highlightOptions}
        highlightOpen={highlightOpen}
        onHighlightOpenChange={setHighlightOpen}
        onHighlightOptionsChange={(patch) =>
          setHighlightOptions((current) => ({ ...current, ...patch }))
        }
        shapeOptions={shapeOptions}
        shapeOpen={shapeOpen}
        onShapeOpenChange={setShapeOpen}
        selectOptions={selectOptions}
        onSelectOptionsChange={(patch) =>
          setSelectOptions((current) => ({ ...current, ...patch }))
        }
        selectOpen={selectOpen}
        onSelectOpenChange={setSelectOpen}
        onShapeOptionsChange={(patch) =>
          setShapeOptions((current) => ({ ...current, ...patch }))
        }
        onDragChange={onPillDragChange}
        onSelectTool={applyTool}
        onExpand={() => setPillCollapsed(false)}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onClear={handleClear}
      />

      <EraserCursor active={activeTool === "eraser"} />
      <MarkerCursor
        active={activeTool === "highlighter" && inkEnabled}
        color={highlightOptions.color}
        edge={highlightOptions.edge}
        size={highlightOptions.size}
      />

      {markPopup && (
        <div
          className="text-mark-popup"
          role="dialog"
          aria-label="Highlight colour"
          style={{ left: `${markPopup.x}px`, top: `${markPopup.y}px` }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {MARK_POPUP_COLORS.map((entry) => (
            <button
              key={entry.value}
              type="button"
              className="text-mark-swatch"
              title={`${entry.name} highlight`}
              aria-label={`${entry.name} highlight`}
              aria-pressed={markPopup.kind === "highlight" && markPopup.color === entry.value}
              style={{ backgroundColor: entry.value }}
              onClick={() => applyMarkColor(entry.value)}
            />
          ))}
          <button
            type="button"
            className="text-mark-swatch text-mark-swatch--add"
            title="Custom highlight colour"
            aria-label="Custom highlight colour"
            aria-pressed={markPicker}
            onClick={() => setMarkPicker((open) => !open)}
          >
            +
          </button>
          {markPicker && (
            <ColorPicker
              color={markPopup.color}
              alpha={0.45}
              label="Highlight colour"
              onCommit={({ color }) => applyMarkColor(color)}
              onClose={() => setMarkPicker(false)}
            />
          )}
          <span className="text-mark-divider" aria-hidden="true" />
          <button
            type="button"
            className="text-mark-rule"
            aria-label="Underline"
            title="Underline"
            aria-pressed={markPopup.kind === "underline"}
            onClick={() => applyMarkKind("underline")}
          >
            <span className="text-mark-rule-icon text-mark-rule-icon--straight" aria-hidden="true" />
            Underline
          </button>
          <button
            type="button"
            className="text-mark-rule"
            aria-label="Wavy underline"
            title="Wavy underline"
            aria-pressed={markPopup.kind === "wavy"}
            onClick={() => applyMarkKind("wavy")}
          >
            <span className="text-mark-rule-icon text-mark-rule-icon--wavy" aria-hidden="true" />
            Wavy
          </button>
          {markPopup.id !== null && (
            <button
              type="button"
              className="text-mark-remove"
              aria-label="Remove highlight"
              title="Remove highlight"
              onClick={removeMark}
            >
              ×
            </button>
          )}
        </div>
      )}

      <span className="ink-status">
        {inkEnabled ? "Drawing: on · Esc" : "Drawing: off · Esc"}
      </span>

      {copiedToast && <span className="copy-toast">Copied</span>}

      <div
        className="viewer"
        ref={scrollRef}
        tabIndex={-1}
        onScroll={handleViewerScroll}
        onPointerDown={(e) => {
          const target = e.target as HTMLElement;
          // Clicking outside the text/link layers clears the selection. The
          // selection highlight itself is a drag handle, so it must not clear.
          if (
            !target.closest(".text-layer") &&
            !target.closest(".page-link") &&
            !target.closest(".text-selection")
          ) {
            clearSelection();
          }
        }}
      >
        <div
          className="pages-stack"
          ref={stackRef}
          style={{ "--page-gap": `${(PAGE_GAP_UNITS * zoom) / 100}px` } as CSSProperties}
        >
          {rows.map((row) => (
            <div className="page-row" key={`row-${row[0]}`}>
              {row.map((index) => {
                const info = doc.info.pages[index];
                if (!info) return null;
                if (!livePages.has(index)) {
                  // Offscreen page: same box size as a real page, but no
                  // surface, images or canvases to lay out on every zoom.
                  const widthCss = Math.max(1, (info.width * zoom) / 100);
                  const heightCss = (widthCss * info.height) / Math.max(1, info.width);
                  const quarterTurn = rotation % 180 !== 0;
                  return (
                    <div
                      key={`${doc.key}-${index}`}
                      className="page-frame page-frame--placeholder"
                      data-page-index={index}
                      aria-hidden="true"
                      style={{
                        width: `${Math.max(1, quarterTurn ? heightCss : widthCss)}px`,
                        height: `${Math.max(1, quarterTurn ? widthCss : heightCss)}px`,
                      }}
                    />
                  );
                }
                const selectionSlice = selectionForPage(index);
                return (
                  <PageView
                    key={`${doc.key}-${index}`}
                    pageIndex={index}
                    info={info}
                    widthCss={Math.max(1, (info.width * zoom) / 100)}
                    rotation={rotation}
                    rendered={renderedForPage(index)}
                    mountCanvas={visibleSet.has(index)}
                    regions={regionImagesByPage.get(index)}
                    highlights={
                      visibleSet.has(index)
                        ? findHighlightsByPage.get(index)
                        : undefined
                    }
                    text={textCacheRef.current.get(index) ?? null}
                    links={linkCacheRef.current.get(index)}
                    selection={selectionSlice}
                    hasSelection={!!selection}
                    selectionText={selectionSlice ? selectedPlainText : undefined}
                    onSelectionStart={beginTextSelection}
                    onSelectionDrag={updateTextSelectionDrag}
                    onSelectionDragEnd={endTextSelectionDrag}
                    onSelectionExtend={extendSelectionTo}
                    onSelectionClear={clearSelection}
                    onOpenLink={handleOpenLink}
                    tool={activeTool}
                    penOptions={penOptions}
                    highlightOptions={highlightOptions}
                    shapeOptions={shapeOptions}
                    selectOptions={selectOptions}
                    selectionIds={
                      inkSelection && inkSelection.page === index
                        ? inkSelection.ids
                        : null
                    }
                    selectionMarkIds={
                      inkSelection && inkSelection.page === index
                        ? inkSelection.markIds
                        : null
                    }
                    onInkSelect={handleSelectIds}
                    onInkSelectionClear={handleSelectionClear}
                    onInkSelectionStart={handleSelectionStart}
                    onInkSelectionCommit={handleSelectionCommit}
                    onInkSelectionDelete={handleSelectionDelete}
                    onInkSelectionDuplicate={handleSelectionDuplicate}
                    onInkSelectionRecolor={handleSelectionRecolor}
                    inkBusRef={inkBusRef}
                    onEraseStart={beginErase}
                    onEraseSegment={eraseSegment}
                    textMarks={textMarks}
                    onTextMarkClick={showExistingMarkPopup}
                    inkEnabled={inkEnabled}
                    inkVersion={inkVersion}
                    strokesByPageRef={strokesByPageRef}
                    drawingRef={drawingRef}
                    onStrokeCommitted={handleStrokeCommitted}
                  />
                );
              })}
            </div>
          ))}
        </div>
      </div>

      {presenting && (
        <div
          className="presentation"
          role="dialog"
          aria-label="Presentation mode"
          onClick={() =>
            setPresPage((prev) => clamp(prev + 1, 0, Math.max(0, pageCount - 1)))
          }
        >
          {presLayout && (
            <div
              className="presentation-page"
              style={{
                width: `${Math.max(1, presLayout.boxWidthCss)}px`,
                height: `${Math.max(1, presLayout.boxHeightCss)}px`,
              }}
            >
              <div
                className="presentation-surface"
                style={{
                  width: `${Math.max(1, presLayout.widthCss)}px`,
                  height: `${Math.max(1, presLayout.heightCss)}px`,
                  transform: `translate(-50%, -50%) rotate(${rotation}deg)`,
                }}
              >
                {presImageUrl ? (
                  <img
                    className="presentation-image"
                    src={presImageUrl}
                    alt={`Page ${presPage + 1}`}
                    draggable={false}
                  />
                ) : (
                  <div className="presentation-placeholder" aria-hidden="true" />
                )}
              </div>
            </div>
          )}
          <span className="presentation-counter">
            {presPage + 1} / {pageCount}
          </span>
        </div>
      )}
    </>
  );
}

export const DocViewer = memo(DocViewerComponent);
