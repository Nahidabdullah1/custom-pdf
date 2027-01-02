import { useEffect, useRef } from "react";
import { ERASER_CURSOR_CSS } from "./ink";

/**
 * Tilted eraser icon that follows the pointer over any page. It lives at the
 * viewer root (not inside a page) so no page transform, scroll container or
 * clipping layer can hide or shift it; position updates are applied straight to
 * the element on the next animation frame, so it never waits for a React render
 * and cannot lag behind the pointer.
 */
export function EraserCursor({ active }: { active: boolean }) {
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
      const surface = target?.closest?.<HTMLElement>(".page-surface") ?? null;
      if (!surface) {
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
    window.addEventListener("pointercancel", hide, true);
    window.addEventListener("blur", hide);
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerdown", onMove, true);
      window.removeEventListener("pointercancel", hide, true);
      window.removeEventListener("blur", hide);
    };
  }, [active]);

  if (!active) return null;
  return (
    <div ref={cursorRef} className="eraser-cursor" aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        width={ERASER_CURSOR_CSS}
        height={ERASER_CURSOR_CSS}
        aria-hidden="true"
      >
        <g transform="rotate(-38 12 12)">
          <rect
            x="3.5"
            y="8.5"
            width="17"
            height="8.5"
            rx="2.2"
            fill="#f6f3ee"
            stroke="#232323"
            strokeWidth="1.5"
          />
          <rect
            x="3.5"
            y="8.5"
            width="6.4"
            height="8.5"
            rx="2.2"
            fill="#e2687a"
            stroke="#232323"
            strokeWidth="1.5"
          />
        </g>
      </svg>
    </div>
  );
}
