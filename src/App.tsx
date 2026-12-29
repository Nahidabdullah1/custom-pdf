import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import "./App.css";

type RenderedPage = {
  data_url: string;
  width: number;
  height: number;
  render_ms: number;
  total_ms: number;
};

function App() {
  const [page, setPage] = useState<RenderedPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
      const rendered = await invoke<RenderedPage>("render_first_page", {
        path: selected,
      });
      setPage(rendered);
      console.log(
        `render_first_page: ${rendered.render_ms.toFixed(1)} ms (total ${rendered.total_ms.toFixed(1)} ms), ${rendered.width}x${rendered.height}`,
      );
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="app">
      {!page ? (
        <div className="empty-state">
          <button
            className="open-button"
            onClick={handleOpenPdf}
            disabled={busy}
          >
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
          <div className="page-stage">
            <img
              className="page-image"
              src={page.data_url}
              alt="PDF first page"
              width={page.width}
              height={page.height}
            />
          </div>
        </>
      )}
    </main>
  );
}

export default App;
