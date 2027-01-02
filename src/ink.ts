import { getStroke, type StrokeOptions } from "perfect-freehand";

export type Tool = "pen" | "highlighter";

/** Pen nib behaviour: ballpoint is uniform, fountain thins with speed. */
export type PenType = "ballpoint" | "fountain";

/** Pen look chosen in the pill popover; stored with every new stroke. */
export type PenOptions = {
  type: PenType;
  color: string;
  /** Width in the same units as PEN_SIZE (3.2 = the original pen). */
  size: number;
};

export const PEN_COLORS: { name: string; value: string }[] = [
  { name: "Black", value: "#111111" },
  { name: "Blue", value: "#1f5fd6" },
  { name: "Red", value: "#d42a2a" },
  { name: "Green", value: "#1d8a3c" },
  { name: "Purple", value: "#7a3cc4" },
  { name: "Orange", value: "#e07a1f" },
];

export const PEN_SIZE_MIN = 1.2;
export const PEN_SIZE_MAX = 9;

export const DEFAULT_PEN_OPTIONS: PenOptions = {
  type: "ballpoint",
  color: PEN_COLORS[0].value,
  size: 3.2,
};

/** Tool selected in the floating annotation pill. */
export type AnnotationTool = "read" | Tool | "eraser";

/** Eraser behaviour: remove whole strokes or only the touched part. */
export type EraserMode = "whole" | "partial";

/** Eraser look and reach chosen in the eraser popover. */
export type EraserOptions = {
  mode: EraserMode;
  /** Eraser diameter in the same units as PEN_SIZE. */
  size: number;
  /** Only pen strokes are erasable while this is on. */
  penOnly: boolean;
  /** Only highlighter strokes and text highlights are erasable. */
  highlightOnly: boolean;
};

export const ERASER_SIZE_MIN = 6;
export const ERASER_SIZE_MAX = 64;

export const DEFAULT_ERASER_OPTIONS: EraserOptions = {
  mode: "whole",
  size: 22,
  penOnly: false,
  highlightOnly: false,
};

/** Point in page coordinates, normalized by the displayed page width. */
export type PagePoint = [number, number];

export type Stroke = {
  tool: Tool;
  points: PagePoint[];
  /** Pen only; missing means the original fountain pen in the ink colour. */
  penType?: PenType;
  color?: string;
  size?: number;
};


export const INK_COLOR = "#111111";
// Ink widths are tuned at a 680 CSS px page width. At any zoom the width is
// scaled with the page, so an existing stroke keeps its place and its relative
// thickness instead of getting thinner as the page grows.
const INK_REFERENCE_WIDTH = 680;

/** Eraser radius in normalized page units (both axes share the page width). */
export function eraserRadiusNorm(size: number): number {
  return size / 2 / INK_REFERENCE_WIDTH;
}

/** On-screen diameter of the eraser ring at the current page width. */
export function eraserDiameterCss(size: number, pageWidthCss: number): number {
  return size * (pageWidthCss / INK_REFERENCE_WIDTH);
}

/** Half the drawn width of a stroke in normalized page units. */
function strokeHalfWidthNorm(stroke: Stroke): number {
  const fallback = stroke.tool === "pen" ? PEN_SIZE : HIGHLIGHT_WIDTH;
  return (stroke.size ?? fallback) / 2 / INK_REFERENCE_WIDTH;
}

