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
    PdfBitmap, PdfBitmapFormat, PdfBookmark, PdfDocument, PdfRenderConfig, PdfSearchOptions,
    Pdfium,
};
use serde::{Deserialize, Serialize};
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

/// One selectable character of a page with its normalized box.
#[derive(Serialize)]
struct TextCharBox {
    ch: String,
    /// Normalized [x, y, width, height], CSS top-left origin.
    rect: [f32; 4],
}

#[derive(Serialize)]
struct PageTextResult {
    page: usize,
    has_text: bool,
    text: String,
    chars: Vec<TextCharBox>,
}

/// A clickable link box on a page: internal page target or external URL.
#[derive(Serialize)]
struct PageLinkBox {
    /// Normalized [x, y, width, height], CSS top-left origin.
    rect: [f32; 4],
    page: Option<usize>,
    url: Option<String>,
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
    if !scale.is_finite() || !(0.05..=20.0).contains(&scale) {
        return Err(format!(
            "Render scale {scale} is out of range (0.05..=20.0)"
        ));
    }

    let page = open
        .document
        .pages()
        .get(index as i32)
        .map_err(|e| format!("Could not get page {}: {e}", index + 1))?;

    // Scale = CSS zoom × devicePixelRatio (× supersample at low zoom).
    // Rendering at the final device resolution (rather than enlarging a fixed
    // bitmap) keeps text crisp up to the 600% zoom ceiling.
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

fn encode_image(
    image: &DynamicImage,
    format: RenderFormat,
    jpeg_quality: u8,
) -> Result<Vec<u8>, String> {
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
            JpegEncoder::new_with_quality(&mut bytes, jpeg_quality)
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
    let bytes = encode_image(&image, format, 88)?;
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

/// Renders only a rectangle of one page. The rectangle is in normalized page
/// coordinates (0..1, CSS top-left origin). PDFium is asked for a bitmap of
/// exactly the region size at `scale`, with the page shifted under it, so no
/// giant full-page bitmap is ever allocated at high zoom.
fn render_page_region_image(
    open: &OpenPdf,
    index: usize,
    scale: f64,
    region: (f32, f32, f32, f32),
) -> Result<(DynamicImage, f64), String> {
    if index >= open.page_count {
        return Err(format!(
            "Page index {index} is out of range (0..{})",
            open.page_count
        ));
    }
    if !scale.is_finite() || !(0.05..=20.0).contains(&scale) {
        return Err(format!(
            "Render scale {scale} is out of range (0.05..=20.0)"
        ));
    }
    let (x, y, width, height) = region;
    if ![x, y, width, height].iter().all(|value| value.is_finite()) {
        return Err("Region values must be finite".to_string());
    }

    let page = open
        .document
        .pages()
        .get(index as i32)
        .map_err(|e| format!("Could not get page {}: {e}", index + 1))?;
    let page_width = f64::from(page.width().value);
    let page_height = f64::from(page.height().value);
    if page_width <= 0.0 || page_height <= 0.0 {
        return Err(format!("Page {} has no size", index + 1));
    }

    let x = x.clamp(0.0, 1.0);
    let y = y.clamp(0.0, 1.0);
    let width = width.clamp(0.001, (1.0 - x).max(0.001));
    let height = height.clamp(0.001, (1.0 - y).max(0.001));

    // The region is rendered with the same call the full-page render uses
    // (FPDF_RenderPageBitmap): the page is laid out at its full device size and
    // then shifted under a small destination bitmap, so the destination only
    // has to hold the region. Using set_origin instead of a hand-built
    // transformation matrix keeps the region in exactly the same coordinate
    // system as the full-page render, upright and unscaled, with no Y flip and
    // no offset error.
    let page_px_width = (page_width * scale).round().max(1.0);
    let page_px_height = (page_height * scale).round().max(1.0);
    let left_px = (f64::from(x) * page_px_width).round() as i32;
    let top_px = (f64::from(y) * page_px_height).round() as i32;

    let pixel_width = ((f64::from(width) * page_px_width).round() as i32)
        .min(page_px_width as i32 - left_px)
        .clamp(1, 8192);
    let pixel_height = ((f64::from(height) * page_px_height).round() as i32)
        .min(page_px_height as i32 - top_px)
        .clamp(1, 8192);

    let render_config = PdfRenderConfig::new()
        .set_fixed_size(page_px_width as i32, page_px_height as i32)
        .set_origin(-left_px, -top_px);

    let render_start = Instant::now();
    let mut bitmap = PdfBitmap::empty(pixel_width, pixel_height, PdfBitmapFormat::default())
        .map_err(|e| format!("Region bitmap allocation failed: {e}"))?;
    page.render_into_bitmap_with_config(&mut bitmap, &render_config)
        .map_err(|e| format!("Region render failed: {e}"))?;
    let render_ms = render_start.elapsed().as_secs_f64() * 1000.0;

    let image = bitmap
        .as_image()
        .map_err(|e| format!("Bitmap conversion failed: {e}"))?;
    let image = DynamicImage::ImageRgb8(image.to_rgb8());
    Ok((image, render_ms))
}

/// Encodes one rendered image as one or more horizontal strips in parallel.
/// WebP lossless encoding is the slow part of a sharp render, so splitting the
/// visible region across CPU cores keeps the whole refine well under the
/// frame budget without lowering image quality.
fn encode_image_strips(
    image: &DynamicImage,
    format: RenderFormat,
    quality: u8,
) -> Result<Vec<(u32, u32, Vec<u8>)>, String> {
    let rgb = image.to_rgb8();
    let (width, height) = rgb.dimensions();
    if width == 0 || height == 0 {
        return Err("Region has no pixels".to_string());
    }

    // Strips of about 480 px are large enough that per-image overhead stays
    // small, and small enough that three or four fit in parallel.
    let strip_count = ((height as f32) / 480.0).ceil() as usize;
    let strip_count = strip_count.clamp(1, 4);
    let base_height = height / strip_count as u32;

    let mut ranges = Vec::with_capacity(strip_count);
    let mut top = 0u32;
    for index in 0..strip_count {
        let strip_height = if index + 1 == strip_count {
            height - top
        } else {
            base_height
        };
        ranges.push((top, strip_height));
        top += strip_height;
    }

    let mut encoded: Vec<(u32, u32, Vec<u8>)> = Vec::with_capacity(strip_count);
    std::thread::scope(|scope| -> Result<(), String> {
        let mut handles = Vec::with_capacity(strip_count);
        for (top, strip_height) in ranges {
            let strip = image::imageops::crop_imm(&rgb, 0, top, width, strip_height).to_image();
            handles.push(scope.spawn(move || {
                let strip_image = DynamicImage::ImageRgb8(strip);
                let bytes = encode_image(&strip_image, format, quality)?;
                Ok::<(u32, u32, Vec<u8>), String>((width, strip_height, bytes))
            }));
        }
        for handle in handles {
            let strip = handle
                .join()
                .map_err(|_| "Region encode thread panicked".to_string())??;
            encoded.push(strip);
        }
        Ok(())
    })?;

    Ok(encoded)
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
                let left: f32 = (bounds.left().value / page_width).clamp(0.0, 1.0);
                let right: f32 = (bounds.right().value / page_width).clamp(0.0, 1.0);
                // PDF user space has its origin at the bottom-left; CSS uses the
                // top-left, so flip the vertical axis while normalizing.
                let top: f32 = (1.0 - bounds.top().value / page_height).clamp(0.0, 1.0);
                let bottom: f32 = (1.0 - bounds.bottom().value / page_height).clamp(0.0, 1.0);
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

/// Every character on a page with its box, for text selection and copying.
fn read_page_text(open: &OpenPdf, index: usize) -> Result<PageTextResult, String> {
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
    let page_width = page.width().value.max(1.0);
    let page_height = page.height().value.max(1.0);

    let mut chars = Vec::new();
    let mut collected = String::new();
    for character in text.chars().iter() {
        let Some(ch) = character.unicode_char() else {
            continue;
        };
        let Ok(bounds) = character.loose_bounds() else {
            continue;
        };
        let left: f32 = (bounds.left().value / page_width).clamp(0.0, 1.0);
        let right: f32 = (bounds.right().value / page_width).clamp(0.0, 1.0);
        // PDF user space starts at the bottom-left; CSS at the top-left.
        let top: f32 = (1.0 - bounds.top().value / page_height).clamp(0.0, 1.0);
        let bottom: f32 = (1.0 - bounds.bottom().value / page_height).clamp(0.0, 1.0);
        let width = right - left;
        let height = bottom - top;
        if width <= 0.0 || height <= 0.0 {
            continue;
        }
        collected.push(ch);
        chars.push(TextCharBox {
            ch: ch.to_string(),
            rect: [left, top, width, height],
        });
    }

    let has_text = !chars.is_empty();
    Ok(PageTextResult {
        page: index,
        has_text,
        text: collected,
        chars,
    })
}

/// Internal page links (by page index) and external URLs on a page.
fn read_page_links(open: &OpenPdf, index: usize) -> Result<Vec<PageLinkBox>, String> {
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
    let page_width = page.width().value.max(1.0);
    let page_height = page.height().value.max(1.0);

    let mut links = Vec::new();
    for annotation in page.annotations().iter() {
        let Some(link_annotation) = annotation.as_link_annotation() else {
            continue;
        };
        let Ok(link) = link_annotation.link() else {
            continue;
        };
        let Ok(rect) = link.rect() else {
            continue;
        };

        let left: f32 = (rect.left().value / page_width).clamp(0.0, 1.0);
        let right: f32 = (rect.right().value / page_width).clamp(0.0, 1.0);
        let top: f32 = (1.0 - rect.top().value / page_height).clamp(0.0, 1.0);
        let bottom: f32 = (1.0 - rect.bottom().value / page_height).clamp(0.0, 1.0);
        let width = right - left;
        let height = bottom - top;
        if width <= 0.0005 || height <= 0.0005 {
            continue;
        }

        let mut target_page = None;
        let mut url = None;
        if let Some(destination) = link.destination() {
            if let Ok(page_index) = destination.page_index() {
                target_page = Some(page_index as usize);
            }
        }
        if let Some(action) = link.action() {
            if let Some(uri_action) = action.as_uri_action() {
                if let Ok(uri) = uri_action.uri() {
                    if !uri.trim().is_empty() {
                        url = Some(uri);
                    }
                }
            } else if let Some(local) = action.as_local_destination_action() {
                if let Ok(destination) = local.destination() {
                    if let Ok(page_index) = destination.page_index() {
                        target_page = Some(page_index as usize);
                    }
                }
            }
        }

        links.push(PageLinkBox {
            rect: [left, top, width, height],
            page: target_page,
            url,
        });
    }

    Ok(links)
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
fn get_page_text(
    state: State<'_, PdfState>,
    doc_id: u64,
    index: usize,
) -> Result<PageTextResult, String> {
    state.with_doc(doc_id, |open| read_page_text(open, index))
}

#[tauri::command(async)]
fn get_page_links(
    state: State<'_, PdfState>,
    doc_id: u64,
    index: usize,
) -> Result<Vec<PageLinkBox>, String> {
    state.with_doc(doc_id, |open| read_page_links(open, index))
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

/// Renders just the requested part of a page, used for the sharp viewport
/// region at high zoom so a huge full-page bitmap is never needed.
///
/// The response is a small binary envelope: byte 0 is the image format, byte 1
/// is the strip count, then one (width, height, length) triple per strip, then
/// the encoded strip bytes. Strips are encoded in parallel and the frontend
/// shows them as one image, so the page sharpens in a single step.
#[tauri::command(async)]
fn render_page_region(
    state: State<'_, PdfState>,
    doc_id: u64,
    index: usize,
    scale: f64,
    x: f32,
    y: f32,
    width: f32,
    height: f32,
    format: Option<String>,
    quality: Option<u8>,
) -> Result<tauri::ipc::Response, String> {
    let format = RenderFormat::from_name(format.as_deref().unwrap_or("webp"))?;
    let quality = quality.unwrap_or(92).clamp(40, 100);

    let total_start = Instant::now();
    let (image, render_ms) = state.with_doc(doc_id, |open| {
        render_page_region_image(open, index, scale, (x, y, width, height))
    })?;
    let encode_start = Instant::now();
    let strips = encode_image_strips(&image, format, quality)?;
    let encode_ms = encode_start.elapsed().as_secs_f64() * 1000.0;
    let total_ms = total_start.elapsed().as_secs_f64() * 1000.0;
    let bytes: usize = strips.iter().map(|(_, _, data)| data.len()).sum();

    println!(
        "render_page_region[{}]: doc={}, format={}, quality={}, scale={:.3}, region=({:.3},{:.3},{:.3},{:.3}), render={:.1} ms, encode={:.1} ms ({} strips, {} threads), total={:.1} ms, {}x{}, bytes={}",
        index,
        doc_id,
        format.name(),
        quality,
        scale,
        x,
        y,
        width,
        height,
        render_ms,
        encode_ms,
        strips.len(),
        strips.len(),
        total_ms,
        image.width(),
        image.height(),
        bytes
    );

    let mut body = Vec::with_capacity(6 + strips.len() * 12 + bytes);
    body.push(format.code());
    body.push(strips.len() as u8);
    for (strip_width, strip_height, data) in &strips {
        body.extend_from_slice(&strip_width.to_le_bytes());
        body.extend_from_slice(&strip_height.to_le_bytes());
        body.extend_from_slice(&(data.len() as u32).to_le_bytes());
    }
    for (_, _, data) in &strips {
        body.extend_from_slice(data);
    }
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

// Outer window position and client (inner) size in physical pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct SavedWindowGeometry {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct WorkArea {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

// The window size and position to go back to when fullscreen ends, plus the
// last normal window geometry written to disk.
#[derive(Default)]
struct WindowState {
    restore: Mutex<Option<(tauri::PhysicalPosition<i32>, tauri::PhysicalSize<u32>)>>,
    last_saved: Mutex<Option<SavedWindowGeometry>>,
}

fn window_geometry_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("window-state.json"))
}

fn read_saved_window_geometry(app: &tauri::AppHandle) -> Option<SavedWindowGeometry> {
    let path = window_geometry_path(app)?;
    let data = std::fs::read(path).ok()?;
    let saved: SavedWindowGeometry = serde_json::from_slice(&data).ok()?;
    if saved.width == 0 || saved.height == 0 {
        return None;
    }
    Some(saved)
}

fn write_saved_window_geometry(app: &tauri::AppHandle, geometry: SavedWindowGeometry) {
    let Some(path) = window_geometry_path(app) else {
        return;
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_vec(&geometry) {
        let _ = std::fs::write(path, json);
    }
}

fn choose_monitor(
    monitors: &[tauri::Monitor],
    primary: Option<&tauri::Monitor>,
    saved: Option<SavedWindowGeometry>,
    frame: (u32, u32),
) -> Option<tauri::Monitor> {
    if let Some(saved) = saved {
        let outer_w = saved.width.saturating_add(frame.0) as i64;
        let outer_h = saved.height.saturating_add(frame.1) as i64;
        let center_x = saved.x as i64 + outer_w / 2;
        let center_y = saved.y as i64 + outer_h / 2;
        if let Some(monitor) = monitors.iter().find(|monitor| {
            let position = monitor.position();
            center_x >= position.x as i64
                && center_y >= position.y as i64
                && center_x < position.x as i64 + monitor.size().width as i64
                && center_y < position.y as i64 + monitor.size().height as i64
        }) {
            return Some(monitor.clone());
        }
    }
    primary.cloned().or_else(|| monitors.first().cloned())
}

// Keep the whole window (outer rectangle) inside the work area: a saved
// geometry is restored and pulled back/clamped when it no longer fits, and on
// first run the config size is clamped and centred in the work area.
fn fit_geometry_to_work_area(
    saved: Option<SavedWindowGeometry>,
    current_inner: (u32, u32),
    frame: (u32, u32),
    work: WorkArea,
) -> SavedWindowGeometry {
    let (frame_w, frame_h) = frame;
    let max_inner_w = work.width.saturating_sub(frame_w).max(1);
    let max_inner_h = work.height.saturating_sub(frame_h).max(1);
    let (inner_w, inner_h, desired_x, desired_y) = if let Some(saved) = saved {
        (
            saved.width.clamp(1, max_inner_w),
            saved.height.clamp(1, max_inner_h),
            saved.x,
            saved.y,
        )
    } else {
        let inner_w = current_inner.0.clamp(1, max_inner_w);
        let inner_h = current_inner.1.clamp(1, max_inner_h);
        let outer_w = inner_w.saturating_add(frame_w);
        let outer_h = inner_h.saturating_add(frame_h);
        let x = work.x + (work.width.saturating_sub(outer_w) / 2) as i32;
        let y = work.y + (work.height.saturating_sub(outer_h) / 2) as i32;
        (inner_w, inner_h, x, y)
    };
    let outer_w = inner_w.saturating_add(frame_w);
    let outer_h = inner_h.saturating_add(frame_h);
    let max_x = work.x + work.width.saturating_sub(outer_w) as i32;
    let max_y = work.y + work.height.saturating_sub(outer_h) as i32;
    SavedWindowGeometry {
        x: desired_x.clamp(work.x, max_x.max(work.x)),
        y: desired_y.clamp(work.y, max_y.max(work.y)),
        width: inner_w,
        height: inner_h,
    }
}

fn restore_window_geometry(window: &tauri::WebviewWindow, app: &tauri::AppHandle) {
    // A window that is already maximized only records the new size/position as
    // its restore rectangle; make it normal so the fitted geometry is visible.
    let maximized_before = window.is_maximized().unwrap_or(false);
    if maximized_before {
        let _ = window.unmaximize();
    }
    let (Ok(current_inner), Ok(current_outer)) = (window.inner_size(), window.outer_size()) else {
        return;
    };
    let frame = (
        current_outer.width.saturating_sub(current_inner.width),
        current_outer.height.saturating_sub(current_inner.height),
    );
    let saved = read_saved_window_geometry(app);
    let primary = window.primary_monitor().ok().flatten();
    let monitors = window.available_monitors().unwrap_or_default();
    let Some(monitor) = choose_monitor(&monitors, primary.as_ref(), saved, frame) else {
        return;
    };
    let area = monitor.work_area();
    let work = WorkArea {
        x: area.position.x,
        y: area.position.y,
        width: area.size.width,
        height: area.size.height,
    };
    if work.width == 0 || work.height == 0 {
        return;
    }
    let geometry = fit_geometry_to_work_area(
        saved,
        (current_inner.width, current_inner.height),
        frame,
        work,
    );
    let _ = window.set_size(tauri::PhysicalSize::new(geometry.width, geometry.height));
    let _ = window.set_position(tauri::PhysicalPosition::new(geometry.x, geometry.y));
    if let Ok(mut last) = window.state::<WindowState>().last_saved.lock() {
        *last = Some(geometry);
    }
    write_saved_window_geometry(app, geometry);
    println!(
        "window geometry: position=({}, {}), inner={}x{}, frame={}x{}, work area={}x{} at ({}, {}), restored={}, unmaximized={}",
        geometry.x,
        geometry.y,
        geometry.width,
        geometry.height,
        frame.0,
        frame.1,
        work.width,
        work.height,
        work.x,
        work.y,
        saved.is_some(),
        maximized_before
    );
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
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(windows)]
                enable_webview2_pinch(&window);
                restore_window_geometry(&window, window.app_handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if !matches!(
                event,
                tauri::WindowEvent::Moved(_)
                    | tauri::WindowEvent::Resized(_)
                    | tauri::WindowEvent::CloseRequested { .. }
            ) {
                return;
            }
            // Never overwrite the remembered normal geometry while fullscreen
            // (including its restore trip), maximized or minimized.
            let state = window.state::<WindowState>();
            if state
                .restore
                .lock()
                .map(|restore| restore.is_some())
                .unwrap_or(true)
            {
                return;
            }
            if !matches!(window.is_minimized(), Ok(false))
                || !matches!(window.is_maximized(), Ok(false))
                || !matches!(window.is_fullscreen(), Ok(false))
            {
                return;
            }
            let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) else {
                return;
            };
            if size.width == 0 || size.height == 0 {
                return;
            }
            let geometry = SavedWindowGeometry {
                x: position.x,
                y: position.y,
                width: size.width,
                height: size.height,
            };
            {
                let Ok(mut last) = state.last_saved.lock() else {
                    return;
                };
                if *last == Some(geometry) {
                    return;
                }
                *last = Some(geometry);
            }
            write_saved_window_geometry(window.app_handle(), geometry);
        })
        .invoke_handler(tauri::generate_handler![
            open_pdf,
            close_pdf,
            render_page,
            render_page_region,
            get_outline,
            search_page,
            get_page_text,
            get_page_links,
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

        // A link annotation with a *named* destination (the common TOC flavour)
        // plus one pointing at a name that does not exist: resolvable named
        // destinations must work, and a broken link must stay inert.
        let link_id = objects.len() + 1;
        let broken_link_id = link_id + 1;
        let dests_id = link_id + 2;
        objects[0] = objects[0].replace(
            ">>",
            &format!("/Names << /Dests {dests_id} 0 R >> >>"),
        );
        objects[2] = format!(
            "{} /Annots [{link_id} 0 R {broken_link_id} 0 R] >>",
            objects[2].trim_end().trim_end_matches(">>").trim_end()
        );
        objects.push(
            "<< /Type /Annot /Subtype /Link /Rect [72 700 400 720] /Border [0 0 0] /Dest (Chapter 3) >>"
                .to_string(),
        );
        objects.push(
            "<< /Type /Annot /Subtype /Link /Rect [72 660 400 680] /Border [0 0 0] /Dest (Missing Chapter) >>"
                .to_string(),
        );
        objects.push(format!(
            "<< /Names [(Chapter 3) [{} 0 R /Fit]] >>",
            3 + page_count.saturating_sub(1) * 2
        ));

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
    fn resolves_named_destinations_and_keeps_broken_links_inert() {
        let dll_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("pdfium.dll");
        let pdf_path = std::env::temp_dir().join("custom-pdf-step14-links-test.pdf");
        fs::write(&pdf_path, build_test_pdf(3)).expect("write test pdf");

        let (open, _) = open_pdf_document(&dll_path, &pdf_path).expect("open pdf with links");
        let links = read_page_links(&open, 0).expect("read page links");
        println!(
            "TEST links: {} boxes, first page={:?} second page={:?}",
            links.len(),
            links.first().and_then(|link| link.page),
            links.get(1).and_then(|link| link.page)
        );
        assert_eq!(links.len(), 2, "two link annotations on page 1");

        // The first link stores its target as a *name* ("Chapter 3"), the form
        // most TOC links in real PDFs use.
        assert_eq!(links[0].page, Some(2));
        assert_eq!(links[0].url, None);

        // A destination name that does not exist must stay unresolved, so the
        // viewer does nothing instead of jumping to page 1.
        assert_eq!(links[1].page, None);
        assert_eq!(links[1].url, None);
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

    fn psnr_rgb(a: &image::RgbImage, b: &image::RgbImage) -> f64 {
        let mut squared_error = 0f64;
        let mut channels = 0u64;
        for (p, q) in a.pixels().zip(b.pixels()) {
            for channel in 0..3 {
                let diff = f64::from(p[channel]) - f64::from(q[channel]);
                squared_error += diff * diff;
                channels += 1;
            }
        }
        let mse = squared_error / channels.max(1) as f64;
        if mse == 0.0 {
            f64::INFINITY
        } else {
            10.0 * (255.0f64 * 255.0 / mse).log10()
        }
    }

    fn decode_image(bytes: &[u8], format: RenderFormat) -> (image::RgbImage, f64) {
        let image_format = match format {
            RenderFormat::Png => image::ImageFormat::Png,
            RenderFormat::Jpeg => image::ImageFormat::Jpeg,
            RenderFormat::WebP => image::ImageFormat::WebP,
        };
        let start = Instant::now();
        let decoded = image::load_from_memory_with_format(bytes, image_format)
            .expect("decode image")
            .to_rgb8();
        (decoded, start.elapsed().as_secs_f64() * 1000.0)
    }

    #[test]
    fn region_render_matches_full_page_crop() {
        let dll_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("pdfium.dll");
        let pdf_path = std::env::temp_dir().join("custom-pdf-step105-region.pdf");
        fs::write(&pdf_path, build_test_pdf(3)).expect("write test pdf");

        // The rectangle deliberately covers the page title, so a region that is
        // flipped vertically or shifted would no longer match the crop; a plain
        // area of the page would pass even with a broken transform.
        let (rect_x, rect_y, rect_w, rect_h) = (0.02_f32, 0.02_f32, 0.6_f32, 0.3_f32);

        let (open, info) = open_pdf_document(&dll_path, &pdf_path).expect("open pdf");
        let (full, _) = render_page_image(&open, 0, 1.0).expect("full render");
        let (region, _) = render_page_region_image(
            &open,
            0,
            1.0,
            (rect_x, rect_y, rect_w, rect_h),
        )
        .expect("region render");
        let full_rgb = full.to_rgb8();
        let region_rgb = region.to_rgb8();

        let expected_width = (f64::from(rect_w) * f64::from(info.pages[0].width)).round() as u32;
        let expected_height = (f64::from(rect_h) * f64::from(info.pages[0].height)).round() as u32;
        assert_eq!(region_rgb.width(), expected_width);
        assert_eq!(region_rgb.height(), expected_height);
        assert!(region_rgb.width() < full_rgb.width());
        assert!(region_rgb.height() < full_rgb.height());

        let x = (f64::from(rect_x) * f64::from(info.pages[0].width)).round() as u32;
        let y = (f64::from(rect_y) * f64::from(info.pages[0].height)).round() as u32;
        let crop = image::imageops::crop_imm(
            &full_rgb,
            x,
            y,
            region_rgb.width(),
            region_rgb.height(),
        )
        .to_image();
        let psnr = psnr_rgb(&region_rgb, &crop);
        // Guard: the region must really contain page content, otherwise the
        // comparison below would be a plain white-to-white match.
        let dark_pixels = crop
            .pixels()
            .filter(|pixel| pixel[0] < 120 && pixel[1] < 120 && pixel[2] < 120)
            .count();
        println!(
            "TEST region crop: region={}x{} at ({x},{y}), psnr={psnr:.2} dB, dark pixels={dark_pixels}",
            region_rgb.width(),
            region_rgb.height()
        );
        assert!(dark_pixels > 100, "crop has no text content: {dark_pixels} dark pixels");
        assert!(psnr > 35.0, "region does not match the full-page crop: {psnr:.2} dB");

        // Strips must tile the whole region exactly once.
        let strips =
            encode_image_strips(&region, RenderFormat::WebP, 100).expect("encode strips");
        let total_height: u32 = strips.iter().map(|(_, height, _)| *height).sum();
        println!(
            "TEST region strips: {} strips, total height {} (region {})",
            strips.len(),
            total_height,
            region.height()
        );
        assert!(!strips.is_empty());
        assert_eq!(total_height, region.height());
        for (strip_width, _, data) in &strips {
            assert_eq!(*strip_width, region.width());
            assert_eq!(&data[..4], b"RIFF");
        }

        let _ = fs::remove_file(&pdf_path);
    }

    #[test]
    fn window_geometry_fits_work_area_and_remembers_saved_position() {
        // First run: 1920x1200 screen at 150%, left taskbar leaves an 1848px
        // wide work area; the 1280x800 logical window would overflow it.
        let work = WorkArea {
            x: 72,
            y: 0,
            width: 1848,
            height: 1200,
        };
        let first = fit_geometry_to_work_area(None, (1920, 1200), (22, 56), work);
        assert_eq!(
            first,
            SavedWindowGeometry {
                x: 72,
                y: 0,
                width: 1826,
                height: 1144,
            }
        );

        // A saved geometry that fits is restored unchanged.
        let fits = SavedWindowGeometry {
            x: 300,
            y: 120,
            width: 1000,
            height: 700,
        };
        assert_eq!(
            fit_geometry_to_work_area(Some(fits), (1920, 1200), (22, 56), work),
            fits
        );

        // Off-screen saved geometry is pulled back inside the work area.
        let offscreen = SavedWindowGeometry {
            x: -500,
            y: -300,
            width: 1000,
            height: 700,
        };
        assert_eq!(
            fit_geometry_to_work_area(Some(offscreen), (1920, 1200), (22, 56), work),
            SavedWindowGeometry {
                x: 72,
                y: 0,
                width: 1000,
                height: 700,
            }
        );

        // Saved geometry larger than a smaller work area is shrunk to fit.
        let too_big = SavedWindowGeometry {
            x: 800,
            y: 600,
            width: 1800,
            height: 1100,
        };
        let smaller_work = WorkArea {
            x: 0,
            y: 0,
            width: 1280,
            height: 720,
        };
        assert_eq!(
            fit_geometry_to_work_area(Some(too_big), (1920, 1200), (22, 56), smaller_work),
            SavedWindowGeometry {
                x: 0,
                y: 0,
                width: 1258,
                height: 664,
            }
        );

        // A secondary monitor to the left has a negative origin.
        let left_work = WorkArea {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1040,
        };
        let saved_left = SavedWindowGeometry {
            x: -2000,
            y: -40,
            width: 1500,
            height: 900,
        };
        assert_eq!(
            fit_geometry_to_work_area(Some(saved_left), (1920, 1200), (22, 56), left_work),
            SavedWindowGeometry {
                x: -1920,
                y: 0,
                width: 1500,
                height: 900,
            }
        );
    }

    #[test]
    #[ignore]
    fn profile_zoom_pipeline() {
        let dll_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("pdfium.dll");
        let pdfs = [
            r"C:\Users\USER\Downloads\Telegram Desktop\CN Shankar Rao Principles of Sociology-Atun.pdf",
            r"C:\Users\USER\Downloads\Telegram Desktop\Reference 3.pdf",
        ];
        let dpr = 1.5_f64;
        let viewport = (1280.0_f64, 780.0_f64);

        for pdf in pdfs {
            let path = PathBuf::from(pdf);
            if !path.exists() {
                println!("PROFILE skipped: {} not found", path.display());
                continue;
            }
            let (open, info) = open_pdf_document(&dll_path, &path).expect("open profile pdf");
            let page_index = (info.page_count / 4).min(info.page_count.saturating_sub(1));
            let page = &info.pages[page_index];
            println!(
                "PROFILE105 pdf={} pages={} page={} page_pt={:.0}x{:.0}",
                path.file_name().unwrap_or_default().to_string_lossy(),
                info.page_count,
                page_index + 1,
                page.width,
                page.height
            );

            for zoom in [100_u32, 200, 300, 400] {
                let scale = f64::from(zoom) / 100.0 * dpr;
                let full_px = (
                    (f64::from(page.width) * scale).round() as u64,
                    (f64::from(page.height) * scale).round() as u64,
                );
                println!(
                    "PROFILE105 zoom={zoom}% scale={scale:.3} full_px={}x{}",
                    full_px.0, full_px.1
                );

                // Before: one full-page bitmap at the target scale.
                let full_start = Instant::now();
                let (full_image, render_ms) =
                    render_page_image(&open, page_index, scale).expect("full render");
                let full_load_ms = full_start.elapsed().as_secs_f64() * 1000.0;
                let original = full_image.to_rgb8();
                for (format, quality) in [
                    (RenderFormat::WebP, 100_u8),
                    (RenderFormat::Jpeg, 90),
                    (RenderFormat::Jpeg, 95),
                ] {
                    let encode_start = Instant::now();
                    let bytes =
                        encode_image(&full_image, format, quality).expect("encode full format");
                    let encode_ms = encode_start.elapsed().as_secs_f64() * 1000.0;
                    let (decoded, decode_ms) = decode_image(&bytes, format);
                    let psnr = psnr_rgb(&original, &decoded);
                    println!(
                        "PROFILE105 zoom={zoom}% kind=full format={} q={quality} render={render_ms:.1} bitmap={full_load_ms:.1} encode={encode_ms:.1} bytes={} decode={decode_ms:.1} psnr={psnr:.2}",
                        format.name(),
                        bytes.len()
                    );
                }

                // After: only the viewport-sized region at the same scale.
                let region_width = ((viewport.0 * dpr) / (f64::from(page.width) * scale))
                    .min(1.0)
                    .max(0.02);
                let region_height = ((viewport.1 * dpr) / (f64::from(page.height) * scale))
                    .min(1.0)
                    .max(0.02);
                let region = (
                    ((1.0 - region_width) / 2.0) as f32,
                    ((1.0 - region_height) / 3.0) as f32,
                    region_width as f32,
                    region_height as f32,
                );
                let (region_image, region_render_ms) =
                    render_page_region_image(&open, page_index, scale, region)
                        .expect("region render");
                let region_px = (region_image.width(), region_image.height());
                let region_original = region_image.to_rgb8();
                println!(
                    "PROFILE105 zoom={zoom}% kind=region px={}x{} render={region_render_ms:.1}",
                    region_px.0, region_px.1
                );
                for (format, quality) in [
                    (RenderFormat::WebP, 100_u8),
                    (RenderFormat::Jpeg, 90),
                    (RenderFormat::Jpeg, 95),
                ] {
                    let encode_start = Instant::now();
                    let bytes =
                        encode_image(&region_image, format, quality).expect("encode region");
                    let encode_ms = encode_start.elapsed().as_secs_f64() * 1000.0;
                    let (decoded, decode_ms) = decode_image(&bytes, format);
                    let psnr = psnr_rgb(&region_original, &decoded);
                    println!(
                        "PROFILE105 zoom={zoom}% kind=region format={} q={quality} render={region_render_ms:.1} encode={encode_ms:.1} bytes={} decode={decode_ms:.1} psnr={psnr:.2}",
                        format.name(),
                        bytes.len()
                    );
                }

                // Parallel strip encode, the path the app actually uses.
                let strip_start = Instant::now();
                let strips =
                    encode_image_strips(&region_image, RenderFormat::WebP, 100)
                        .expect("strip encode");
                let strip_ms = strip_start.elapsed().as_secs_f64() * 1000.0;
                let strip_bytes: usize = strips.iter().map(|(_, _, bytes)| bytes.len()).sum();
                println!(
                    "PROFILE105 zoom={zoom}% kind=region-split strips={} render={region_render_ms:.1} encode={strip_ms:.1} bytes={strip_bytes}",
                    strips.len()
                );
            }
        }
    }

    #[test]
    #[ignore]
    fn profile_strip_scaling() {
        let dll_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("pdfium.dll");
        let path = PathBuf::from(
            r"C:\Users\USER\Downloads\Telegram Desktop\CN Shankar Rao Principles of Sociology-Atun.pdf",
        );
        if !path.exists() {
            println!("PROFILE skipped: {} not found", path.display());
            return;
        }
        let (open, info) = open_pdf_document(&dll_path, &path).expect("open profile pdf");
        let page_index = info.page_count / 4;
        let scale = 6.0_f64; // 400% at 150% display scaling
        let (image, render_ms) =
            render_page_region_image(&open, page_index, scale, (0.2, 0.2, 0.6, 0.5))
                .expect("region render");
        println!(
            "STRIPSCALE region={}x{} render={render_ms:.1} ms cpus={}",
            image.width(),
            image.height(),
            std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0)
        );
        let rgb = image.to_rgb8();
        let (width, height) = rgb.dimensions();
        for strips in [1usize, 2, 3, 4, 6, 8] {
            let base = height / strips as u32;
            let start = Instant::now();
            let results = std::thread::scope(|scope| {
                let mut handles = Vec::new();
                let mut top = 0u32;
                for index in 0..strips {
                    let h = if index + 1 == strips { height - top } else { base };
                    let strip = image::imageops::crop_imm(&rgb, 0, top, width, h).to_image();
                    handles.push(scope.spawn(move || {
                        encode_image(&DynamicImage::ImageRgb8(strip), RenderFormat::WebP, 100)
                            .map(|bytes| bytes.len())
                    }));
                    top += h;
                }
                handles
                    .into_iter()
                    .map(|handle| handle.join().expect("join"))
                    .collect::<Vec<_>>()
            });
            let total: usize = results.into_iter().map(|value| value.expect("encode")).sum();
            let ms = start.elapsed().as_secs_f64() * 1000.0;
            println!("STRIPSCALE strips={strips} encode={ms:.1} ms bytes={total}");
        }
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
            let bytes = encode_image(&image, format, 88).expect("encode profile format");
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

    /// Diagnostic: what the PDFium link API really reports for a page's links.
    /// Run with `cargo test -- --ignored --nocapture link_diagnostics`.
    #[test]
    #[ignore]
    fn link_diagnostics() {
        let pdf_path = std::env::var("CUSTOM_PDF_LINK_PDF").unwrap_or_else(|_| {
            r"C:\Users\USER\Downloads\Telegram Desktop\Reference 3.pdf".to_string()
        });
        let pdf_path = PathBuf::from(pdf_path);
        if !pdf_path.exists() {
            println!("LINKS skipped: {} not found", pdf_path.display());
            return;
        }
        let pages: Vec<usize> = std::env::var("CUSTOM_PDF_LINK_PAGES")
            .ok()
            .map(|v| v.split(',').filter_map(|p| p.trim().parse().ok()).collect())
            .unwrap_or_else(|| vec![7, 8, 15]);
        let dll_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("pdfium.dll");

        let (open, info) = open_pdf_document(&dll_path, &pdf_path).expect("open real pdf");
        println!("LINKS pdf={} pages={}", pdf_path.display(), info.page_count);
        for index in pages {
            let page = match open.document.pages().get(index as i32) {
                Ok(page) => page,
                Err(_) => continue,
            };
            let mut total = 0;
            let mut with_dest = 0;
            let mut dest_page = 0;
            let mut action_page = 0;
            let mut uri = 0;
            let mut action_type_counts: std::collections::BTreeMap<String, usize> =
                std::collections::BTreeMap::new();
            for annotation in page.annotations().iter() {
                let Some(link_annotation) = annotation.as_link_annotation() else {
                    continue;
                };
                let Ok(link) = link_annotation.link() else {
                    continue;
                };
                total += 1;
                let mut line = String::new();
                match link.destination() {
                    Some(destination) => {
                        with_dest += 1;
                        match destination.page_index() {
                            Ok(p) => {
                                dest_page += 1;
                                line.push_str(&format!("dest=page{p} "));
                            }
                            Err(e) => line.push_str(&format!("dest=ERR({e}) ")),
                        }
                    }
                    None => line.push_str("dest=none "),
                }
                match link.action() {
                    Some(action) => {
                        let kind = format!("{:?}", action.action_type());
                        *action_type_counts.entry(kind.clone()).or_insert(0) += 1;
                        line.push_str(&format!("action={kind} "));
                        if let Some(uri_action) = action.as_uri_action() {
                            if uri_action.uri().is_ok() {
                                uri += 1;
                            }
                        }
                        if let Some(local) = action.as_local_destination_action() {
                            match local.destination() {
                                Ok(destination) => match destination.page_index() {
                                    Ok(p) => {
                                        action_page += 1;
                                        line.push_str(&format!("actiondest=page{p} "));
                                    }
                                    Err(e) => line.push_str(&format!("actiondest=ERR({e}) ")),
                                },
                                Err(e) => line.push_str(&format!("actiondest=NA({e}) ")),
                            }
                        }
                    }
                    None => line.push_str("action=none "),
                }
                if total <= 6 {
                    println!("  page {} link {}: {}", index + 1, total, line.trim());
                }
            }
            println!(
                "LINKS page {}: total={} with_dest={} dest_page={} action_page={} uri={} action_types={:?}",
                index + 1,
                total,
                with_dest,
                dest_page,
                action_page,
                uri,
                action_type_counts
            );
            println!(
                "LINKS page {} resolved_by_current_code={}",
                index + 1,
                read_page_links(&open, index)
                    .expect("links")
                    .iter()
                    .filter(|link| link.page.is_some() || link.url.is_some())
                    .count()
            );
        }

        let outline = read_outline(&open);
        println!("LINKS outline items={}", outline.len());
        for item in outline.iter().take(12) {
            println!("  outline {:?} page={:?}", item.title, item.page);
        }
        let unresolved = outline.iter().filter(|item| item.page.is_none()).count();
        println!("LINKS outline unresolved={unresolved}");
    }
}
