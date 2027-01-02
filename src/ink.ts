import { getStroke, type StrokeOptions } from "perfect-freehand";

/** Hand-drawn tools; shapes are vector annotations drawn with the same ink. */
export type Tool = "pen" | "highlighter" | "shape";

/**
 * Vector shapes. The first five are the shape tool's own kinds; the rest only
 * ever come out of hold-to-convert, so they never appear in the tool row.
 */
export type ShapeKind =
  | "rectangle"
  | "circle"
  | "ellipse"
  | "line"
  | "arrow"
  | "square"
  | "triangle"
  | "pentagon"
  | "diamond"
  | "cloud";

/** Kinds a rough held stroke can turn into. */
export const RECOGNIZED_KINDS: ShapeKind[] = [
  "square",
  "rectangle",
  "circle",
  "ellipse",
  "triangle",
  "pentagon",
  "diamond",
  "line",
  "arrow",
  "cloud",
];

export const SHAPE_KINDS: { kind: ShapeKind; name: string }[] = [
  { kind: "rectangle", name: "Rectangle" },
  { kind: "square", name: "Square" },
  { kind: "circle", name: "Circle" },
  { kind: "ellipse", name: "Ellipse" },
  { kind: "triangle", name: "Triangle" },
  { kind: "pentagon", name: "Pentagon" },
  { kind: "diamond", name: "Diamond" },
  { kind: "cloud", name: "Cloud" },
  { kind: "line", name: "Line" },
  { kind: "arrow", name: "Arrow" },
];

/** Shape drawing options. Colour and thickness are the pen options. */
export type ShapeOptions = {
  kind: ShapeKind;
  /** Round endpoints to a coarse page grid so shapes line up. */
  snap: boolean;
};

export const DEFAULT_SHAPE_OPTIONS: ShapeOptions = {
  kind: "rectangle",
  snap: false,
};

/** Highlighter end shape: flat chisel ends or rounded ends. */
export type HighlightEdge = "chisel" | "round";

/** Pen nib behaviour: ballpoint is uniform, fountain thins with speed. */
export type PenType = "ballpoint" | "fountain";

/** Pen look chosen in the pill popover; stored with every new stroke. */
export type PenOptions = {
  type: PenType;
  color: string;
  /** Width in the same units as PEN_SIZE (3.2 = the original pen). */
  size: number;
  /** Opacity of the ink, 0.05..1 (1 = solid, the original pen). */
  alpha: number;
  /** Lock the stroke to the first horizontal/vertical direction. */
  straight: boolean;
  /** Draw an even sine wave along the line (for underlines). */
  wavy: boolean;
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
  alpha: 1,
  straight: false,
  wavy: false,
};

/** Wavy pen: amplitude in CSS px, wavelength as a fraction of the page width. */
const WAVE_AMPLITUDE_CSS = 3;
// 0.0142 page widths per wave is 8.7 CSS px on a 612 px page, i.e. about 11.5
// waves per 100 CSS px at 100% zoom. The text wavy underline uses the same
// ratio, so both waves have the same density. The period is fixed in page
// units, so it scales with the zoom like the ink does.
export const WAVE_LENGTH_RATIO = 0.0142;

/**
 * Replace a straight drag with an even sine wave along the line from start to
 * end, offset perpendicular to it. Used for hand-drawn underlines.
 */
export function wavyPoints(
  from: PagePoint,
  to: PagePoint,
  pageWidthCss: number,
): PagePoint[] {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const lengthCss = Math.hypot(dx, dy) * pageWidthCss;
  if (lengthCss < 1 || pageWidthCss <= 0) return [from, to];
  // Amplitude is stored in page units (fractions of the page width);
  // wavelength stays in CSS pixels, the same unit as lengthCss below. Mixing
  // the two made the wave alias, so its period changed with drag speed.
  const amplitude = WAVE_AMPLITUDE_CSS / pageWidthCss;
  const wavelength = Math.max(3, pageWidthCss * WAVE_LENGTH_RATIO);
  // Ten samples per wave keeps the polyline smooth instead of aliased.
  const steps = Math.max(16, Math.min(2400, Math.ceil(lengthCss / (wavelength / 10))));
  const nx = lengthCss > 0 ? -dy / Math.hypot(dx, dy) : 0;
  const ny = lengthCss > 0 ? dx / Math.hypot(dx, dy) : 0;
  const points: PagePoint[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const wave = Math.sin((t * lengthCss) / wavelength * Math.PI * 2) * amplitude;
    points.push([from[0] + dx * t + nx * wave, from[1] + dy * t + ny * wave]);
  }
  return points;
}

/** Tool selected in the floating annotation pill. */
export type AnnotationTool = "read" | Tool | "eraser" | "select";

/** How the select tool collects items: a rectangle or a freehand lasso. */
export type SelectMode = "marquee" | "lasso";

export type SelectOptions = {
  mode: SelectMode;
};

export const DEFAULT_SELECT_OPTIONS: SelectOptions = { mode: "marquee" };


/** Eraser behaviour: remove whole strokes or only the touched part. */
/** Contact size of the eraser, in CSS pixels on the current page width. */
export const ERASER_CONTACT_CSS = 11;

/** Point in page coordinates, normalized by the displayed page width. */
export type PagePoint = [number, number];

export type Stroke = {
  /** Stable identity, assigned when the stroke is committed or first selected. */
  id?: string;
  tool: Tool;
  points: PagePoint[];
  /** Pen only; missing means the original fountain pen in the ink colour. */
  penType?: PenType;
  color?: string;
  size?: number;
  /** Opacity captured when drawn; missing means fully opaque. */
  alpha?: number;
  /** Shapes only: which vector shape this stroke represents. */
  shape?: ShapeKind;
  /** Highlighter end mode captured when the stroke was drawn. */
  edge?: HighlightEdge;
};


export const INK_COLOR = "#111111";
// Ink widths are tuned at a 680 CSS px page width. At any zoom the width is
// scaled with the page, so an existing stroke keeps its place and its relative
// thickness instead of getting thinner as the page grows.
const INK_REFERENCE_WIDTH = 680;

/** Eraser radius in normalized page units (both axes share the page width). */
/** Eraser contact radius in page units at the current page width. */
export function eraserRadiusNorm(pageWidthCss: number): number {
  if (pageWidthCss <= 0) return ERASER_CONTACT_CSS / 2 / INK_REFERENCE_WIDTH;
  return ERASER_CONTACT_CSS / 2 / pageWidthCss;
}

/** On-screen size of the eraser cursor. */
export const ERASER_CURSOR_CSS = 22;

