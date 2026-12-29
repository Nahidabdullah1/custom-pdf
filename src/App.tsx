import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { PageView } from "./PageView";
import type { PdfInfo, RenderedPage } from "./PageView";
import type { Stroke, Tool } from "./ink";
import "./App.css";

const MAX_CACHED_PAGES = 20;

type CachedEntry = {
  data: RenderedPage;
  lastUsed: number;
};

type HistoryEntry = {
  pageIndex: number;
  stroke: Stroke;
};

type PdfDocState = {
  key: number;
  info: PdfInfo;
};

function App() {
  const [doc, setDoc] = useState<PdfDocState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tool, setTool] = useState<Tool>("pen");
  const [inkEnabled, setInkEnabled] = useState(true);
  const [visiblePages, setVisiblePages] = useState<number[]>([]);
  const [currentPage, setCurrentPage] = useState(1);
  const [inkVersion, setInkVersion] = useState(0);
  const [, setCacheVersion] = useState(0);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stackRef = useRef<HTMLDivElement | null>(null);
  const pageElsRef = useRef<HTMLElement[]>([]);
  const observerRef = useRef<IntersectionObserver | null>(null);
  const intersectingRef = useRef<Set<number>>(new Set());
  const scrollRafRef = useRef<number | null>(null);

  // Rendered page images (LRU, max MAX_CACHED_PAGES). Mutated via ref so adding
  // a page image only re-renders the one PageView whose data changed.
  const cacheRef = useRef<Map<number, CachedEntry>>(new Map());
  const touchSeqRef = useRef(0);
  const wantedRef = useRef<number[]>([]);
  const failedPagesRef = useRef<Set<number>>(new Set());
  const inFlightRef = useRef(false);
  const openingRef = useRef(false);
  const docIdRef = useRef(0);
  const pumpRef = useRef<() => void>(() => {});

  // Ink strokes live on the page as normalized vectors, indexed by 0-based page.
  const strokesByPageRef = useRef<Map<number, Stroke[]>>(new Map());
  const historyRef = useRef<HistoryEntry[]>([]);
  const drawingRef = useRef(false);
  const inkEnabledRef = useRef(true);

  const computeCurrentPage = useCallback(() => {
    const root = scrollRef.current;
    const els = pageElsRef.current;
    if (!root || els.length === 0) return 1;
    const center = root.scrollTop + root.clientHeight / 2;
    let lo = 0;
    let hi = els.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const el = els[mid];
      if (el.offsetTop + el.offsetHeight < center) lo = mid + 1;
      else hi = mid;
    }
    const index = Number(els[lo].dataset.pageIndex ?? lo);
    return index + 1;
  }, []);

  const handleScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const next = computeCurrentPage();
      setCurrentPage((prev) => (prev === next ? prev : next));
    });
  }, [computeCurrentPage]);

  useEffect(
    () => () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    },
    [],
  );

  // One render_page request at a time. Before each request, pick the first
  // page from the current wanted set (visible pages + the next one), so pages
  // skipped during fast scrolling are never rendered.
  const pump = useCallback(() => {
    if (inFlightRef.current || openingRef.current) return;
    const generation = docIdRef.current;
    if (generation === 0) return;

    const cache = cacheRef.current;
    const failed = failedPagesRef.current;
    const index = wantedRef.current.find((i) => !cache.has(i) && !failed.has(i));
    if (index === undefined) return;

    inFlightRef.current = true;
    invoke<RenderedPage>("render_page", { index })
      .then((rendered) => {
        if (docIdRef.current !== generation) return;

        cache.set(index, { data: rendered, lastUsed: ++touchSeqRef.current });

        // Keep at most 20 rendered pages; drop the least-recently-used page
        // that is not currently wanted.
        while (cache.size > MAX_CACHED_PAGES) {
          const wanted = new Set(wantedRef.current);
          let victimIndex = -1;
          let victimUsed = Infinity;
          for (const [i, entry] of cache) {
            if (!wanted.has(i) && entry.lastUsed < victimUsed) {
              victimUsed = entry.lastUsed;
              victimIndex = i;
            }
          }
          if (victimIndex < 0) break;
          cache.delete(victimIndex);
          console.log(`page cache: evicted page ${victimIndex + 1}`);
        }

        setCacheVersion((v) => v + 1);
      })
      .catch((err) => {
        if (docIdRef.current !== generation) return;
        failed.add(index);
        console.error(`render_page[${index}] failed:`, err);
        setError(`Page ${index + 1}: ${String(err)}`);
      })
      .finally(() => {
        inFlightRef.current = false;
        pumpRef.current();
      });
  }, []);

  useEffect(() => {
    pumpRef.current = pump;
  }, [pump]);

  // Current visible pages -> wanted set = visible + the one after the last visible.
  useEffect(() => {
    if (!doc) {
      wantedRef.current = [];
      return;
    }

    const wanted = [...visiblePages];
    if (visiblePages.length > 0) {
      const lastVisible = visiblePages[visiblePages.length - 1];
      const next = Math.min(doc.info.page_count - 1, lastVisible + 1);
      if (!wanted.includes(next)) wanted.push(next);
    }
    wantedRef.current = wanted;

    for (const index of visiblePages) {
      const entry = cacheRef.current.get(index);
      if (entry) entry.lastUsed = ++touchSeqRef.current;
    }

    pumpRef.current();
  }, [doc, visiblePages]);

  // Observe which page frames are on screen (root = the scroll container).
  useEffect(() => {
    if (!doc) return;
    const root = scrollRef.current;
    const stack = stackRef.current;
    if (!root || !stack) return;

    const els = Array.from(stack.querySelectorAll<HTMLElement>("[data-page-index]"));
    pageElsRef.current = els;

    const initialPage = computeCurrentPage();
    setCurrentPage((prev) => (prev === initialPage ? prev : initialPage));

    intersectingRef.current = new Set();
    const observer = new IntersectionObserver(
      (entries) => {
        if (observerRef.current !== observer) return;
        const set = intersectingRef.current;
        let changed = false;
        for (const entry of entries) {
          const target = entry.target as HTMLElement;
          const index = Number(target.dataset.pageIndex);
          if (Number.isNaN(index)) continue;
          if (entry.isIntersecting) {
            if (!set.has(index)) {
              set.add(index);
              changed = true;
            }
          } else if (set.has(index)) {
            set.delete(index);
            changed = true;
          }
        }
        if (!changed) return;
        setVisiblePages(Array.from(set).sort((a, b) => a - b));
      },
      { root, threshold: 0.01 },
    );
    observerRef.current = observer;
    for (const el of els) observer.observe(el);

    return () => {
      observer.disconnect();
      if (observerRef.current === observer) observerRef.current = null;
    };
  }, [doc, computeCurrentPage]);

  // New document: start at the top of the scroll container.
  useLayoutEffect(() => {
    if (!doc) return;
    pageElsRef.current = [];
    const root = scrollRef.current;
    if (root) {
      root.scrollTop = 0;
      root.focus({ preventScroll: true });
    }
    setCurrentPage(1);
  }, [doc]);

  // Esc toggles drawing on/off; PageUp/PageDown/arrows scroll the viewer.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        const next = !inkEnabledRef.current;
        inkEnabledRef.current = next;
        setInkEnabled(next);
        return;
      }

      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
      ) {
        return;
      }

      const root = scrollRef.current;
      if (!root) return;

      let delta = 0;
      switch (e.key) {
        case "PageDown":
          delta = root.clientHeight * 0.9;
          break;
        case "PageUp":
          delta = -root.clientHeight * 0.9;
          break;
        case "ArrowDown":
          delta = 72;
          break;
        case "ArrowUp":
          delta = -72;
          break;
        default:
          return;
      }
      e.preventDefault();
      root.scrollBy({ top: delta, behavior: "auto" });
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleStrokeCommitted = useCallback((pageIndex: number, stroke: Stroke) => {
    const list = strokesByPageRef.current.get(pageIndex);
    if (list) list.push(stroke);
    else strokesByPageRef.current.set(pageIndex, [stroke]);
    historyRef.current.push({ pageIndex, stroke });
  }, []);

  function selectTool(next: Tool) {
    if (drawingRef.current) return;
    setTool(next);
  }

  function handleClear() {
    if (drawingRef.current) return;
    strokesByPageRef.current.clear();
    historyRef.current = [];
    setInkVersion((v) => v + 1);
  }

  function handleUndo() {
    if (drawingRef.current) return;
    const last = historyRef.current.pop();
    if (!last) return;
    const list = strokesByPageRef.current.get(last.pageIndex);
    if (list) {
      const at = list.lastIndexOf(last.stroke);
      if (at >= 0) list.splice(at, 1);
      if (list.length === 0) strokesByPageRef.current.delete(last.pageIndex);
    }
    setInkVersion((v) => v + 1);
  }

  async function handleOpenPdf() {
    try {
      setError(null);
      const selected = await open({
        multiple: false,
        directory: false,
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });

      if (!selected || Array.isArray(selected)) {
        return;
      }

      setBusy(true);
      openingRef.current = true;
      try {
        const info = await invoke<PdfInfo>("open_pdf", { path: selected });
        console.log(`open_pdf: ${info.page_count} pages`);

        const nextId = docIdRef.current + 1;
        docIdRef.current = nextId;
        wantedRef.current = [];
        failedPagesRef.current.clear();
        cacheRef.current.clear();
        strokesByPageRef.current.clear();
        historyRef.current = [];
        drawingRef.current = false;

        setVisiblePages([]);
        setCurrentPage(1);
        setCacheVersion((v) => v + 1);
        setInkVersion((v) => v + 1);
        setDoc({ key: nextId, info });
      } finally {
        openingRef.current = false;
        setBusy(false);
        pumpRef.current();
      }
    } catch (err) {
      setError(String(err));
    }
  }

  const pageCount = doc?.info.page_count ?? 0;

  return (
    <main className="app">
      {!doc ? (
        <div className="empty-state">
          <button className="open-button" onClick={handleOpenPdf} disabled={busy}>
            {busy ? "Opening…" : "Open PDF"}
          </button>
          {error && <p className="error">{error}</p>}
        </div>
      ) : (
        <>
          <button
            className="open-button open-button--floating"
            onClick={handleOpenPdf}
            disabled={busy}
          >
            {busy ? "Opening…" : "Open PDF"}
          </button>
          {error && <p className="error error--floating">{error}</p>}

          <div className="ink-actions">
            <button
              className="ink-button ink-tool"
              aria-pressed={tool === "pen"}
              onClick={() => selectTool("pen")}
              title="Pen"
            >
              Pen
            </button>
            <button
              className="ink-button ink-tool"
              aria-pressed={tool === "highlighter"}
              onClick={() => selectTool("highlighter")}
              title="Highlighter"
            >
              Highlighter
            </button>
            <span className="ink-separator" aria-hidden="true" />
            <button className="ink-button" onClick={handleClear} title="Clear all strokes">
              Clear
            </button>
            <button className="ink-button" onClick={handleUndo} title="Undo last stroke">
              Undo
            </button>
          </div>

          <span className="ink-status">
            {inkEnabled ? "Drawing: on · Esc" : "Drawing: off · Esc"}
          </span>
          <span className="page-indicator" title="Current page / total pages">
            {currentPage} / {pageCount}
          </span>

          <div className="viewer" ref={scrollRef} tabIndex={-1} onScroll={handleScroll}>
            <div className="pages-stack" ref={stackRef}>
              {doc.info.pages.map((info, index) => (
                <PageView
                  key={`${doc.key}-${index}`}
                  pageIndex={index}
                  info={info}
                  rendered={cacheRef.current.get(index)?.data ?? null}
                  mountCanvas={visiblePages.includes(index)}
                  tool={tool}
                  inkEnabled={inkEnabled}
                  inkVersion={inkVersion}
                  strokesByPageRef={strokesByPageRef}
                  drawingRef={drawingRef}
                  onStrokeCommitted={handleStrokeCommitted}
                />
              ))}
            </div>
          </div>
        </>
      )}
    </main>
  );
}

export default App;
