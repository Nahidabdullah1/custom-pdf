// App settings: theme and how a document opens. Stored in localStorage, which
// WebView2 keeps in the app's own profile directory, so choices survive a
// restart.

import {
  DEFAULT_ERASER_OPTIONS,
  DEFAULT_HIGHLIGHT_OPTIONS,
  DEFAULT_PEN_OPTIONS,
  DEFAULT_SELECT_OPTIONS,
  DEFAULT_SHAPE_OPTIONS,
  ERASER_SIZE_MAX,
  ERASER_SIZE_MIN,
  HIGHLIGHT_COLORS,
  HIGHLIGHT_SIZE_MAX,
  HIGHLIGHT_SIZE_MIN,
  PEN_COLORS,
  PEN_SIZE_MAX,
  PEN_SIZE_MIN,
  SHAPE_KINDS,
  type EraserOptions,
  type HighlightOptions,
  type PenOptions,
  type PenType,
  type SelectOptions,
  type ShapeKind,
  type ShapeOptions,
} from "./ink";

export type ThemeName = "dark" | "light";
export type OpenMode = "fit-page" | "fit-width" | "zoom";

export type Settings = {
  theme: ThemeName;
  openMode: OpenMode;
  /** Zoom percentage used when openMode is "zoom". */
  openZoom: number;
  /** Jump back to the page a file was last left on. */
  rememberPage: boolean;
};

export const DEFAULT_SETTINGS: Settings = {
  theme: "dark",
  openMode: "zoom",
  openZoom: 100,
  rememberPage: false,
};

const SETTINGS_KEY = "cpdf.settings";
const LAST_PAGE_KEY = "cpdf.lastPageByFile";
const MAX_LAST_PAGES = 200;

function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 100;
  return Math.min(600, Math.max(25, Math.round(value)));
}

export function loadSettings(): Settings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<Settings>;
    const theme: ThemeName = parsed.theme === "light" ? "light" : "dark";
    const openMode: OpenMode =
      parsed.openMode === "fit-page" || parsed.openMode === "fit-width"
        ? parsed.openMode
        : "zoom";
    return {
      theme,
      openMode,
      openZoom: clampZoom(Number(parsed.openZoom)),
      rememberPage: parsed.rememberPage === true,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: Settings): void {
  try {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Storage unavailable: the settings still work for this session.
  }
}