function pointSegmentDistance(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSq = dx * dx + dy * dy;
  let t = lengthSq > 0 ? ((px - ax) * dx + (py - ay) * dy) / lengthSq : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

function cross(
  ox: number,
  oy: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  return (ax - ox) * (by - oy) - (ay - oy) * (bx - ox);
}

function segmentsIntersect(
  a: PagePoint,
  b: PagePoint,
  c: PagePoint,
  d: PagePoint,
): boolean {
  const d1 = cross(a[0], a[1], b[0], b[1], c[0], c[1]);
  const d2 = cross(a[0], a[1], b[0], b[1], d[0], d[1]);
  const d3 = cross(c[0], c[1], d[0], d[1], a[0], a[1]);
  const d4 = cross(c[0], c[1], d[0], d[1], b[0], b[1]);
  return (
    ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
    ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
  );
}

/** Shortest distance between two line segments in normalized page space. */
function segmentDistance(a: PagePoint, b: PagePoint, c: PagePoint, d: PagePoint): number {
  if (segmentsIntersect(a, b, c, d)) return 0;
  return Math.min(
    pointSegmentDistance(a[0], a[1], c[0], c[1], d[0], d[1]),
    pointSegmentDistance(b[0], b[1], c[0], c[1], d[0], d[1]),
    pointSegmentDistance(c[0], c[1], a[0], a[1], b[0], b[1]),
    pointSegmentDistance(d[0], d[1], a[0], a[1], b[0], b[1]),
  );
}

/** The [0,1] part of a segment that lies inside a disc, or null. */
function segmentDiscInterval(
  p0: PagePoint,
  p1: PagePoint,
  center: PagePoint,
  radius: number,
): [number, number] | null {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  const fx = p0[0] - center[0];
  const fy = p0[1] - center[1];
  const a = dx * dx + dy * dy;
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - radius * radius;
  if (a < 1e-18) return c <= 0 ? [0, 1] : null;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const root = Math.sqrt(disc);
  const lo = Math.max(0, (-b - root) / (2 * a));
  const hi = Math.min(1, (-b + root) / (2 * a));
  if (hi <= lo) return null;
  return [lo, hi];
}

/** True when any part of the stroke lies under the eraser path. */
export function strokeTouchesEraser(
  stroke: Stroke,
  eraser: PagePoint[],
  radiusNorm: number,
): boolean {
  const points = stroke.points;
  if (points.length === 0 || eraser.length === 0) return false;
  const reach = radiusNorm + strokeHalfWidthNorm(stroke);
  const eraserSegments =
    eraser.length === 1
      ? [[eraser[0], eraser[0]] as const]
      : eraser.slice(1).map((point, index) => [eraser[index], point] as const);
  if (points.length === 1) {
    const [px, py] = points[0];
    return eraserSegments.some(
      ([a, b]) => pointSegmentDistance(px, py, a[0], a[1], b[0], b[1]) <= reach,
    );
  }
  for (let i = 1; i < points.length; i++) {
    for (const [a, b] of eraserSegments) {
      if (segmentDistance(points[i - 1], points[i], a, b) <= reach) return true;
    }
  }
  return false;
}

/**
 * Remove the parts of a stroke that fall under the eraser path. Returns the
 * remaining pieces, or null when the eraser missed the stroke entirely.
 */
export function splitStrokeByEraser(
  stroke: Stroke,
  eraser: PagePoint[],
  radiusNorm: number,
): Stroke[] | null {
  const points = stroke.points;
  if (points.length === 0 || eraser.length === 0) return null;
  const reach = radiusNorm + strokeHalfWidthNorm(stroke);
  const eraserSegments =
    eraser.length === 1
      ? [[eraser[0], eraser[0]] as const]
      : eraser.slice(1).map((point, index) => [eraser[index], point] as const);

  if (points.length === 1) {
    const [px, py] = points[0];
    const hit = eraserSegments.some(
      ([a, b]) => pointSegmentDistance(px, py, a[0], a[1], b[0], b[1]) <= reach,
    );
    return hit ? [] : null;
  }

  const at = (p0: PagePoint, p1: PagePoint, t: number): PagePoint => [
    p0[0] + (p1[0] - p0[0]) * t,
    p0[1] + (p1[1] - p0[1]) * t,
  ];

  const pieces: PagePoint[][] = [];
  let current: PagePoint[] = [points[0]];
  let touched = false;
  const flush = () => {
    if (current.length < 2) {
      current = [];
      return;
    }
    const clean: PagePoint[] = [current[0]];
    for (let i = 1; i < current.length; i++) {
      const last = clean[clean.length - 1];
      if (last[0] !== current[i][0] || last[1] !== current[i][1]) {
        clean.push(current[i]);
      }
    }
    if (clean.length >= 2) pieces.push(clean);
    current = [];
  };

  for (let i = 1; i < points.length; i++) {
    const p0 = points[i - 1];
    const p1 = points[i];
    if (current.length === 0) current.push(p0);
    const cuts: [number, number][] = [];
    for (const [a, b] of eraserSegments) {
      const interval = segmentDiscInterval(p0, p1, a, reach);
      if (interval) cuts.push(interval);
      // A fast eraser move connects two points; its swept area lies between
      // them, which the interval above already covers.
      if (a !== b) {
        const second = segmentDiscInterval(p0, p1, b, reach);
        if (second) cuts.push(second);
      }
    }
    if (cuts.length === 0) {
      current.push(p1);
      continue;
    }
    touched = true;
    cuts.sort((left, right) => left[0] - right[0]);
    const merged: [number, number][] = [];
    for (const interval of cuts) {
      const last = merged[merged.length - 1];
      if (last && interval[0] <= last[1] + 1e-9) {
        last[1] = Math.max(last[1], interval[1]);
      } else {
        merged.push([interval[0], interval[1]]);
      }
    }
    let previous = 0;
    for (const [start, end] of merged) {
      if (start > previous + 1e-9) {
        current.push(at(p0, p1, start));
        flush();
      } else {
        current = [];
      }
      previous = end;
    }
    if (previous < 1 - 1e-9) {
      current.push(at(p0, p1, previous));
      current.push(p1);
    }
  }
  flush();
  return touched ? pieces.map((piece) => ({ ...stroke, points: piece })) : null;
}

// Black ballpoint: ~2.5px effective width. With no real pressure (mouse),
// perfect-freehand simulates light pressure from velocity so the line
// thickens slightly on slow strokes and thins on fast ones.
const PEN_SIZE = 3.2;
const PEN_OPTIONS: StrokeOptions = {
  size: PEN_SIZE,
  thinning: 0.4,
  smoothing: 0.5,
  streamline: 0.65,
  simulatePressure: true,
  easing: (t) => t,
  start: { cap: true, taper: 0 },
  end: { cap: true, taper: 0 },
  last: true,
};

// Highlighter: pastel chisel, size in the same page-width units as the pen.
const HIGHLIGHT_COLOR = "#ffe000";
const HIGHLIGHT_WIDTH = 18;
// Target alpha applied once per stroke (via multiply) after flattening the
// whole stroke in an opaque offscreen buffer.
const HIGHLIGHT_ALPHA = 0.45;

/** Pastel highlighter colours offered in the pill popup. */
export const HIGHLIGHT_COLORS: { name: string; value: string }[] = [
  { name: "Yellow", value: "#ffe000" },
  { name: "Green", value: "#8ff0a4" },
  { name: "Pink", value: "#ffadd2" },
  { name: "Orange", value: "#ffc078" },
  { name: "Cyan", value: "#8ce5f0" },
];

export const HIGHLIGHT_SIZE_MIN = 8;
export const HIGHLIGHT_SIZE_MAX = 48;

export type HighlightOptions = {
  color: string;
  /** Width in the same units as PEN_SIZE; 18 is the original highlighter. */
  size: number;
};

export const DEFAULT_HIGHLIGHT_OPTIONS: HighlightOptions = {
  color: HIGHLIGHT_COLORS[0].value,
  size: HIGHLIGHT_WIDTH,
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

export function clearCanvas(ctx: CanvasRenderingContext2D): void {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.restore();
}

export function buildPenPath(
  points: PagePoint[],
  pageWidthCss: number,
  penType: PenType = "fountain",
  penSize: number = PEN_SIZE,
): Path2D | null {
  if (points.length === 0 || pageWidthCss <= 0) return null;
  if (points.length === 1) {
    // Single click: a round dot exactly one nib wide.
    const radius = Math.max(
      0.5,
      (penSize * (pageWidthCss / INK_REFERENCE_WIDTH)) / 2,
    );
    const path = new Path2D();
    path.arc(
      points[0][0] * pageWidthCss,
      points[0][1] * pageWidthCss,
      radius,
      0,
      Math.PI * 2,
    );
    return path;
  }
  const scaled = points.map(([nx, ny]) => [nx * pageWidthCss, ny * pageWidthCss]);
  // Ballpoint keeps one thickness for the whole stroke; fountain keeps the
  // original pressure/velocity thinning.
  const options: StrokeOptions =
    penType === "ballpoint"
      ? { ...PEN_OPTIONS, thinning: 0, simulatePressure: false, streamline: 0.7 }
      : PEN_OPTIONS;
  const outline = getStroke(scaled, {
    ...options,
    size: penSize * (pageWidthCss / INK_REFERENCE_WIDTH),
  });
  if (outline.length === 0) return null;
  return new Path2D(getSvgPathFromStroke(outline));
}

/**
 * Steady, smoothed centreline for a freehand stroke: dedupe, resample at about
 * one CSS pixel, then run a (1,2,1)/4 averaging kernel three times. The pen
 * gets this from perfect-freehand's streamline; the highlighter feeds the same
 * quality into its chisel ribbon so slow strokes lose their jagged corners.
 */
function smoothCenterline(
  points: PagePoint[],
  pageWidthCss: number,
): { xs: number[]; ys: number[] } {
  const rawX: number[] = [];
  const rawY: number[] = [];
  for (const [nx, ny] of points) {
    const x = nx * pageWidthCss;
    const y = ny * pageWidthCss;
    if (rawX.length > 0) {
      const dx = x - rawX[rawX.length - 1];
      const dy = y - rawY[rawY.length - 1];
      if (dx * dx + dy * dy < 0.01) continue;
    }
    rawX.push(x);
    rawY.push(y);
  }
  if (rawX.length === 0) return { xs: [], ys: [] };

  const xs: number[] = [rawX[0]];
  const ys: number[] = [rawY[0]];
  for (let i = 1; i < rawX.length; i++) {
    const dx = rawX[i] - rawX[i - 1];
    const dy = rawY[i] - rawY[i - 1];
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy)));
    for (let step = 1; step <= steps; step++) {
      xs.push(rawX[i - 1] + (dx * step) / steps);
      ys.push(rawY[i - 1] + (dy * step) / steps);
    }
  }

  for (let pass = 0; pass < 3 && xs.length > 2; pass++) {
    const sx = xs.slice();
    const sy = ys.slice();
    for (let i = 1; i < xs.length - 1; i++) {
      sx[i] = (xs[i - 1] + xs[i] * 2 + xs[i + 1]) / 4;
      sy[i] = (ys[i - 1] + ys[i] * 2 + ys[i + 1]) / 4;
    }
    for (let i = 1; i < xs.length - 1; i++) {
      xs[i] = sx[i];
      ys[i] = sy[i];
    }
  }
  return { xs, ys };
}

