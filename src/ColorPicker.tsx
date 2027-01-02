import { useEffect, useRef, useState } from "react";

/** A colour and how opaque it is, the pair the custom picker edits. */
export type PickedColor = { color: string; alpha: number };

const RECENT_KEY = "cpdf.customColors";
const RECENT_MAX = 8;

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function normalizeHex(value: string): string | null {
  const hex = value.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(hex)) return `#${hex.toLowerCase()}`;
  if (/^[0-9a-fA-F]{3}$/.test(hex)) {
    return `#${hex
      .split("")
      .map((c) => c + c)
      .join("")
      .toLowerCase()}`;
  }
  return null;
}

function hexToRgb(hex: string): [number, number, number] {
  const normalized = normalizeHex(hex) ?? "#111111";
  return [
    parseInt(normalized.slice(1, 3), 16),
    parseInt(normalized.slice(3, 5), 16),
    parseInt(normalized.slice(5, 7), 16),
  ];
}

/** Hue in degrees, saturation and value in 0..1. */
function hexToHsv(hex: string): { h: number; s: number; v: number } {
  const [r0, g0, b0] = hexToRgb(hex);
  const r = r0 / 255;
  const g = g0 / 255;
  const b = b0 / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let h = 0;
  if (delta > 0) {
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : delta / max, v: max };
}

