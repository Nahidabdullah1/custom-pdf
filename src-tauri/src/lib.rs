use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Instant;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use pdfium_render::prelude::{PdfRenderConfig, Pdfium};
use serde::Serialize;
use tauri::path::BaseDirectory;
use tauri::Manager;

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

fn render_first_page_png(dll_path: &Path, pdf_path: &Path) -> Result<RenderedPng, String> {
    let total_start = Instant::now();

    let pdfium = pdfium_instance(dll_path)?;

    let document = pdfium
        .load_pdf_from_file(pdf_path, None)
        .map_err(|e| format!("Could not open PDF: {e}"))?;

    let page = document
        .pages()
        .get(0)
        .map_err(|e| format!("Could not get first page: {e}"))?;

    // 2x scale (144 DPI) keeps text crisp when the page is fit to the window.
    let render_config = PdfRenderConfig::new().scale_page_by_factor(2.0);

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

#[tauri::command]
fn render_first_page(app: tauri::AppHandle, path: String) -> Result<RenderedPage, String> {
    let dll_path = resolve_pdfium_path(&app)?;
    println!("render_first_page: using pdfium at {}", dll_path.display());

    let rendered = render_first_page_png(&dll_path, Path::new(&path))?;

    println!(
        "render_first_page: render={:.1} ms, total={:.1} ms, {}x{}, png={} bytes, pdf={}",
        rendered.render_ms,
        rendered.total_ms,
        rendered.width,
        rendered.height,
        rendered.png.len(),
        path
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
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![render_first_page])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn build_test_pdf() -> Vec<u8> {
        let content = "q 0.93 0.95 0.99 rg 40 40 515 760 re f Q\n\
                       BT /F1 28 Tf 0.1 0.1 0.1 rg 72 760 Td (Custom PDF - PDFium test page) Tj ET";
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>".to_string(),
            format!("<< /Length {} >>\nstream\n{}\nendstream", content.len(), content),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
        ];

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
    fn renders_first_page_of_a_pdf() {
        let dll_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("pdfium.dll");
        let pdf_path = std::env::temp_dir().join("custom-pdf-render-test.pdf");
        fs::write(&pdf_path, build_test_pdf()).expect("write test pdf");

        let rendered = render_first_page_png(&dll_path, &pdf_path).expect("render first page");

        println!(
            "TEST RESULT: {}x{} px, png={} bytes, render={:.1} ms, total={:.1} ms",
            rendered.width,
            rendered.height,
            rendered.png.len(),
            rendered.render_ms,
            rendered.total_ms
        );

        assert_eq!(&rendered.png[..4], b"\x89PNG");
        assert_eq!((rendered.width, rendered.height), (1190, 1684));

        // A second render in the same process must also work (reuses the bound Pdfium).
        let warm = render_first_page_png(&dll_path, &pdf_path).expect("render again");
        println!(
            "TEST RESULT (2nd render): {}x{} px, png={} bytes, render={:.1} ms, total={:.1} ms",
            warm.width,
            warm.height,
            warm.png.len(),
            warm.render_ms,
            warm.total_ms
        );
        assert_eq!(&warm.png[..4], b"\x89PNG");

        let _ = fs::remove_file(&pdf_path);
    }
}