/** Theme is a document-level attribute so body/html colours change at once. */
export function applyTheme(theme: ThemeName): void {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

type LastPageMap = Record<string, number>;

function readLastPages(): LastPageMap {
  try {
    const raw = window.localStorage.getItem(LAST_PAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    return parsed as LastPageMap;
  } catch {
    return {};
  }
}

function fileKey(path: string): string {
  return path.replace(/\//g, "\\").toLowerCase();
}

export function readLastPage(path: string): number | null {
  const page = readLastPages()[fileKey(path)];
  return typeof page === "number" && page >= 1 ? page : null;
}

export function writeLastPage(path: string, page: number): void {
  try {
    const map = readLastPages();
    map[fileKey(path)] = page;
    const keys = Object.keys(map);
    if (keys.length > MAX_LAST_PAGES) {
      for (const key of keys.slice(0, keys.length - MAX_LAST_PAGES)) delete map[key];
    }
    window.localStorage.setItem(LAST_PAGE_KEY, JSON.stringify(map));
  } catch {
    // Storage unavailable: remembering the page is skipped for this session.
  }
}

// Pen type, colour and size are shared by every tab and survive a restart.
const PEN_OPTIONS_KEY = "cpdf.penOptions";

function isPenType(value: unknown): value is PenType {
  return value === "ballpoint" || value === "fountain";
}

export function loadPenOptions(): PenOptions {
  try {
    const raw = window.localStorage.getItem(PEN_OPTIONS_KEY);
    if (!raw) return { ...DEFAULT_PEN_OPTIONS };
    const parsed = JSON.parse(raw) as Partial<PenOptions>;
    const color =
      typeof parsed.color === "string" && PEN_COLORS.some((c) => c.value === parsed.color)
        ? parsed.color
        : DEFAULT_PEN_OPTIONS.color;
    const size = Number(parsed.size);
    return {
      type: isPenType(parsed.type) ? parsed.type : DEFAULT_PEN_OPTIONS.type,
      color,
      size: Number.isFinite(size)
        ? Math.min(PEN_SIZE_MAX, Math.max(PEN_SIZE_MIN, size))
        : DEFAULT_PEN_OPTIONS.size,
      straight: parsed.straight === true,
      wavy: parsed.wavy === true,
    };
  } catch {
    return { ...DEFAULT_PEN_OPTIONS };
  }
}

export function savePenOptions(options: PenOptions): void {
  try {
    window.localStorage.setItem(PEN_OPTIONS_KEY, JSON.stringify(options));
  } catch {
    // Storage unavailable: the choice still applies to this session.
  }
}

// Highlighter colour and size are shared by every tab and survive a restart.
const HIGHLIGHT_OPTIONS_KEY = "cpdf.highlightOptions";

export function loadHighlightOptions(): HighlightOptions {
  try {
    const raw = window.localStorage.getItem(HIGHLIGHT_OPTIONS_KEY);
    if (!raw) return { ...DEFAULT_HIGHLIGHT_OPTIONS };
    const parsed = JSON.parse(raw) as Partial<HighlightOptions>;
    const color =
      typeof parsed.color === "string" && HIGHLIGHT_COLORS.some((c) => c.value === parsed.color)
        ? parsed.color
        : DEFAULT_HIGHLIGHT_OPTIONS.color;
    const size = Number(parsed.size);
    return {
      color,
      size: Number.isFinite(size)
        ? Math.min(HIGHLIGHT_SIZE_MAX, Math.max(HIGHLIGHT_SIZE_MIN, size))
        : DEFAULT_HIGHLIGHT_OPTIONS.size,
      edge: parsed.edge === "round" ? "round" : "chisel",
      straight: parsed.straight === true,
    };
  } catch {
    return { ...DEFAULT_HIGHLIGHT_OPTIONS };
  }
}

export function saveHighlightOptions(options: HighlightOptions): void {
  try {
    window.localStorage.setItem(HIGHLIGHT_OPTIONS_KEY, JSON.stringify(options));
  } catch {
    // Storage unavailable: the choice still applies to this session.
  }
}

// Eraser mode, size and filters are shared by every tab and survive a restart.
const ERASER_OPTIONS_KEY = "cpdf.eraserOptions";

export function loadEraserOptions(): EraserOptions {
  try {
    const raw = window.localStorage.getItem(ERASER_OPTIONS_KEY);
    if (!raw) return { ...DEFAULT_ERASER_OPTIONS };
    const parsed = JSON.parse(raw) as Partial<EraserOptions>;
    const size = Number(parsed.size);
    return {
      mode: parsed.mode === "partial" ? "partial" : "whole",
      size: Number.isFinite(size)
        ? Math.min(ERASER_SIZE_MAX, Math.max(ERASER_SIZE_MIN, size))
        : DEFAULT_ERASER_OPTIONS.size,
      penOnly: parsed.penOnly === true,
      highlightOnly: parsed.highlightOnly === true,
    };
  } catch {
    return { ...DEFAULT_ERASER_OPTIONS };
  }
}

export function saveEraserOptions(options: EraserOptions): void {
  try {
    window.localStorage.setItem(ERASER_OPTIONS_KEY, JSON.stringify(options));
  } catch {
    // Storage unavailable: the choice still applies to this session.
  }
}

// Shape kind and snap are shared by every tab and survive a restart.
const SHAPE_OPTIONS_KEY = "cpdf.shapeOptions";

function isShapeKind(value: unknown): value is ShapeKind {
  return SHAPE_KINDS.some((entry) => entry.kind === value);
}

export function loadShapeOptions(): ShapeOptions {
  try {
    const raw = window.localStorage.getItem(SHAPE_OPTIONS_KEY);
    if (!raw) return { ...DEFAULT_SHAPE_OPTIONS };
    const parsed = JSON.parse(raw) as Partial<ShapeOptions>;
    return {
      kind: isShapeKind(parsed.kind) ? parsed.kind : DEFAULT_SHAPE_OPTIONS.kind,
      snap: parsed.snap === true,
    };
  } catch {
    return { ...DEFAULT_SHAPE_OPTIONS };
  }
}

export function saveShapeOptions(options: ShapeOptions): void {
  try {
    window.localStorage.setItem(SHAPE_OPTIONS_KEY, JSON.stringify(options));
  } catch {
    // Storage unavailable: the choice still applies to this session.
  }
}

// Select tool mode (marquee or lasso) is shared by every tab.
const SELECT_OPTIONS_KEY = "cpdf.selectOptions";

export function loadSelectOptions(): SelectOptions {
  try {
    const raw = window.localStorage.getItem(SELECT_OPTIONS_KEY);
    if (!raw) return { ...DEFAULT_SELECT_OPTIONS };
    const parsed = JSON.parse(raw) as Partial<SelectOptions>;
    return { mode: parsed.mode === "lasso" ? "lasso" : "marquee" };
  } catch {
    return { ...DEFAULT_SELECT_OPTIONS };
  }
}

export function saveSelectOptions(options: SelectOptions): void {
  try {
    window.localStorage.setItem(SELECT_OPTIONS_KEY, JSON.stringify(options));
  } catch {
    // Storage unavailable: the choice still applies to this session.
  }
}