/** Half the drawn width of a stroke in normalized page units. */
/** Half the painted width of a stroke, in page-width units. */
export function strokeHalfWidthNorm(stroke: Stroke): number {
  const fallback = stroke.tool === "highlighter" ? HIGHLIGHT_WIDTH : PEN_SIZE;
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

/**
 * Outline of the shapes that are not one rect, ellipse or segment, in page
 * units. A triangle and a pentagon are regular polygons inside `from`/`to`; a
 * cloud is a ring of rounded bumps. The polyline is dense enough for both
 * stroking and hit-testing.
 *
 * A triangle with `to` above `from` is drawn point-down, which is how the
 * recognizer remembers an upside-down sketch.
 */
function polygonOutline(kind: ShapeKind, from: PagePoint, to: PagePoint): PagePoint[] {
  const minX = Math.min(from[0], to[0]);
  const maxX = Math.max(from[0], to[0]);
  const minY = Math.min(from[1], to[1]);
  const maxY = Math.max(from[1], to[1]);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const rx = (maxX - minX) / 2;
  const ry = (maxY - minY) / 2;
  const points: PagePoint[] = [];
  if (kind === "diamond") {
    points.push([cx, minY]);
    points.push([maxX, cy]);
    points.push([cx, maxY]);
    points.push([minX, cy]);
    points.push([cx, minY]);
    return points;
  }
  if (kind === "triangle") {
    const pointDown = to[1] < from[1];
    points.push([cx, pointDown ? maxY : minY]);
    points.push([minX, pointDown ? minY : maxY]);
    points.push([maxX, pointDown ? minY : maxY]);
    points.push([cx, pointDown ? maxY : minY]);
    return points;
  }
  if (kind === "pentagon") {
    for (let i = 0; i <= 5; i++) {
      const a = -Math.PI / 2 + (i * Math.PI * 2) / 5;
      points.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
    }
    return points;
  }
  // Cloud: a ring of quadratic bumps. The base ring is pulled in by the bump
  // height so the tips land on the gesture's own bounding box.
  const bumps = 9;
  const radius = Math.max(Math.min(rx, ry), 1e-6);
  const bump = (0.62 * Math.PI * radius) / bumps;
  const shrink = Math.max(0.55, 1 - bump / radius);
  const base = (a: number): PagePoint => [
    cx + Math.cos(a) * rx * shrink,
    cy + Math.sin(a) * ry * shrink,
  ];
  for (let j = 0; j < bumps; j++) {
    const a0 = (j * Math.PI * 2) / bumps;
    const a1 = ((j + 1) * Math.PI * 2) / bumps;
    const am = (a0 + a1) / 2;
    const p0 = base(a0);
    const p1 = base(a1);
    const pm = base(am);
    let nx = Math.cos(am) / Math.max(rx, 1e-9);
    let ny = Math.sin(am) / Math.max(ry, 1e-9);
    const normalLength = Math.hypot(nx, ny) || 1;
    nx /= normalLength;
    ny /= normalLength;
    const ctrl: PagePoint = [pm[0] + nx * bump, pm[1] + ny * bump];
    const steps = 6;
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const u = 1 - t;
      points.push([
        u * u * p0[0] + 2 * u * t * ctrl[0] + t * t * p1[0],
        u * u * p0[1] + 2 * u * t * ctrl[1] + t * t * p1[1],
      ]);
    }
  }
  points.push(points[0]);
  return points;
}

/**
 * Polyline used for hit-testing a shape: the eraser has to touch the real
 * outline, not the invisible diagonal from the first to the second point.
 */
function shapeHitPoints(stroke: Stroke): PagePoint[] {
  const kind = stroke.shape;
  if (!kind || stroke.points.length < 2) return stroke.points;
  const [from, to] = stroke.points;
  const points: PagePoint[] = [];
  if (kind === "triangle" && stroke.points.length >= 3) {
    const vertices = stroke.points;
    return [...vertices, vertices[0]];
  }
  if (kind === "diamond" || kind === "triangle" || kind === "pentagon" || kind === "cloud") {
    return polygonOutline(kind, from, to);
  }
  if (kind === "rectangle" || kind === "ellipse") {
    const minX = Math.min(from[0], to[0]);
    const maxX = Math.max(from[0], to[0]);
    const minY = Math.min(from[1], to[1]);
    const maxY = Math.max(from[1], to[1]);
    if (kind === "rectangle") {
      const steps = 12;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        points.push([minX + (maxX - minX) * t, minY]);
        points.push([maxX, minY + (maxY - minY) * t]);
        points.push([maxX - (maxX - minX) * t, maxY]);
        points.push([minX, maxY - (maxY - minY) * t]);
      }
    } else {
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      const rx = Math.abs(maxX - minX) / 2;
      const ry = Math.abs(maxY - minY) / 2;
      for (let i = 0; i <= 48; i++) {
        const a = (i / 48) * Math.PI * 2;
        points.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
      }
    }
    return points;
  }
  if (kind === "circle") {
    const radius = Math.hypot(to[0] - from[0], to[1] - from[1]);
    for (let i = 0; i <= 48; i++) {
      const a = (i / 48) * Math.PI * 2;
      points.push([from[0] + Math.cos(a) * radius, from[1] + Math.sin(a) * radius]);
    }
    return points;
  }
  points.push(from, to);
  if (kind === "arrow") {
    const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const angle = Math.atan2(to[1] - from[1], to[0] - from[0]);
    const head = Math.min(length * 0.4, Math.max(0.013, 0.0053 * 3.6));
    for (const side of [-1, 1]) {
      const a = angle + side * (Math.PI / 7);
      points.push([to[0] - Math.cos(a) * head, to[1] - Math.sin(a) * head], to);
    }
  }
  return points;
}

/** Cheap bounding box of a stroke (shapes use their real outline extent). */
export function strokeBounds(
  stroke: Stroke,
): [number, number, number, number] | null {
  const points = stroke.shape ? shapeHitPoints(stroke) : stroke.points;
  if (points.length === 0) return null;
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
  return [minX, minY, maxX, maxY];
}

/** True when any part of the stroke lies under the eraser path. */
export function strokeTouchesEraser(
  stroke: Stroke,
  eraser: PagePoint[],
  radiusNorm: number,
): boolean {
  const points = stroke.shape ? shapeHitPoints(stroke) : stroke.points;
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
/** Kept for the whole-item eraser: does the swept path touch this stroke? */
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
  /** Opacity of the multiply pass, 0.05..1 (0.45 is the original look). */
  alpha: number;
  /** Chisel keeps flat ends, round gives rounded ends. */
  edge: HighlightEdge;
  /** Lock the stroke to the first horizontal/vertical direction. */
  straight: boolean;
};


/** Colour presets in the selection bar: pen and highlighter colours. */
export const SELECT_COLORS: { name: string; value: string }[] = [
  ...PEN_COLORS,
  ...HIGHLIGHT_COLORS.filter(
    (entry) => !PEN_COLORS.some((pen) => pen.value === entry.value),
  ),
];

