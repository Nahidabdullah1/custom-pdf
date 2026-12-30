import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { DocViewer } from "./DocViewer";
import type { PdfInfo } from "./PageView";
import "./App.css";

// Recent files live in localStorage, which WebView2 keeps in the app's own
// profile directory, so the list is still there after a restart.
const RECENTS_STORAGE_KEY = "cpdf.recentFiles";
const MAX_RECENTS = 12;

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

  // Ctrl+T opens the file dialog, Ctrl+W closes the current tab, Ctrl+Tab
  // switches to the next tab.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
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
  }, [closeTab, cycleTab, openPdfDialog]);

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

  return (
    <main className="app">
      {tabs.length > 0 && (
        <nav className="tab-bar" role="tablist" aria-label="Open PDFs">
          {tabs.map((tab) => {
            const selected = tab.tabId === activeTabId;
            const name = fileName(tab.path);
            return (
              <div key={tab.tabId} className={`tab${selected ? " tab--active" : ""}`}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className="tab-label"
                  title={tab.path}
                  onClick={() => setActiveTabId(tab.tabId)}
                >
                  {name}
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
                info={tab.info}
                active={tab.tabId === activeTabId}
                onOpenNew={handleOpenNew}
              />
            </div>
          ))}
          {openError && <p className="error error--floating">{openError}</p>}
        </>
      )}

      {dropActive && <div className="drop-overlay">Drop PDF files to open them</div>}
    </main>
  );
}

export default App;
