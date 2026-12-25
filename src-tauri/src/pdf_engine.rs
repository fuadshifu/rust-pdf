use crate::error::{AppError, AppResult};
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::ImageEncoder;
use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Sender};
use std::sync::atomic::{AtomicU64, Ordering};

static DOC_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NormalizedRect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[derive(Debug, Clone, Serialize)]
pub struct PageDimension {
    pub index: u16,
    pub width_pt: f32,
    pub height_pt: f32,
}

#[derive(Debug, Clone, Serialize)]
pub struct BookmarkItem {
    pub title: String,
    pub page_index: Option<u16>,
    pub children: Vec<BookmarkItem>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DocumentInfo {
    pub doc_id: String,
    pub path: String,
    pub file_name: String,
    pub page_count: u16,
    pub pages: Vec<PageDimension>,
    pub bookmarks: Vec<BookmarkItem>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchMatch {
    pub page_index: u16,
    pub snippet: String,
    pub rects: Vec<NormalizedRect>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TextSegment {
    pub text: String,
    pub rect: NormalizedRect,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PageOp {
    /// If None, uses the currently open source document; if Some, loads from external PDF path.
    pub source_path: Option<String>,
    pub page_index: u16,
    pub rotation_deg: i32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WatermarkOptions {
    pub text: String,
    pub font_size: f32,
    pub opacity: f32,
    pub rotation_deg: f32,
    pub color_hex: String,
    pub position: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HighlightInput {
    pub page_index: u16,
    pub rects: Vec<NormalizedRect>,
    pub color_rgb: [f32; 3],
}

#[derive(Debug, Clone, Deserialize)]
pub struct BookmarkInput {
    pub title: String,
    pub page_index: u16,
}

enum PdfCommand {
    Open {
        path: String,
        password: Option<String>,
        reply: mpsc::SyncSender<AppResult<DocumentInfo>>,
    },
    Close {
        doc_id: String,
        reply: mpsc::SyncSender<AppResult<()>>,
    },
    RenderPage {
        doc_id: String,
        page_index: u16,
        width_px: i32,
        rotation_deg: i32,
        reply: mpsc::SyncSender<AppResult<Vec<u8>>>,
    },
    SearchText {
        doc_id: String,
        query: String,
        reply: mpsc::SyncSender<AppResult<Vec<SearchMatch>>>,
    },
    GetPageText {
        doc_id: String,
        page_index: u16,
        reply: mpsc::SyncSender<AppResult<Vec<TextSegment>>>,
    },
    CombinePdfs {
        input_paths: Vec<String>,
        output_path: String,
        reply: mpsc::SyncSender<AppResult<()>>,
    },
    SaveOrganizedPages {
        source_path: String,
        ops: Vec<PageOp>,
        output_path: String,
        reply: mpsc::SyncSender<AppResult<()>>,
    },
    SplitPdf {
        source_path: String,
        mode: String,
        param: String,
        output_dir: String,
        reply: mpsc::SyncSender<AppResult<Vec<String>>>,
    },
    PdfToImages {
        source_path: String,
        format: String,
        width_px: i32,
        output_dir: String,
        reply: mpsc::SyncSender<AppResult<Vec<String>>>,
    },
    ExtractAllText {
        source_path: String,
        output_path: String,
        reply: mpsc::SyncSender<AppResult<()>>,
    },
    UnlockPdf {
        source_path: String,
        password: String,
        output_path: String,
        reply: mpsc::SyncSender<AppResult<()>>,
    },
}

pub struct PdfEngine {
    tx: Sender<PdfCommand>,
}

impl PdfEngine {
    pub fn new() -> AppResult<Self> {
        let (tx, rx) = mpsc::channel::<PdfCommand>();
        let (init_tx, init_rx) = mpsc::sync_channel::<AppResult<()>>(1);

        std::thread::spawn(move || {
            let pdfium = match bind_pdfium() {
                Ok(p) => {
                    let _ = init_tx.send(Ok(()));
                    p
                }
                Err(e) => {
                    let _ = init_tx.send(Err(e));
                    return;
                }
            };

            let mut docs: HashMap<String, (String, PdfDocument<'_>)> = HashMap::new();

            while let Ok(cmd) = rx.recv() {
                match cmd {
                    PdfCommand::Open { path, password, reply } => {
                        let res = handle_open(&pdfium, &mut docs, &path, password.as_deref());
                        let _ = reply.send(res);
                    }
                    PdfCommand::Close { doc_id, reply } => {
                        docs.remove(&doc_id);
                        let _ = reply.send(Ok(()));
                    }
                    PdfCommand::RenderPage {
                        doc_id,
                        page_index,
                        width_px,
                        rotation_deg,
                        reply,
                    } => {
                        let res = docs
                            .get(&doc_id)
                            .ok_or_else(|| AppError::NotFound(doc_id.clone()))
                            .and_then(|(_, doc)| render_page_png(doc, page_index, width_px, rotation_deg));
                        let _ = reply.send(res);
                    }
                    PdfCommand::SearchText {
                        doc_id,
                        query,
                        reply,
                    } => {
                        let res = docs
                            .get(&doc_id)
                            .ok_or_else(|| AppError::NotFound(doc_id.clone()))
                            .and_then(|(_, doc)| search_document(doc, &query));
                        let _ = reply.send(res);
                    }
                    PdfCommand::GetPageText {
                        doc_id,
                        page_index,
                        reply,
                    } => {
                        let res = docs
                            .get(&doc_id)
                            .ok_or_else(|| AppError::NotFound(doc_id.clone()))
                            .and_then(|(_, doc)| extract_page_segments(doc, page_index));
                        let _ = reply.send(res);
                    }
                    PdfCommand::CombinePdfs {
                        input_paths,
                        output_path,
                        reply,
                    } => {
                        let res = combine_documents(&pdfium, &input_paths, &output_path);
                        let _ = reply.send(res);
                    }
                    PdfCommand::SaveOrganizedPages {
                        source_path,
                        ops,
                        output_path,
                        reply,
                    } => {
                        let res = save_organized_document(&pdfium, &source_path, &ops, &output_path);
                        let _ = reply.send(res);
                    }
                    PdfCommand::SplitPdf {
                        source_path,
                        mode,
                        param,
                        output_dir,
                        reply,
                    } => {
                        let res = split_document(&pdfium, &source_path, &mode, &param, &output_dir);
                        let _ = reply.send(res);
                    }
                    PdfCommand::PdfToImages {
                        source_path,
                        format,
                        width_px,
                        output_dir,
                        reply,
                    } => {
                        let res = export_pages_to_images(&pdfium, &source_path, &format, width_px, &output_dir);
                        let _ = reply.send(res);
                    }
                    PdfCommand::ExtractAllText {
                        source_path,
                        output_path,
                        reply,
                    } => {
                        let res = extract_text_file(&pdfium, &source_path, &output_path);
                        let _ = reply.send(res);
                    }
                    PdfCommand::UnlockPdf {
                        source_path,
                        password,
                        output_path,
                        reply,
                    } => {
                        let res = unlock_document(&pdfium, &source_path, &password, &output_path);
                        let _ = reply.send(res);
                    }
                }
            }
        });

        init_rx
            .recv()
            .map_err(|e| AppError::Pdf(format!("Worker thread failed: {e}")))??;

        Ok(Self { tx })
    }

    fn call<T>(&self, f: impl FnOnce(mpsc::SyncSender<AppResult<T>>) -> PdfCommand) -> AppResult<T> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.tx
            .send(f(reply_tx))
            .map_err(|e| AppError::Pdf(format!("PDF engine channel closed: {e}")))?;
        reply_rx
            .recv()
            .map_err(|e| AppError::Pdf(format!("PDF engine reply failed: {e}")))?
    }

    pub fn open(&self, path: String, password: Option<String>) -> AppResult<DocumentInfo> {
        self.call(|reply| PdfCommand::Open {
            path,
            password,
            reply,
        })
    }

    pub fn close(&self, doc_id: String) -> AppResult<()> {
        self.call(|reply| PdfCommand::Close { doc_id, reply })
    }

    pub fn render_page(
        &self,
        doc_id: String,
        page_index: u16,
        width_px: i32,
        rotation_deg: i32,
    ) -> AppResult<Vec<u8>> {
        self.call(|reply| PdfCommand::RenderPage {
            doc_id,
            page_index,
            width_px,
            rotation_deg,
            reply,
        })
    }

    pub fn search_text(&self, doc_id: String, query: String) -> AppResult<Vec<SearchMatch>> {
        self.call(|reply| PdfCommand::SearchText {
            doc_id,
            query,
            reply,
        })
    }

    pub fn get_page_text(&self, doc_id: String, page_index: u16) -> AppResult<Vec<TextSegment>> {
        self.call(|reply| PdfCommand::GetPageText {
            doc_id,
            page_index,
            reply,
        })
    }

    pub fn combine_pdfs(&self, input_paths: Vec<String>, output_path: String) -> AppResult<()> {
        self.call(|reply| PdfCommand::CombinePdfs {
            input_paths,
            output_path,
            reply,
        })
    }

    pub fn save_organized_pages(
        &self,
        source_path: String,
        ops: Vec<PageOp>,
        output_path: String,
    ) -> AppResult<()> {
        self.call(|reply| PdfCommand::SaveOrganizedPages {
            source_path,
            ops,
            output_path,
            reply,
        })
    }

    pub fn split_pdf(
        &self,
        source_path: String,
        mode: String,
        param: String,
        output_dir: String,
    ) -> AppResult<Vec<String>> {
        self.call(|reply| PdfCommand::SplitPdf {
            source_path,
            mode,
            param,
            output_dir,
            reply,
        })
    }

    pub fn pdf_to_images(
        &self,
        source_path: String,
        format: String,
        width_px: i32,
        output_dir: String,
    ) -> AppResult<Vec<String>> {
        self.call(|reply| PdfCommand::PdfToImages {
            source_path,
            format,
            width_px,
            output_dir,
            reply,
        })
    }

    pub fn extract_all_text(&self, source_path: String, output_path: String) -> AppResult<()> {
        self.call(|reply| PdfCommand::ExtractAllText {
            source_path,
            output_path,
            reply,
        })
    }

    pub fn unlock_pdf(
        &self,
        source_path: String,
        password: String,
        output_path: String,
    ) -> AppResult<()> {
        self.call(|reply| PdfCommand::UnlockPdf {
            source_path,
            password,
            output_path,
            reply,
        })
    }
}

fn bind_pdfium() -> AppResult<Pdfium> {
    #[cfg(target_os = "windows")]
    let lib_name = "pdfium.dll";
    #[cfg(target_os = "macos")]
    let lib_name = "libpdfium.dylib";
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let lib_name = "libpdfium.so";

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(lib_name));
            candidates.push(dir.join("resources").join(lib_name));
            candidates.push(dir.join("../Resources").join(lib_name));
            candidates.push(dir.join("../Resources/resources").join(lib_name));
        }
    }
    candidates.push(PathBuf::from(lib_name));
    candidates.push(PathBuf::from("resources").join(lib_name));
    candidates.push(PathBuf::from("src-tauri").join(lib_name));

    for path in candidates {
        if path.exists() {
            if let Ok(bindings) = Pdfium::bind_to_library(&path) {
                return Ok(Pdfium::new(bindings));
            }
        }
    }

    Pdfium::bind_to_library(lib_name)
        .or_else(|_| Pdfium::bind_to_system_library())
        .map(Pdfium::new)
        .map_err(|e| AppError::Pdf(format!("Gagal memuat {lib_name}: {e}")))
}

fn handle_open<'a>(
    pdfium: &'a Pdfium,
    docs: &mut HashMap<String, (String, PdfDocument<'a>)>,
    path: &str,
    password: Option<&str>,
) -> AppResult<DocumentInfo> {
    let doc = if let Some(pw) = password {
        let mut ldoc = lopdf::Document::load(path)
            .map_err(|e| AppError::Pdf(format!("Gagal membuka PDF '{path}': {e}")))?;
        if ldoc.is_encrypted() {
            ldoc.decrypt(pw)
                .map_err(|e| AppError::Pdf(format!("Password salah: {e}")))?;
            ldoc.trailer.remove(b"Encrypt");
        }
        let mut buf = Vec::new();
        ldoc.save_to(&mut buf)
            .map_err(|e| AppError::Pdf(format!("Gagal memproses PDF terenkripsi: {e}")))?;
        pdfium
            .load_pdf_from_byte_vec(buf, None)
            .map_err(|e| AppError::Pdf(format!("Gagal memuat PDF: {e}")))?
    } else {
        pdfium
            .load_pdf_from_file(path, None)
            .map_err(|e| AppError::Pdf(format!("Gagal membuka PDF '{path}': {e}")))?
    };

    let page_count = doc.pages().len();
    let mut pages = Vec::with_capacity(page_count as usize);
    for (idx, page) in doc.pages().iter().enumerate() {
        pages.push(PageDimension {
            index: idx as u16,
            width_pt: page.width().value,
            height_pt: page.height().value,
        });
    }

    let bookmarks = collect_bookmarks(&doc);
    let doc_id = format!("doc-{}", DOC_COUNTER.fetch_add(1, Ordering::Relaxed));
    let file_name = Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled.pdf")
        .to_string();

    docs.insert(doc_id.clone(), (path.to_string(), doc));

    Ok(DocumentInfo {
        doc_id,
        path: path.to_string(),
        file_name,
        page_count,
        pages,
        bookmarks,
    })
}

fn collect_bookmarks(doc: &PdfDocument<'_>) -> Vec<BookmarkItem> {
    fn walk(bm: PdfBookmark<'_>, depth: usize) -> BookmarkItem {
        let title = bm.title().unwrap_or_else(|| "(Tanpa Judul)".to_string());
        let page_index = bm.destination().and_then(|d| d.page_index().ok());
        let mut children = Vec::new();
        if depth < 8 {
            let mut child = bm.first_child();
            while let Some(c) = child {
                let next = c.next_sibling();
                children.push(walk(c, depth + 1));
                child = next;
            }
        }
        BookmarkItem {
            title,
            page_index,
            children,
        }
    }

    let mut roots = Vec::new();
    let mut current = doc.bookmarks().root();
    while let Some(bm) = current {
        let next = bm.next_sibling();
        roots.push(walk(bm, 0));
        current = next;
    }
    roots
}

fn render_page_png(
    doc: &PdfDocument<'_>,
    page_index: u16,
    width_px: i32,
    rotation_deg: i32,
) -> AppResult<Vec<u8>> {
    let page = doc
        .pages()
        .get(page_index)
        .map_err(|e| AppError::Pdf(format!("Halaman {page_index} tidak valid: {e}")))?;

    let clamped_width = width_px.clamp(120, 4000);
    let mut config = PdfRenderConfig::new().set_target_width(clamped_width);

    let rot = match rotation_deg.rem_euclid(360) {
        90 => Some(PdfPageRenderRotation::Degrees90),
        180 => Some(PdfPageRenderRotation::Degrees180),
        270 => Some(PdfPageRenderRotation::Degrees270),
        _ => None,
    };
    if let Some(r) = rot {
        config = config.rotate(r, true);
    }

    let bitmap = page
        .render_with_config(&config)
        .map_err(|e| AppError::Pdf(format!("Gagal render halaman: {e}")))?;

    let rgba = bitmap.as_image().to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut png_bytes = Vec::with_capacity((w * h / 4) as usize);
    let encoder = PngEncoder::new_with_quality(
        &mut png_bytes,
        CompressionType::Fast,
        FilterType::NoFilter,
    );
    encoder
        .write_image(rgba.as_raw(), w, h, image::ExtendedColorType::Rgba8)
        .map_err(|e| AppError::Pdf(format!("Gagal encode PNG: {e}")))?;

    Ok(png_bytes)
}

fn pdf_rect_to_normalized(rect: &PdfRect, page_w: f32, page_h: f32) -> NormalizedRect {
    let w = page_w.max(1.0);
    let h = page_h.max(1.0);
    NormalizedRect {
        x: (rect.left().value / w).clamp(0.0, 1.0),
        y: (1.0 - (rect.top().value / h)).clamp(0.0, 1.0),
        w: ((rect.right().value - rect.left().value) / w).clamp(0.0, 1.0),
        h: ((rect.top().value - rect.bottom().value) / h).clamp(0.0, 1.0),
    }
}

fn search_document(doc: &PdfDocument<'_>, query: &str) -> AppResult<Vec<SearchMatch>> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let mut matches = Vec::new();
    let options = PdfSearchOptions::new();

    for (idx, page) in doc.pages().iter().enumerate() {
        let page_w = page.width().value;
        let page_h = page.height().value;
        let Ok(text_page) = page.text() else {
            continue;
        };
        let Ok(search) = text_page.search(trimmed, &options) else {
            continue;
        };
        for segments in search.iter(PdfSearchDirection::SearchForward) {
            let mut rects = Vec::new();
            let mut snippet = String::new();
            for seg in segments.iter() {
                rects.push(pdf_rect_to_normalized(&seg.bounds(), page_w, page_h));
                snippet.push_str(&seg.text());
            }
            if !rects.is_empty() {
                matches.push(SearchMatch {
                    page_index: idx as u16,
                    snippet,
                    rects,
                });
            }
        }
    }

    Ok(matches)
}

fn extract_page_segments(doc: &PdfDocument<'_>, page_index: u16) -> AppResult<Vec<TextSegment>> {
    let page = doc
        .pages()
        .get(page_index)
        .map_err(|e| AppError::Pdf(format!("Halaman {page_index} tidak valid: {e}")))?;

    let page_w = page.width().value;
    let page_h = page.height().value;
    let text_page = page
        .text()
        .map_err(|e| AppError::Pdf(format!("Gagal membaca teks halaman: {e}")))?;

    let mut out = Vec::new();
    for seg in text_page.segments().iter() {
        let text = seg.text();
        if text.trim().is_empty() {
            continue;
        }
        out.push(TextSegment {
            text,
            rect: pdf_rect_to_normalized(&seg.bounds(), page_w, page_h),
        });
    }
    Ok(out)
}

fn combine_documents(
    pdfium: &Pdfium,
    input_paths: &[String],
    output_path: &str,
) -> AppResult<()> {
    if input_paths.is_empty() {
        return Err(AppError::InvalidInput(
            "Pilih minimal 1 file PDF untuk digabungkan.".to_string(),
        ));
    }

    let mut out_doc = pdfium
        .create_new_pdf()
        .map_err(|e| AppError::Pdf(format!("Gagal membuat PDF baru: {e}")))?;

    for path in input_paths {
        let src = pdfium
            .load_pdf_from_file(path, None)
            .map_err(|e| AppError::Pdf(format!("Gagal memuat '{path}': {e}")))?;
        let count = src.pages().len();
        if count > 0 {
            let dest_idx = out_doc.pages().len();
            let range_str = format!("1-{count}");
            out_doc
                .pages_mut()
                .copy_pages_from_document(&src, &range_str, dest_idx)
                .map_err(|e| AppError::Pdf(format!("Gagal menyalin halaman dari '{path}': {e}")))?;
        }
    }

    out_doc
        .save_to_file(output_path)
        .map_err(|e| AppError::Pdf(format!("Gagal menyimpan PDF gabungan: {e}")))?;

    Ok(())
}

fn save_organized_document(
    pdfium: &Pdfium,
    source_path: &str,
    ops: &[PageOp],
    output_path: &str,
) -> AppResult<()> {
    if ops.is_empty() {
        return Err(AppError::InvalidInput(
            "Dokumen hasil tidak boleh kosong (minimal 1 halaman).".to_string(),
        ));
    }

    let main_src = pdfium
        .load_pdf_from_file(source_path, None)
        .map_err(|e| AppError::Pdf(format!("Gagal memuat '{source_path}': {e}")))?;

    let mut extra_docs: HashMap<String, PdfDocument<'_>> = HashMap::new();
    for op in ops {
        if let Some(ext_path) = &op.source_path {
            if !extra_docs.contains_key(ext_path) {
                let d = pdfium
                    .load_pdf_from_file(ext_path, None)
                    .map_err(|e| AppError::Pdf(format!("Gagal memuat '{ext_path}': {e}")))?;
                extra_docs.insert(ext_path.clone(), d);
            }
        }
    }

    let mut out_doc = pdfium
        .create_new_pdf()
        .map_err(|e| AppError::Pdf(format!("Gagal membuat PDF baru: {e}")))?;

    for op in ops {
        let src = match &op.source_path {
            Some(p) => extra_docs
                .get(p)
                .ok_or_else(|| AppError::NotFound(p.clone()))?,
            None => &main_src,
        };
        let dest_idx = out_doc.pages().len();
        out_doc
            .pages_mut()
            .copy_page_from_document(src, op.page_index, dest_idx)
            .map_err(|e| AppError::Pdf(format!("Gagal menyalin halaman {}: {e}", op.page_index)))?;

        let rot_steps = op.rotation_deg.rem_euclid(360);
        if rot_steps != 0 {
            if let Ok(mut page) = out_doc.pages().get(dest_idx) {
                let rotation = match rot_steps {
                    90 => PdfPageRenderRotation::Degrees90,
                    180 => PdfPageRenderRotation::Degrees180,
                    270 => PdfPageRenderRotation::Degrees270,
                    _ => PdfPageRenderRotation::None,
                };
                page.set_rotation(rotation);
            }
        }
    }

    out_doc
        .save_to_file(output_path)
        .map_err(|e| AppError::Pdf(format!("Gagal menyimpan PDF: {e}")))?;

    Ok(())
}

fn split_document(
    pdfium: &Pdfium,
    source_path: &str,
    mode: &str,
    param: &str,
    output_dir: &str,
) -> AppResult<Vec<String>> {
    let src = pdfium
        .load_pdf_from_file(source_path, None)
        .map_err(|e| AppError::Pdf(format!("Gagal membuka PDF: {e}")))?;
    let total = src.pages().len();
    if total == 0 {
        return Err(AppError::InvalidInput("Dokumen PDF kosong.".into()));
    }

    let base_name = Path::new(source_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("split");

    let mut groups: Vec<(u16, u16)> = Vec::new();
    if mode == "ranges" {
        for part in param.split(',') {
            let p = part.trim();
            if p.is_empty() {
                continue;
            }
            if let Some((a, b)) = p.split_once('-') {
                let start = a.trim().parse::<u16>().unwrap_or(1).clamp(1, total);
                let end = b.trim().parse::<u16>().unwrap_or(total).clamp(start, total);
                groups.push((start, end));
            } else if let Ok(single) = p.parse::<u16>() {
                let s = single.clamp(1, total);
                groups.push((s, s));
            }
        }
        if groups.is_empty() {
            return Err(AppError::InvalidInput(
                "Format rentang tidak valid (contoh: 1-3, 4-6).".into(),
            ));
        }
    } else {
        let step = param.trim().parse::<u16>().unwrap_or(1).max(1);
        let mut start = 1u16;
        while start <= total {
            let end = (start + step - 1).min(total);
            groups.push((start, end));
            start = end + 1;
        }
    }

    let mut created = Vec::with_capacity(groups.len());
    std::fs::create_dir_all(output_dir)?;
    for (idx, (start, end)) in groups.iter().enumerate() {
        let mut out_doc = pdfium
            .create_new_pdf()
            .map_err(|e| AppError::Pdf(format!("Gagal membuat PDF split: {e}")))?;
        let range_str = format!("{start}-{end}");
        out_doc
            .pages_mut()
            .copy_pages_from_document(&src, &range_str, 0)
            .map_err(|e| AppError::Pdf(format!("Gagal menyalin rentang {range_str}: {e}")))?;
        let out_file = Path::new(output_dir).join(format!("{base_name}_part{}.pdf", idx + 1));
        let out_str = out_file.to_string_lossy().to_string();
        out_doc
            .save_to_file(&out_str)
            .map_err(|e| AppError::Pdf(format!("Gagal menyimpan '{out_str}': {e}")))?;
        created.push(out_str);
    }

    Ok(created)
}

fn export_pages_to_images(
    pdfium: &Pdfium,
    source_path: &str,
    format: &str,
    width_px: i32,
    output_dir: &str,
) -> AppResult<Vec<String>> {
    let src = pdfium
        .load_pdf_from_file(source_path, None)
        .map_err(|e| AppError::Pdf(format!("Gagal membuka PDF: {e}")))?;
    let base_name = Path::new(source_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("page");
    let ext = if format.eq_ignore_ascii_case("jpg") || format.eq_ignore_ascii_case("jpeg") {
        "jpg"
    } else {
        "png"
    };
    let clamped_w = width_px.clamp(400, 3600);
    let config = PdfRenderConfig::new().set_target_width(clamped_w);

    let mut out_paths = Vec::with_capacity(src.pages().len() as usize);
    for (idx, page) in src.pages().iter().enumerate() {
        let bmp = page
            .render_with_config(&config)
            .map_err(|e| AppError::Pdf(format!("Gagal render halaman {}: {e}", idx + 1)))?;
        let img = bmp.as_image();
        let out_file = Path::new(output_dir).join(format!("{base_name}_hal_{:03}.{ext}", idx + 1));
        if ext == "jpg" {
            img.to_rgb8()
                .save_with_format(&out_file, image::ImageFormat::Jpeg)
                .map_err(|e| AppError::Pdf(format!("Gagal simpan JPG: {e}")))?;
        } else {
            img.to_rgba8()
                .save_with_format(&out_file, image::ImageFormat::Png)
                .map_err(|e| AppError::Pdf(format!("Gagal simpan PNG: {e}")))?;
        }
        out_paths.push(out_file.to_string_lossy().to_string());
    }

    Ok(out_paths)
}

fn extract_text_file(pdfium: &Pdfium, source_path: &str, output_path: &str) -> AppResult<()> {
    let src = pdfium
        .load_pdf_from_file(source_path, None)
        .map_err(|e| AppError::Pdf(format!("Gagal membuka PDF: {e}")))?;
    let mut all_text = String::new();
    for (idx, page) in src.pages().iter().enumerate() {
        all_text.push_str(&format!("===== Halaman {} =====\r\n", idx + 1));
        if let Ok(tp) = page.text() {
            all_text.push_str(&tp.all());
        }
        all_text.push_str("\r\n\r\n");
    }
    std::fs::write(output_path, all_text)?;
    Ok(())
}

fn unlock_document(
    _pdfium: &Pdfium,
    source_path: &str,
    password: &str,
    output_path: &str,
) -> AppResult<()> {
    let mut doc = lopdf::Document::load(source_path)
        .map_err(|e| AppError::Pdf(format!("Gagal membuka PDF: {e}")))?;
    if doc.is_encrypted() {
        doc.decrypt(password)
            .map_err(|e| AppError::Pdf(format!("Password salah atau gagal dekripsi: {e}")))?;
        doc.trailer.remove(b"Encrypt");
    }
    doc.save(output_path)
        .map_err(|e| AppError::Pdf(format!("Gagal menyimpan PDF tanpa password: {e}")))?;
    Ok(())
}