/** Trace one side of the ribbon with quadratic curves through the samples. */
function traceEdge(
  path: Path2D,
  points: [number, number][],
  reverse: boolean,
  start: boolean,
): void {
  const list = reverse ? [...points].reverse() : points;
  const last = list[list.length - 1];
  if (start) path.moveTo(list[0][0], list[0][1]);
  else path.lineTo(list[0][0], list[0][1]);
  for (let i = 1; i < list.length - 1; i++) {
    path.quadraticCurveTo(
      list[i][0],
      list[i][1],
      (list[i][0] + list[i + 1][0]) / 2,
      (list[i][1] + list[i + 1][1]) / 2,
    );
  }
  path.lineTo(last[0], last[1]);
}

/**
 * Flat chisel ribbon: constant-width band around the smoothed centreline with
 * perpendicular flat ends. Joins carry no miter extension (so sharp turns can
 * never spike); round discs at the interior samples fill the outside of bends.
 */
function buildChiselPath(
  points: PagePoint[],
  pageWidthCss: number,
  widthCss: number,
): Path2D | null {
  if (points.length === 0 || pageWidthCss <= 0) return null;
  const { xs, ys } = smoothCenterline(points, pageWidthCss);
  const n = xs.length;
  if (n === 0) return null;

  const half = widthCss / 2;
  const path = new Path2D();
  if (n === 1) {
    // Single click: a round dot exactly one highlighter wide.
    path.arc(xs[0], ys[0], half, 0, Math.PI * 2);
    return path;
  }

  const left: [number, number][] = [];
  const right: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    let dx: number;
    let dy: number;
    if (i === 0) {
      dx = xs[1] - xs[0];
      dy = ys[1] - ys[0];
    } else if (i === n - 1) {
      dx = xs[n - 1] - xs[n - 2];
      dy = ys[n - 1] - ys[n - 2];
    } else {
      dx = xs[i + 1] - xs[i - 1];
      dy = ys[i + 1] - ys[i - 1];
    }
    const length = Math.hypot(dx, dy) || 1;
    const nx = -dy / length;
    const ny = dx / length;
    left.push([xs[i] + nx * half, ys[i] + ny * half]);
    right.push([xs[i] - nx * half, ys[i] - ny * half]);
  }

  traceEdge(path, left, false, true);
  traceEdge(path, right, true, false);
  path.closePath();
  return path;
}