export const DEFAULT_HIGHLIGHT_OPTIONS: HighlightOptions = {
  color: HIGHLIGHT_COLORS[0].value,
  size: HIGHLIGHT_WIDTH,
  alpha: HIGHLIGHT_ALPHA,
  edge: "chisel",
  straight: false,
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
  rounded: boolean,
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

  // Offset both edges from the same smoothed centreline. A gentle bend gets a
  // miter (offset scaled by 1/cos(half angle)) so the width stays exactly
  // constant and the outer corner is filled instead of pinching into a notch.
  // A sharp bend gets a bevel instead: the corner is closed with the two plain
  // offsets, which keeps the corner square and can never shoot out a spike the
  // way a clamped miter does at a reversal.
  const MITER_COS_LIMIT = 0.6;
  const left: [number, number][] = [];
  const right: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const incomingX = i === 0 ? xs[1] - xs[0] : xs[i] - xs[i - 1];
    const incomingY = i === 0 ? ys[1] - ys[0] : ys[i] - ys[i - 1];
    const outgoingX = i === n - 1 ? xs[n - 1] - xs[n - 2] : xs[i + 1] - xs[i];
    const outgoingY = i === n - 1 ? ys[n - 1] - ys[n - 2] : ys[i + 1] - ys[i];
    const inLength = Math.hypot(incomingX, incomingY) || 1;
    const outLength = Math.hypot(outgoingX, outgoingY) || 1;
    const n0x = -incomingY / inLength;
    const n0y = incomingX / inLength;
    const n1x = -outgoingY / outLength;
    const n1y = outgoingX / outLength;
    const inX = xs[i] + n0x * half;
    const inY = ys[i] + n0y * half;
    const outX = xs[i] + n1x * half;
    const outY = ys[i] + n1y * half;
    let nx = n0x + n1x;
    let ny = n0y + n1y;
    const nLength = Math.hypot(nx, ny);
    if (nLength < 1e-9) {
      nx = n0x;
      ny = n0y;
    } else {
      nx /= nLength;
      ny /= nLength;
    }
    const cos = nx * n0x + ny * n0y;
    if (i === 0 || i === n - 1 || cos < MITER_COS_LIMIT) {
      // Flat end, or a bevel at a sharp turn: two square corner points.
      left.push([inX, inY]);
      right.push([xs[i] - n0x * half, ys[i] - n0y * half]);
      if (cos < MITER_COS_LIMIT && i !== n - 1) {
        left.push([outX, outY]);
        right.push([xs[i] - n1x * half, ys[i] - n1y * half]);
      }
    } else {
      const reach = half / cos;
      left.push([xs[i] + nx * reach, ys[i] + ny * reach]);
      right.push([xs[i] - nx * reach, ys[i] - ny * reach]);
    }
  }

  if (rounded) {
    traceEdge(path, left, false, true);
    traceEdge(path, right, true, false);
    path.closePath();
    return path;
  }
  // OneNote-style chisel: a single closed ribbon. Forward along one offset
  // edge, back along the other, so both long edges are smooth parallel curves
  // of the same centreline, both ends are flat cuts perpendicular to the
  // stroke, and the fill covers every joint exactly once (one path, one fill,
  // so a self-overlap cannot darken and no seam can tear the edges).
  path.moveTo(left[0][0], left[0][1]);
  for (let i = 1; i < left.length; i++) path.lineTo(left[i][0], left[i][1]);
  for (let i = right.length - 1; i >= 0; i--) path.lineTo(right[i][0], right[i][1]);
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
  edge: HighlightEdge = "chisel",
  // CSS-px region that actually has to be repainted. Clearing, copying and
  // reading back only this box keeps a partial erase cheap on a large page.
  clipCss?: readonly [number, number, number, number],
  // The layer rasterises only part of the page, so page pixels are shifted by
  // this offset into the shared buffer. Scale is device pixels per CSS pixel.
  region?: { offsetX: number; offsetY: number; scale: number },
  // A held highlighter stroke is committed as a clean shape but stays a
  // highlighter: the outline is flattened here and multiplied at the same
  // alpha, instead of being painted opaque like the shape tool's ink.
  shape?: ShapeKind,
  // Opacity of this stroke's multiply pass. The slider sets it; a missing
  // value keeps the original 0.45.
  alpha: number = HIGHLIGHT_ALPHA,
): void {
  const scale = region?.scale ?? (pageWidthCss > 0 ? scratch.width / pageWidthCss : 1);
  const offX = region?.offsetX ?? 0;
  const offY = region?.offsetY ?? 0;
  scratchCtx.save();
  scratchCtx.setTransform(1, 0, 0, 1, 0, 0);
  if (clipCss) {
    scratchCtx.clearRect(
      clipCss[0] * scale - offX,
      clipCss[1] * scale - offY,
      clipCss[2] * scale,
      clipCss[3] * scale,
    );
  } else {
    scratchCtx.clearRect(0, 0, scratch.width, scratch.height);
  }
  scratchCtx.restore();

  const widthCss = size * (pageWidthCss / INK_REFERENCE_WIDTH);
  const lineWidth = Math.max(0.6, widthCss);
  if (shape) {
    // A recognised shape keeps the exact outline the shape tool would draw
    // (same path, width, caps and joins), flattened in this buffer so it
    // multiplies like every other highlighter stroke.
    const outline = shapePath(
      shape,
      points[0],
      points[1],
      pageWidthCss,
      size,
      points.length >= 3 ? points : undefined,
    );
    if (!outline) return;
    scratchCtx.strokeStyle = color;
    scratchCtx.lineWidth = lineWidth;
    scratchCtx.lineCap = "round";
    scratchCtx.lineJoin = shape === "rectangle" || shape === "square" ? "miter" : "round";
    scratchCtx.stroke(outline);
  } else {
    const path = buildChiselPath(points, pageWidthCss, widthCss, edge === "round");
    if (!path) return;
    scratchCtx.fillStyle = color;
    scratchCtx.fill(path); // full alpha: overlapping parts of one stroke stay even
    // Round joins: a disc at every interior sample fills the outside of sharp
    // direction changes so no notch can open. The two ends stay flat unless the
    // round edge mode is selected, which also caps both ends with a disc. Chisel
    // mode skips the last interior disc so the flat end is not rounded off.
    const centerline = smoothCenterline(points, pageWidthCss);
    const n = centerline.xs.length;
    // Round mode: a disc at every interior sample plus one at each end. The
    // chisel ribbon is a sharp polygon and takes no discs at all, so its ends stay
    // exactly rectangular.
    if (edge === "round" && n > 2) {
      const firstDisc = 1;
      const lastDisc = n - 2;
      const radius = widthCss / 2;
      scratchCtx.beginPath();
      for (let i = firstDisc; i <= lastDisc; i++) {
        scratchCtx.moveTo(centerline.xs[i] + radius, centerline.ys[i]);
        scratchCtx.arc(centerline.xs[i], centerline.ys[i], radius, 0, Math.PI * 2);
      }
      for (const i of [0, n - 1]) {
        scratchCtx.moveTo(centerline.xs[i] + radius, centerline.ys[i]);
        scratchCtx.arc(centerline.xs[i], centerline.ys[i], radius, 0, Math.PI * 2);
      }
      scratchCtx.fill();
    }
  }

  ctx.save();
  // Identity transform so the buffer copies pixel-for-pixel (both are DPR-scaled).
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = Math.min(1, Math.max(0.02, alpha));
  ctx.globalCompositeOperation = "multiply";
  if (clipCss) {
    const sx = Math.max(offX, Math.floor(clipCss[0] * scale) - 1);
    const sy = Math.max(offY, Math.floor(clipCss[1] * scale) - 1);
    const sw = Math.min(scratch.width + offX - sx, Math.ceil(clipCss[2] * scale) + 2);
    const sh = Math.min(scratch.height + offY - sy, Math.ceil(clipCss[3] * scale) + 2);
    if (sw > 0 && sh > 0) {
      ctx.drawImage(scratch, sx - offX, sy - offY, sw, sh, sx - offX, sy - offY, sw, sh);
    }
  } else {
    ctx.drawImage(scratch, 0, 0);
  }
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

// ---- Shapes --------------------------------------------------------------

/** Grid used by the shape Snap toggle, in CSS px at the reference width. */
const SHAPE_SNAP_CSS = 8;

/**
 * Endpoints of a shape after the Shift constraint and the optional grid snap.
 * Rectangle and ellipse are dragged corner to corner, a circle from its centre
 * to its edge, line and arrow from end to end.
 */
export function shapeEndpoints(
  kind: ShapeKind,
  from: PagePoint,
  to: PagePoint,
  shift: boolean,
  snap: boolean,
  pageWidthCss: number,
): { from: PagePoint; to: PagePoint } {
  let end: PagePoint = [to[0], to[1]];
  const dx = end[0] - from[0];
  const dy = end[1] - from[1];
  if (kind === "square") {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    end = [
      from[0] + (dx >= 0 ? side : -side),
      from[1] + (dy >= 0 ? side : -side),
    ];
  } else if (shift) {
    if (kind === "rectangle" || kind === "ellipse") {
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      end = [
        from[0] + (dx >= 0 ? side : -side),
        from[1] + (dy >= 0 ? side : -side),
      ];
    } else if (kind === "line" || kind === "arrow") {
      const length = Math.hypot(dx, dy);
      if (length > 0) {
        const step = Math.PI / 4;
        const angle = Math.round(Math.atan2(dy, dx) / step) * step;
        end = [from[0] + Math.cos(angle) * length, from[1] + Math.sin(angle) * length];
      }
    }
  }
  if (!snap || pageWidthCss <= 0) return { from, to: end };
  const grid = SHAPE_SNAP_CSS / pageWidthCss;
  const snapPoint = (p: PagePoint): PagePoint => [
    Math.round(p[0] / grid) * grid,
    Math.round(p[1] / grid) * grid,
  ];
  return { from: snapPoint(from), to: snapPoint(end) };
}

/** Vector path of one shape at the current page width (CSS pixels). */
export function shapePath(
  kind: ShapeKind,
  from: PagePoint,
  to: PagePoint,
  pageWidthCss: number,
  size: number,
  vertices?: PagePoint[],
): Path2D | null {
  if (pageWidthCss <= 0) return null;
  const fx = from[0] * pageWidthCss;
  const fy = from[1] * pageWidthCss;
  const tx = to[0] * pageWidthCss;
  const ty = to[1] * pageWidthCss;
  const minSize = 0.5;
  const path = new Path2D();
  if (kind === "rectangle" || kind === "square") {
    const w = Math.abs(tx - fx);
    const h = Math.abs(ty - fy);
    if (w < minSize && h < minSize) return null;
    path.rect(Math.min(fx, tx), Math.min(fy, ty), Math.max(w, minSize), Math.max(h, minSize));
    return path;
  }
  if (kind === "ellipse") {
    const rx = Math.abs(tx - fx) / 2;
    const ry = Math.abs(ty - fy) / 2;
    if (rx < minSize && ry < minSize) return null;
    path.ellipse(
      (fx + tx) / 2,
      (fy + ty) / 2,
      Math.max(rx, minSize),
      Math.max(ry, minSize),
      0,
      0,
      Math.PI * 2,
    );
    return path;
  }
  if (kind === "circle") {
    const radius = Math.hypot(tx - fx, ty - fy);
    if (radius < minSize) return null;
    path.arc(fx, fy, radius, 0, Math.PI * 2);
    return path;
  }
  if (kind === "triangle" && vertices && vertices.length >= 3) {
    path.moveTo(vertices[0][0] * pageWidthCss, vertices[0][1] * pageWidthCss);
    for (let i = 1; i < vertices.length; i++) {
      path.lineTo(vertices[i][0] * pageWidthCss, vertices[i][1] * pageWidthCss);
    }
    path.closePath();
    return path;
  }
  if (
    kind === "diamond" ||
    kind === "triangle" ||
    kind === "pentagon" ||
    kind === "cloud"
  ) {
    const outline = polygonOutline(kind, from, to);
    if (outline.length < 2) return null;
    path.moveTo(outline[0][0] * pageWidthCss, outline[0][1] * pageWidthCss);
    for (let i = 1; i < outline.length; i++) {
      path.lineTo(outline[i][0] * pageWidthCss, outline[i][1] * pageWidthCss);
    }
    path.closePath();
    return path;
  }
  const length = Math.hypot(tx - fx, ty - fy);
  if (length < minSize) return null;
  path.moveTo(fx, fy);
  path.lineTo(tx, ty);
  if (kind === "arrow") {
    const lineWidth = size * (pageWidthCss / INK_REFERENCE_WIDTH);
    const head = Math.min(length * 0.4, Math.max(9, lineWidth * 3.6));
    const angle = Math.atan2(ty - fy, tx - fx);
    const spread = Math.PI / 7;
    for (const side of [-1, 1]) {
      const a = angle + side * spread;
      path.moveTo(tx, ty);
      path.lineTo(tx - Math.cos(a) * head, ty - Math.sin(a) * head);
    }
  }
  return path;
}

/** Draw one finished shape stroke; width and colour come from the pen options. */
export function drawShapeStroke(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  pageWidthCss: number,
): void {
  const kind = stroke.shape;
  if (!kind || stroke.points.length < 2 || pageWidthCss <= 0) return;
  const size = stroke.size ?? PEN_SIZE;
  const vertices = stroke.points.length >= 3 ? stroke.points : undefined;
  const path = shapePath(
    kind,
    stroke.points[0],
    stroke.points[1],
    pageWidthCss,
    size,
    vertices,
  );
  if (!path) return;
  ctx.save();
  ctx.strokeStyle = stroke.color ?? INK_COLOR;
  ctx.lineWidth = Math.max(0.6, size * (pageWidthCss / INK_REFERENCE_WIDTH));
  ctx.globalAlpha = Math.min(1, Math.max(0.02, stroke.alpha ?? 1));
  ctx.lineCap = "round";
  ctx.lineJoin = kind === "rectangle" || kind === "square" ? "miter" : "round";
  ctx.stroke(path);
  ctx.restore();
}

/** A clean shape recovered from a rough freehand gesture. */
export type RecognizedShape = {
  kind: ShapeKind;
  from: PagePoint;
  to: PagePoint;
  /** Exact outline vertices when the shape has to keep the drawn corners. */
  points?: PagePoint[];
};

function clampUnit(value: number): number {
  return Math.max(-1, Math.min(1, value));
}

/** Points per loop used by the corner and roundness tests. */
const LOOP_SAMPLES = 96;
/** Smallest gap between two corners, in loop samples. */
const CORNER_GAP = 7;
/** Turning inside five samples that counts as a corner: 29 degrees. */
const CORNER_TURN = 0.5;
/** A vertex wider than this is a straight join, not a corner. */
const FLAT_INTERIOR = (140 * Math.PI) / 180;

/**
 * Resample a closed sketch into a fixed number of evenly spaced points, so the
 * corner and radius tests do not depend on how fast the gesture was drawn.
 */
function loopResample(points: PagePoint[], count: number): PagePoint[] {
  const loop = points.concat([points[0]]);
  const segments: number[] = [];
  let total = 0;
  for (let i = 1; i < loop.length; i++) {
    const d = Math.hypot(loop[i][0] - loop[i - 1][0], loop[i][1] - loop[i - 1][1]);
    segments.push(d);
    total += d;
  }
  if (total <= 0) return points.slice(0, count);
  const step = total / count;
  const out: PagePoint[] = [];
  let segment = 0;
  let walked = 0;
  for (let k = 0; k < count; k++) {
    const target = k * step;
    while (segment < segments.length - 1 && walked + segments[segment] < target) {
      walked += segments[segment];
      segment++;
    }
    const t = segments[segment] > 0 ? (target - walked) / segments[segment] : 0;
    out.push([
      loop[segment][0] + (loop[segment + 1][0] - loop[segment][0]) * t,
      loop[segment][1] + (loop[segment + 1][1] - loop[segment][1]) * t,
    ]);
  }
  return out;
}

/** Signed direction change per loop sample, in radians. */
function loopTurns(loop: PagePoint[]): number[] {
  const n = loop.length;
  const turns: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = loop[(i - 2 + n) % n];
    const b = loop[i];
    const c = loop[(i + 2) % n];
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const vx = c[0] - b[0];
    const vy = c[1] - b[1];
    // The two vectors each span two samples, so the angle covers four steps:
    // divide it back to one step so sums read as real angles.
    turns.push(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy) / 4);
  }
  return turns;
}

