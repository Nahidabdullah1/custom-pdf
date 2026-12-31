use std::collections::HashMap;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use image::codecs::jpeg::JpegEncoder;
use image::codecs::webp::WebPEncoder;
use image::{DynamicImage, ExtendedColorType, ImageEncoder};
use pdfium_render::prelude::{
    PdfBookmark, PdfDocument, PdfRenderConfig, PdfSearchOptions, Pdfium,
};
use serde::Serialize;
use tauri::path::BaseDirectory;
use tauri::Manager;
use tauri::State;

#[derive(Serialize)]
struct PageInfo {
    width: f32,
    height: f32,
}

#[derive(Serialize)]
struct PdfInfo {
    /// Backend handle for this document. Every open tab keeps its own document
    /// open, so every render/search/outline call is addressed by this id.
    doc_id: u64,
    page_count: usize,
    pages: Vec<PageInfo>,
}

#[derive(Debug, Serialize)]
struct OutlineItem {
    title: String,
    /// Zero-based target page, if the bookmark points inside this document.
    page: Option<usize>,
    children: Vec<OutlineItem>,
}

#[derive(Debug, Serialize)]
struct SearchMatch {
    /// Normalized [x, y, width, height] highlight boxes, one per text segment.
    rects: Vec<[f32; 4]>,
}

#[derive(Serialize)]
struct PageSearchResult {
    page: usize,
    has_text: bool,
    matches: Vec<SearchMatch>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RenderFormat {
    Png,
    Jpeg,
    WebP,
}

impl RenderFormat {
    fn from_name(name: &str) -> Result<Self, String> {
        match name.to_ascii_lowercase().as_str() {
            "png" => Ok(Self::Png),
            "jpeg" | "jpg" => Ok(Self::Jpeg),
            "webp" => Ok(Self::WebP),
            other => Err(format!("Unsupported image format: {other}")),
        }
    }

    fn code(self) -> u8 {
        match self {
            Self::Png => 0,
            Self::Jpeg => 1,
            Self::WebP => 2,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpeg",
            Self::WebP => "webp",
        }
    }
}

struct RenderedImage {
    bytes: Vec<u8>,
    format: RenderFormat,
    width: u32,
    height: u32,
    render_ms: f64,
    encode_ms: f64,
    total_ms: f64,
}

// Pdfium's bindings are process-global: binding a second time fails with
// PdfiumLibraryBindingsAlreadyInitialized, so bind once and reuse afterwards.
static PDFIUM: OnceLock<Result<Pdfium, String>> = OnceLock::new();

fn pdfium_instance(dll_path: &Path) -> Result<&'static Pdfium, String> {
    let instance = PDFIUM.get_or_init(|| {
        let bindings = Pdfium::bind_to_library(dll_path)
            .map_err(|e| format!("pdfium.dll load failed ({}): {e}", dll_path.display()))?;
        Ok(Pdfium::new(bindings))
    });
    instance.as_ref().map_err(|e| e.clone())
}

struct OpenPdf {
    // Borrows from the process-wide Pdfium in PDFIUM, hence 'static.
    document: PdfDocument<'static>,
    page_count: usize,
}

// Every open tab owns one document, addressed by a numeric handle. Documents
// stay loaded until their tab is closed, so switching tabs never reopens a
// file and page renders keep working for every tab.
#[derive(Default)]
struct PdfState {
    docs: Mutex<HashMap<u64, OpenPdf>>,
    next_id: AtomicU64,
}

impl PdfState {
    /// Open a document and register it. Opening happens under the same lock as
    /// rendering, because PDFium is not safe to call from two threads at once:
    /// dropping several files at a time therefore opens them one by one.
    fn open_and_insert(
        &self,
        dll_path: &Path,
        pdf_path: &Path,
    ) -> Result<(u64, PdfInfo), String> {
        let mut docs = self
            .docs
            .lock()
            .map_err(|_| "PDF state lock poisoned".to_string())?;
        let (open, mut info) = open_pdf_document(dll_path, pdf_path)?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        info.doc_id = id;
        docs.insert(id, open);
        Ok((id, info))
    }

    fn close_doc(&self, doc_id: u64) -> Result<bool, String> {
        let mut docs = self
            .docs
            .lock()
            .map_err(|_| "PDF state lock poisoned".to_string())?;
        Ok(docs.remove(&doc_id).is_some())
    }