/**
 * Flatten one highlighter stroke in the opaque scratch buffer, then composite
 * it onto `ctx` once at HIGHLIGHT_ALPHA with multiply. Self-overlap inside the
 * stroke therefore stays flat, while separate strokes multiply/darken.
 */
export function compositeHighlight(
  ctx: CanvasRenderingContext2D,
  scratch: HTMLCanvasElement,
  scratchCtx: CanvasRenderingContext2D,
  points: PagePoint[],
  pageWidthCss: number,
  color: string = HIGHLIGHT_COLOR,
  size: number = HIGHLIGHT_WIDTH,
): void {
  scratchCtx.save();
  scratchCtx.setTransform(1, 0, 0, 1, 0, 0);
  scratchCtx.clearRect(0, 0, scratch.width, scratch.height);
  scratchCtx.restore();

  const widthCss = size * (pageWidthCss / INK_REFERENCE_WIDTH);
  const path = buildChiselPath(points, pageWidthCss, widthCss);
  if (!path) return;
  scratchCtx.fillStyle = color;
  scratchCtx.fill(path); // full alpha: overlapping parts of one stroke stay even
  // Round joins: a disc at every interior sample fills the outside of sharp
  // direction changes so no notch can open. The two ends stay flat.
  const centerline = smoothCenterline(points, pageWidthCss);
  const n = centerline.xs.length;
  if (n > 2) {
    const radius = widthCss / 2;
    scratchCtx.beginPath();
    for (let i = 1; i < n - 1; i++) {
      scratchCtx.moveTo(centerline.xs[i] + radius, centerline.ys[i]);
      scratchCtx.arc(centerline.xs[i], centerline.ys[i], radius, 0, Math.PI * 2);
    }
    scratchCtx.fill();
  }

  ctx.save();
  // Identity transform so the buffer copies pixel-for-pixel (both are DPR-scaled).
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = HIGHLIGHT_ALPHA;
  ctx.globalCompositeOperation = "multiply";
  ctx.drawImage(scratch, 0, 0);
  ctx.restore();
}