/** Interior angle at one loop index, in radians: pi on a straight join. */
function cornerAngle(loop: PagePoint[], index: number, span: number): number {
  const n = loop.length;
  const a = loop[(index - span + n) % n];
  const b = loop[index];
  const c = loop[(index + span) % n];
  const ux = a[0] - b[0];
  const uy = a[1] - b[1];
  const vx = c[0] - b[0];
  const vy = c[1] - b[1];
  return Math.abs(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy));
}

/**
 * Corners as loop indices. A corner is a short stretch that turns far more
 * than an arc of the same length would, which a polygon has and a circle does
 * not. Only turns in the loop's own direction count, so the concave creases
 * between cloud bumps are ignored.
 */
function loopCorners(turns: number[], direction: number): number[] {
  const n = turns.length;
  const window = 5;
  const sharp: boolean[] = [];
  const score: number[] = [];
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let k = 0; k < window; k++) sum += turns[(i + k) % n];
    score.push(direction * sum);
    sharp.push(direction * sum > CORNER_TURN);
  }
  const corners: number[] = [];
  let i = 0;
  while (i < n) {
    if (!sharp[i]) {
      i++;
      continue;
    }
    let j = i;
    let best = i;
    while (j < n && sharp[j]) {
      if (score[j] > score[best]) best = j;
      j++;
    }
    corners.push((best + 2) % n);
    i = j + CORNER_GAP;
  }
  // A corner split by the wrap point is one corner, not two.
  if (corners.length > 1 && corners[0] + n - corners[corners.length - 1] <= CORNER_GAP) {
    corners.pop();
  }
  return corners;
}

