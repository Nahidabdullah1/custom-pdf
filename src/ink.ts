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
export type AnnotationTool = "read" | Tool;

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

  // Resample and smooth: slow freehand strokes arrive as a few jagged samples,
  // so interpolate at a steady spacing and average the corners before building
  // the ribbon. Fast turns then have no gap between segments.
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
  if (rawX.length === 0) return null;

  const xs: number[] = [rawX[0]];
  const ys: number[] = [rawY[0]];
  for (let i = 1; i < rawX.length; i++) {
    const dx = rawX[i] - rawX[i - 1];
    const dy = rawY[i] - rawY[i - 1];
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / 2));
    for (let step = 1; step <= steps; step++) {
      xs.push(rawX[i - 1] + (dx * step) / steps);
      ys.push(rawY[i - 1] + (dy * step) / steps);
    }
  }

  // Three-point moving average, endpoints kept, twice: rounds slow corners.
  for (let pass = 0; pass < 2 && xs.length > 2; pass++) {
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
  // Round joins/caps: fill a disc at every sampled point so fast direction
  // changes cannot leave a notch between ribbon segments.
  const radius = widthCss / 2;
  scratchCtx.beginPath();
  for (let i = 0; i < points.length; i++) {
    const [nx, ny] = points[i];
    const x = nx * pageWidthCss;
    const y = ny * pageWidthCss;
    scratchCtx.moveTo(x + radius, y);
    scratchCtx.arc(x, y, radius, 0, Math.PI * 2);
  }
  scratchCtx.fill();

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
