mod error;
mod pdf_engine;
mod pdf_ops;
mod scanner;
#[cfg(test)]
mod audit_tests;

use error::AppResult;
use pdf_engine::{
    BookmarkInput, DocumentInfo, HighlightInput, PageOp, PdfEngine, SearchMatch, TextSegment,
    WatermarkOptions,
};
use pdf_ops::{CompressResult, ImageToPdfOptions, PageNumberOptions, PdfMetadata, SignOptions};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::ipc::Response;
#[cfg(desktop)]
use tauri::{Emitter, Manager};
use tauri::State;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

struct InitialFileState(Mutex<Option<String>>);

#[tauri::command]
fn take_initial_file(state: State<'_, InitialFileState>) -> Option<String> {
    state.0.lock().ok().and_then(|mut g| g.take())
}

#[tauri::command]
fn get_temp_pdf_path(prefix: String) -> AppResult<String> {
    let dir = std::env::temp_dir().join("rust-pdf-tmp");
    std::fs::create_dir_all(&dir)?;
    let n = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let safe_prefix: String = prefix
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let name = if safe_prefix.is_empty() { "doc" } else { &safe_prefix };
    Ok(dir.join(format!("{name}_{n}.pdf")).to_string_lossy().to_string())
}

#[tauri::command]
fn save_file_copy(source_path: String, dest_path: String) -> AppResult<()> {
    std::fs::copy(&source_path, &dest_path)?;
    Ok(())
}

#[tauri::command]
fn cleanup_temp_pdf(path: String) -> AppResult<()> {
    let p = Path::new(&path);
    if p.exists() && path.contains("rust-pdf-tmp") {
        let _ = std::fs::remove_file(p);
    }
    Ok(())
}

#[tauri::command]
fn write_temp_bytes(prefix: String, ext: String, bytes: Vec<u8>) -> AppResult<String> {
    let dir = std::env::temp_dir().join("rust-pdf-tmp");
    std::fs::create_dir_all(&dir)?;
    let n = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let safe_prefix: String = prefix
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let safe_ext: String = ext
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    let name = if safe_prefix.is_empty() { "file" } else { &safe_prefix };
    let extension = if safe_ext.is_empty() { "bin" } else { &safe_ext };
    let out_path = dir.join(format!("{name}_{n}.{extension}"));
    std::fs::write(&out_path, &bytes)?;
    Ok(out_path.to_string_lossy().to_string())
}

#[tauri::command]
fn open_pdf(
    engine: State<'_, PdfEngine>,
    path: String,
    password: Option<String>,
) -> AppResult<DocumentInfo> {
    engine.open(path, password)
}

#[tauri::command]
fn close_pdf(engine: State<'_, PdfEngine>, doc_id: String) -> AppResult<()> {
    engine.close(doc_id)
}

#[tauri::command]
fn render_page(
    engine: State<'_, PdfEngine>,
    doc_id: String,
    page_index: u16,
    width_px: i32,
    rotation_deg: i32,
) -> AppResult<Response> {
    let png_bytes = engine.render_page(doc_id, page_index, width_px, rotation_deg)?;
    Ok(Response::new(png_bytes))
}

#[tauri::command]
fn search_pdf(
    engine: State<'_, PdfEngine>,
    doc_id: String,
    query: String,
) -> AppResult<Vec<SearchMatch>> {
    engine.search_text(doc_id, query)
}

#[tauri::command]
fn get_page_text(
    engine: State<'_, PdfEngine>,
    doc_id: String,
    page_index: u16,
) -> AppResult<Vec<TextSegment>> {
    engine.get_page_text(doc_id, page_index)
}

#[tauri::command]
fn combine_pdfs(
    engine: State<'_, PdfEngine>,
    input_paths: Vec<String>,
    output_path: String,
) -> AppResult<()> {
    engine.combine_pdfs(input_paths, output_path)
}

#[tauri::command]
fn save_organized_pages(
    engine: State<'_, PdfEngine>,
    source_path: String,
    ops: Vec<PageOp>,
    output_path: String,
) -> AppResult<()> {
    engine.save_organized_pages(source_path, ops, output_path)
}

#[tauri::command]
fn split_pdf(
    engine: State<'_, PdfEngine>,
    source_path: String,
    mode: String,
    param: String,
    output_dir: String,
) -> AppResult<Vec<String>> {
    engine.split_pdf(source_path, mode, param, output_dir)
}

#[tauri::command]
fn pdf_to_images(
    engine: State<'_, PdfEngine>,
    source_path: String,
    format: String,
    width_px: i32,
    output_dir: String,
) -> AppResult<Vec<String>> {
    engine.pdf_to_images(source_path, format, width_px, output_dir)
}

#[tauri::command]
fn extract_all_text(
    engine: State<'_, PdfEngine>,
    source_path: String,
    output_path: String,
) -> AppResult<()> {
    engine.extract_all_text(source_path, output_path)
}