export function pointFromEvent(
  ev: { clientX: number; clientY: number },
  mapping: PageMapping,
): PagePoint {
  const dx = ev.clientX - mapping.centerX;
  const dy = ev.clientY - mapping.centerY;
  // Undo the page rotation, then move to the page's own top-left corner. The
  // page surface keeps its unrotated size, so ink stays in page coordinates.
  const localX = dx * mapping.cos + dy * mapping.sin + mapping.width / 2;
  const localY = -dx * mapping.sin + dy * mapping.cos + mapping.height / 2;
  return [localX / mapping.width, localY / mapping.width];
}

/** Screen geometry of one page, so a rotated page can map pointers back. */
export type PageMapping = {
  /** Centre of the page surface, in client (screen) coordinates. */
  centerX: number;
  centerY: number;
  /** Unrotated page surface size in CSS pixels. */
  width: number;
  height: number;
  cos: number;
  sin: number;
};

export function mappingFor(
  surface: HTMLElement,
  rotationDeg: number,
): PageMapping | null {
  const rect = surface.getBoundingClientRect();
  const width = surface.clientWidth;
  const height = surface.clientHeight;
  if (width <= 0 || height <= 0 || rect.width <= 0 || rect.height <= 0) return null;
  const rad = (rotationDeg * Math.PI) / 180;
  return {
    centerX: rect.left + rect.width / 2,
    centerY: rect.top + rect.height / 2,
    width,
    height,
    cos: Math.cos(rad),
    sin: Math.sin(rad),
  };
}