    /// Run `read` against one open document while no other command touches the
    /// PDFium documents (PDFium calls are serialized by this lock).
    fn with_doc<T>(
        &self,
        doc_id: u64,
        read: impl FnOnce(&OpenPdf) -> Result<T, String>,
    ) -> Result<T, String> {
        let docs = self
            .docs
            .lock()
            .map_err(|_| "PDF state lock poisoned".to_string())?;
        let open = docs
            .get(&doc_id)
            .ok_or_else(|| format!("Document {doc_id} is not open"))?;
        read(open)
    }
}

fn open_pdf_document(
    dll_path: &Path,
    pdf_path: &Path,
) -> Result<(OpenPdf, PdfInfo), String> {
    let total_start = Instant::now();

    let pdfium = pdfium_instance(dll_path)?;

    let document: PdfDocument<'static> = pdfium
        .load_pdf_from_file(pdf_path, None)
        .map_err(|e| format!("Could not open PDF: {e}"))?;

    let page_count = document.pages().len().max(0) as usize;
    if page_count == 0 {
        return Err("PDF has no pages".to_string());
    }

    let mut pages = Vec::with_capacity(page_count);
    for index in 0..page_count {
        let page = document
            .pages()
            .get(index as i32)
            .map_err(|e| format!("Could not read page {}: {e}", index + 1))?;
        pages.push(PageInfo {
            width: page.width().value,
            height: page.height().value,
        });
    }

    let total_ms = total_start.elapsed().as_secs_f64() * 1000.0;
    println!(
        "open_pdf: pages={}, total={:.1} ms, pdf={}",
        page_count,
        total_ms,
        pdf_path.display()
    );

    Ok((
        OpenPdf {
            document,
            page_count,
        },
        PdfInfo {
            doc_id: 0,
            page_count,
            pages,
        },
    ))
}

fn render_page_image(
    open: &OpenPdf,
    index: usize,
    scale: f64,
) -> Result<(DynamicImage, f64), String> {
    if index >= open.page_count {
        return Err(format!(
            "Page index {index} is out of range (0..{})",
            open.page_count
        ));
    }
    if !scale.is_finite() || !(0.05..=12.0).contains(&scale) {
        return Err(format!(
            "Render scale {scale} is out of range (0.05..=12.0)"
        ));
    }

    let page = open
        .document
        .pages()
        .get(index as i32)
        .map_err(|e| format!("Could not get page {}: {e}", index + 1))?;

    // Scale = CSS zoom × devicePixelRatio. Rendering at the final device
    // resolution (rather than enlarging a fixed bitmap) keeps text crisp at
    // 400% zoom.
    let render_config = PdfRenderConfig::new().scale_page_by_factor(scale as f32);

    let render_start = Instant::now();
    let bitmap = page
        .render_with_config(&render_config)
        .map_err(|e| format!("Page render failed: {e}"))?;
    let render_ms = render_start.elapsed().as_secs_f64() * 1000.0;

    let image = bitmap
        .as_image()
        .map_err(|e| format!("Bitmap conversion failed: {e}"))?;
    // PDF pages are opaque. Converting once to RGB avoids JPEG's alpha
    // limitation and makes every encoder work on the smaller 3-channel buffer.
    let image = DynamicImage::ImageRgb8(image.to_rgb8());
    Ok((image, render_ms))
}

fn encode_image(image: &DynamicImage, format: RenderFormat) -> Result<Vec<u8>, String> {
    let mut bytes: Vec<u8> = Vec::new();
    match format {
        RenderFormat::Png => {
            image
                .write_to(&mut Cursor::new(&mut bytes), image::ImageFormat::Png)
                .map_err(|e| format!("PNG encode failed: {e}"))?;
        }
        RenderFormat::Jpeg => {
            // JPEG has no alpha channel, so encode RGB. PDFium already
            // composites onto an opaque white background, so dropping the
            // (fully opaque) alpha is lossless for the visible page.
            let rgb = image.to_rgb8();
            JpegEncoder::new_with_quality(&mut bytes, 88)
                .write_image(
                    rgb.as_raw(),
                    rgb.width(),
                    rgb.height(),
                    ExtendedColorType::Rgb8,
                )
                .map_err(|e| format!("JPEG encode failed: {e}"))?;
        }
        RenderFormat::WebP => {
            // Convert to RGBA8 instead of requiring the image to already be
            // RGBA8: pdfium hands back grayscale (Luma8) pages for some PDFs,
            // and WebP needs explicit RGBA bytes. to_rgba8() never fails.
            let rgba = image.to_rgba8();
            WebPEncoder::new_lossless(&mut bytes)
                .encode(
                    rgba.as_raw(),
                    rgba.width(),
                    rgba.height(),
                    ExtendedColorType::Rgba8,
                )
                .map_err(|e| format!("WebP encode failed: {e}"))?;
        }
    }
    Ok(bytes)
}