/** Merge corners that are too close together to be two different vertices. */
function mergeCloseCorners(loop: PagePoint[], corners: number[], minGap: number): number[] {
  let list = [...corners].sort((a, b) => a - b);
  for (let guard = 0; guard < 4 && list.length > 3; guard++) {
    let worst = -1;
    let worstGap = minGap;
    for (let i = 0; i < list.length; i++) {
      const next = list[(i + 1) % list.length];
      const gap = (next - list[i] + loop.length) % loop.length;
      if (gap < worstGap) {
        worstGap = gap;
        worst = i;
      }
    }
    if (worst < 0) break;
    const first = list[worst];
    const second = list[(worst + 1) % list.length];
    const merged = Math.round(first + worstGap / 2) % loop.length;
    const kept = list.filter((index) => index !== first && index !== second);
    kept.push(merged);
    list = kept.sort((a, b) => a - b);
  }
  return list;
}

/** Drop corners that are almost straight, so one corner cannot be counted twice. */
function refineCorners(loop: PagePoint[], corners: number[]): number[] {
  let kept = [...corners];
  for (let pass = 0; pass < 3 && kept.length > 3; pass++) {
    const span = Math.max(4, Math.round(loop.length / (kept.length * 3)));
    let flattest = -1;
    let flattestAngle = 0;
    for (let i = 0; i < kept.length; i++) {
      const angle = cornerAngle(loop, kept[i], span);
      if (angle > flattestAngle) {
        flattestAngle = angle;
        flattest = i;
      }
    }
    if (flattest < 0 || flattestAngle < FLAT_INTERIOR) break;
    kept.splice(flattest, 1);
  }
  return kept.sort((a, b) => a - b);
}

/**
 * True when every stretch between two corners is a straight edge. The end of
 * each span is skipped, because a detected corner index sits at the centre of
 * a window and can be a few samples away from the real vertex.
 */
function loopEdgesStraight(loop: PagePoint[], corners: number[], diag: number): boolean {
  const n = loop.length;
  const sorted = [...corners].sort((a, b) => a - b);
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i];
    const end = i + 1 < sorted.length ? sorted[i + 1] : sorted[0] + n;
    const a = loop[start % n];
    const b = loop[end % n];
    const margin = Math.max(3, Math.round((end - start) * 0.2));
    for (let k = start + margin; k <= end - margin; k++) {
      const p = loop[((k % n) + n) % n];
      if (pointSegmentDistance(p[0], p[1], a[0], a[1], b[0], b[1]) > 0.06 * diag) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Bumps in a normalized radius profile: how many outward lobes the outline
 * has and how deep they are compared to the mean radius. A circle drawn by
 * hand has a shallow profile, a cloud has obvious lobes.
 */
function radiusProfile(radii: number[]): { bumps: number; prominence: number } {
  const n = radii.length;
  const smooth: number[] = [];
  const reach = 3;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let k = -reach; k <= reach; k++) sum += radii[(i + k + n) % n];
    smooth.push(sum / (reach * 2 + 1));
  }
  const mean = smooth.reduce((sum, value) => sum + value, 0) / n;
  const max = Math.max(...smooth);
  const min = Math.min(...smooth);
  if (max - min < 1e-6) return { bumps: 0, prominence: 0 };
  const threshold = mean + 0.35 * (max - mean);
  const peaks: number[] = [];
  let lastPeak = -Infinity;
  for (let i = 0; i < n; i++) {
    if (smooth[i] <= threshold) continue;
    const previous = smooth[(i - 1 + n) % n];
    const next = smooth[(i + 1) % n];
    if (!(smooth[i] > previous && smooth[i] >= next)) continue;
    if (i - lastPeak < 8) continue;
    lastPeak = i;
    peaks.push(i);
  }
  if (peaks.length < 2) return { bumps: peaks.length, prominence: 0 };
  let peakSum = 0;
  for (const index of peaks) peakSum += smooth[index];
  let troughSum = 0;
  for (let i = 0; i < peaks.length; i++) {
    const start = peaks[i];
    const end = i + 1 < peaks.length ? peaks[i + 1] : peaks[0] + n;
    let lowest = Infinity;
    for (let k = start + 1; k < end; k++) lowest = Math.min(lowest, smooth[k % n]);
    troughSum += Number.isFinite(lowest) ? lowest : smooth[start];
  }
  const peakMean = peakSum / peaks.length;
  const troughMean = troughSum / peaks.length;
  return {
    bumps: peaks.length,
    prominence: (peakMean - troughMean) / Math.max(mean, 1e-6),
  };
}

/** Area of a closed polyline. */
function loopArea(loop: PagePoint[]): number {
  let sum = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i];
    const b = loop[(i + 1) % loop.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(sum) / 2;
}

