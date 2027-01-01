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

/** One selectable character with its normalized box. */
export type TextChar = {
  ch: string;
  rect: [number, number, number, number];
};

export type PageText = {
  page: number;
  has_text: boolean;
  text: string;
  chars: TextChar[];
};

/** A clickable link box: internal page target or external URL. */
export type PageLinkBox = {
  rect: [number, number, number, number];
  page: number | null;
  url: string | null;
};

/** Selected character range on one page (inclusive). */
export type TextSelection = {
  page: number;
  from: number;
  to: number;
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

type SelectionDrag =
  | { mode: "char"; anchor: number }
  | { mode: "word"; anchorFrom: number; anchorTo: number }
  | { mode: "sentence"; anchorFrom: number; anchorTo: number };

/** Gap between two characters, as a fraction of font height, that breaks a word. */
const WORD_GAP_RATIO = 0.15;

/** Edge auto-scroll while drag-selecting: zone from the viewport top/bottom. */
const EDGE_SCROLL_ZONE_PX = 64;
const EDGE_SCROLL_MIN_SPEED = 90;
const EDGE_SCROLL_MAX_SPEED = 1100;

/** Letters, digits and combining marks form words; punctuation breaks them. */
function isWordChar(ch: string): boolean {
  return /^[\p{L}\p{N}\p{M}]$/u.test(ch);
}

/** Closing marks that stay with the punctuation that ends a sentence. */
const SENTENCE_CLOSERS = new Set(['"', "'", "”", "’", "»", ")", "]", "}"]);

/** Opening marks skipped when looking for the capital that starts a sentence. */
const SENTENCE_OPENERS = new Set(['"', "'", "“", "‘", "«", "(", "["]);

/** Abbreviations whose final period does not end a sentence. */
const SENTENCE_ABBREVIATIONS = new Set([
  "approx",
  "ca",
  "cf",
  "co",
  "corp",
  "dept",
  "dr",
  "ed",
  "eds",
  "eq",
  "eqs",
  "est",
  "fig",
  "figs",
  "figure",
  "figures",
  "inc",
  "jr",
  "ltd",
  "md",
  "mr",
  "mrs",
  "ms",
  "no",
  "nos",
  "p",
  "pp",
  "prof",
  "ref",
  "refs",
  "sec",
  "section",
  "sr",
  "st",
  "table",
  "univ",
  "vol",
  "vols",
  "vs",
  "jan",
  "feb",
  "mar",
  "apr",
  "jun",
  "jul",
  "aug",
  "sep",
  "sept",
  "oct",
  "nov",
  "dec",
]);

/**
 * True when the period at `index` belongs to a number or an abbreviation
 * instead of ending a sentence.
 */
function isSentenceAbbreviation(
  chars: TextChar[],
  index: number,
  isWordBreak: (left: number, right: number) => boolean,
): boolean {
  const previous = index > 0 ? chars[index - 1] : null;
  const next = index < chars.length - 1 ? chars[index + 1] : null;
  // A decimal or section number such as 4.4, 0.012 or 168.55.
  if (previous && next && /^\d$/.test(previous.ch) && /^\d$/.test(next.ch)) {
    return true;
  }
  // Part of an ellipsis or repeated punctuation: only the final mark counts.
  if (previous?.ch === "." || next?.ch === ".") return true;

  let start = index;
  while (start > 0) {
    const ch = chars[start - 1].ch;
    if (!/^[\p{L}\p{N}\p{M}.]$/u.test(ch)) break;
    if (isWordBreak(start - 1, start)) break;
    start--;
  }
  const token = chars
    .slice(start, index)
    .map((char) => char.ch)
    .join("");
  if (!token) return false;
  // Dotted abbreviations: e.g., i.e., U.S., Ph.D.
  if (token.includes(".")) return true;
  // Initials such as J. or M.
  if (/^\p{Lu}$/u.test(token)) return true;
  const lower = token.toLowerCase();
  if (SENTENCE_ABBREVIATIONS.has(lower)) return true;
  if (lower === "al") {
    // "et al." is one abbreviation even though it has a space inside it.
    let previousEnd = start - 1;
    while (previousEnd >= 0 && /^\s$/.test(chars[previousEnd].ch)) {
      previousEnd--;
    }
    if (previousEnd >= 0) {
      let previousStart = previousEnd;
      while (
        previousStart > 0 &&
        isWordChar(chars[previousStart - 1].ch) &&
        !isWordBreak(previousStart - 1, previousStart)
      ) {
        previousStart--;
      }
      const previousWord = chars
        .slice(previousStart, previousEnd + 1)
        .map((char) => char.ch)
        .join("")
        .toLowerCase();
      if (previousWord === "et") return true;
    }
  }
  return false;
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
  /** Selection, only passed to the page it belongs to. */
  selection?: TextSelection | null;
  onSelectionChange?: (pageIndex: number, from: number, to: number) => void;
  onSelectionClear?: () => void;
  onOpenLink?: (link: PageLinkBox) => void;
  /** Plain text of the current selection, used for drag-and-drop out of the app. */
  selectionText?: string;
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
  text,
  links,
  selection,
  onSelectionChange,
  onSelectionClear,
  onOpenLink,
  selectionText,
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
      // Cap the backing store at very high zoom (see INK_MAX_CANVAS_PIXELS);
      // below the cap this is exactly the device pixel ratio, so nothing about
      // the stroke rendering changes at normal zoom.
      const capScale = Math.sqrt(
        INK_MAX_CANVAS_PIXELS / Math.max(1, width * height),
      );
      const ratio = Math.max(0.25, Math.min(dpr, capScale));
      const pixelWidth = Math.max(1, Math.round(width * ratio));
      const pixelHeight = Math.max(1, Math.round(height * ratio));
      sizeRef.current = { width, height };

      for (const canvas of [dry, wet, scratch]) {
        if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
          canvas.width = pixelWidth;
          canvas.height = pixelHeight;
        }
        const ctx = canvas.getContext("2d");
        if (ctx) ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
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

  // ---- Text selection and links -------------------------------------------
  // Selection works on PDFium text boxes, so it stays exact at any zoom,
  // rotation and page view: the boxes are normalized page coordinates, exactly
  // like the find highlights. Only active while annotation is off.
  const chars = text?.chars ?? [];
  const dragRef = useRef<SelectionDrag | null>(null);
  /** A single press that has not moved yet: it selects nothing until it drags. */
  const pendingRef = useRef<{ x: number; y: number; index: number } | null>(null);
  /** Character index a Shift+click extends from; kept after the mouse is up. */
  const extendAnchorRef = useRef<number | null>(null);
  /** Where the current text-layer/selection press started, to tell a click from a drag. */
  const downPointRef = useRef<{ x: number; y: number } | null>(null);
  /** True while the selection is being dragged out, so the trailing click is ignored. */
  const dragOutRef = useRef(false);
  const shiftClickRef = useRef(false);
  const suppressHighlightClickRef = useRef(false);
  // Edge auto-scroll while drag-selecting: the pointer stays where it is
  // while the viewport scrolls, so selection is re-evaluated every frame.
  const autoScrollPointerRef = useRef<{ x: number; y: number } | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const autoScrollLastRef = useRef(0);
  const updateSelectionAtClientRef = useRef<(clientX: number, clientY: number) => void>(
    () => {},
  );
  const autoScrollTickRef = useRef<(now: number) => void>(() => {});
  const [linkTip, setLinkTip] = useState<{ x: number; y: number } | null>(null);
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

  const charIndexAt = useCallback(
    (nx: number, ny: number): number => {
      let best = -1;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (let index = 0; index < chars.length; index++) {
        const [x, y, w, h] = chars[index].rect;
        if (
          nx >= x - 0.002 &&
          nx <= x + w + 0.002 &&
          ny >= y - h * 0.4 &&
          ny <= y + h * 1.4
        ) {
          return index;
        }
        const dx = x + w / 2 - nx;
        const dy = y + h / 2 - ny;
        const distance = dx * dx + dy * dy;
        if (distance < bestDistance) {
          bestDistance = distance;
          best = index;
        }
      }
      // Only snap to a character that is close to the pointer (about a line).
      return bestDistance < 0.004 ? best : -1;
    },
    [chars],
  );

  /**
   * True when two consecutive characters are separated by a word break: a
   * line break, whitespace, or a gap between the glyph boxes that is wide
   * relative to the font height. Some PDFs position words with kerning gaps
   * instead of real space glyphs, so the box gap is what tells words apart.
   */
  const isWordBreak = useCallback(
    (left: number, right: number): boolean => {
      const a = chars[left];
      const b = chars[right];
      const lineHeight = Math.max(a.rect[3], b.rect[3]);
      if (Math.abs(a.rect[1] - b.rect[1]) > lineHeight * 0.5) return true;
      if (/^\s$/.test(a.ch) || /^\s$/.test(b.ch)) return true;
      const gap = (b.rect[0] - (a.rect[0] + a.rect[2])) * info.width;
      const height = lineHeight * info.height;
      return gap > height * WORD_GAP_RATIO;
    },
    [chars, info.width, info.height],
  );

  const wordRange = useCallback(
    (index: number): [number, number] => {
      if (!isWordChar(chars[index].ch)) return [index, index];
      let from = index;
      let to = index;
      while (
        from > 0 &&
        isWordChar(chars[from - 1].ch) &&
        !isWordBreak(from - 1, from)
      ) {
        from--;
      }
      while (
        to < chars.length - 1 &&
        isWordChar(chars[to + 1].ch) &&
        !isWordBreak(to, to + 1)
      ) {
        to++;
      }
      return [from, to];
    },
    [chars, isWordBreak],
  );

  /**
   * Whole word at a character index. If the pointer is on whitespace or
   * punctuation, use the nearest word on that line so word-by-word dragging
   * never selects just a space or half a word.
   */
  const wordRangeNear = useCallback(
    (index: number): [number, number] => {
      if (index < 0 || index >= chars.length) return [index, index];
      if (isWordChar(chars[index].ch)) return wordRange(index);
      const line = chars[index].rect[1];
      const lineHeight = chars[index].rect[3];
      const sameLine = (at: number) =>
        Math.abs(chars[at].rect[1] - line) <
        Math.max(chars[at].rect[3], lineHeight) * 0.5;
      let next = index + 1;
      while (next < chars.length && sameLine(next) && !isWordChar(chars[next].ch)) next++;
      if (next < chars.length && sameLine(next)) return wordRange(next);
      let previous = index - 1;
      while (
        previous >= 0 &&
        sameLine(previous) &&
        !isWordChar(chars[previous].ch)
      ) {
        previous--;
      }
      if (previous >= 0 && sameLine(previous)) return wordRange(previous);
      return [index, index];
    },
    [chars, wordRange],
  );

  /** Visual lines of this page as index ranges, in reading order. */
  const lineRanges = useMemo(() => {
    const lines: { from: number; to: number; y: number; bottom: number; height: number }[] = [];
    let from = 0;
    for (let index = 1; index <= chars.length; index++) {
      const previous = chars[index - 1];
      if (
        index === chars.length ||
        Math.abs(chars[index].rect[1] - previous.rect[1]) > previous.rect[3] * 0.5
      ) {
        lines.push({
          from,
          to: index - 1,
          y: previous.rect[1],
          bottom: previous.rect[1] + previous.rect[3],
          height: previous.rect[3],
        });
        from = index;
      }
    }
    return lines;
  }, [chars]);

  /**
   * Paragraphs as index ranges. A paragraph break is a larger vertical gap
   * than the page's normal line pitch (or lines that go back up the page).
   */
  const paragraphRanges = useMemo(() => {
    if (lineRanges.length === 0) return [];
    const heights = lineRanges.map((line) => line.height).sort((a, b) => a - b);
    const medianHeight = heights[Math.floor(heights.length / 2)] || 1;
    const pitches: number[] = [];
    for (let i = 1; i < lineRanges.length; i++) {
      const pitch = lineRanges[i].y - lineRanges[i - 1].y;
      if (pitch > 0 && pitch <= medianHeight * 2.5) pitches.push(pitch);
    }
    pitches.sort((a, b) => a - b);
    const normalPitch =
      pitches.length > 0 ? pitches[Math.floor(pitches.length / 2)] : medianHeight * 1.5;
    const isBreak = (from: number, to: number): boolean => {
      const pitch = lineRanges[to].y - lineRanges[from].y;
      return pitch <= 0 || pitch > normalPitch * 1.35;
    };
    const paragraphs: { from: number; to: number }[] = [];
    let startLine = 0;
    for (let i = 1; i < lineRanges.length; i++) {
      if (isBreak(i - 1, i)) {
        paragraphs.push({
          from: lineRanges[startLine].from,
          to: lineRanges[i - 1].to,
        });
        startLine = i;
      }
    }
    paragraphs.push({
      from: lineRanges[startLine].from,
      to: lineRanges[lineRanges.length - 1].to,
    });
    return paragraphs;
  }, [lineRanges]);

  /**
   * Sentences of this page as index ranges. A sentence ends at a full stop,
   * question mark or exclamation mark followed by a space and a capital letter
   * (across line breaks too), or at the end of its paragraph. Periods inside
   * numbers and abbreviations do not end a sentence.
   */
  const sentenceRanges = useMemo(() => {
    if (chars.length === 0) return [];
    const isSpace = (ch: string) => /^\s$/.test(ch);
    const ranges: { from: number; to: number }[] = [];

    for (const paragraph of paragraphRanges) {
      const terminalEndAt = (index: number): number | null => {
        const ch = chars[index].ch;
        if (ch !== "." && ch !== "!" && ch !== "?") return null;
        if (ch === "." && isSentenceAbbreviation(chars, index, isWordBreak)) {
          return null;
        }
        let end = index;
        while (end < paragraph.to && SENTENCE_CLOSERS.has(chars[end + 1].ch)) {
          if (isWordBreak(end, end + 1)) break;
          end++;
        }
        let next = end + 1;
        let sawSpace = false;
        while (next <= paragraph.to && isSpace(chars[next].ch)) {
          sawSpace = true;
          next++;
        }
        // Paragraph end always ends the sentence, punctuation or not.
        if (next > paragraph.to) return end;
        if (!sawSpace && !isWordBreak(end, next)) return null;
        while (next <= paragraph.to && SENTENCE_OPENERS.has(chars[next].ch)) {
          next++;
        }
        if (next > paragraph.to) return end;
        return /^\p{Lu}$/u.test(chars[next].ch) ? end : null;
      };

      let start = paragraph.from;
      for (let index = paragraph.from; index <= paragraph.to; index++) {
        const end = terminalEndAt(index);
        if (end === null) continue;
        let from = start;
        while (from <= end && isSpace(chars[from].ch)) from++;
        let to = end;
        while (to >= from && isSpace(chars[to].ch)) to--;
        if (from <= to) ranges.push({ from, to });
        start = end + 1;
        index = end;
      }
      let from = start;
      while (from <= paragraph.to && isSpace(chars[from].ch)) from++;
      let to = paragraph.to;
      while (to >= from && isSpace(chars[to].ch)) to--;
      if (from <= to) ranges.push({ from, to });
    }
    return ranges;
  }, [chars, paragraphRanges, isWordBreak]);

  /** Triple-click: the sentence that contains (or is nearest to) the character. */
  const sentenceRange = useCallback(
    (index: number): [number, number] => {
      if (sentenceRanges.length === 0) return [index, index];
      const hit = sentenceRanges.find(
        (range) => index >= range.from && index <= range.to,
      );
      if (hit) return [hit.from, hit.to];
      const next = sentenceRanges.find((range) => range.from > index);
      const chosen = next ?? sentenceRanges[sentenceRanges.length - 1];
      return [chosen.from, chosen.to];
    },
    [sentenceRanges],
  );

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
    const [from, to] =
      mode === "sentence" ? sentenceRange(index) : wordRangeNear(index);
    extendAnchorRef.current = from;
    onSelectionChange?.(pageIndex, from, to);
    dragRef.current = { mode, anchorFrom: from, anchorTo: to };
  }

  function extendBlockSelection(
    drag: Extract<SelectionDrag, { mode: "word" | "sentence" }>,
    index: number,
  ): void {
    const [from, to] =
      drag.mode === "sentence" ? sentenceRange(index) : wordRangeNear(index);
    onSelectionChange?.(pageIndex, Math.min(drag.anchorFrom, from), Math.max(drag.anchorTo, to));
  }

  function stopAutoScroll(): void {
    if (autoScrollRafRef.current !== null) {
      window.cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
    autoScrollPointerRef.current = null;
  }

  updateSelectionAtClientRef.current = (clientX: number, clientY: number) => {
    const drag = dragRef.current;
    if (!drag) return;
    const point = pagePointFrom({ clientX, clientY });
    const index = point ? charIndexAt(point[0], point[1]) : -1;
    if (index < 0) return;
    if (drag.mode === "char") {
      onSelectionChange?.(pageIndex, drag.anchor, index);
    } else {
      extendBlockSelection(drag, index);
    }
  };

  autoScrollTickRef.current = (now: number) => {
    autoScrollRafRef.current = null;
    const pointer = autoScrollPointerRef.current;
    if (!pointer || !dragRef.current) {
      autoScrollPointerRef.current = null;
      return;
    }
    const root = frameRef.current?.closest(".viewer") as HTMLElement | null;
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
    updateSelectionAtClientRef.current(pointer.x, pointer.y);
    autoScrollRafRef.current = window.requestAnimationFrame((time) =>
      autoScrollTickRef.current(time),
    );
  };

  function updateAutoScroll(clientX: number, clientY: number): void {
    if (!dragRef.current) {
      stopAutoScroll();
      return;
    }
    const root = frameRef.current?.closest(".viewer") as HTMLElement | null;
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
  }

  useEffect(
    () => () => {
      if (autoScrollRafRef.current !== null) {
        window.cancelAnimationFrame(autoScrollRafRef.current);
        autoScrollRafRef.current = null;
      }
      autoScrollPointerRef.current = null;
    },
    [],
  );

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
    if (e.shiftKey && selection && index >= 0) {
      const anchor = extendAnchorRef.current ?? selection.from;
      extendAnchorRef.current = anchor;
      onSelectionChange?.(pageIndex, anchor, index);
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
    }
  }

  function handleTextPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const down = downPointRef.current;
    if (down) {
      if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > MOVE_SLOP) {
        // Moving the press turns it into a drag, which ends the click chain.
        resetClickSequence();
        const pending = pendingRef.current;
        if (pending) {
          pendingRef.current = null;
          dragRef.current = { mode: "char", anchor: pending.index };
          extendAnchorRef.current = pending.index;
        }
      }
    }
    const drag = dragRef.current;
    if (down && drag) {
      updateSelectionAtClientRef.current(e.clientX, e.clientY);
      updateAutoScroll(e.clientX, e.clientY);
      return;
    }
    if (down) return;
    // Hover: the text layer sits above the link boxes, so it resolves the link
    // under the pointer itself for the cursor and tooltip.
    const point = pagePointFrom(e);
    if (!point) return;
    updateLinkHover(e, linkAt(point[0], point[1]), e.currentTarget, "text");
  }

  function handleTextPointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    stopAutoScroll();
    const down = downPointRef.current;
    downPointRef.current = null;
    const drag = dragRef.current;
    dragRef.current = null;
    pendingRef.current = null;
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
    stopAutoScroll();
    downPointRef.current = null;
    dragRef.current = null;
    pendingRef.current = null;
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

  // Merge selected characters into one box per line run so highlighting is
  // cheap even for a whole page.
  const selectionRects: [number, number, number, number][] = [];
  if (selection && chars.length > 0) {
    const from = Math.max(0, Math.min(selection.from, selection.to));
    const to = Math.min(chars.length - 1, Math.max(selection.from, selection.to));
    let current: [number, number, number, number] | null = null;
    for (let index = from; index <= to; index++) {
      const [x, y, w, h] = chars[index].rect;
      if (
        current &&
        Math.abs(y - current[1]) < h * 0.4 &&
        Math.abs(h - current[3]) < h * 0.8 &&
        x <= current[0] + current[2] + 0.005
      ) {
        const right = Math.max(current[0] + current[2], x + w);
        current = [
          current[0],
          Math.min(current[1], y),
          right - current[0],
          Math.max(current[3], h),
        ];
      } else {
        if (current) selectionRects.push(current);
        current = [x, y, w, h];
      }
    }
    if (current) selectionRects.push(current);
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
        // Click count is tracked here so a press on a selection highlight and a
        // press on the text layer take part in the same double/triple click.
        onPointerDownCapture={trackClick}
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
                      const anchor = extendAnchorRef.current ?? selection.from;
                      extendAnchorRef.current = anchor;
                      onSelectionChange?.(pageIndex, anchor, index);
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
        {mountCanvas && (
          // Text layer: only takes the pointer while annotation is off, and
          // only on pages that really have text, so a scanned page keeps the
          // normal cursor and never blocks scrolling or drawing.
          <div
            className="text-layer"
            aria-hidden="true"
            style={{
              pointerEvents: inkEnabled || chars.length === 0 ? "none" : "auto",
            }}
            onPointerDown={handleTextPointerDown}
            onPointerMove={handleTextPointerMove}
            onPointerUp={handleTextPointerUp}
            onPointerCancel={handleTextPointerCancel}
            onPointerLeave={(e) => {
              if (!dragRef.current) clearLinkHover(e.currentTarget, "text");
            }}
          />
        )}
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
