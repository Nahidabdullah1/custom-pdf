use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use pdfium_render::prelude::{PdfDocument, PdfRenderConfig, Pdfium};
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
    page_count: usize,
    pages: Vec<PageInfo>,
}

#[derive(Serialize)]
struct RenderedPage {
    data_url: String,
    width: u32,
    height: u32,
    render_ms: f64,
    total_ms: f64,
}

struct RenderedPng {
    png: Vec<u8>,
    width: u32,
    height: u32,
    render_ms: f64,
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

#[derive(Default)]
struct PdfState {
    open: Mutex<Option<OpenPdf>>,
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
        PdfInfo { page_count, pages },
    ))
}

fn render_open_page(open: &OpenPdf, index: usize, scale: f64) -> Result<RenderedPng, String> {
    let total_start = Instant::now();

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
    let width = image.width();
    let height = image.height();

    let mut png: Vec<u8> = Vec::new();
    image
        .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
        .map_err(|e| format!("PNG encode failed: {e}"))?;

    let total_ms = total_start.elapsed().as_secs_f64() * 1000.0;

    Ok(RenderedPng {
        png,
        width,
        height,
        render_ms,
        total_ms,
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
    let (open, info) = open_pdf_document(&dll_path, Path::new(&path))?;

    let mut guard = state
        .open
        .lock()
        .map_err(|_| "PDF state lock poisoned".to_string())?;
    *guard = Some(open);

    Ok(info)
}

#[tauri::command(async)]
fn render_page(
    state: State<'_, PdfState>,
    index: usize,
    scale: f64,
) -> Result<RenderedPage, String> {
    let guard = state
        .open
        .lock()
        .map_err(|_| "PDF state lock poisoned".to_string())?;
    let open = guard
        .as_ref()
        .ok_or_else(|| "No PDF is open".to_string())?;

    let rendered = render_open_page(open, index, scale)?;

    println!(
        "render_page[{}]: scale={:.3}, render={:.1} ms, total={:.1} ms, {}x{}, png={} bytes",
        index,
        scale,
        rendered.render_ms,
        rendered.total_ms,
        rendered.width,
        rendered.height,
        rendered.png.len()
    );

    Ok(RenderedPage {
        data_url: format!("data:image/png;base64,{}", STANDARD.encode(&rendered.png)),
        width: rendered.width,
        height: rendered.height,
        render_ms: rendered.render_ms,
        total_ms: rendered.total_ms,
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(PdfState::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![open_pdf, render_page])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn build_test_pdf(page_count: usize) -> Vec<u8> {
        let pages_obj_id = 2;
        let font_obj_id = 3 + page_count * 2;

        let mut objects: Vec<String> = Vec::new();
        objects.push("<< /Type /Catalog /Pages 2 0 R >>".to_string());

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
        assert!((info.pages[0].width - 595.0).abs() < 0.01);
        assert!((info.pages[0].height - 842.0).abs() < 0.01);
        assert!((info.pages[1].width - 612.0).abs() < 0.01);
        assert!((info.pages[1].height - 792.0).abs() < 0.01);

        let first = render_open_page(&open, 0, 2.0).expect("render page 0");
        println!(
            "TEST render_page[0]: {}x{} px, png={} bytes, render={:.1} ms, total={:.1} ms",
            first.width, first.height, first.png.len(), first.render_ms, first.total_ms
        );
        assert_eq!(&first.png[..4], b"\x89PNG");
        assert_eq!((first.width, first.height), (1190, 1684));

        // Scale comes from the caller, so zoomed views can be rendered at their
        // true resolution instead of upscaling the 2x bitmap.
        let actual_size = render_open_page(&open, 0, 1.0).expect("render page 0 at 100%");
        println!(
            "TEST render_page[0] @ scale 1.0: {}x{} px, png={} bytes, render={:.1} ms, total={:.1} ms",
            actual_size.width,
            actual_size.height,
            actual_size.png.len(),
            actual_size.render_ms,
            actual_size.total_ms
        );
        assert_eq!((actual_size.width, actual_size.height), (595, 842));
        assert!(render_open_page(&open, 0, 0.0).is_err());
        assert!(render_open_page(&open, 0, f64::NAN).is_err());

        let second = render_open_page(&open, 1, 2.0).expect("render page 1");
        println!(
            "TEST render_page[1]: {}x{} px, png={} bytes, render={:.1} ms, total={:.1} ms",
            second.width, second.height, second.png.len(), second.render_ms, second.total_ms
        );
        assert_eq!(&second.png[..4], b"\x89PNG");
        assert_eq!((second.width, second.height), (1224, 1584));

        // Rendering the same page again reuses the held document.
        let again = render_open_page(&open, 0, 2.0).expect("render page 0 again");
        assert_eq!((again.width, again.height), (1190, 1684));
        assert!(render_open_page(&open, 3, 2.0).is_err());

        // A second document in the same process must also open and render.
        let (open2, info2) = open_pdf_document(&dll_path, &pdf_path).expect("open pdf again");
        assert_eq!(info2.page_count, 3);
        let third = render_open_page(&open2, 2, 2.0).expect("render page 2");
        assert_eq!(&third.png[..4], b"\x89PNG");

        drop(open);
        drop(open2);
        let _ = fs::remove_file(&pdf_path);
    }
}
