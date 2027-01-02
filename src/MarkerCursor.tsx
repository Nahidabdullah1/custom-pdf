import { useEffect, useRef } from "react";
import type { HighlightEdge } from "./ink";

/**
 * Chunky marker that follows the pointer while the highlighter is active. The
 * body is the selected highlighter colour, so the colour change is visible in
 * the cursor immediately. It lives at the viewer root and moves straight from
 * the pointer event on the next animation frame, like the eraser cursor, so it
 * cannot lag behind the hand. The pen deliberately has no custom cursor.
 */
export function MarkerCursor({
  active,
  color,
  edge,
  size,
}: {
  active: boolean;
  color: string;
  edge: HighlightEdge;
  size: number;
}) {
  const cursorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!active) return;
    const cursor = cursorRef.current;
    if (!cursor) return;
    let frame = 0;
    let pending: PointerEvent | null = null;

    const apply = () => {
      frame = 0;
      const event = pending;
      if (!event || !cursorRef.current) return;
      const target = event.target as Element | null;
      const inPage = !!target?.closest?.(".page-surface");
      const overOwnChrome = !!target?.closest?.(
        ".ink-pill, .tab-bar, .toolbar, .contents-pane, .find-bar, .ink-select-bar, .cp-picker, .text-mark-popup",
      );
      if (!inPage || overOwnChrome) {
        cursor.style.opacity = "0";
        return;
      }
      cursor.style.transform = `translate3d(${event.clientX}px, ${event.clientY}px, 0)`;
      cursor.style.opacity = "1";
    };

    const onMove = (event: PointerEvent) => {
      pending = event;
      if (frame === 0) frame = window.requestAnimationFrame(apply);
    };
    const hide = () => {
      pending = null;
      if (frame !== 0) {
        window.cancelAnimationFrame(frame);
        frame = 0;
      }
      if (cursorRef.current) cursorRef.current.style.opacity = "0";
    };

    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerdown", onMove, true);
    window.addEventListener("pointerup", hide, true);
    window.addEventListener("pointercancel", hide, true);
    window.addEventListener("blur", hide);
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerdown", onMove, true);
      window.removeEventListener("pointerup", hide, true);
      window.removeEventListener("pointercancel", hide, true);
      window.removeEventListener("blur", hide);
    };
  }, [active]);

  if (!active) return null;
  // The 48 unit art board scales with the chosen highlighter width (8..48),
  // giving a 34..60 px marker: chunky enough to read as a marker, and its tip
  // stays exactly on the pointer.
  const box = 34 + ((size - 8) / 40) * 26;
  const scale = box / 48;
  return (
    <div
      ref={cursorRef}
      className="marker-cursor"
      aria-hidden="true"
      style={{
        // The nib tip is at (22, 46) of the art board.
        margin: `${-46 * scale}px 0 0 ${-22 * scale}px`,
      }}
    >
      <svg width={box} height={box} viewBox="0 0 48 48" aria-hidden="true">
        <g transform="rotate(-45 24 24)">
          <rect
            x="13.5"
            y="3"
            width="17"
            height="27"
            rx="2.4"
            fill={color}
            stroke="rgba(0,0,0,0.45)"
            strokeWidth="1.2"
          />
          <rect x="13.5" y="28.5" width="17" height="5.5" fill="rgba(35,35,35,0.85)" />
          {edge === "round" ? (
            <path
              d="M14.6 34h14.8v4.2a7.4 7.4 0 0 1-14.8 0z"
              fill={color}
              stroke="rgba(0,0,0,0.45)"
              strokeWidth="1.2"
            />
          ) : (
            <path
              d="M14 34h16l-2.2 8.6h-11.6z"
              fill={color}
              stroke="rgba(0,0,0,0.45)"
              strokeWidth="1.2"
            />
          )}
          <path d="M20 10h8" stroke="rgba(255,255,255,0.5)" strokeWidth="1.4" />
        </g>
      </svg>
    </div>
  );
}
