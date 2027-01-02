import { useEffect, useRef } from "react";
import { eraserDiameterCss } from "./ink";

/**
 * Circular eraser cursor that follows the pointer everywhere over any page.
 * It lives at the viewer root (not inside a page) so no page transform, scroll
 * container or clipping layer can hide or shift it; position updates are
 * applied straight to the element on the next animation frame, so it never
 * waits for a React render and cannot lag behind the pointer.
 */
export function EraserCursor({ size, active }: { size: number; active: boolean }) {
  const ringRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!active) return;
    const ring = ringRef.current;
    if (!ring) return;
    let frame = 0;
    let pending: PointerEvent | null = null;

    const apply = () => {
      frame = 0;
      const event = pending;
      if (!event || !ringRef.current) return;
      const target = event.target as Element | null;
      const surface = target?.closest?.<HTMLElement>(".page-surface") ?? null;
      if (!surface) {
        ring.style.opacity = "0";
        return;
      }
      const width = surface.clientWidth;
      if (width <= 0) return;
      const diameter = Math.max(4, eraserDiameterCss(size, width));
      ring.style.width = `${diameter}px`;
      ring.style.height = `${diameter}px`;
      ring.style.transform = `translate3d(${event.clientX}px, ${event.clientY}px, 0) translate(-50%, -50%)`;
      ring.style.opacity = "1";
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
      if (ringRef.current) ringRef.current.style.opacity = "0";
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
  }, [active, size]);

  if (!active) return null;
  return (
    <div ref={ringRef} className="eraser-ring" aria-hidden="true">
      <span className="eraser-ring-dot" />
    </div>
  );
}
