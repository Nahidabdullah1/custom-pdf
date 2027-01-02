import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type {
  AnnotationTool,
  HighlightOptions,
  PenOptions,
  PenType,
  SelectOptions,
  ShapeKind,
  ShapeOptions,
} from "./ink";
import {
  HIGHLIGHT_COLORS,
  HIGHLIGHT_SIZE_MAX,
  HIGHLIGHT_SIZE_MIN,
  PEN_COLORS,
  PEN_SIZE_MAX,
  PEN_SIZE_MIN,
  SHAPE_KINDS,
} from "./ink";
import { ColorPicker } from "./ColorPicker";

// The floating annotation pill remembers where it was left and whether it is
// horizontal or vertical. Stored in localStorage so it survives a restart.
const PILL_STORAGE_KEY = "cpdf.inkPill";
const PILL_EDGE_MARGIN = 20;
const PILL_DEFAULT_TOP = 98;
const DRAG_SLOP = 4;
// Bottom edge of the top chrome: tab strip (38px) + toolbar (44px). The pill
// stays below whatever part of the top bar is on screen: the whole bar when the
// toolbar is visible, only the tab strip when the toolbar has auto-hidden (and
// nothing in fullscreen while the chrome is hidden).
const TAB_BAR_BOTTOM = 38;
const TOP_BAR_BOTTOM = 82;

function topBoundary(
  fullscreen: boolean,
  chromeRevealed: boolean,
  toolbarVisible: boolean,
): number {
  if (fullscreen) return chromeRevealed ? TOP_BAR_BOTTOM : 0;
  return toolbarVisible ? TOP_BAR_BOTTOM : TAB_BAR_BOTTOM;
}

function baseTopBoundary(fullscreen: boolean, toolbarVisible: boolean): number {
  return fullscreen ? 0 : toolbarVisible ? TOP_BAR_BOTTOM : TAB_BAR_BOTTOM;
}

function displayedTop(
  y: number,
  fullscreen: boolean,
  chromeRevealed: boolean,
  toolbarVisible: boolean,
): number {
  return Math.max(y, topBoundary(fullscreen, chromeRevealed, toolbarVisible));
}

type StoredPill = {
  x: number | null;
  y: number | null;
  vertical: boolean;
};

type PillPosition = { x: number; y: number };

function loadStoredPill(): StoredPill {
  try {
    const raw = window.localStorage.getItem(PILL_STORAGE_KEY);
    if (!raw) return { x: null, y: null, vertical: false };
    const parsed = JSON.parse(raw) as Partial<StoredPill>;
    const x =
      typeof parsed.x === "number" && Number.isFinite(parsed.x) ? parsed.x : null;
    const y =
      typeof parsed.y === "number" && Number.isFinite(parsed.y) ? parsed.y : null;
    return {
      x: x !== null && y !== null ? x : null,
      y: x !== null && y !== null ? y : null,
      vertical: parsed.vertical === true,
    };
  } catch {
    return { x: null, y: null, vertical: false };
  }
}

