import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type { AnnotationTool } from "./ink";

// The floating annotation pill remembers where it was left and whether it is
// horizontal or vertical. Stored in localStorage so it survives a restart.
const PILL_STORAGE_KEY = "cpdf.inkPill";
const PILL_EDGE_MARGIN = 20;
const PILL_DEFAULT_TOP = 98;
const DRAG_SLOP = 4;
// Bottom edge of the top chrome: tab strip (38px) + toolbar (44px). The pill
// stays below it whenever that bar is on screen (always in the window, and in
// F11 while the hover-revealed chrome is open).
const TOP_BAR_BOTTOM = 82;

function topBoundary(fullscreen: boolean, chromeRevealed: boolean): number {
  return !fullscreen || chromeRevealed ? TOP_BAR_BOTTOM : 0;
}

function baseTopBoundary(fullscreen: boolean): number {
  return fullscreen ? 0 : TOP_BAR_BOTTOM;
}

function displayedTop(y: number, fullscreen: boolean, chromeRevealed: boolean): number {
  return Math.max(y, topBoundary(fullscreen, chromeRevealed));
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
  onDragChange?: (dragging: boolean, pointer?: { x: number; y: number }) => void;
  onSelectTool: (tool: AnnotationTool) => void;
  onExpand: () => void;
  onUndo: () => void;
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
      strokeWidth="1.8"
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

function PenIcon() {
  return (
    <Icon>
      <path d="M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20z" />
      <path d="M13.5 7.5l3 3" />
    </Icon>
  );
}

function HighlighterIcon() {
  return (
    <Icon>
      <path d="M14.5 3.5l6 6-8.5 8.5H8l-2.5-2.5z" />
      <path d="M9.5 12.5l3 3" />
      <path d="M4 20h8" />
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
  onDragChange,
  onSelectTool,
  onExpand,
  onUndo,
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
    const minTop = baseTopBoundary(fullscreen);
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
      const minTop = topBoundary(fullscreenRef.current, chromeRevealedRef.current);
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

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (dragRef.current || !posRef.current) return;
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: posRef.current.x,
      origY: displayedTop(posRef.current.y, fullscreenRef.current, chromeRevealedRef.current),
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

  const shownTop = pos ? displayedTop(pos.y, fullscreen, chromeRevealed) : 0;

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
      {renderButton(
        "pen",
        "Pen",
        "Pen",
        tool === "pen",
        () => onSelectTool("pen"),
        <PenIcon />,
      )}
      {renderButton(
        "highlighter",
        "Highlighter",
        "Highlighter",
        tool === "highlighter",
        () => onSelectTool("highlighter"),
        <HighlighterIcon />,
      )}
      <span className="ink-pill-sep" aria-hidden="true" />
      {renderButton("undo", "Undo", "Undo last stroke", undefined, onUndo, <UndoIcon />)}
      {renderButton("clear", "Clear", "Clear all strokes", undefined, onClear, <ClearIcon />)}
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
              baseTopBoundary(fullscreenRef.current),
            );
          });
        },
        <RotateIcon />,
      )}
    </div>
  );
}
