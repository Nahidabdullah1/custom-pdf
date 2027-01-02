import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { DocViewer } from "./DocViewer";
import type { PdfInfo } from "./PageView";
import type { AnnotationTool } from "./ink";
import {
  applyTheme,
  loadSettings,
  saveSettings,
  type OpenMode,
  type Settings,
  type ThemeName,
} from "./settings";
import "./App.css";

// Recent files live in localStorage, which WebView2 keeps in the app's own
// profile directory, so the list is still there after a restart.
const RECENTS_STORAGE_KEY = "cpdf.recentFiles";
const MAX_RECENTS = 12;

// Fullscreen hover reveal: the pointer must rest in the very top strip for
// this long. Drawing tools wait longer so a stroke that reaches the top edge
// does not pull the bars down.
const CHROME_REVEAL_DWELL_MS = 800;
const CHROME_REVEAL_DWELL_DRAW_MS = 1200;
const CHROME_REVEAL_TOP_PX = 24;
const CHROME_HIDE_TOP_PX = 96;

/** open_pdf returns the page list plus the backend document handle. */
type OpenedPdf = PdfInfo & { doc_id: number };

type PdfTab = {
  tabId: number;
  path: string;
  docId: number;
  info: PdfInfo;
};

function fileName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function folderName(path: string): string {
  const cut = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return cut > 0 ? path.slice(0, cut) : "";
}

/** Windows paths are case-insensitive and may use either separator. */
function pathKey(path: string): string {
  return path.replace(/\//g, "\\").toLowerCase();
}

function readRecents(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string").slice(0, MAX_RECENTS);
  } catch {
    return [];
  }
}

function writeRecents(paths: string[]): void {
  try {
    window.localStorage.setItem(RECENTS_STORAGE_KEY, JSON.stringify(paths));
  } catch {
    // Storage unavailable: the list still works for this session.
  }
}