function saveStoredPill(value: StoredPill): void {
  try {
    window.localStorage.setItem(PILL_STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Storage unavailable: the pill still works for this session.
  }
}

function clampPosition(
  x: number,
  y: number,
  width: number,
  height: number,
  minTop: number,
): PillPosition {
  const maxX = Math.max(0, window.innerWidth - width);
  const maxY = Math.max(0, window.innerHeight - height);
  const minY = Math.min(Math.max(0, minTop), maxY);
  return {
    x: Math.min(Math.max(0, x), maxX),
    y: Math.min(Math.max(y, minY), Math.max(minY, maxY)),
  };
}

type InkPillProps = {
  tool: AnnotationTool;
  /** Read-only mode shows only the mode toggle until it is clicked. */
  collapsed: boolean;
  /** Only the active tab's pill responds to shared updates and persists. */
  active: boolean;
  fullscreen: boolean;
  chromeRevealed: boolean;
  /** The toolbar part of the top bar is on screen (normal window). */
  toolbarVisible: boolean;
  /** Pen type, colour and size used by the next stroke. */
  penOptions: PenOptions;
  onPenOptionsChange: (patch: Partial<PenOptions>) => void;
  /** Pen options popover, owned by the viewer so Esc can close it first. */
  penOpen: boolean;
  onPenOpenChange: (open: boolean) => void;
  /** Highlighter colour and size used by the next stroke. */
  highlightOptions: HighlightOptions;
  onHighlightOptionsChange: (patch: Partial<HighlightOptions>) => void;
  /** Highlighter options popover, owned by the viewer like the pen one. */
  highlightOpen: boolean;
  onHighlightOpenChange: (open: boolean) => void;
  /** Shape kind and snap used by the shape tool. */
  shapeOptions: ShapeOptions;
  onShapeOptionsChange: (patch: Partial<ShapeOptions>) => void;
  shapeOpen: boolean;
  onShapeOpenChange: (open: boolean) => void;
  /** Select tool mode (marquee or lasso). */
  selectOptions: SelectOptions;
  onSelectOptionsChange: (patch: Partial<SelectOptions>) => void;
  selectOpen: boolean;
  onSelectOpenChange: (open: boolean) => void;
  onDragChange?: (dragging: boolean, pointer?: { x: number; y: number }) => void;
  onSelectTool: (tool: AnnotationTool) => void;
  onExpand: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onClear: () => void;
};

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg
      className="ink-pill-icon"
      viewBox="0 0 24 24"
      width="17"
      height="17"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

function CursorIcon() {
  return (
    <Icon>
      <path d="M5 3l14 8-6 1.8L10.5 19z" />
    </Icon>
  );
}

/** Small bar under a tool icon: the straight-line mode is on. */
function StraightMark({ color }: { color: string }) {
  return <path d="M5.5 21.6h13" stroke={color} strokeWidth="1.7" />;
}

/**
 * A ballpoint nib seen close up: barrel, cone and the writing ball, painted in
 * the selected ink colour. The fountain nib below has a completely different
 * silhouette (shoulders, slit and breather hole), so the two never read alike.
 */
function BallpointIcon({ color, straight }: { color: string; straight: boolean }) {
  return (
    <Icon>
      <path d="M9 2.6h6v6.6l-1.9 2.6h-2.2L9 9.2z" stroke="currentColor" />
      <path d="M9.9 11.8h4.2l-1.2 5.4h-1.8z" fill={color} stroke={color} strokeWidth="1" />
      <circle cx="12" cy="19.02" r="1.85" fill={color} stroke="rgba(0,0,0,0.45)" strokeWidth="0.9" />
      {straight && <StraightMark color={color} />}
    </Icon>
  );
}

/** A fountain-pen nib close up: shoulders, central slit and breather hole. */
function FountainIcon({ color, straight }: { color: string; straight: boolean }) {
  return (
    <Icon>
      <path
        d="M12 2.8c2.4 2.6 4.4 6.2 4.9 9.6.3 2.1-1.6 4-3.5 5.9L12 19.6l-1.4-1.3c-1.9-1.9-3.8-3.8-3.5-5.9.5-3.4 2.5-7 4.9-9.6z"
        fill={color}
        fillOpacity="0.9"
        stroke="rgba(0,0,0,0.45)"
        strokeWidth="1"
      />
      <path d="M12 8.2v11.4" stroke="#ffffff" strokeWidth="1.1" />
      <circle cx="12" cy="7.4" r="1.15" fill="#ffffff" stroke="rgba(0,0,0,0.45)" strokeWidth="0.8" />
      {straight && <StraightMark color={color} />}
    </Icon>
  );
}

/**
 * A chunky marker in the selected highlighter colour. The tip shows the chosen
 * end shape: a flat rectangular chisel or a rounded nib.
 */
function HighlighterIcon({
  color,
  edge,
  straight,
}: {
  color: string;
  edge: "chisel" | "round";
  straight: boolean;
}) {
  return (
    <Icon>
      <rect
        x="9.2"
        y="2.6"
        width="8.6"
        height="9.4"
        rx="1.6"
        fill={color}
        fillOpacity="0.95"
        stroke="rgba(0,0,0,0.45)"
        strokeWidth="1"
      />
      <path d="M9.2 12h8.6v2.2H9.2z" fill="rgba(35,35,35,0.72)" stroke="none" />
      {edge === "round" ? (
        <path
          d="M9.9 14.2h7.2v2.1a3.6 3.6 0 0 1-7.2 0z"
          fill={color}
          stroke="rgba(0,0,0,0.45)"
          strokeWidth="1"
        />
      ) : (
        <path
          d="M9.4 14.2h8.2l-1.4 5.1h-5.4z"
          fill={color}
          stroke="rgba(0,0,0,0.45)"
          strokeWidth="1"
        />
      )}
      {straight && <StraightMark color={color} />}
    </Icon>
  );
}

/** The pill's pen icon always shows the nib of the active pen type. */
function PenIcon({
  color,
  type,
  straight,
}: {
  color: string;
  type: PenType;
  straight: boolean;
}) {
  return type === "ballpoint" ? (
    <BallpointIcon color={color} straight={straight} />
  ) : (
    <FountainIcon color={color} straight={straight} />
  );
}

/** Ten distinct shape icons: circle and ellipse never share a drawing. */
function ShapeIcon({ kind, color }: { kind: ShapeKind; color?: string }) {
  return (
    <Icon>
      <g stroke={color ?? "currentColor"}>
        {kind === "rectangle" && <rect x="4" y="6.5" width="16" height="11" />}
        {kind === "square" && <rect x="5.5" y="5.5" width="13" height="13" />}
        {kind === "triangle" && <path d="M12 4.5L20 19H4z" />}
        {kind === "pentagon" && <path d="M12 4.6L19.6 10.1L16.7 19H7.3L4.4 10.1z" />}
        {kind === "diamond" && <path d="M12 4l8 8-8 8-8-8z" />}
        {kind === "cloud" && (
          <>
            <path d="M7.4 18.2a3.4 3.4 0 0 1-.3-6.8 4.6 4.6 0 0 1 8.6-1.6 3.5 3.5 0 0 1 1.4 6.8 3 3 0 0 1-2 1.6z" />
          </>
        )}
        {kind === "circle" && <circle cx="12" cy="12" r="7" />}
        {kind === "ellipse" && <ellipse cx="12" cy="12" rx="8.5" ry="5.5" />}
        {kind === "line" && <path d="M4.5 19L19.5 5" />}
        {kind === "arrow" && (
          <>
            <path d="M4.5 19L18.5 6" />
            <path d="M12 5.5h7v7" />
          </>
        )}
      </g>
    </Icon>
  );
}

/** Select: a dashed marquee, or the lasso loop, matching the current mode. */
function SelectIcon({ mode }: { mode: "marquee" | "lasso" }) {
  return (
    <Icon>
      {mode === "marquee" ? (
        <rect x="3.5" y="4.5" width="17" height="15" strokeDasharray="3 2.4" />
      ) : (
        <path
          d="M12 4.5c4.5 0 8 2.6 8 6s-3 5.2-6.2 5.9c-2.6.6-4.1-.8-5.5-.2-1.6.7-3.3.2-3.9-1.3-.5-1.4.5-2.6 2-3.2M12 4.5c-4.5 0-8 2-8 5.4"
          strokeDasharray="3 2.4"
        />
      )}
    </Icon>
  );
}

function UndoIcon() {
  return (
    <Icon>
      <path d="M9 7l-5 5 5 5" />
      <path d="M4 12h9a6 6 0 0 1 6 6v1" />
    </Icon>
  );
}

function RedoIcon() {
  return (
    <Icon>
      <path d="M15 7l5 5-5 5" />
      <path d="M20 12h-9a6 6 0 0 0-6 6v1" />
    </Icon>
  );
}

function EraserIcon() {
  return (
    <Icon>
      <path d="M8.5 19.5l-4-4a2 2 0 0 1 0-2.8l7.6-7.6a2 2 0 0 1 2.8 0l3.6 3.6a2 2 0 0 1 0 2.8l-7 7z" />
      <path d="M8 9l6 6" />
      <path d="M7 20h13" />
    </Icon>
  );
}

function ClearIcon() {
  return (
    <Icon>
      <path d="M4 7h16" />
      <path d="M9 7V4h6v3" />
      <path d="M6.5 7l1 13h9l1-13" />
    </Icon>
  );
}

function RotateIcon() {
  return (
    <Icon>
      <path d="M20 12a8 8 0 1 1-2.3-5.6" />
      <path d="M20 4v5h-5" />
    </Icon>
  );
}

export function InkPill({
  tool,
  collapsed,
  active,
  fullscreen,
  chromeRevealed,
  toolbarVisible,
  penOptions,
  onPenOptionsChange,
  penOpen,
  onPenOpenChange,
  highlightOptions,
  onHighlightOptionsChange,
  highlightOpen,
  onHighlightOpenChange,
  shapeOptions,
  onShapeOptionsChange,
  shapeOpen,
  onShapeOpenChange,
  selectOptions,
  onSelectOptionsChange,
  selectOpen,
  onSelectOpenChange,
  onDragChange,
  onSelectTool,
  onExpand,
  onUndo,
  onRedo,
  onClear,
}: InkPillProps) {
  const initialRef = useRef<StoredPill | null>(null);
  if (initialRef.current === null) initialRef.current = loadStoredPill();
  const initial = initialRef.current;
  const [vertical, setVertical] = useState(initial.vertical);
  const [pos, setPos] = useState<PillPosition | null>(
    initial.x !== null && initial.y !== null ? { x: initial.x, y: initial.y } : null,
  );
  const [dragging, setDragging] = useState(false);
  const [resizeTick, setResizeTick] = useState(0);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const posRef = useRef<PillPosition | null>(pos);
  posRef.current = pos;
  const verticalRef = useRef(vertical);
  verticalRef.current = vertical;
  const fullscreenRef = useRef(fullscreen);
  fullscreenRef.current = fullscreen;
  const chromeRevealedRef = useRef(chromeRevealed);
  chromeRevealedRef.current = chromeRevealed;
  const toolbarVisibleRef = useRef(toolbarVisible);
  toolbarVisibleRef.current = toolbarVisible;
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const penButtonRef = useRef<HTMLSpanElement | null>(null);
  const [penPos, setPenPos] = useState<{ left: number; top: number } | null>(null);
  const hlPopoverRef = useRef<HTMLDivElement | null>(null);
  const hlButtonRef = useRef<HTMLSpanElement | null>(null);
  const [hlPos, setHlPos] = useState<{ left: number; top: number } | null>(null);
  const shapePopoverRef = useRef<HTMLDivElement | null>(null);
  const shapeButtonRef = useRef<HTMLSpanElement | null>(null);
  const [shapePos, setShapePos] = useState<{ left: number; top: number } | null>(
    null,
  );
  const selectPopoverRef = useRef<HTMLDivElement | null>(null);
  const selectButtonRef = useRef<HTMLSpanElement | null>(null);
  const [selectPos, setSelectPos] = useState<{ left: number; top: number } | null>(
    null,
  );
  // Trash asks once inline before it clears the current page.
  const [confirmClear, setConfirmClear] = useState(false);
  // Which colour card is expanded: the custom picker per tool.
  const [picker, setPicker] = useState<null | "pen" | "highlighter" | "shape">(
    null,
  );
  const onDragChangeRef = useRef(onDragChange);
  onDragChangeRef.current = onDragChange;

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const mini = collapsed && tool === "read";

  const shownTop = pos
    ? displayedTop(pos.y, fullscreen, chromeRevealed, toolbarVisible)
    : 0;
  // Live pen-size preview: the dot grows with the slider, 3..18 CSS px.
  const dotSize =
    3 + ((penOptions.size - PEN_SIZE_MIN) / (PEN_SIZE_MAX - PEN_SIZE_MIN)) * 15;
  // Live highlighter-size preview: a short bar 8..30 CSS px tall.
  const hlPreview =
    8 + ((highlightOptions.size - HIGHLIGHT_SIZE_MIN) / (HIGHLIGHT_SIZE_MAX - HIGHLIGHT_SIZE_MIN)) * 22;

  // The pill follows the top bar. While it is flush against the bar, hiding
  // the toolbar (normal window) or the whole chrome (fullscreen) lifts it by
  // the same amount, and revealing the bar puts it back below the bar.
  const boundaryRef = useRef(
    topBoundary(fullscreen, chromeRevealed, toolbarVisible),
  );
  useLayoutEffect(() => {
    const next = topBoundary(fullscreen, chromeRevealed, toolbarVisible);
    const previous = boundaryRef.current;
    boundaryRef.current = next;
    if (next === previous) return;
    setPos((current) => {
      if (!current) return current;
      // Only a pill parked on the bar follows it; one moved further down stays.
      if (current.y > previous + 0.5) return current;
      const rect = pillRef.current?.getBoundingClientRect();
      const width = rect && rect.width > 0 ? rect.width : 36;
      const height = rect && rect.height > 0 ? rect.height : 36;
      return clampPosition(
        current.x,
        current.y + (next - previous),
        width,
        height,
        baseTopBoundary(fullscreen, toolbarVisible),
      );
    });
  }, [fullscreen, chromeRevealed, toolbarVisible]);

  // Pick up changes made by another tab when this one becomes visible.
  useEffect(() => {
    if (!active) return;
    const stored = loadStoredPill();
    setVertical(stored.vertical);
    if (stored.x !== null && stored.y !== null) {
      setPos({ x: stored.x, y: stored.y });
    }
  }, [active]);

  useEffect(() => {
    const onResize = () => setResizeTick((value) => value + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Default position (top-right) and keep the pill inside the window whenever
  // its size, orientation or the window size changes.
  useLayoutEffect(() => {
    if (!active) return;
    const el = pillRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : 36;
    const height = rect.height > 0 ? rect.height : 36;
    const minTop = baseTopBoundary(fullscreen, toolbarVisible);
    setPos((previous) => {
      if (!previous) {
        return clampPosition(
          window.innerWidth - width - PILL_EDGE_MARGIN,
          PILL_DEFAULT_TOP,
          width,
          height,
          minTop,
        );
      }
      const next = clampPosition(previous.x, previous.y, width, height, minTop);
      return next.x === previous.x && next.y === previous.y ? previous : next;
    });
  }, [active, vertical, collapsed, resizeTick, fullscreen]);

  // Persist after drags, rotations and clamping (debounced so dragging does
  // not write on every pointer move).
  useEffect(() => {
    if (!active || !pos) return;
    const timer = window.setTimeout(() => {
      saveStoredPill({ x: pos.x, y: pos.y, vertical });
    }, 100);
    return () => window.clearTimeout(timer);
  }, [active, pos, vertical]);

  // Dragging works from anywhere on the pill, including its buttons; a press
  // that does not move still reaches the button as a normal click.
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) > DRAG_SLOP) {
        drag.moved = true;
        setDragging(true);
        try {
          pillRef.current?.setPointerCapture(e.pointerId);
        } catch {
          // Capture is best-effort; window listeners still see the pointer.
        }
      }
      if (!drag.moved) return;
      const rect = pillRef.current?.getBoundingClientRect();
      const width = rect && rect.width > 0 ? rect.width : 36;
      const height = rect && rect.height > 0 ? rect.height : 36;
      const minTop = topBoundary(
        fullscreenRef.current,
        chromeRevealedRef.current,
        toolbarVisibleRef.current,
      );
      setPos(
        clampPosition(drag.origX + dx, drag.origY + dy, width, height, minTop),
      );
    };
    const onUp = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      dragRef.current = null;
      const pointer = e.type === "pointerup" ? { x: e.clientX, y: e.clientY } : undefined;
      if (!drag.moved) {
        onDragChangeRef.current?.(false, pointer);
        return;
      }
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
      setDragging(false);
      if (posRef.current) {
        saveStoredPill({
          x: posRef.current.x,
          y: posRef.current.y,
          vertical: verticalRef.current,
        });
      }
      try {
        if (pillRef.current?.hasPointerCapture(e.pointerId)) {
          pillRef.current.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore a capture that was already released.
      }
      onDragChangeRef.current?.(false, pointer);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, []);

  // Pen options popover: measure after opening, then park it beside the pill.
  // It flips above/below and left/right so it always stays on screen.
  useLayoutEffect(() => {
    if (!penOpen) return;
    const pill = pillRef.current;
    const pop = popoverRef.current;
    if (!pill || !pop) return;
    const pr = pill.getBoundingClientRect();
    const pw = pop.offsetWidth || 196;
    const ph = pop.offsetHeight || 176;
    const gap = 8;
    const edge = 8;
    let left = vertical ? pr.right + gap : pr.left;
    let top = vertical ? pr.top : pr.bottom + gap;
    if (left + pw > window.innerWidth - edge) {
      left = vertical ? pr.left - pw - gap : window.innerWidth - pw - edge;
    }
    if (left < edge) left = edge;
    if (top + ph > window.innerHeight - edge) {
      top = pr.top - ph - gap;
    }
    if (top < edge) top = edge;
    // The pill's backdrop-filter makes it the containing block for its fixed
    // children, so store the offset relative to the pill itself.
    setPenPos({ left: left - pr.left, top: top - pr.top });
  }, [penOpen, picker, vertical, resizeTick, pos, shownTop]);

  // Outside click closes the popover; a press inside it must not start a pill
  // drag or reach the page.
  useEffect(() => {
    if (!penOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (penButtonRef.current?.contains(target)) return;
      onPenOpenChange(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [penOpen, onPenOpenChange]);

  // Highlighter options popover: same measured placement as the pen one.
  useLayoutEffect(() => {
    if (!highlightOpen) return;
    const pill = pillRef.current;
    const pop = hlPopoverRef.current;
    if (!pill || !pop) return;
    const pr = pill.getBoundingClientRect();
    const pw = pop.offsetWidth || 196;
    const ph = pop.offsetHeight || 150;
    const gap = 8;
    const edge = 8;
    let left = vertical ? pr.right + gap : pr.left;
    let top = vertical ? pr.top : pr.bottom + gap;
    if (left + pw > window.innerWidth - edge) {
      left = vertical ? pr.left - pw - gap : window.innerWidth - pw - edge;
    }
    if (left < edge) left = edge;
    if (top + ph > window.innerHeight - edge) {
      top = pr.top - ph - gap;
    }
    if (top < edge) top = edge;
    setHlPos({ left: left - pr.left, top: top - pr.top });
  }, [highlightOpen, picker, vertical, resizeTick, pos, shownTop]);

  useEffect(() => {
    if (!highlightOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (hlPopoverRef.current?.contains(target)) return;
      if (hlButtonRef.current?.contains(target)) return;
      onHighlightOpenChange(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [highlightOpen, onHighlightOpenChange]);

  // Shape options popover: the same measured placement as the other cards.
  useLayoutEffect(() => {
    if (!shapeOpen) return;
    const pill = pillRef.current;
    const pop = shapePopoverRef.current;
    if (!pill || !pop) return;
    const pr = pill.getBoundingClientRect();
    const pw = pop.offsetWidth || 196;
    const ph = pop.offsetHeight || 220;
    const gap = 8;
    const edge = 8;
    let left = vertical ? pr.right + gap : pr.left;
    let top = vertical ? pr.top : pr.bottom + gap;
    if (left + pw > window.innerWidth - edge) {
      left = vertical ? pr.left - pw - gap : window.innerWidth - pw - edge;
    }
    if (left < edge) left = edge;
    if (top + ph > window.innerHeight - edge) {
      top = pr.top - ph - gap;
    }
    if (top < edge) top = edge;
    setShapePos({ left: left - pr.left, top: top - pr.top });
  }, [shapeOpen, picker, vertical, resizeTick, pos, shownTop]);

  useEffect(() => {
    if (!shapeOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (shapePopoverRef.current?.contains(target)) return;
      if (shapeButtonRef.current?.contains(target)) return;
      onShapeOpenChange(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [shapeOpen, onShapeOpenChange]);

  // Select options popover: same measured placement as the other cards.
  useLayoutEffect(() => {
    if (!selectOpen) return;
    const pill = pillRef.current;
    const pop = selectPopoverRef.current;
    if (!pill || !pop) return;
    const pr = pill.getBoundingClientRect();
    const pw = pop.offsetWidth || 196;
    const ph = pop.offsetHeight || 110;
    const gap = 8;
    const edge = 8;
    let left = vertical ? pr.right + gap : pr.left;
    let top = vertical ? pr.top : pr.bottom + gap;
    if (left + pw > window.innerWidth - edge) {
      left = vertical ? pr.left - pw - gap : window.innerWidth - pw - edge;
    }
    if (left < edge) left = edge;
    if (top + ph > window.innerHeight - edge) {
      top = pr.top - ph - gap;
    }
    if (top < edge) top = edge;
    setSelectPos({ left: left - pr.left, top: top - pr.top });
  }, [selectOpen, vertical, resizeTick, pos, shownTop]);

  useEffect(() => {
    if (!selectOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (selectPopoverRef.current?.contains(target)) return;
      if (selectButtonRef.current?.contains(target)) return;
      onSelectOpenChange(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [selectOpen, onSelectOpenChange]);

  // The clear confirmation cancels itself so a stray first click cannot leave
  // the trash armed forever.
  useEffect(() => {
    if (!confirmClear) return;
    const timer = window.setTimeout(() => setConfirmClear(false), 5000);
    return () => window.clearTimeout(timer);
  }, [confirmClear]);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (dragRef.current || !posRef.current) return;
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: posRef.current.x,
      origY: displayedTop(
        posRef.current.y,
        fullscreenRef.current,
        chromeRevealedRef.current,
        toolbarVisibleRef.current,
      ),
      moved: false,
    };
    onDragChangeRef.current?.(true);
  };

  const renderButton = (
    key: string,
    label: string,
    tip: string,
    pressed: boolean | undefined,
    onClick: () => void,
    icon: ReactNode,
  ) => (
    <button
      key={key}
      type="button"
      className="ink-pill-btn"
      aria-label={label}
      aria-pressed={pressed}
      data-tooltip={tip}
      onClick={onClick}
    >
      {icon}
    </button>
  );

  // Keep the tooltip of the mini pill inside the window.
  if (mini) {
    // Keep the single tooltip inside the window: align its right edge to the
    // button when the pill sits on the right half, its left edge otherwise.
    const tipRight = !!pos && pos.x + 18 > window.innerWidth / 2;
    return (
      <div
        ref={pillRef}
        className={`ink-pill ink-pill--mini ink-pill--tip-${tipRight ? "right" : "left"}${
          dragging ? " ink-pill--dragging" : ""
        }`}
        role="toolbar"
        aria-label="Annotation tools (collapsed)"
        style={{
          left: `${pos?.x ?? 0}px`,
          top: `${shownTop}px`,
          visibility: pos ? "visible" : "hidden",
        }}
        onPointerDown={handlePointerDown}
        onClickCapture={(e) => {
          if (!suppressClickRef.current) return;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        {renderButton(
          "mode",
          "Read-only (expand annotation tools)",
          "Read-only · Click to expand",
          true,
          onExpand,
          <CursorIcon />,
        )}
      </div>
    );
  }

  // A vertical pill normally shows tooltips on its left; flip them to the
  // right when the pill is parked near the left edge of the window.
  const tipsRight = vertical && !!pos && pos.x < 160;
  return (
    <div
      ref={pillRef}
      className={`ink-pill${vertical ? " ink-pill--vertical" : ""}${
        tipsRight ? " ink-pill--tips-right" : ""
      }${dragging ? " ink-pill--dragging" : ""}`}
      role="toolbar"
      aria-label="Annotation tools"
      style={{
        left: `${pos?.x ?? 0}px`,
        top: `${shownTop}px`,
        visibility: pos ? "visible" : "hidden",
      }}
      onPointerDown={handlePointerDown}
      onClickCapture={(e) => {
        if (!suppressClickRef.current) return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {renderButton(
        "read",
        "Read-only",
        "Read-only (cursor)",
        tool === "read",
        () => onSelectTool("read"),
        <CursorIcon />,
      )}
      <span className="ink-pill-pen" ref={penButtonRef}>
        <button
          type="button"
          className="ink-pill-btn"
          aria-label="Pen"
          aria-pressed={tool === "pen"}
          data-tooltip={tool === "pen" ? "Pen options" : "Pen"}
          onClick={() => {
            if (tool === "pen") onPenOpenChange(!penOpen);
            else onSelectTool("pen");
          }}
        >
          <PenIcon color={penOptions.color} type={penOptions.type} straight={penOptions.straight} />
        </button>
        <span className="ink-pill-corner" aria-hidden="true" />
      </span>
      <span className="ink-pill-pen" ref={hlButtonRef}>
        <button
          type="button"
          className="ink-pill-btn"
          aria-label="Highlighter"
          aria-pressed={tool === "highlighter"}
          data-tooltip={tool === "highlighter" ? "Highlighter options" : "Highlighter"}
          onClick={() => {
            if (tool === "highlighter") onHighlightOpenChange(!highlightOpen);
            else onSelectTool("highlighter");
          }}
        >
          <HighlighterIcon
            color={highlightOptions.color}
            edge={highlightOptions.edge}
            straight={highlightOptions.straight}
          />
        </button>
        <span className="ink-pill-corner" aria-hidden="true" />
      </span>
      <button
        type="button"
        className="ink-pill-btn"
        aria-label="Eraser"
        aria-pressed={tool === "eraser"}
        data-tooltip="Eraser (deletes the whole item)"
        onClick={() => onSelectTool("eraser")}
      >
        <EraserIcon />
      </button>
      <span className="ink-pill-pen" ref={shapeButtonRef}>
        <button
          type="button"
          className="ink-pill-btn"
          aria-label="Shapes"
          aria-pressed={tool === "shape"}
          data-tooltip={tool === "shape" ? "Shapes options" : "Shapes"}
          onClick={() => {
            if (tool === "shape") onShapeOpenChange(!shapeOpen);
            else onSelectTool("shape");
          }}
        >
          <ShapeIcon kind={shapeOptions.kind} color={penOptions.color} />
        </button>
        <span className="ink-pill-corner" aria-hidden="true" />
      </span>
      <span className="ink-pill-pen" ref={selectButtonRef}>
        <button
          type="button"
          className="ink-pill-btn"
          aria-label="Select"
          aria-pressed={tool === "select"}
          data-tooltip={tool === "select" ? "Select options" : "Select"}
          onClick={() => {
            if (tool === "select") onSelectOpenChange(!selectOpen);
            else onSelectTool("select");
          }}
        >
          <SelectIcon mode={selectOptions.mode} />
        </button>
        <span className="ink-pill-corner" aria-hidden="true" />
      </span>
      <span className="ink-pill-sep" aria-hidden="true" />
      {renderButton(
        "undo",
        "Undo",
        "Undo (Ctrl+Z)",
        undefined,
        onUndo,
        <UndoIcon />,
      )}
      {renderButton(
        "redo",
        "Redo",
        "Redo (Ctrl+Y)",
        undefined,
        onRedo,
        <RedoIcon />,
      )}
      {confirmClear ? (
        <span className="ink-pill-confirm" role="group" aria-label="Clear page confirmation">
          <button
            type="button"
            className="ink-pill-btn ink-pill-confirm-yes"
            aria-label="Confirm clear page"
            data-tooltip="Clear page"
            onClick={() => {
              setConfirmClear(false);
              onClear();
            }}
          >
            ✓
          </button>
          <button
            type="button"
            className="ink-pill-btn"
            aria-label="Cancel clear page"
            data-tooltip="Cancel"
            onClick={() => setConfirmClear(false)}
          >
            ×
          </button>
        </span>
      ) : (
        renderButton(
          "clear",
          "Clear page",
          "Clear page",
          undefined,
          () => setConfirmClear(true),
          <ClearIcon />,
        )
      )}
      <span className="ink-pill-sep" aria-hidden="true" />
      {renderButton(
        "rotate",
        vertical ? "Rotate pill to horizontal" : "Rotate pill to vertical",
        vertical ? "Horizontal" : "Vertical",
        undefined,
        () => {
          setVertical((value) => !value);
          setPos((previous) => {
            if (!previous) return previous;
            // Clamp right away using swapped dimensions so the pill cannot
            // jump off-screen before the layout effect runs.
            const rect = pillRef.current?.getBoundingClientRect();
            const width = rect && rect.width > 0 ? rect.height : 36;
            const height = rect && rect.height > 0 ? rect.width : 36;
            return clampPosition(
              previous.x,
              previous.y,
              width,
              height,
              baseTopBoundary(fullscreenRef.current, toolbarVisibleRef.current),
            );
          });
        },
        <RotateIcon />,
      )}
      {penOpen && (
        <div
          ref={popoverRef}
          className={`ink-pen-popover${vertical ? " ink-pen-popover--vertical" : ""}`}
          role="dialog"
          aria-label="Pen options"
          style={{
            left: `${penPos?.left ?? 0}px`,
            top: `${penPos?.top ?? 0}px`,
            visibility: penPos ? "visible" : "hidden",
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="ink-pen-row" role="group" aria-label="Pen type">
            <button
              type="button"
              className="ink-pen-type"
              aria-pressed={penOptions.type === "ballpoint"}
              aria-label="Ballpoint"
              title="Ballpoint (even width)"
              onClick={() => onPenOptionsChange({ type: "ballpoint" })}
            >
              <BallpointIcon color={penOptions.color} straight={penOptions.straight} />
            </button>
            <button
              type="button"
              className="ink-pen-type"
              aria-pressed={penOptions.type === "fountain"}
              aria-label="Fountain"
              title="Fountain (thinning)"
              onClick={() => onPenOptionsChange({ type: "fountain" })}
            >
              <FountainIcon color={penOptions.color} straight={penOptions.straight} />
            </button>
          </div>
          <div className="ink-pen-swatches" role="group" aria-label="Pen colour">
            {PEN_COLORS.map((entry) => (
              <button
                key={entry.value}
                type="button"
                className="ink-pen-swatch"
                title={entry.name}
                aria-label={entry.name}
                aria-pressed={penOptions.color === entry.value}
                style={{ backgroundColor: entry.value }}
                onClick={() => onPenOptionsChange({ color: entry.value })}
              />
            ))}
            <button
              type="button"
              className="ink-pen-swatch ink-pen-swatch--add"
              aria-label="Custom pen colour"
              title="Custom colour"
              aria-pressed={picker === "pen"}
              onClick={() => setPicker(picker === "pen" ? null : "pen")}
            >
              +
            </button>
          </div>
          {picker === "pen" && (
            <ColorPicker
              color={penOptions.color}
              alpha={penOptions.alpha ?? 1}
              label="Pen colour"
              onChange={({ color, alpha }) => onPenOptionsChange({ color, alpha })}
              onClose={() => setPicker(null)}
            />
          )}
          <div className="ink-pen-size">
            <input
              className="ink-pen-range"
              type="range"
              min={PEN_SIZE_MIN}
              max={PEN_SIZE_MAX}
              step={0.2}
              value={penOptions.size}
              aria-label="Pen size"
              onChange={(e) => onPenOptionsChange({ size: Number(e.target.value) })}
            />
            <span
              className="ink-pen-dot"
              aria-hidden="true"
              style={{
                width: `${dotSize}px`,
                height: `${dotSize}px`,
                backgroundColor: penOptions.color,
              }}
            />
          </div>
          <div className="ink-pen-row" role="group" aria-label="Pen line">
            <button
              type="button"
              className="ink-hl-straight"
              aria-label="Straight pen line"
              aria-pressed={penOptions.straight}
              onClick={() => onPenOptionsChange({ straight: !penOptions.straight })}
            >
              Straight line
            </button>
            <button
              type="button"
              className="ink-hl-straight"
              aria-label="Wavy pen line"
              aria-pressed={penOptions.wavy}
              onClick={() => onPenOptionsChange({ wavy: !penOptions.wavy })}
            >
              Wavy line
            </button>
          </div>
        </div>
      )}
      {highlightOpen && (
        <div
          ref={hlPopoverRef}
          className={`ink-pen-popover${vertical ? " ink-pen-popover--vertical" : ""}`}
          role="dialog"
          aria-label="Highlighter options"
          style={{
            left: `${hlPos?.left ?? 0}px`,
            top: `${hlPos?.top ?? 0}px`,
            visibility: hlPos ? "visible" : "hidden",
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="ink-pen-swatches" role="group" aria-label="Highlighter colour">
            {HIGHLIGHT_COLORS.map((entry) => (
              <button
                key={entry.value}
                type="button"
                className="ink-pen-swatch"
                title={entry.name}
                aria-label={entry.name}
                aria-pressed={highlightOptions.color === entry.value}
                style={{ backgroundColor: entry.value }}
                onClick={() => onHighlightOptionsChange({ color: entry.value })}
              />
            ))}
            <button
              type="button"
              className="ink-pen-swatch ink-pen-swatch--add"
              aria-label="Custom highlighter colour"
              title="Custom colour"
              aria-pressed={picker === "highlighter"}
              onClick={() => setPicker(picker === "highlighter" ? null : "highlighter")}
            >
              +
            </button>
          </div>
          {picker === "highlighter" && (
            <ColorPicker
              color={highlightOptions.color}
              alpha={highlightOptions.alpha ?? 0.45}
              label="Highlighter colour"
              onChange={({ color, alpha }) =>
                onHighlightOptionsChange({ color, alpha })
              }
              onClose={() => setPicker(null)}
            />
          )}
          <div className="ink-pen-size">
            <input
              className="ink-hl-range"
              type="range"
              min={HIGHLIGHT_SIZE_MIN}
              max={HIGHLIGHT_SIZE_MAX}
              step={1}
              value={highlightOptions.size}
              aria-label="Highlighter size"
              onChange={(e) =>
                onHighlightOptionsChange({ size: Number(e.target.value) })
              }
            />
            <span
              className="ink-hl-preview"
              aria-hidden="true"
              style={{
                height: `${hlPreview}px`,
                backgroundColor: highlightOptions.color,
              }}
            />
          </div>
          <div className="ink-pen-row" role="group" aria-label="Highlighter edge">
            <button
              type="button"
              className="ink-hl-edge"
              aria-label="Round edge"
              aria-pressed={highlightOptions.edge === "round"}
              onClick={() => onHighlightOptionsChange({ edge: "round" })}
            >
              Round edge
            </button>
            <button
              type="button"
              className="ink-hl-edge"
              aria-label="Rectangular edge"
              aria-pressed={highlightOptions.edge === "chisel"}
              onClick={() => onHighlightOptionsChange({ edge: "chisel" })}
            >
              Rectangular
            </button>
          </div>
          <div className="ink-pen-row" role="group" aria-label="Highlighter line">
            <button
              type="button"
              className="ink-hl-straight"
              aria-label="Straight line"
              aria-pressed={highlightOptions.straight}
              onClick={() =>
                onHighlightOptionsChange({ straight: !highlightOptions.straight })
              }
            >
              Straight line
            </button>
          </div>
        </div>
      )}
      {selectOpen && (
        <div
          ref={selectPopoverRef}
          className={`ink-pen-popover${vertical ? " ink-pen-popover--vertical" : ""}`}
          role="dialog"
          aria-label="Select options"
          style={{
            left: `${selectPos?.left ?? 0}px`,
            top: `${selectPos?.top ?? 0}px`,
            visibility: selectPos ? "visible" : "hidden",
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="ink-pen-row" role="group" aria-label="Selection mode">
            <button
              type="button"
              className="ink-hl-edge"
              aria-label="Marquee select"
              aria-pressed={selectOptions.mode === "marquee"}
              onClick={() => onSelectOptionsChange({ mode: "marquee" })}
            >
              Marquee
            </button>
            <button
              type="button"
              className="ink-hl-edge"
              aria-label="Lasso select"
              aria-pressed={selectOptions.mode === "lasso"}
              onClick={() => onSelectOptionsChange({ mode: "lasso" })}
            >
              Lasso
            </button>
          </div>
        </div>
      )}
      {shapeOpen && (
        <div
          ref={shapePopoverRef}
          className={`ink-pen-popover${vertical ? " ink-pen-popover--vertical" : ""}`}
          role="dialog"
          aria-label="Shape options"
          style={{
            left: `${shapePos?.left ?? 0}px`,
            top: `${shapePos?.top ?? 0}px`,
            visibility: shapePos ? "visible" : "hidden",
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="ink-shape-row" role="group" aria-label="Shape kind">
            {SHAPE_KINDS.map((entry) => (
              <button
                key={entry.kind}
                type="button"
                className="ink-shape-kind"
                aria-label={entry.name}
                aria-pressed={shapeOptions.kind === entry.kind}
                title={entry.name}
                onClick={() => onShapeOptionsChange({ kind: entry.kind })}
              >
                <ShapeIcon kind={entry.kind} />
              </button>
            ))}
          </div>
          <div className="ink-pen-swatches" role="group" aria-label="Shape colour">
            {PEN_COLORS.map((entry) => (
              <button
                key={entry.value}
                type="button"
                className="ink-pen-swatch"
                title={entry.name}
                aria-label={entry.name}
                aria-pressed={penOptions.color === entry.value}
                style={{ backgroundColor: entry.value }}
                onClick={() => onPenOptionsChange({ color: entry.value })}
              />
            ))}
            <button
              type="button"
              className="ink-pen-swatch ink-pen-swatch--add"
              aria-label="Custom shape colour"
              title="Custom colour"
              aria-pressed={picker === "shape"}
              onClick={() => setPicker(picker === "shape" ? null : "shape")}
            >
              +
            </button>
          </div>
          {picker === "shape" && (
            <ColorPicker
              color={penOptions.color}
              alpha={penOptions.alpha ?? 1}
              label="Shape colour"
              onChange={({ color, alpha }) => onPenOptionsChange({ color, alpha })}
              onClose={() => setPicker(null)}
            />
          )}
          <div className="ink-pen-size">
            <input
              className="ink-pen-range"
              type="range"
              min={PEN_SIZE_MIN}
              max={PEN_SIZE_MAX}
              step={0.2}
              value={penOptions.size}
              aria-label="Shape size"
              onChange={(e) => onPenOptionsChange({ size: Number(e.target.value) })}
            />
            <span
              className="ink-pen-dot"
              aria-hidden="true"
              style={{
                width: `${dotSize}px`,
                height: `${dotSize}px`,
                backgroundColor: penOptions.color,
              }}
            />
          </div>
          <div className="ink-pen-row" role="group" aria-label="Shape snapping">
            <button
              type="button"
              className="ink-shape-snap"
              aria-label="Snap"
              aria-pressed={shapeOptions.snap}
              onClick={() => onShapeOptionsChange({ snap: !shapeOptions.snap })}
            >
              Snap
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