/** Convex hull of a point set, by the monotone chain walk. */
function hullPoints(points: PagePoint[]): PagePoint[] {
  const sorted = [...points].sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] - b[0]));
  if (sorted.length < 3) return sorted;
  const cross = (o: PagePoint, a: PagePoint, b: PagePoint) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: PagePoint[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: PagePoint[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}

/** Everything the closed-shape tests need, measured once. */
type LoopFeatures = {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  w: number;
  h: number;
  diag: number;
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  /** Width over height of the bounding box. */
  aspect: number;
  /** Share of the raw samples sitting on the bounding box itself. */
  boxFrac: number;
  /** Standard deviation of the normalized radius over its mean. */
  spread: number;
  /** Peak-to-peak of the normalized radius over its mean. */
  relief: number;
  bumps: number;
  /** How far the bumps stand out of the profile, over the mean radius. */
  prominence: number;
  /** Loop area over hull area: 1 on a convex outline, less when it dips in. */
  convexity: number;
  /** Interior angle of every corner, in degrees. */
  angles: number[];
  corners: number;
  edgesStraight: boolean;
  /** Every corner of a four-corner loop is close to a right angle. */
  cornersRight: boolean;
  /** Signed turning around the loop; one round is 2 pi. */
  totalTurn: number;
  /** Windowed turning score the corner test uses. */
  maxScore: number;
  loop: PagePoint[];
  cornerIndices: number[];
};

function loopFeatures(points: PagePoint[]): LoopFeatures | null {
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
  const w = maxX - minX;
  const h = maxY - minY;
  const diag = Math.hypot(w, h);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const rx = Math.max(w / 2, 1e-6);
  const ry = Math.max(h / 2, 1e-6);
  const loop = loopResample(points, LOOP_SAMPLES);
  let boxHits = 0;
  for (const [x, y] of points) {
    const ux = Math.abs(x - cx) / rx;
    const uy = Math.abs(y - cy) / ry;
    if (Math.abs(Math.max(ux, uy) - 1) <= 0.16) boxHits++;
  }
  const radii: number[] = [];
  for (const [x, y] of loop) {
    radii.push(Math.hypot((x - cx) / rx, (y - cy) / ry));
  }
  const mean = radii.reduce((sum, value) => sum + value, 0) / radii.length;
  const variance = radii.reduce((sum, value) => sum + (value - mean) ** 2, 0) / radii.length;
  const turns = loopTurns(loop);
  const totalTurn = turns.reduce((sum, value) => sum + value, 0);
  const direction = totalTurn >= 0 ? 1 : -1;
  const cornerIndices = refineCorners(loop, loopCorners(turns, direction));
  const profile = radiusProfile(radii);
  const scores: number[] = [];
  for (let i = 0; i < turns.length; i++) {
    let sum = 0;
    for (let k = 0; k < 5; k++) sum += turns[(i + k) % turns.length];
    scores.push(direction * sum);
  }
  let cornersRight = cornerIndices.length === 4;
  if (cornersRight) {
    const span = 5;
    for (const index of cornerIndices) {
      const angle = cornerAngle(loop, index, span);
      if (angle < (70 * Math.PI) / 180 || angle > (110 * Math.PI) / 180) {
        cornersRight = false;
        break;
      }
    }
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    w,
    h,
    diag,
    cx,
    cy,
    rx,
    ry,
    aspect: rx / ry,
    boxFrac: boxHits / points.length,
    spread: Math.sqrt(variance) / Math.max(mean, 1e-6),
    relief: (Math.max(...radii) - Math.min(...radii)) / Math.max(mean, 1e-6),
    bumps: profile.bumps,
    prominence: profile.prominence,
    convexity: loopArea(loop) / Math.max(loopArea(hullPoints(loop)), 1e-9),
    angles: cornerIndices.map((index) => (cornerAngle(loop, index, 5) * 180) / Math.PI),
    corners: cornerIndices.length,
    edgesStraight: loopEdgesStraight(loop, cornerIndices, diag),
    cornersRight,
    totalTurn,
    maxScore: Math.max(...scores),
    loop,
    cornerIndices,
  };
}

/** A five-corner loop with even edges and blunt angles: a drawn pentagon. */
function pentagonLike(loop: PagePoint[], corners: number[]): boolean {
  const points = corners.map((index) => loop[index]);
  const lengths: number[] = [];
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    lengths.push(Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  const shortest = Math.min(...lengths);
  const longest = Math.max(...lengths);
  // One tiny edge means one corner was split in two, not a fifth side.
  if (shortest < 0.3 * longest) return false;
  for (const index of corners) {
    const angle = cornerAngle(loop, index, 5);
    if (angle < (85 * Math.PI) / 180 || angle > (135 * Math.PI) / 180) return false;
  }
  return true;
}

/** Interior angle at `p`, in radians. */
function vertexAngle(p: PagePoint, q: PagePoint, r: PagePoint): number {
  const ux = q[0] - p[0];
  const uy = q[1] - p[1];
  const vx = r[0] - p[0];
  const vy = r[1] - p[1];
  const lengths = Math.hypot(ux, uy) * Math.hypot(vx, vy);
  if (lengths < 1e-9) return 0;
  return Math.acos(clampUnit((ux * vx + uy * vy) / lengths));
}

/**
 * A sketched triangle with a corner close to 90 degrees is snapped to exactly
 * 90: the shorter side turns about that corner, so the corner and the two other
 * drawn vertices keep their positions.
 */
function snapRightTriangle(points: PagePoint[]): PagePoint[] {
  if (points.length !== 3) return points;
  const angles = [
    vertexAngle(points[0], points[1], points[2]),
    vertexAngle(points[1], points[0], points[2]),
    vertexAngle(points[2], points[0], points[1]),
  ];
  let rightest = 0;
  for (let i = 1; i < 3; i++) {
    if (
      Math.abs(angles[i] - Math.PI / 2) <
      Math.abs(angles[rightest] - Math.PI / 2)
    ) {
      rightest = i;
    }
  }
  if (Math.abs(angles[rightest] - Math.PI / 2) > (6 * Math.PI) / 180) {
    return points;
  }
  const vertex = points[rightest];
  const others = points.filter((_, index) => index !== rightest);
  const [first, second] = others;
  const firstLength = Math.hypot(first[0] - vertex[0], first[1] - vertex[1]);
  const secondLength = Math.hypot(second[0] - vertex[0], second[1] - vertex[1]);
  if (firstLength < 1e-9 || secondLength < 1e-9) return points;
  const move = firstLength <= secondLength ? first : second;
  const keep = move === first ? second : first;
  const moveLength = Math.min(firstLength, secondLength);
  const keepAngle = Math.atan2(keep[1] - vertex[1], keep[0] - vertex[0]);
  const currentAngle = Math.atan2(move[1] - vertex[1], move[0] - vertex[0]);
  const plus = keepAngle + Math.PI / 2;
  const minus = keepAngle - Math.PI / 2;
  const target =
    Math.cos(currentAngle - plus) >= Math.cos(currentAngle - minus) ? plus : minus;
  const turned: PagePoint = [
    vertex[0] + Math.cos(target) * moveLength,
    vertex[1] + Math.sin(target) * moveLength,
  ];
  return points.map((point) => (point === move ? turned : point));
}

/**
 * The three loop samples that best describe a triangle: the largest-area
 * inscribed triangle. Every other sample has to lie on one of its three edges,
 * which is what separates a real triangle (including a very tall or turned one,
 * where the corner detector cannot resolve two close corners) from a box,
 * pentagon, diamond, cloud or circle.
 */
function fitTriangle(loop: PagePoint[], diag: number): PagePoint[] | null {
  const n = loop.length;
  let bestArea = 0;
  let bestA = 0;
  let bestB = 1;
  let bestC = 2;
  for (let i = 0; i < n - 2; i++) {
    const a = loop[i];
    for (let j = i + 1; j < n - 1; j++) {
      const b = loop[j];
      for (let k = j + 1; k < n; k++) {
        const c = loop[k];
        const area = Math.abs(
          (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]),
        );
        if (area > bestArea) {
          bestArea = area;
          bestA = i;
          bestB = j;
          bestC = k;
        }
      }
    }
  }
  if (bestArea < 0.05 * diag * diag) return null;
  const vertices = [loop[bestA], loop[bestB], loop[bestC]];
  const tolerance = 0.07 * diag;
  for (const point of loop) {
    let nearest = Infinity;
    for (let edge = 0; edge < 3; edge++) {
      const a = vertices[edge];
      const b = vertices[(edge + 1) % 3];
      const distance = pointSegmentDistance(point[0], point[1], a[0], a[1], b[0], b[1]);
      if (distance < nearest) nearest = distance;
    }
    if (nearest > tolerance) return null;
  }
  return vertices;
}

/**
 * A diamond keeps its four extremes on the middle of a box side and leaves the
 * box corners empty. A square, circle or cloud touches its own corners, and a
 * pentagon or triangle has an extreme away from a side middle, so neither wins.
 */
function diamondLike(
  loop: PagePoint[],
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
): boolean {
  const n = loop.length;
  if (n < 16) return false;
  const width = maxX - minX;
  const height = maxY - minY;
  if (width <= 0 || height <= 0) return false;
  let top = 0;
  let bottom = 0;
  let left = 0;
  let right = 0;
  for (let i = 1; i < n; i++) {
    const [x, y] = loop[i];
    if (y < loop[top][1]) top = i;
    if (y > loop[bottom][1]) bottom = i;
    if (x < loop[left][0]) left = i;
    if (x > loop[right][0]) right = i;
  }
  const apart = (a: number, b: number): boolean => {
    const delta = Math.abs(a - b);
    return Math.min(delta, n - delta) >= 4;
  };
  const indices = [top, bottom, left, right];
  for (let i = 0; i < indices.length; i++) {
    for (let j = i + 1; j < indices.length; j++) {
      if (!apart(indices[i], indices[j])) return false;
    }
  }
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;
  if (Math.abs(loop[top][0] - midX) > 0.22 * width) return false;
  if (Math.abs(loop[bottom][0] - midX) > 0.22 * width) return false;
  if (Math.abs(loop[left][1] - midY) > 0.22 * height) return false;
  if (Math.abs(loop[right][1] - midY) > 0.22 * height) return false;
  const corners: PagePoint[] = [
    [minX, minY],
    [maxX, minY],
    [maxX, maxY],
    [minX, maxY],
  ];
  const empty = 0.26 * Math.min(width, height);
  for (const corner of corners) {
    let nearest = Infinity;
    for (const point of loop) {
      const distance = Math.hypot(point[0] - corner[0], point[1] - corner[1]);
      if (distance < nearest) nearest = distance;
    }
    if (nearest < empty) return false;
  }
  return true;
}

/** How many digits of the aspect ratio still count as a square. */
function boxShape(aspect: number): ShapeKind {
  return aspect >= 0.82 && aspect <= 1.22 ? "square" : "rectangle";
}

/** Debug view of the recognizer's measurements, used by the self-test. */
export function debugStroke(points: PagePoint[]): Omit<LoopFeatures, "loop"> | null {
  const features = loopFeatures(points);
  if (!features) return null;
  const { loop, ...rest } = features;
  return rest;
}

/**
 * Hold-to-convert recognizer: turns a rough freehand loop into a square,
 * rectangle, circle, ellipse, triangle, pentagon or cloud, and a rough open
 * gesture into a line or an arrow. Everything is judged against the gesture's
 * own bounding box, so zoom, page size and stroke length do not matter, and a
 * scribble fails every test and stays freehand.
 */
export function recognizeStroke(points: PagePoint[]): RecognizedShape | null {
  const pts: PagePoint[] = [];
  for (const p of points) {
    const last = pts[pts.length - 1];
    if (!last || Math.abs(last[0] - p[0]) > 1e-4 || Math.abs(last[1] - p[1]) > 1e-4) {
      pts.push(p);
    }
  }
  if (pts.length < 6) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const diag = Math.hypot(maxX - minX, maxY - minY);
  if (diag < 0.03) return null;

  let pathLength = 0;
  for (let i = 1; i < pts.length; i++) {
    pathLength += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }

  const from = pts[0];
  const last = pts[pts.length - 1];
  const gap = Math.hypot(last[0] - from[0], last[1] - from[1]);
  // A sketch may stop short of its own starting point; a C or a scribble keeps
  // a much bigger share of the path open.
  const closed = gap <= Math.min(0.2 * pathLength, 0.5 * diag);
  // One outline never walks much further than its own diagonal; a scribble
  // covers the same ground several times. A bumpy cloud is naturally longer
  // than a plain loop, so the closed branch gets more room.
  if (pathLength > (closed ? 5.8 : 3.7) * diag) return null;

  if (!closed) {
    // The farthest point is the tip of a line or the point of an arrow.
    let tipIndex = 0;
    let tipDistance = -1;
    for (let i = 0; i < pts.length; i++) {
      const d = Math.hypot(pts[i][0] - from[0], pts[i][1] - from[1]);
      if (d > tipDistance) {
        tipDistance = d;
        tipIndex = i;
      }
    }
    const tip = pts[tipIndex];
    let maxDev = 0;
    // Only the part before the tip must be straight; an arrowhead runs back
    // from the tip and is checked separately below.
    for (let i = 0; i <= tipIndex; i++) {
      maxDev = Math.max(
        maxDev,
        pointSegmentDistance(pts[i][0], pts[i][1], from[0], from[1], tip[0], tip[1]),
      );
    }
    const straight = tipDistance > 0.6 * diag && maxDev <= 0.09 * diag;
    if (!straight) return null;
    if (tipIndex > 1 && tipIndex < pts.length - 3) {
      const backX = last[0] - tip[0];
      const backY = last[1] - tip[1];
      const back = Math.hypot(backX, backY);
      if (back > 0.08 * tipDistance && back < 0.7 * tipDistance) {
        const angle = Math.acos(
          clampUnit(
            ((tip[0] - from[0]) * backX + (tip[1] - from[1]) * backY) /
              (tipDistance * back || 1),
          ),
        );
        if (angle > 1.9) return { kind: "arrow", from, to: tip };
      }
    }
    return { kind: "line", from, to: last };
  }

  const f = loopFeatures(pts);
  if (!f) return null;
  const box = { from: [f.minX, f.minY] as PagePoint, to: [f.maxX, f.maxY] as PagePoint };
  // More than one round of the loop means the gesture crossed its own outline.
  if (Math.abs(f.totalTurn) > Math.PI * 2.5) return null;

  // A triangle is checked first: an exact three-line outline is decisive, and
  // the detector keeps working when two corners are too close for the window.
  const triangle = fitTriangle(f.loop, f.diag);
  if (triangle) {
    const vertices = snapRightTriangle(triangle);
    const xs = vertices.map((point) => point[0]);
    const ys = vertices.map((point) => point[1]);
    return {
      kind: "triangle",
      from: [Math.min(...xs), Math.min(...ys)],
      to: [Math.max(...xs), Math.max(...ys)],
      points: vertices,
    };
  }

  if (f.edgesStraight) {
    let corners = f.cornerIndices;
    if (corners.length > 5) corners = mergeCloseCorners(f.loop, corners, 14);
    if (corners.length === 4 && !f.cornersRight) {
      const angles = corners.map((index) => cornerAngle(f.loop, index, 6));
      const flattest = angles.indexOf(Math.max(...angles));
      if (angles[flattest] > (140 * Math.PI) / 180) {
        const reduced = corners.filter((_, i) => i !== flattest);
        corners = loopEdgesStraight(f.loop, reduced, f.diag) ? reduced : corners;
      }
      if (corners.length === 4) {
        const merged = mergeCloseCorners(f.loop, corners, 14);
        if (merged.length === 3 && loopEdgesStraight(f.loop, merged, f.diag)) corners = merged;
      }
    }
    if (corners.length === 3) {
      // The flattest edge is the base; the third corner is the apex, and its
      // side of the base tells which way the sketch pointed.
      // Keep the three drawn vertices (right triangles snapped to a true 90),
      // so any orientation and any proportions survive the conversion.
      const vertices = snapRightTriangle(corners.map((index) => f.loop[index]));
      const xs = vertices.map((point) => point[0]);
      const ys = vertices.map((point) => point[1]);
      return {
        kind: "triangle",
        from: [Math.min(...xs), Math.min(...ys)],
        to: [Math.max(...xs), Math.max(...ys)],
        points: vertices,
      };
    }
    if (corners.length === 4 && f.cornersRight) return { kind: boxShape(f.aspect), ...box };
    if (corners.length === 5 && pentagonLike(f.loop, corners)) {
      return { kind: "pentagon", ...box };
    }
  }

  // A diamond is four straight runs between the middles of its own box sides.
  if (diamondLike(f.loop, f.minX, f.maxX, f.minY, f.maxY)) {
    return { kind: "diamond", ...box };
  }

  // A box sketched fast has rounded corners, so the corner count can miss;
  // every sample sitting on the bounding box is still decisive.
  if (f.boxFrac >= 0.78 && f.w > 0.22 * f.diag && f.h > 0.22 * f.diag) {
    return { kind: boxShape(f.aspect), ...box };
  }

  // Round family: a hand-drawn circle wobbles but has no real lobes, a cloud
  // is nothing but lobes.
  if (f.convexity <= 0.96 && f.bumps >= 4 && f.bumps <= 14) {
    return { kind: "cloud", ...box };
  }
  const roundish = f.relief <= 0.55;
  if (roundish && (f.bumps <= 3 || f.prominence <= 0.17)) {
    if (f.aspect <= 1.25 && f.aspect >= 0.8) {
      const radius = (f.rx + f.ry) / 2;
      return { kind: "circle", from: [f.cx, f.cy], to: [f.cx + radius, f.cy] };
    }
    return { kind: "ellipse", ...box };
  }
  if (f.bumps >= 4 && f.bumps <= 14 && f.prominence <= 0.85) {
    return { kind: "cloud", ...box };
  }
  return null;
}


/** One normalized page rect that needs repainting, or null for everything. */
export type InkDirtyRect = [number, number, number, number] | null;

/**
 * Tiny change bus between the viewer and its pages. Erasing emits here instead
 * of setting React state, so a fast drag never re-renders the document: the
 * pages repaint themselves on the next frame.
 */
export type InkChangeBus = {
  subscribe(page: number, fn: (rect: InkDirtyRect) => void): () => void;
  emit(page: number, rect: InkDirtyRect): void;
};

export function createInkBus(): InkChangeBus {
  const listeners = new Map<number, Set<(rect: InkDirtyRect) => void>>();
  return {
    subscribe(page, fn) {
      const set = listeners.get(page) ?? new Set();
      set.add(fn);
      listeners.set(page, set);
      return () => {
        set.delete(fn);
        if (set.size === 0) listeners.delete(page);
      };
    },
    emit(page, rect) {
      const set = listeners.get(page);
      if (!set) return;
      for (const fn of set) fn(rect);
    },
  };
}

/** Row-major 2D affine: x' = a x + c y + e, y' = b x + d y + f. */
export type Affine = [number, number, number, number, number, number];

let strokeIdCounter = 0;

/** Unique identity for a stroke, used by the selection engine. */
export function newStrokeId(): string {
  strokeIdCounter += 1;
  return `k${strokeIdCounter.toString(36)}w${Date.now().toString(36)}`;
}

/** Identity transform. */
export const IDENTITY_AFFINE: Affine = [1, 0, 0, 1, 0, 0];

export function applyAffine(m: Affine, point: PagePoint): PagePoint {
  return [m[0] * point[0] + m[2] * point[1] + m[4], m[1] * point[0] + m[3] * point[1] + m[5]];
}

/** Scale and rotate around a pivot, in page-width units. */
export function affineAround(
  pivot: PagePoint,
  scaleX: number,
  scaleY: number,
  radians: number,
): Affine {
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const a = cos * scaleX;
  const b = sin * scaleX;
  const c = -sin * scaleY;
  const d = cos * scaleY;
  return [
    a,
    b,
    c,
    d,
    pivot[0] - a * pivot[0] - c * pivot[1],
    pivot[1] - b * pivot[0] - d * pivot[1],
  ];
}

/** A copy of the stroke with every point mapped through the transform. */
export function transformStroke(stroke: Stroke, m: Affine): Stroke {
  return {
    ...stroke,
    points: stroke.points.map((point) => applyAffine(m, point)),
  };
}

/** Axis-aligned bounds of a transformed [x, y, width, height] box. */
export function transformRect(
  rect: [number, number, number, number],
  m: Affine,
): [number, number, number, number] {
  const corners: PagePoint[] = [
    [rect[0], rect[1]],
    [rect[0] + rect[2], rect[1]],
    [rect[0], rect[1] + rect[3]],
    [rect[0] + rect[2], rect[1] + rect[3]],
  ].map((point) => applyAffine(m, point as PagePoint));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of corners) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX - minX, maxY - minY];
}