fn render_open_page(
    open: &OpenPdf,
    index: usize,
    scale: f64,
    format: RenderFormat,
) -> Result<RenderedImage, String> {
    let total_start = Instant::now();
    let (image, render_ms) = render_page_image(open, index, scale)?;
    let width = image.width();
    let height = image.height();

    let encode_start = Instant::now();
    let bytes = encode_image(&image, format)?;
    let encode_ms = encode_start.elapsed().as_secs_f64() * 1000.0;
    let total_ms = total_start.elapsed().as_secs_f64() * 1000.0;

    Ok(RenderedImage {
        bytes,
        format,
        width,
        height,
        render_ms,
        encode_ms,
        total_ms,
    })
}

fn bookmark_page_index(bookmark: &PdfBookmark<'_>, page_count: usize) -> Option<usize> {
    let valid_page = |index: i32| {
        if index >= 0 && (index as usize) < page_count {
            Some(index as usize)
        } else {
            None
        }
    };

    if let Some(destination) = bookmark.destination() {
        if let Ok(index) = destination.page_index() {
            if let Some(page) = valid_page(index) {
                return Some(page);
            }
        }
    }

    if let Some(action) = bookmark.action() {
        if let Some(local) = action.as_local_destination_action() {
            if let Ok(destination) = local.destination() {
                if let Ok(index) = destination.page_index() {
                    return valid_page(index);
                }
            }
        }
    }

    None
}

fn collect_outline(
    mut bookmark: Option<PdfBookmark<'_>>,
    page_count: usize,
    depth: usize,
) -> Vec<OutlineItem> {
    let mut items = Vec::new();
    if depth > 32 {
        return items;
    }

    while let Some(item) = bookmark {
        let children = collect_outline(item.first_child(), page_count, depth + 1);
        items.push(OutlineItem {
            title: item.title().unwrap_or_default(),
            page: bookmark_page_index(&item, page_count),
            children,
        });
        bookmark = item.next_sibling();
    }
    items
}

fn read_outline(open: &OpenPdf) -> Vec<OutlineItem> {
    collect_outline(open.document.bookmarks().root(), open.page_count, 0)
}

fn search_open_page(
    open: &OpenPdf,
    index: usize,
    query: &str,
) -> Result<PageSearchResult, String> {
    if index >= open.page_count {
        return Err(format!(
            "Page index {index} is out of range (0..{})",
            open.page_count
        ));
    }

    let page = open
        .document
        .pages()
        .get(index as i32)
        .map_err(|e| format!("Could not get page {}: {e}", index + 1))?;
    let text = page
        .text()
        .map_err(|e| format!("Could not read text on page {}: {e}", index + 1))?;
    let has_text = text.len() > 0;

    let mut matches = Vec::new();
    let query = query.trim();
    if has_text && !query.is_empty() {
        let options = PdfSearchOptions::new();
        let search = text
            .search(query, &options)
            .map_err(|e| format!("Could not search page {}: {e}", index + 1))?;
        let page_width = page.width().value.max(1.0);
        let page_height = page.height().value.max(1.0);

        while let Some(segments) = search.find_next() {
            let mut rects = Vec::new();
            for segment in segments.iter() {
                let bounds = segment.bounds();
                let left = (bounds.left().value / page_width).clamp(0.0, 1.0);
                let right = (bounds.right().value / page_width).clamp(0.0, 1.0);
                // PDF user space has its origin at the bottom-left; CSS uses the
                // top-left, so flip the vertical axis while normalizing.
                let top = (1.0 - bounds.top().value / page_height).clamp(0.0, 1.0);
                let bottom = (1.0 - bounds.bottom().value / page_height).clamp(0.0, 1.0);
                let width = right - left;
                let height = bottom - top;
                if width > 0.0005 && height > 0.0005 {
                    rects.push([left, top, width, height]);
                }
            }
            if !rects.is_empty() {
                matches.push(SearchMatch { rects });
            }
        }
    }

    Ok(PageSearchResult {
        page: index,
        has_text,
        matches,
    })
}