function App() {
  const [tabs, setTabs] = useState<PdfTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<number | null>(null);
  const [recents, setRecents] = useState<string[]>(readRecents);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [opening, setOpening] = useState(0);
  const [openError, setOpenError] = useState<string | null>(null);
  const [dropActive, setDropActive] = useState(false);
  // Window-level fullscreen (F11) and the tab that is presenting, if any. The
  // native window is fullscreen while either is on; only the F11 one reveals
  // the tab strip/toolbar on hover.
  const [fullscreen, setFullscreen] = useState(false);
  const [presentingTabId, setPresentingTabId] = useState<number | null>(null);
  const [chromeRevealed, setChromeRevealed] = useState(false);
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);

  // Mirrors of the state that async handlers and the key handler read, so two
  // quick actions never work from a stale render.
  const tabsRef = useRef<PdfTab[]>(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef<number | null>(activeTabId);
  activeTabIdRef.current = activeTabId;
  const recentsRef = useRef<string[]>(recents);
  recentsRef.current = recents;
  const nextTabIdRef = useRef(1);
  const dialogOpenRef = useRef(false);
  // key (normalized path) -> tab id, so a file never opens twice even while
  // its first open is still in flight.
  const openTabsByPathRef = useRef<Map<string, number>>(new Map());
  const openingPathsRef = useRef<Set<string>>(new Set());
  const fullscreenRef = useRef(fullscreen);
  fullscreenRef.current = fullscreen;
  const presentingTabIdRef = useRef<number | null>(presentingTabId);
  presentingTabIdRef.current = presentingTabId;
  // Whether the native window is currently supposed to be fullscreen.
  const windowFullscreenRef = useRef(false);
  // True while the floating pill is being pressed/dragged: F11 hover-reveal
  // waits until the drag ends so the top bars never drop over a drag.
  const pillDragRef = useRef(false);
  // Tool of the active tab (updated by DocViewer) and pointer-down state, both
  // read by the hover-reveal timer.
  const activeToolRef = useRef<AnnotationTool>("read");
  const pointerDownRef = useRef(false);
  const chromeRevealedRef = useRef(false);
  chromeRevealedRef.current = chromeRevealed;
  const revealTimerRef = useRef<number | null>(null);

  const cancelChromeReveal = useCallback(() => {
    if (revealTimerRef.current !== null) {
      window.clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }
  }, []);

  const handleToolChange = useCallback((tool: AnnotationTool) => {
    activeToolRef.current = tool;
  }, []);

  // Presentation mode and F11 both need the window borderless; the window goes
  // fullscreen while either is on and returns to its saved geometry after both
  // are off.
  const wantWindowFullscreen = fullscreen || presentingTabId !== null;
  // Theme and settings: applied immediately and persisted, so a restart opens
  // with the same look and the same default view.
  useEffect(() => {
    applyTheme(settings.theme);
    saveSettings(settings);
  }, [settings]);

  const updateSettings = useCallback((patch: Partial<Settings>) => {
    setSettings((current) => ({ ...current, ...patch }));
  }, []);

  const toggleTheme = useCallback(() => {
    setSettings((current) => ({
      ...current,
      theme: current.theme === "dark" ? "light" : "dark",
    }));
  }, []);

  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const openSettingsPanel = useCallback(() => setSettingsOpen(true), []);  useEffect(() => {
    if (windowFullscreenRef.current === wantWindowFullscreen) return;
    windowFullscreenRef.current = wantWindowFullscreen;
    cancelChromeReveal();
    setChromeRevealed(false);
    invoke("set_window_fullscreen", { enabled: wantWindowFullscreen }).catch((err) => {
      console.error(`set_window_fullscreen(${wantWindowFullscreen}) failed:`, err);
    });
  }, [wantWindowFullscreen, cancelChromeReveal]);

  const handlePresent = useCallback((tabId: number) => {
    setPresentingTabId(tabId);
  }, []);

  const handlePresentEnd = useCallback(() => {
    setPresentingTabId(null);
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (presentingTabIdRef.current !== null) return;
    setFullscreen((value) => !value);
  }, []);

  const handlePillDragChange = useCallback(
    (dragging: boolean, pointer?: { x: number; y: number }) => {
      pillDragRef.current = dragging;
      if (!dragging && pointer && fullscreenRef.current && presentingTabIdRef.current === null) {
        if (pointer.y <= 24) setChromeRevealed(true);
        else if (pointer.y >= 96) setChromeRevealed(false);
      }
    },
    [],
  );

  const addRecent = useCallback((path: string) => {
    const key = pathKey(path);
    const next = [path, ...recentsRef.current.filter((entry) => pathKey(entry) !== key)].slice(
      0,
      MAX_RECENTS,
    );
    recentsRef.current = next;
    setRecents(next);
    writeRecents(next);
  }, []);

  /** Open a path in its own tab, or bring its existing tab to the front. */
  const openPath = useCallback(
    async (path: string) => {
      const key = pathKey(path);
      const existingId = openTabsByPathRef.current.get(key);
      if (existingId !== undefined) {
        setActiveTabId(existingId);
        return;
      }
      if (openingPathsRef.current.has(key)) return;

      openingPathsRef.current.add(key);
      setOpening(openingPathsRef.current.size);
      setOpenError(null);
      try {
        const info = await invoke<OpenedPdf>("open_pdf", { path });
        console.log(`open_pdf: ${info.page_count} pages (document ${info.doc_id})`);

        const tabId = nextTabIdRef.current++;
        openTabsByPathRef.current.set(key, tabId);
        setTabs((prev) => [...prev, { tabId, path, docId: info.doc_id, info }]);
        setActiveTabId(tabId);
        addRecent(path);
      } catch (err) {
        setOpenError(`Could not open ${fileName(path)}: ${String(err)}`);
      } finally {
        openingPathsRef.current.delete(key);
        setOpening(openingPathsRef.current.size);
      }
    },
    [addRecent],
  );

  const closeTab = useCallback((tabId: number) => {
    const list = tabsRef.current;
    const index = list.findIndex((tab) => tab.tabId === tabId);
    if (index < 0) return;
    const closed = list[index];

    openTabsByPathRef.current.delete(pathKey(closed.path));
    const next = list.filter((tab) => tab.tabId !== tabId);
    tabsRef.current = next;
    setTabs(next);
    // Prefer the tab that moved into this slot, otherwise the one before it.
    setActiveTabId(next.length === 0 ? null : next[Math.min(index, next.length - 1)].tabId);

    // Free the document in the backend; a failure here only means the tab is
    // gone and its memory is released when the app exits.
    invoke<boolean>("close_pdf", { docId: closed.docId }).catch((err) => {
      console.error(`close_pdf(${closed.docId}) failed:`, err);
    });
  }, []);

  /** Ctrl+Tab: next tab, wrapping around at the end. */
  const cycleTab = useCallback(() => {
    const list = tabsRef.current;
    if (list.length < 2) return;
    const index = list.findIndex((tab) => tab.tabId === activeTabIdRef.current);
    const next = list[(index + 1) % list.length];
    setActiveTabId(next.tabId);
  }, []);

  /** File dialog for a new tab (toolbar button and Ctrl+T). */
  const openPdfDialog = useCallback(async () => {
    if (dialogOpenRef.current) return;
    dialogOpenRef.current = true;
    setDialogOpen(true);
    try {
      const selected = await open({
        multiple: false,
        directory: false,
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (typeof selected === "string" && selected.length > 0) {
        await openPath(selected);
      }
    } catch (err) {
      setOpenError(`Could not open the file dialog: ${String(err)}`);
    } finally {
      dialogOpenRef.current = false;
      setDialogOpen(false);
    }
  }, [openPath]);

  const handleOpenNew = useCallback(() => {
    void openPdfDialog();
  }, [openPdfDialog]);

  // F11 toggles fullscreen, Esc leaves it; presentation mode owns the keyboard
  // while it is on. Ctrl+T opens the file dialog, Ctrl+W closes the current tab,
  // Ctrl+Tab switches to the next tab.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "F11") {
        e.preventDefault();
        // Presentation mode has no F11 behaviour of its own.
        toggleFullscreen();
        return;
      }

      if (e.key === "Escape") {
        // The presenting viewer handles its own Esc (exit presentation).
        if (presentingTabIdRef.current !== null) return;
        // A drawing tool owns the first Esc (it returns to the cursor); the
        // viewer reports that through onToolChange.
        if (fullscreenRef.current && activeToolRef.current !== "read") return;
        if (fullscreenRef.current) {
          e.preventDefault();
          setFullscreen(false);
        }
        return;
      }

      if (presentingTabIdRef.current !== null) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = e.key.toLowerCase();

      if (key === "t") {
        e.preventDefault();
        void openPdfDialog();
        return;
      }
      if (key === "w") {
        const active = activeTabIdRef.current;
        if (active === null) return;
        e.preventDefault();
        closeTab(active);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        cycleTab();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeTab, cycleTab, openPdfDialog, toggleFullscreen]);

  // Drop PDFs from Explorer onto the window: one tab per file.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over") {
          setDropActive(true);
          return;
        }
        if (payload.type === "leave") {
          setDropActive(false);
          return;
        }
        if (payload.type !== "drop") return;

        setDropActive(false);
        const pdfs = payload.paths.filter((path) => /\.pdf$/i.test(path));
        if (pdfs.length === 0) {
          if (payload.paths.length > 0) {
            setOpenError("Only PDF files can be opened");
          }
          return;
        }
        if (pdfs.length < payload.paths.length) {
          setOpenError("Some dropped files were not PDFs and were skipped");
        }
        for (const path of pdfs) void openPath(path);
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((err) => {
        console.error("drag-drop listener failed:", err);
      });

    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [openPath]);

  // In fullscreen the chrome is an overlay: the pointer must rest in the very
  // top strip before the tabs and toolbar slide down, and moving away before
  // the dwell ends cancels the reveal. The page never moves, because both are
  // fixed overlays.
  const handleAppPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (!fullscreenRef.current || presentingTabIdRef.current !== null) return;
      if (pillDragRef.current) return;
      // The floating pill hangs below the 96px hide line; reaching for it must
      // not hide the revealed bars.
      if ((e.target as HTMLElement | null)?.closest?.(".ink-pill")) return;
      const y = e.clientY;
      if (y > CHROME_REVEAL_TOP_PX) {
        cancelChromeReveal();
        if (y >= CHROME_HIDE_TOP_PX) {
          setChromeRevealed((value) => (value ? false : value));
        }
        return;
      }
      // Never reveal while a button is held (drawing or drag-selecting).
      if (pointerDownRef.current) {
        cancelChromeReveal();
        return;
      }
      if (chromeRevealedRef.current || revealTimerRef.current !== null) return;
      const dwell =
        activeToolRef.current === "read"
          ? CHROME_REVEAL_DWELL_MS
          : CHROME_REVEAL_DWELL_DRAW_MS;
      revealTimerRef.current = window.setTimeout(() => {
        revealTimerRef.current = null;
        if (pointerDownRef.current) return;
        if (!fullscreenRef.current || presentingTabIdRef.current !== null) return;
        if (pillDragRef.current) return;
        setChromeRevealed(true);
      }, dwell);
    },
    [cancelChromeReveal],
  );

  const handleAppPointerLeave = useCallback(() => {
    cancelChromeReveal();
    if (!fullscreenRef.current || pillDragRef.current) return;
    setChromeRevealed(false);
  }, [cancelChromeReveal]);

  // Any press anywhere cancels a pending reveal; the release simply re-arms
  // the next pointer move.
  useEffect(() => {
    const down = () => {
      pointerDownRef.current = true;
      cancelChromeReveal();
    };
    const up = () => {
      pointerDownRef.current = false;
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    window.addEventListener("blur", up);
    return () => {
      cancelChromeReveal();
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      window.removeEventListener("blur", up);
    };
  }, [cancelChromeReveal]);

  return (
    <main
      className={`app${fullscreen ? " app--fullscreen" : ""}${
        chromeRevealed && presentingTabId === null ? " app--chrome" : ""
      }`}
      onPointerMove={handleAppPointerMove}
      onPointerLeave={handleAppPointerLeave}
    >
      {tabs.length > 0 && (
        <nav className="tab-bar" role="tablist" aria-label="Open PDFs">
          {tabs.map((tab) => {
            const selected = tab.tabId === activeTabId;
            const name = fileName(tab.path);
            return (
              <div
                key={tab.tabId}
                className={`tab${selected ? " tab--active" : ""}`}
                // The whole tab rectangle selects it; only the close button is
                // excluded, so clicks in the padding around the label work too.
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest(".tab-close")) return;
                  setActiveTabId(tab.tabId);
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className="tab-label"
                  title={tab.path}
                  onClick={() => setActiveTabId(tab.tabId)}
                >
                  <span className="tab-name">{name}</span>
                </button>
                <button
                  type="button"
                  className="tab-close"
                  aria-label={`Close ${name}`}
                  title="Close tab (Ctrl+W)"
                  onClick={() => closeTab(tab.tabId)}
                >
                  ×
                </button>
              </div>
            );
          })}
        </nav>
      )}

      {tabs.length === 0 ? (
        <div className="empty-state">
          <button
            className="open-button"
            onClick={handleOpenNew}
            disabled={opening > 0 || dialogOpen}
          >
            {opening > 0 ? "Opening…" : "Open PDF"}
          </button>

          {recents.length > 0 ? (
            <section className="recent-list" aria-label="Recent files">
              <h2 className="recent-title">Recent files</h2>
              <ul className="recent-items">
                {recents.map((path) => (
                  <li key={path}>
                    <button
                      type="button"
                      className="recent-item"
                      title={path}
                      onClick={() => void openPath(path)}
                    >
                      <span className="recent-name">{fileName(path)}</span>
                      <span className="recent-dir">{folderName(path)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : (
            <p className="recent-empty">No recent files yet</p>
          )}

          {openError && <p className="error">{openError}</p>}
        </div>
      ) : (
        <>
          {tabs.map((tab) => (
            <div
              key={tab.tabId}
              className={`tab-panel${tab.tabId === activeTabId ? " tab-panel--active" : ""}`}
              role="tabpanel"
              aria-label={fileName(tab.path)}
            >
              <DocViewer
                docId={tab.docId}
                tabId={tab.tabId}
                info={tab.info}
                filePath={tab.path}
                settings={settings}
                theme={settings.theme}
                onToggleTheme={toggleTheme}
                onOpenSettings={openSettingsPanel}
                active={tab.tabId === activeTabId}
                fullscreen={fullscreen}
                chromeRevealed={chromeRevealed && tab.tabId === activeTabId}
                onToggleFullscreen={toggleFullscreen}
                onPillDragChange={handlePillDragChange}
                presenting={tab.tabId === presentingTabId}
                onPresent={handlePresent}
                onPresentEnd={handlePresentEnd}
                onOpenNew={handleOpenNew}
                onToolChange={handleToolChange}
              />
            </div>
          ))}
          {openError && <p className="error error--floating">{openError}</p>}
        </>
      )}

      {dropActive && <div className="drop-overlay">Drop PDF files to open them</div>}

      {settingsOpen && (
        <div className="settings-backdrop" onClick={closeSettings}>
          <div
            className="settings-panel"
            role="dialog"
            aria-modal="true"
            aria-label="Settings"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="settings-header">
              <h2 className="settings-title">Settings</h2>
              <button
                type="button"
                className="settings-close"
                title="Close settings"
                onClick={closeSettings}
              >
                ×
              </button>
            </div>

            <div className="settings-row">
              <span className="settings-label">Theme</span>
              <div className="settings-choice" role="group" aria-label="Theme">
                {(["light", "dark"] as ThemeName[]).map((name) => (
                  <button
                    key={name}
                    type="button"
                    className="settings-option"
                    aria-pressed={settings.theme === name}
                    onClick={() => updateSettings({ theme: name })}
                  >
                    {name === "light" ? "Light" : "Dark"}
                  </button>
                ))}
              </div>
            </div>

            <div className="settings-row">
              <span className="settings-label">When a PDF opens</span>
              <div className="settings-choice" role="group" aria-label="Default view">
                {(
                  [
                    ["fit-page", "Fit page"],
                    ["fit-width", "Fit width"],
                    ["zoom", "Zoom"],
                  ] as [OpenMode, string][]
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    className="settings-option"
                    aria-pressed={settings.openMode === mode}
                    onClick={() => updateSettings({ openMode: mode })}
                  >
                    {label}
                  </button>
                ))}
                {settings.openMode === "zoom" && (
                  <label className="settings-zoom">
                    <input
                      className="settings-zoom-input"
                      type="text"
                      inputMode="numeric"
                      value={settings.openZoom}
                      aria-label="Default zoom percentage"
                      onChange={(e) => {
                        const digits = e.target.value.replace(/[^\d]/g, "");
                        const value = digits === "" ? 100 : Number(digits);
                        updateSettings({
                          openZoom: Math.min(600, Math.max(25, value)),
                        });
                      }}
                    />
                    <span className="settings-zoom-suffix">%</span>
                  </label>
                )}
              </div>
            </div>

            <label className="settings-row settings-row--check">
              <input
                type="checkbox"
                checked={settings.rememberPage}
                onChange={(e) => updateSettings({ rememberPage: e.target.checked })}
              />
              <span className="settings-label">Remember the last page of each file</span>
            </label>

            <p className="settings-hint">
              Settings are saved on this computer and used the next time the app starts.
            </p>
          </div>
        </div>
      )}
    </main>
  );
}

export default App;