#[tauri::command]
fn unlock_pdf(
    engine: State<'_, PdfEngine>,
    source_path: String,
    password: String,
    output_path: String,
) -> AppResult<()> {
    engine.unlock_pdf(source_path, password, output_path)
}

#[tauri::command]
fn apply_watermark(
    source_path: String,
    output_path: String,
    options: WatermarkOptions,
) -> AppResult<()> {
    pdf_ops::add_watermark(&source_path, &output_path, &options)
}

#[tauri::command]
fn apply_highlights(
    source_path: String,
    output_path: String,
    highlights: Vec<HighlightInput>,
) -> AppResult<()> {
    pdf_ops::add_highlights(&source_path, &output_path, &highlights)
}

#[tauri::command]
fn save_pdf_bookmarks(
    source_path: String,
    output_path: String,
    bookmarks: Vec<BookmarkInput>,
) -> AppResult<()> {
    pdf_ops::save_bookmarks(&source_path, &output_path, &bookmarks)
}

#[tauri::command]
fn images_to_pdf(
    image_paths: Vec<String>,
    output_path: String,
    options: Option<ImageToPdfOptions>,
) -> AppResult<()> {
    pdf_ops::images_to_pdf(&image_paths, &output_path, options.as_ref())
}

#[tauri::command]
fn compress_pdf(
    source_path: String,
    output_path: String,
    level: String,
) -> AppResult<CompressResult> {
    pdf_ops::compress_pdf(&source_path, &output_path, &level)
}

#[tauri::command]
fn add_page_numbers(
    source_path: String,
    output_path: String,
    options: PageNumberOptions,
) -> AppResult<()> {
    pdf_ops::add_page_numbers(&source_path, &output_path, &options)
}

#[tauri::command]
fn sign_pdf(
    source_path: String,
    output_path: String,
    options: SignOptions,
) -> AppResult<()> {
    pdf_ops::sign_pdf(&source_path, &output_path, &options)
}

#[tauri::command]
fn get_pdf_metadata(source_path: String) -> AppResult<PdfMetadata> {
    pdf_ops::get_metadata(&source_path)
}

#[tauri::command]
fn save_pdf_metadata(
    source_path: String,
    output_path: String,
    metadata: PdfMetadata,
) -> AppResult<()> {
    pdf_ops::save_metadata(&source_path, &output_path, &metadata)
}

#[tauri::command]
fn protect_pdf(
    source_path: String,
    output_path: String,
    user_password: String,
    owner_password: String,
) -> AppResult<()> {
    pdf_ops::protect_pdf(&source_path, &output_path, &user_password, &owner_password)
}

#[tauri::command]
fn process_scan_image(
    image_bytes: Vec<u8>,
    corners: Option<[[f32; 2]; 4]>,
    filter: String,
    rotation_deg: i32,
) -> AppResult<Response> {
    let out = scanner::process_scan_image(&image_bytes, corners, &filter, rotation_deg)?;
    Ok(Response::new(out))
}

#[tauri::command]
fn id_card_to_pdf(
    front_bytes: Vec<u8>,
    back_bytes: Vec<u8>,
    output_path: String,
) -> AppResult<()> {
    scanner::id_card_to_pdf(&front_bytes, &back_bytes, &output_path)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let engine = PdfEngine::new().expect("Gagal menginisialisasi PDFium engine");
    let initial_pdf = std::env::args()
        .skip(1)
        .find(|arg| arg.to_lowercase().ends_with(".pdf") && Path::new(arg).exists());

    let mut builder = tauri::Builder::default();
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            if let Some(pdf_path) = args
                .iter()
                .skip(1)
                .find(|arg| arg.to_lowercase().ends_with(".pdf") && Path::new(arg).exists())
            {
                let _ = app.emit("open-pdf-external", pdf_path.clone());
            }
        }));
    }

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .manage(engine)
        .manage(InitialFileState(Mutex::new(initial_pdf)))
        .invoke_handler(tauri::generate_handler![
            take_initial_file,
            get_temp_pdf_path,
            save_file_copy,
            cleanup_temp_pdf,
            write_temp_bytes,
            open_pdf,
            close_pdf,
            render_page,
            search_pdf,
            get_page_text,
            combine_pdfs,
            save_organized_pages,
            split_pdf,
            pdf_to_images,
            extract_all_text,
            unlock_pdf,
            apply_watermark,
            apply_highlights,
            save_pdf_bookmarks,
            images_to_pdf,
            compress_pdf,
            add_page_numbers,
            sign_pdf,
            get_pdf_metadata,
            save_pdf_metadata,
            protect_pdf,
            process_scan_image,
            id_card_to_pdf,
        ])
        .run(tauri::generate_context!())
        .expect("Gagal menjalankan Rust-PDF");
}