fn resolve_pdfium_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Ok(resource) = app
        .path()
        .resolve("resources/pdfium.dll", BaseDirectory::Resource)
    {
        if resource.exists() {
            return Ok(resource);
        }
    }

    // Development fallback: src-tauri/resources/pdfium.dll
    let dev_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("resources")
        .join("pdfium.dll");
    if dev_path.exists() {
        return Ok(dev_path);
    }

    Err("pdfium.dll not found (resources/pdfium.dll)".to_string())
}

#[tauri::command(async)]
fn open_pdf(
    app: tauri::AppHandle,
    state: State<'_, PdfState>,
    path: String,
) -> Result<PdfInfo, String> {
    let dll_path = resolve_pdfium_path(&app)?;
    let (_, info) = state.open_and_insert(&dll_path, Path::new(&path))?;
    Ok(info)
}

#[tauri::command(async)]
fn close_pdf(state: State<'_, PdfState>, doc_id: u64) -> Result<bool, String> {
    let closed = state.close_doc(doc_id)?;
    println!("close_pdf: doc={doc_id}, closed={closed}");
    Ok(closed)
}

#[tauri::command(async)]
fn get_outline(state: State<'_, PdfState>, doc_id: u64) -> Result<Vec<OutlineItem>, String> {
    state.with_doc(doc_id, |open| Ok(read_outline(open)))
}

#[tauri::command(async)]
fn search_page(
    state: State<'_, PdfState>,
    doc_id: u64,
    index: usize,
    query: String,
) -> Result<PageSearchResult, String> {
    state.with_doc(doc_id, |open| search_open_page(open, index, &query))
}

#[tauri::command(async)]
fn render_page(
    state: State<'_, PdfState>,
    doc_id: u64,
    index: usize,
    scale: f64,
    format: Option<String>,
) -> Result<tauri::ipc::Response, String> {
    let format = RenderFormat::from_name(format.as_deref().unwrap_or("webp"))?;

    let rendered = state.with_doc(doc_id, |open| {
        render_open_page(open, index, scale, format)
    })?;

    println!(
        "render_page[{}]: doc={}, format={}, scale={:.3}, render={:.1} ms, encode={:.1} ms, total={:.1} ms, {}x{}, bytes={}",
        index,
        doc_id,
        format.name(),
        scale,
        rendered.render_ms,
        rendered.encode_ms,
        rendered.total_ms,
        rendered.width,
        rendered.height,
        rendered.bytes.len()
    );

    // Raw binary IPC instead of a base64 data URL. Byte 0 is the format code
    // so the frontend can pick the correct Blob MIME type; the rest is image.
    let mut body = Vec::with_capacity(1 + rendered.bytes.len());
    body.push(rendered.format.code());
    body.extend_from_slice(&rendered.bytes);
    Ok(tauri::ipc::Response::new(body))
}

// Wry switches WebView2 pinch zoom off together with the zoom hotkeys, and the
// off state also swallows the gesture before the page sees it. Turn the gesture
// back on so the viewer receives it and zooms the page itself; the browser's own
// page zoom stays as it was.
#[cfg(windows)]
fn enable_webview2_pinch(window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings5;
    use windows_core::Interface;

    let _ = window.with_webview(|webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else {
            return;
        };
        let Ok(settings) = core.Settings() else {
            return;
        };
        let Ok(settings5) = settings.cast::<ICoreWebView2Settings5>() else {
            return;
        };
        let _ = settings5.SetIsPinchZoomEnabled(true);
    });
}

// The window size and position to go back to when fullscreen ends.
#[derive(Default)]
struct WindowState {
    restore: Mutex<Option<(tauri::PhysicalPosition<i32>, tauri::PhysicalSize<u32>)>>,
}