function hsvToHex(h: number, s: number, v: number): string {
  const c = v * s;
  const hh = ((h % 360) + 360) % 360 / 60;
  const x = c * (1 - Math.abs((hh % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hh < 1) [r, g, b] = [c, x, 0];
  else if (hh < 2) [r, g, b] = [x, c, 0];
  else if (hh < 3) [r, g, b] = [0, c, x];
  else if (hh < 4) [r, g, b] = [0, x, c];
  else if (hh < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = v - c;
  const to = (value: number) =>
    Math.round(clamp01(value + m) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${to(r)}${to(g)}${to(b)}`;
}

function readRecent(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry) => (typeof entry === "string" ? normalizeHex(entry) : null))
      .filter((entry): entry is string => !!entry)
      .slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

function rememberColor(color: string): void {
  try {
    const next = [color, ...readRecent().filter((entry) => entry !== color)].slice(
      0,
      RECENT_MAX,
    );
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: the colour still applies for this session.
  }
}

type ColorPickerProps = {
  /** Current colour, `#rrggbb`. */
  color: string;
  /** Current opacity, 0..1. */
  alpha: number;
  /** Accessible name of the edited colour, e.g. "Pen colour". */
  label: string;
  /** Live colour updates (used by the drawing tools' own options). */
  onChange?: (next: PickedColor) => void;
  /** Called when a drag or slider ends, for callers that fold steps into one undo. */
  onCommit?: (next: PickedColor) => void;
  onClose?: () => void;
};

/**
 * Flexcil-like custom colour card: a saturation/value square, a hue slider, an
 * opacity slider, a hex box and the recently used colours. Every change is
 * reported immediately so the next stroke uses it without an OK press.
 */
export function ColorPicker({
  color,
  alpha,
  label,
  onChange,
  onCommit,
  onClose,
}: ColorPickerProps) {
  const [hsv, setHsv] = useState(() => hexToHsv(color));
  const [recent, setRecent] = useState<string[]>(readRecent);
  const hueRef = useRef(hsv.h);
  const areaRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef(false);
  const lastEmitted = useRef(color);
  const currentRef = useRef<PickedColor>({ color, alpha });
  hueRef.current = hsv.h;
  currentRef.current = { color, alpha };

  // Follow a colour chosen elsewhere (a preset swatch) while the picker is open.
  useEffect(() => {
    if (color === lastEmitted.current) return;
    lastEmitted.current = color;
    setHsv(hexToHsv(color));
  }, [color]);

  const emit = (h: number, s: number, v: number, a: number) => {
    const hex = hsvToHex(h, s, v);
    lastEmitted.current = hex;
    onChange?.({ color: hex, alpha: a });
  };  const pickFromPointer = (clientX: number, clientY: number) => {
    const area = areaRef.current;
    if (!area) return;
    const rect = area.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const s = clamp01((clientX - rect.left) / rect.width);
    const v = 1 - clamp01((clientY - rect.top) / rect.height);
    setHsv((current) => ({ ...current, s, v }));
    emit(hueRef.current, s, v, alpha);
  };

  const commitRecent = () => {
    rememberColor(normalizeHex(color) ?? "#111111");
    setRecent(readRecent());
  };

  return (
    <div className="cp-picker" role="group" aria-label={label}>
      <div
        ref={areaRef}
        className="cp-area"
        role="slider"
        aria-label={`${label} spectrum`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(hsv.s * 100)}
        tabIndex={0}
        style={{
          background: `linear-gradient(to top, #000, rgba(0,0,0,0)), linear-gradient(to right, #fff, hsl(${hsv.h}, 100%, 50%))`,
        }}
        onPointerDown={(e) => {
          if (e.pointerType === "mouse" && e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          dragRef.current = true;
          pickFromPointer(e.clientX, e.clientY);
        }}
        onPointerMove={(e) => {
          if (!dragRef.current) return;
          pickFromPointer(e.clientX, e.clientY);
        }}
        onPointerUp={(e) => {
          dragRef.current = false;
          try {
            e.currentTarget.releasePointerCapture(e.pointerId);
          } catch {
            // Capture may already be gone.
          }
          commitRecent();
          onCommit?.(currentRef.current);
        }}
        onPointerCancel={() => {
          dragRef.current = false;
        }}
      >
        <span
          className="cp-area-dot"
          aria-hidden="true"
          style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%` }}
        />
      </div>
      <input
        className="cp-hue"
        type="range"
        min={0}
        max={359}
        step={1}
        value={Math.round(hsv.h)}
        aria-label={`${label} hue`}
        style={{
          background: `linear-gradient(to right, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)`,
        }}
        onChange={(e) => {
          const h = Number(e.target.value);
          setHsv((current) => ({ ...current, h }));
          emit(h, hsv.s, hsv.v, alpha);
        }}
        onPointerUp={() => onCommit?.(currentRef.current)}
        onKeyUp={() => onCommit?.(currentRef.current)}
      />
      <div className="cp-alpha-row">
        <span
          className="cp-alpha-preview"
          aria-hidden="true"
          style={{ backgroundColor: color, opacity: 0.25 + alpha * 0.75 }}
        />
        <input
          className="cp-alpha"
          type="range"
          min={5}
          max={100}
          step={1}
          value={Math.round(alpha * 100)}
          aria-label={`${label} opacity`}
          onChange={(e) => {
            const a = Number(e.target.value) / 100;
            emit(hsv.h, hsv.s, hsv.v, a);
          }}
          onPointerUp={() => onCommit?.(currentRef.current)}
          onKeyUp={() => onCommit?.(currentRef.current)}
        />
        <span className="cp-alpha-value" aria-hidden="true">
          {Math.round(alpha * 100)}%
        </span>
      </div>
      <div className="cp-bottom">
        <input
          className="cp-hex"
          type="text"
          spellCheck={false}
          value={color}
          aria-label={`${label} hex`}
          onChange={(e) => {
            const hex = normalizeHex(e.target.value);
            setHsv(hexToHsv(hex ?? color));
            if (hex) {
              lastEmitted.current = hex;
              onChange?.({ color: hex, alpha });
            }
          }}
          onBlur={() => {
            commitRecent();
            onCommit?.(currentRef.current);
          }}
        />
        {onClose && (
          <button
            type="button"
            className="cp-done"
            aria-label={`Close ${label}`}
            onClick={() => {
              commitRecent();
              onCommit?.(currentRef.current);
              onClose();
            }}
          >
            Done
          </button>
        )}
      </div>
      {recent.length > 0 && (
        <div className="cp-recent" role="group" aria-label="Recent colours">
          {recent.map((entry) => (
            <button
              key={entry}
              type="button"
              className="cp-recent-swatch"
              title={entry}
              aria-label={`Recent ${entry}`}
              aria-pressed={entry === normalizeHex(color)}
              style={{ backgroundColor: entry }}
              onClick={() => {
                setHsv(hexToHsv(entry));
                lastEmitted.current = entry;
                onChange?.({ color: entry, alpha });
                onCommit?.({ color: entry, alpha });
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
}