/** True when every corner of the rect lies inside the polygon. */
export function rectInsidePolygon(
  rect: [number, number, number, number],
  polygon: PagePoint[],
): boolean {
  if (polygon.length < 3) return false;
  const corners: PagePoint[] = [
    [rect[0], rect[1]],
    [rect[0] + rect[2], rect[1]],
    [rect[0], rect[1] + rect[3]],
    [rect[0] + rect[2], rect[1] + rect[3]],
  ];
  return corners.every((corner) => pointInPolygon(corner, polygon));
}

/** Ray casting point-in-polygon test. */
export function pointInPolygon(point: PagePoint, polygon: PagePoint[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    const crosses = yi > point[1] !== yj > point[1];
    if (crosses && point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/** True when the whole stroke sits inside the polygon. */
export function strokeInsidePolygon(stroke: Stroke, polygon: PagePoint[]): boolean {
  const points = stroke.shape ? shapeHitPoints(stroke) : stroke.points;
  if (points.length === 0) return false;
  return points.every((point) => pointInPolygon(point, polygon));
}

/** Full bounding box of a mixed selection, or null when it is empty. */
export function unionBounds(
  boxes: ([number, number, number, number] | null)[],
): [number, number, number, number] | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const box of boxes) {
    if (!box) continue;
    if (box[0] < minX) minX = box[0];
    if (box[1] < minY) minY = box[1];
    if (box[0] + box[2] > maxX) maxX = box[0] + box[2];
    if (box[1] + box[3] > maxY) maxY = box[1] + box[3];
  }
  if (minX === Infinity) return null;
  return [minX, minY, maxX - minX, maxY - minY];
}