/// Enter or leave true fullscreen. The window's own size and position are saved
/// on the way in and put back on the way out, so F11 (or leaving presentation
/// mode) returns the window exactly where it was.
#[tauri::command(async)]
fn set_window_fullscreen(
    window: tauri::WebviewWindow,
    state: State<'_, WindowState>,
    enabled: bool,
) -> Result<(), String> {
    let is_fullscreen = window
        .is_fullscreen()
        .map_err(|e| format!("Could not read fullscreen state: {e}"))?;

    if enabled {
        if is_fullscreen {
            return Ok(());
        }
        let position = window
            .outer_position()
            .map_err(|e| format!("Could not read window position: {e}"))?;
        // set_size sets the client area, so the saved size must be the inner
        // size; saving the outer size would grow the window by its borders on
        // every fullscreen round trip.
        let size = window
            .inner_size()
            .map_err(|e| format!("Could not read window size: {e}"))?;
        {
            let mut restore = state
                .restore
                .lock()
                .map_err(|_| "Window state lock poisoned".to_string())?;
            *restore = Some((position, size));
        }
        window
            .set_fullscreen(true)
            .map_err(|e| format!("Could not enter fullscreen: {e}"))?;
        println!(
            "fullscreen on: saved position=({}, {}), size={}x{}",
            position.x, position.y, size.width, size.height
        );
        return Ok(());
    }

    if is_fullscreen {
        window
            .set_fullscreen(false)
            .map_err(|e| format!("Could not leave fullscreen: {e}"))?;
    }
    let saved = {
        let mut restore = state
            .restore
            .lock()
            .map_err(|_| "Window state lock poisoned".to_string())?;
        restore.take()
    };
    if let Some((position, size)) = saved {
        window
            .set_position(position)
            .map_err(|e| format!("Could not restore window position: {e}"))?;
        window
            .set_size(size)
            .map_err(|e| format!("Could not restore window size: {e}"))?;
        println!(
            "fullscreen off: restored position=({}, {}), size={}x{}",
            position.x, position.y, size.width, size.height
        );
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(PdfState::default())
        .manage(WindowState::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            #[cfg(windows)]
            {
                use tauri::Manager;
                if let Some(window) = app.get_webview_window("main") {
                    enable_webview2_pinch(&window);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_pdf,
            close_pdf,
            render_page,
            get_outline,
            search_page,
            set_window_fullscreen
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn build_test_pdf(page_count: usize) -> Vec<u8> {
        build_test_pdf_inner(page_count, false)
    }

    fn build_test_pdf_with_outline(page_count: usize) -> Vec<u8> {
        build_test_pdf_inner(page_count, true)
    }

    fn build_test_pdf_inner(page_count: usize, with_outline: bool) -> Vec<u8> {
        let pages_obj_id = 2;
        let font_obj_id = 3 + page_count * 2;
        let outlines_root_id = font_obj_id + 1;

        let mut objects: Vec<String> = Vec::new();
        if with_outline {
            objects.push(format!(
                "<< /Type /Catalog /Pages 2 0 R /Outlines {outlines_root_id} 0 R >>"
            ));
        } else {
            objects.push("<< /Type /Catalog /Pages 2 0 R >>".to_string());
        }

        let kids: String = (0..page_count)
            .map(|index| format!("{} 0 R", 3 + index * 2))
            .collect::<Vec<_>>()
            .join(" ");
        objects.push(format!(
            "<< /Type /Pages /Kids [{kids}] /Count {page_count} >>"
        ));

        for index in 0..page_count {
            let page_obj_id = 3 + index * 2;
            let content_obj_id = page_obj_id + 1;
            let (width, height) = if index == 1 { (612, 792) } else { (595, 842) };
            let content = format!(
                "q 0.93 0.95 0.99 rg 40 40 515 760 re f Q\nBT /F1 28 Tf 0.1 0.1 0.1 rg 72 760 Td (Custom PDF - page {}) Tj ET",
                index + 1
            );
            objects.push(format!(
                "<< /Type /Page /Parent {pages_obj_id} 0 R /MediaBox [0 0 {width} {height}] /Resources << /Font << /F1 {font_obj_id} 0 R >> >> /Contents {content_obj_id} 0 R >>"
            ));
            objects.push(format!(
                "<< /Length {} >>\nstream\n{}\nendstream",
                content.len(),
                content
            ));
        }
        objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string());

        if with_outline {
            let item1 = outlines_root_id + 1;
            let item2 = outlines_root_id + 2;
            let item3 = outlines_root_id + 3;
            objects.push(format!(
                "<< /Type /Outlines /First {item1} 0 R /Last {item3} 0 R /Count 3 >>"
            ));
            objects.push(format!(
                "<< /Title (Chapter 1) /Parent {outlines_root_id} 0 R /Dest [3 0 R /Fit] /First {item2} 0 R /Last {item2} 0 R /Count 1 /Next {item3} 0 R >>"
            ));
            objects.push(format!(
                "<< /Title (Section 1.1) /Parent {item1} 0 R /Dest [5 0 R /Fit] >>"
            ));
            objects.push(format!(
                "<< /Title (Chapter 2) /Parent {outlines_root_id} 0 R /Dest [7 0 R /Fit] /Prev {item1} 0 R >>"
            ));
        }

        let mut pdf = String::from("%PDF-1.4\n");
        let mut offsets = Vec::new();
        for (index, object) in objects.iter().enumerate() {
            offsets.push(pdf.len());
            pdf.push_str(&format!("{} 0 obj\n{}\nendobj\n", index + 1, object));
        }

        let xref_pos = pdf.len();
        pdf.push_str(&format!("xref\n0 {}\n", objects.len() + 1));
        pdf.push_str("0000000000 65535 f \n");
        for offset in &offsets {
            pdf.push_str(&format!("{offset:010} 00000 n \n"));
        }
        pdf.push_str(&format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
            objects.len() + 1,
            xref_pos
        ));

        pdf.into_bytes()
    }

    #[test]
    fn opens_a_document_once_and_renders_its_pages() {
        let dll_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("pdfium.dll");
        let pdf_path = std::env::temp_dir().join("custom-pdf-step7-test.pdf");
        fs::write(&pdf_path, build_test_pdf(3)).expect("write test pdf");

        let (open, info) = open_pdf_document(&dll_path, &pdf_path).expect("open pdf");
        println!(
            "TEST open_pdf: pages={}, dims={:?}",
            info.page_count,
            info.pages
                .iter()
                .map(|p| (p.width, p.height))
                .collect::<Vec<_>>()
        );
        assert_eq!(info.page_count, 3);
        assert_eq!(info.pages.len(), 3);
        assert!(read_outline(&open).is_empty());
        assert!((info.pages[0].width - 595.0).abs() < 0.01);
        assert!((info.pages[0].height - 842.0).abs() < 0.01);
        assert!((info.pages[1].width - 612.0).abs() < 0.01);
        assert!((info.pages[1].height - 792.0).abs() < 0.01);

        let first = render_open_page(&open, 0, 2.0, RenderFormat::Png).expect("render page 0");
        println!(
            "TEST render_page[0]: {}x{} px, png={} bytes, render={:.1} ms, encode={:.1} ms, total={:.1} ms",
            first.width, first.height, first.bytes.len(), first.render_ms, first.encode_ms, first.total_ms
        );
        assert_eq!(&first.bytes[..4], b"\x89PNG");
        assert_eq!((first.width, first.height), (1190, 1684));

        // Scale comes from the caller, so zoomed views can be rendered at their
        // true resolution instead of upscaling the 2x bitmap.
        let actual_size = render_open_page(&open, 0, 1.0, RenderFormat::Png)
            .expect("render page 0 at 100%");
        println!(
            "TEST render_page[0] @ scale 1.0: {}x{} px, png={} bytes, render={:.1} ms, total={:.1} ms",
            actual_size.width,
            actual_size.height,
            actual_size.bytes.len(),
            actual_size.render_ms,
            actual_size.total_ms
        );
        assert_eq!((actual_size.width, actual_size.height), (595, 842));
        assert!(render_open_page(&open, 0, 0.0, RenderFormat::Png).is_err());
        assert!(render_open_page(&open, 0, f64::NAN, RenderFormat::Png).is_err());

        let second = render_open_page(&open, 1, 2.0, RenderFormat::Png).expect("render page 1");
        println!(
            "TEST render_page[1]: {}x{} px, png={} bytes, render={:.1} ms, total={:.1} ms",
            second.width, second.height, second.bytes.len(), second.render_ms, second.total_ms
        );
        assert_eq!(&second.bytes[..4], b"\x89PNG");
        assert_eq!((second.width, second.height), (1224, 1584));

        let jpeg = render_open_page(&open, 0, 2.0, RenderFormat::Jpeg).expect("jpeg page 0");
        println!(
            "TEST jpeg: {}x{} px, bytes={}, encode={:.1} ms",
            jpeg.width, jpeg.height, jpeg.bytes.len(), jpeg.encode_ms
        );
        assert_eq!(&jpeg.bytes[..2], b"\xFF\xD8");
        let webp = render_open_page(&open, 0, 2.0, RenderFormat::WebP).expect("webp page 0");
        println!(
            "TEST webp: {}x{} px, bytes={}, encode={:.1} ms",
            webp.width, webp.height, webp.bytes.len(), webp.encode_ms
        );
        assert_eq!(&webp.bytes[..4], b"RIFF");
        assert_eq!(&webp.bytes[8..12], b"WEBP");

        // Rendering the same page again reuses the held document.
        let again = render_open_page(&open, 0, 2.0, RenderFormat::Png)
            .expect("render page 0 again");
        assert_eq!((again.width, again.height), (1190, 1684));
        assert!(render_open_page(&open, 3, 2.0, RenderFormat::Png).is_err());

        // A second document in the same process must also open and render.
        let (open2, info2) = open_pdf_document(&dll_path, &pdf_path).expect("open pdf again");
        assert_eq!(info2.page_count, 3);
        let third = render_open_page(&open2, 2, 2.0, RenderFormat::Png)
            .expect("render page 2");
        assert_eq!(&third.bytes[..4], b"\x89PNG");

        drop(open);
        drop(open2);
        let _ = fs::remove_file(&pdf_path);
    }

    #[test]
    fn reads_outline_and_searches_text() {
        let dll_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("pdfium.dll");
        let pdf_path = std::env::temp_dir().join("custom-pdf-step95-test.pdf");
        fs::write(&pdf_path, build_test_pdf_with_outline(3)).expect("write test pdf");

        let (open, _) = open_pdf_document(&dll_path, &pdf_path).expect("open pdf with outline");
        let outline = read_outline(&open);
        println!(
            "TEST outline: {}",
            serde_json::to_string(&outline).unwrap_or_default()
        );
        assert_eq!(outline.len(), 2);
        assert_eq!(outline[0].title, "Chapter 1");
        assert_eq!(outline[0].page, Some(0));
        assert_eq!(outline[0].children.len(), 1);
        assert_eq!(outline[0].children[0].title, "Section 1.1");
        assert_eq!(outline[0].children[0].page, Some(1));
        assert_eq!(outline[1].title, "Chapter 2");
        assert_eq!(outline[1].page, Some(2));

        let page0 = search_open_page(&open, 0, "custom").expect("search page 0");
        println!(
            "TEST search page 0: has_text={} matches={} rects={:?}",
            page0.has_text, page0.matches.len(), page0.matches
        );
        assert!(page0.has_text);
        assert_eq!(page0.matches.len(), 1);
        assert!(!page0.matches[0].rects.is_empty());
        for rect in &page0.matches[0].rects {
            assert!(rect[0] >= 0.0 && rect[0] <= 1.0);
            assert!(rect[1] >= 0.0 && rect[1] <= 1.0);
            assert!(rect[2] > 0.0 && rect[3] > 0.0);
        }

        let page1 = search_open_page(&open, 1, "page 2").expect("search page 1");
        assert_eq!(page1.matches.len(), 1);
        assert!(page1.has_text);

        let none = search_open_page(&open, 0, "zzzz").expect("search no match");
        assert!(none.has_text);
        assert!(none.matches.is_empty());
        assert!(search_open_page(&open, 3, "custom").is_err());

        drop(open);
        let _ = fs::remove_file(&pdf_path);
    }

    #[test]
    fn keeps_multiple_documents_open_by_id() {
        let dll_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("pdfium.dll");
        let pdf_a = std::env::temp_dir().join("custom-pdf-step10-a.pdf");
        let pdf_b = std::env::temp_dir().join("custom-pdf-step10-b.pdf");
        fs::write(&pdf_a, build_test_pdf(3)).expect("write test pdf a");
        fs::write(&pdf_b, build_test_pdf_with_outline(3)).expect("write test pdf b");

        let state = PdfState::default();

        let (id_a, _) = state
            .open_and_insert(&dll_path, &pdf_a)
            .expect("open a");
        let (id_b, _) = state
            .open_and_insert(&dll_path, &pdf_b)
            .expect("open b");
        assert_ne!(id_a, id_b);
        println!("TEST multi-doc: id_a={id_a}, id_b={id_b}");

        // Both documents stay open and render independently by id.
        let page_a = state
            .with_doc(id_a, |open| render_open_page(open, 2, 2.0, RenderFormat::Png))
            .expect("render a page 3");
        assert_eq!(&page_a.bytes[..4], b"\x89PNG");
        let page_b = state
            .with_doc(id_b, |open| {
                render_open_page(open, 0, 1.0, RenderFormat::WebP)
            })
            .expect("render b page 1");
        assert_eq!(&page_b.bytes[..4], b"RIFF");
        assert_eq!((page_b.width, page_b.height), (595, 842));

        // Outline and search are addressed by document id too.
        let outline_b = state
            .with_doc(id_b, |open| Ok(read_outline(open)))
            .expect("outline b");
        assert_eq!(outline_b.len(), 2);
        let found = state
            .with_doc(id_b, |open| search_open_page(open, 0, "custom"))
            .expect("search b");
        assert_eq!(found.matches.len(), 1);
        assert!(state
            .with_doc(id_a, |open| search_open_page(open, 3, "custom"))
            .is_err());

        // Closing one tab's document must not disturb the other one.
        assert!(state.close_doc(id_a).expect("close a"));
        assert!(state
            .with_doc(id_a, |open| render_open_page(open, 0, 1.0, RenderFormat::Png))
            .is_err());
        assert!(!state.close_doc(id_a).expect("close a again"));
        let again = state
            .with_doc(id_b, |open| render_open_page(open, 1, 1.5, RenderFormat::WebP))
            .expect("render b after closing a");
        assert_eq!(&again.bytes[..4], b"RIFF");

        // A reopened document gets a fresh id instead of reusing a stale one.
        let (id_c, _) = state
            .open_and_insert(&dll_path, &pdf_a)
            .expect("reopen a");
        assert_ne!(id_c, id_a);
        assert!(state
            .with_doc(id_c, |open| render_open_page(open, 0, 1.0, RenderFormat::Png))
            .is_ok());

        assert!(state.close_doc(id_b).expect("close b"));
        assert!(state.close_doc(id_c).expect("close c"));
        let _ = fs::remove_file(&pdf_a);
        let _ = fs::remove_file(&pdf_b);
    }

    #[test]
    #[ignore]
    fn profile_a_real_pdf() {
        let pdf_path = std::env::var("CUSTOM_PDF_PROFILE_PDF").unwrap_or_else(|_| {
            r"C:\Users\USER\Downloads\Telegram Desktop\DOC-20250217-WA0007.pdf".to_string()
        });
        let pdf_path = PathBuf::from(pdf_path);
        if !pdf_path.exists() {
            println!("PROFILE skipped: {} not found", pdf_path.display());
            return;
        }
        let index: usize = std::env::var("CUSTOM_PDF_PROFILE_PAGE")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(60);
        let scale: f64 = std::env::var("CUSTOM_PDF_PROFILE_SCALE")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(1.5);
        let dll_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("pdfium.dll");

        let (open, info) = open_pdf_document(&dll_path, &pdf_path).expect("open real pdf");
        println!(
            "PROFILE pdf={} pages={} page={} scale={}",
            pdf_path.display(),
            info.page_count,
            index + 1,
            scale
        );

        let (image, render_ms) = render_page_image(&open, index, scale).expect("render profile page");
        let original = image.to_rgba8();
        println!(
            "PROFILE pdf={} pages={} page={} scale={} render={:.1}ms dims={}x{}",
            pdf_path.display(),
            info.page_count,
            index + 1,
            scale,
            render_ms,
            image.width(),
            image.height()
        );

        for format in [RenderFormat::Png, RenderFormat::Jpeg, RenderFormat::WebP] {
            let encode_start = Instant::now();
            let bytes = encode_image(&image, format).expect("encode profile format");
            let encode_ms = encode_start.elapsed().as_secs_f64() * 1000.0;

            let decode_start = Instant::now();
            let image_format = match format {
                RenderFormat::Png => image::ImageFormat::Png,
                RenderFormat::Jpeg => image::ImageFormat::Jpeg,
                RenderFormat::WebP => image::ImageFormat::WebP,
            };
            let decoded = image::load_from_memory_with_format(&bytes, image_format)
                .expect("decode profile format")
                .to_rgba8();
            let decode_ms = decode_start.elapsed().as_secs_f64() * 1000.0;

            let mut squared_error = 0f64;
            let mut channels = 0u64;
            for (a, b) in original.pixels().zip(decoded.pixels()) {
                for channel in 0..3 {
                    let diff = f64::from(a[channel]) - f64::from(b[channel]);
                    squared_error += diff * diff;
                    channels += 1;
                }
            }
            let mse = squared_error / channels as f64;
            let psnr = if mse == 0.0 {
                f64::INFINITY
            } else {
                10.0 * (255.0f64 * 255.0 / mse).log10()
            };

            println!(
                "PROFILE format={} render={:.1}ms encode={:.1}ms decode={:.1}ms bytes={} base64_chars={} mse={:.4} psnr={:.2}",
                format.name(),
                render_ms,
                encode_ms,
                decode_ms,
                bytes.len(),
                (bytes.len() + 2) / 3 * 4,
                mse,
                psnr
            );
        }
    }
}
