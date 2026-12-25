use crate::error::{AppError, AppResult};
use crate::pdf_engine::{BookmarkInput, HighlightInput, WatermarkOptions};
use image::codecs::jpeg::JpegEncoder;
use image::GenericImageView;
use lopdf::content::{Content, Operation};
use lopdf::{dictionary, Document, Object, ObjectId, Stream};
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

fn parse_hex_color(hex: &str) -> [f32; 3] {
    let clean = hex.trim().trim_start_matches('#');
    if clean.len() == 6 {
        if let (Ok(r), Ok(g), Ok(b)) = (
            u8::from_str_radix(&clean[0..2], 16),
            u8::from_str_radix(&clean[2..4], 16),
            u8::from_str_radix(&clean[4..6], 16),
        ) {
            return [r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0];
        }
    }
    [0.5, 0.5, 0.5]
}

fn get_page_mediabox(doc: &Document, page_id: ObjectId) -> (f32, f32, f32, f32) {
    let mut current = Some(page_id);
    while let Some(id) = current {
        if let Ok(dict) = doc.get_dictionary(id) {
            if let Ok(Object::Array(arr)) = dict.get(b"MediaBox") {
                if arr.len() == 4 {
                    let nums: Vec<f32> = arr
                        .iter()
                        .map(|o| match o {
                            Object::Integer(i) => *i as f32,
                            Object::Real(f) => *f,
                            _ => 0.0,
                        })
                        .collect();
                    return (nums[0], nums[1], nums[2], nums[3]);
                }
            }
            current = dict.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
        } else {
            break;
        }
    }
    (0.0, 0.0, 595.0, 842.0)
}

fn ensure_page_resources_dict(doc: &mut Document, page_id: ObjectId) -> AppResult<ObjectId> {
    let page_dict = doc
        .get_dictionary(page_id)
        .map_err(|e| AppError::Pdf(format!("Gagal membaca halaman: {e}")))?;

    if let Ok(res_obj) = page_dict.get(b"Resources") {
        match res_obj {
            Object::Reference(id) => return Ok(*id),
            Object::Dictionary(d) => {
                let d_clone = d.clone();
                let res_id = doc.add_object(Object::Dictionary(d_clone));
                if let Ok(Object::Dictionary(pd)) = doc.get_object_mut(page_id) {
                    pd.set("Resources", Object::Reference(res_id));
                }
                return Ok(res_id);
            }
            _ => {}
        }
    }

    let res_id = doc.add_object(Object::Dictionary(dictionary! {}));
    if let Ok(Object::Dictionary(pd)) = doc.get_object_mut(page_id) {
        pd.set("Resources", Object::Reference(res_id));
    }
    Ok(res_id)
}

pub fn add_watermark(
    source_path: &str,
    output_path: &str,
    opts: &WatermarkOptions,
) -> AppResult<()> {
    if opts.text.trim().is_empty() {
        return Err(AppError::InvalidInput("Teks watermark tidak boleh kosong.".into()));
    }

    let mut doc = Document::load(source_path)
        .map_err(|e| AppError::Pdf(format!("Gagal membuka PDF: {e}")))?;

    let color = parse_hex_color(&opts.color_hex);
    let opacity = opts.opacity.clamp(0.05, 1.0);
    let font_size = opts.font_size.clamp(8.0, 160.0);
    let rad = opts.rotation_deg.to_radians();
    let cos_a = rad.cos();
    let sin_a = rad.sin();

    let gs_id = doc.add_object(dictionary! {
        "Type" => "ExtGState",
        "ca" => opacity,
        "CA" => opacity,
    });

    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica-Bold",
        "Encoding" => "WinAnsiEncoding",
    });

    let page_ids: Vec<ObjectId> = doc.get_pages().into_values().collect();
    for page_id in page_ids {
        let (x0, y0, x1, y1) = get_page_mediabox(&doc, page_id);
        let pw = (x1 - x0).max(100.0);
        let _ph = (y1 - y0).max(100.0);

        let est_text_w = opts.text.len() as f32 * font_size * 0.52;
        let (cx, cy) = match opts.position.as_str() {
            "top" => (x0 + pw * 0.5, y0 + _ph * 0.85),
            "bottom" => (x0 + pw * 0.5, y0 + _ph * 0.15),
            _ => (x0 + pw * 0.5, y0 + _ph * 0.5),
        };
        let tx = cx - (est_text_w * 0.5 * cos_a);
        let ty = cy - (est_text_w * 0.5 * sin_a);

        let res_id = ensure_page_resources_dict(&mut doc, page_id)?;
        if let Ok(Object::Dictionary(res_dict)) = doc.get_object_mut(res_id) {
            if let Ok(Object::Dictionary(fonts)) = res_dict.get_mut(b"Font") {
                fonts.set("F_WM", Object::Reference(font_id));
            } else {
                res_dict.set("Font", dictionary! { "F_WM" => Object::Reference(font_id) });
            }
            if let Ok(Object::Dictionary(gstates)) = res_dict.get_mut(b"ExtGState") {
                gstates.set("GS_WM", Object::Reference(gs_id));
            } else {
                res_dict.set("ExtGState", dictionary! { "GS_WM" => Object::Reference(gs_id) });
            }
        }

        let content = Content {
            operations: vec![
                Operation::new("q", vec![]),
                Operation::new("gs", vec![Object::Name(b"GS_WM".to_vec())]),
                Operation::new("BT", vec![]),
                Operation::new(
                    "Tf",
                    vec![Object::Name(b"F_WM".to_vec()), Object::Real(font_size)],
                ),
                Operation::new(
                    "rg",
                    vec![
                        Object::Real(color[0]),
                        Object::Real(color[1]),
                        Object::Real(color[2]),
                    ],
                ),
                Operation::new(
                    "Tm",
                    vec![
                        Object::Real(cos_a),
                        Object::Real(sin_a),
                        Object::Real(-sin_a),
                        Object::Real(cos_a),
                        Object::Real(tx),
                        Object::Real(ty),
                    ],
                ),
                Operation::new("Tj", vec![Object::string_literal(opts.text.clone())]),
                Operation::new("ET", vec![]),
                Operation::new("Q", vec![]),
            ],
        };

        let encoded = content
            .encode()
            .map_err(|e| AppError::Pdf(format!("Gagal encode stream watermark: {e}")))?;
        let stream_id = doc.add_object(Stream::new(dictionary! {}, encoded));

        if let Ok(Object::Dictionary(pd)) = doc.get_object_mut(page_id) {
            match pd.get_mut(b"Contents") {
                Ok(Object::Array(arr)) => arr.push(Object::Reference(stream_id)),
                Ok(old) => {
                    let prev = old.clone();
                    pd.set("Contents", Object::Array(vec![prev, Object::Reference(stream_id)]));
                }
                Err(_) => {
                    pd.set("Contents", Object::Reference(stream_id));
                }
            }
        }
    }

    doc.save(output_path)
        .map_err(|e| AppError::Pdf(format!("Gagal menyimpan PDF watermark: {e}")))?;
    Ok(())
}

pub fn add_highlights(
    source_path: &str,
    output_path: &str,
    highlights: &[HighlightInput],
) -> AppResult<()> {
    let mut doc = Document::load(source_path)
        .map_err(|e| AppError::Pdf(format!("Gagal membuka PDF: {e}")))?;

    let pages: BTreeMap<u32, ObjectId> = doc.get_pages();

    for hl in highlights {
        let page_num = hl.page_index as u32 + 1;
        let Some(&page_id) = pages.get(&page_num) else {
            continue;
        };
        let (x0, y0, x1, y1) = get_page_mediabox(&doc, page_id);
        let pw = (x1 - x0).max(1.0);
        let ph = (y1 - y0).max(1.0);

        for r in &hl.rects {
            let left = x0 + r.x * pw;
            let right = x0 + (r.x + r.w) * pw;
            let top = y0 + (1.0 - r.y) * ph;
            let bottom = y0 + (1.0 - (r.y + r.h)) * ph;

            let rect_arr = vec![
                Object::Real(left),
                Object::Real(bottom),
                Object::Real(right),
                Object::Real(top),
            ];
            let quad_points = vec![
                Object::Real(left),
                Object::Real(top),
                Object::Real(right),
                Object::Real(top),
                Object::Real(left),
                Object::Real(bottom),
                Object::Real(right),
                Object::Real(bottom),
            ];

            let annot_id = doc.add_object(dictionary! {
                "Type" => "Annot",
                "Subtype" => "Highlight",
                "Rect" => rect_arr,
                "QuadPoints" => quad_points,
                "C" => vec![
                    Object::Real(hl.color_rgb[0]),
                    Object::Real(hl.color_rgb[1]),
                    Object::Real(hl.color_rgb[2]),
                ],
                "CA" => 0.35_f32,
                "F" => 4,
            });

            if let Ok(Object::Dictionary(pd)) = doc.get_object_mut(page_id) {
                match pd.get_mut(b"Annots") {
                    Ok(Object::Array(arr)) => arr.push(Object::Reference(annot_id)),
                    _ => {
                        pd.set("Annots", Object::Array(vec![Object::Reference(annot_id)]));
                    }
                }
            }
        }
    }

    doc.save(output_path)
        .map_err(|e| AppError::Pdf(format!("Gagal menyimpan highlight: {e}")))?;
    Ok(())
}

pub fn save_bookmarks(
    source_path: &str,
    output_path: &str,
    bookmarks: &[BookmarkInput],
) -> AppResult<()> {
    let mut doc = Document::load(source_path)
        .map_err(|e| AppError::Pdf(format!("Gagal membuka PDF: {e}")))?;

    let pages: BTreeMap<u32, ObjectId> = doc.get_pages();
    let catalog_id = doc
        .trailer
        .get(b"Root")
        .and_then(|o| o.as_reference())
        .map_err(|e| AppError::Pdf(format!("Catalog tidak ditemukan: {e}")))?;

    if bookmarks.is_empty() {
        if let Ok(Object::Dictionary(cat)) = doc.get_object_mut(catalog_id) {
            cat.remove(b"Outlines");
        }
        doc.save(output_path)
            .map_err(|e| AppError::Pdf(format!("Gagal menyimpan bookmark: {e}")))?;
        return Ok(());
    }

    let outlines_id = doc.new_object_id();
    let mut item_ids = Vec::with_capacity(bookmarks.len());
    for _ in bookmarks {
        item_ids.push(doc.new_object_id());
    }

    for (i, bm) in bookmarks.iter().enumerate() {
        let page_num = bm.page_index as u32 + 1;
        let page_id = pages
            .get(&page_num)
            .or_else(|| pages.values().next())
            .copied()
            .ok_or_else(|| AppError::Pdf("Dokumen tidak memiliki halaman".into()))?;

        let mut dict = dictionary! {
            "Title" => Object::string_literal(bm.title.clone()),
            "Parent" => Object::Reference(outlines_id),
            "Dest" => Object::Array(vec![
                Object::Reference(page_id),
                Object::Name(b"Fit".to_vec()),
            ]),
        };
        if i > 0 {
            dict.set("Prev", Object::Reference(item_ids[i - 1]));
        }
        if i + 1 < item_ids.len() {
            dict.set("Next", Object::Reference(item_ids[i + 1]));
        }
        doc.objects.insert(item_ids[i], Object::Dictionary(dict));
    }

    let outlines_dict = dictionary! {
        "Type" => "Outlines",
        "First" => Object::Reference(item_ids[0]),
        "Last" => Object::Reference(*item_ids.last().unwrap()),
        "Count" => item_ids.len() as i64,
    };
    doc.objects
        .insert(outlines_id, Object::Dictionary(outlines_dict));

    if let Ok(Object::Dictionary(cat)) = doc.get_object_mut(catalog_id) {
        cat.set("Outlines", Object::Reference(outlines_id));
    }

    doc.save(output_path)
        .map_err(|e| AppError::Pdf(format!("Gagal menyimpan bookmark: {e}")))?;
    Ok(())
}

#[derive(Debug, Serialize)]
pub struct CompressResult {
    pub original_bytes: u64,
    pub compressed_bytes: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PageNumberOptions {
    pub template: String,
    pub font_size: f32,
    pub position: String,
    pub start_page: u16,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SignOptions {
    pub page_index: u16,
    pub png_bytes: Vec<u8>,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PdfMetadata {
    pub title: String,
    pub author: String,
    pub subject: String,
    pub keywords: String,
}

fn append_page_content(doc: &mut Document, page_id: ObjectId, stream_id: ObjectId) {
    if let Ok(Object::Dictionary(pd)) = doc.get_object_mut(page_id) {
        match pd.get_mut(b"Contents") {
            Ok(Object::Array(arr)) => arr.push(Object::Reference(stream_id)),
            Ok(old) => {
                let prev = old.clone();
                pd.set("Contents", Object::Array(vec![prev, Object::Reference(stream_id)]));
            }
            Err(_) => {
                pd.set("Contents", Object::Reference(stream_id));
            }
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ImageToPdfOptions {
    pub page_size: String,
    pub orientation: String,
    pub margin_pt: f32,
}

pub fn images_to_pdf(
    image_paths: &[String],
    output_path: &str,
    options: Option<&ImageToPdfOptions>,
) -> AppResult<()> {
    if image_paths.is_empty() {
        return Err(AppError::InvalidInput("Pilih minimal 1 gambar.".into()));
    }

    let page_size = options.map(|o| o.page_size.as_str()).unwrap_or("fit");
    let orientation = options.map(|o| o.orientation.as_str()).unwrap_or("auto");
    let margin = options.map(|o| o.margin_pt.clamp(0.0, 72.0)).unwrap_or(0.0);

    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let mut page_ids = Vec::with_capacity(image_paths.len());

    for path in image_paths {
        let img = image::open(path)
            .map_err(|e| AppError::Pdf(format!("Gagal membaca gambar '{path}': {e}")))?;
        let (w_px, h_px) = img.dimensions();
        let rgb = img.to_rgb8();

        let mut jpg_buf = Vec::new();
        let mut enc = JpegEncoder::new_with_quality(&mut jpg_buf, 88);
        enc.encode_image(&rgb)
            .map_err(|e| AppError::Pdf(format!("Gagal encode JPEG: {e}")))?;

        let img_id = doc.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => w_px as i64,
                "Height" => h_px as i64,
                "ColorSpace" => "DeviceRGB",
                "BitsPerComponent" => 8,
                "Filter" => "DCTDecode",
            },
            jpg_buf,
        ));

        let aspect = w_px.max(1) as f32 / h_px.max(1) as f32;
        let (pw, ph) = match page_size {
            "a4" | "letter" => {
                let (base_w, base_h) = if page_size == "letter" {
                    (612.0_f32, 792.0_f32)
                } else {
                    (595.28_f32, 841.89_f32)
                };
                let use_landscape = match orientation {
                    "landscape" => true,
                    "portrait" => false,
                    _ => w_px > h_px,
                };
                if use_landscape { (base_h, base_w) } else { (base_w, base_h) }
            }
            _ => {
                let w = (w_px as f32 * 0.75).clamp(200.0, 1200.0);
                (w + margin * 2.0, (w / aspect) + margin * 2.0)
            }
        };

        let avail_w = (pw - margin * 2.0).max(50.0);
        let avail_h = (ph - margin * 2.0).max(50.0);
        let (draw_w, draw_h) = if avail_w / avail_h > aspect {
            (avail_h * aspect, avail_h)
        } else {
            (avail_w, avail_w / aspect)
        };
        let draw_x = (pw - draw_w) * 0.5;
        let draw_y = (ph - draw_h) * 0.5;

        let content = Content {
            operations: vec![
                Operation::new("q", vec![]),
                Operation::new(
                    "cm",
                    vec![
                        Object::Real(draw_w),
                        Object::Real(0.0),
                        Object::Real(0.0),
                        Object::Real(draw_h),
                        Object::Real(draw_x),
                        Object::Real(draw_y),
                    ],
                ),
                Operation::new("Do", vec![Object::Name(b"Im0".to_vec())]),
                Operation::new("Q", vec![]),
            ],
        };
        let content_bytes = content
            .encode()
            .map_err(|e| AppError::Pdf(format!("Gagal encode halaman gambar: {e}")))?;
        let content_id = doc.add_object(Stream::new(dictionary! {}, content_bytes));

        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_id),
            "MediaBox" => vec![
                Object::Real(0.0),
                Object::Real(0.0),
                Object::Real(pw),
                Object::Real(ph),
            ],
            "Resources" => dictionary! {
                "XObject" => dictionary! { "Im0" => Object::Reference(img_id) }
            },
            "Contents" => Object::Reference(content_id),
        });
        page_ids.push(Object::Reference(page_id));
    }

    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => page_ids.clone(),
            "Count" => page_ids.len() as i64,
        }),
    );

    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => Object::Reference(pages_id),
    });
    doc.trailer.set("Root", Object::Reference(catalog_id));
    doc.compress();
    doc.save(output_path)
        .map_err(|e| AppError::Pdf(format!("Gagal menyimpan PDF: {e}")))?;

    Ok(())
}

pub fn compress_pdf(
    source_path: &str,
    output_path: &str,
    level: &str,
) -> AppResult<CompressResult> {
    let original_bytes = std::fs::metadata(source_path)?.len();
    let mut doc = Document::load(source_path)
        .map_err(|e| AppError::Pdf(format!("Gagal membuka PDF: {e}")))?;

    let (quality, max_dim) = match level {
        "high" => (48u8, 1100u32),
        "low" => (82u8, 2200u32),
        _ => (65u8, 1500u32),
    };

    let obj_ids: Vec<ObjectId> = doc.objects.keys().copied().collect();
    for id in obj_ids {
        let is_jpeg_image = if let Ok(Object::Stream(stream)) = doc.get_object(id) {
            let is_img = stream
                .dict
                .get(b"Subtype")
                .and_then(|o| o.as_name())
                .map(|n| n == b"Image")
                .unwrap_or(false);
            let is_dct = stream
                .dict
                .get(b"Filter")
                .and_then(|o| o.as_name())
                .map(|n| n == b"DCTDecode")
                .unwrap_or(false);
            let has_smask = stream.dict.has(b"SMask");
            is_img && is_dct && !has_smask && stream.content.len() > 24_000
        } else {
            false
        };

        if is_jpeg_image {
            if let Ok(Object::Stream(stream)) = doc.get_object_mut(id) {
                if let Ok(img) = image::load_from_memory_with_format(
                    &stream.content,
                    image::ImageFormat::Jpeg,
                ) {
                    let (w, h) = img.dimensions();
                    let resized = if w > max_dim || h > max_dim {
                        img.resize(max_dim, max_dim, image::imageops::FilterType::Triangle)
                    } else {
                        img
                    };
                    let (nw, nh) = resized.dimensions();
                    let rgb = resized.to_rgb8();
                    let mut out_jpg = Vec::new();
                    let mut enc = JpegEncoder::new_with_quality(&mut out_jpg, quality);
                    if enc.encode_image(&rgb).is_ok() && out_jpg.len() < stream.content.len() {
                        stream.content = out_jpg;
                        stream.dict.set("Width", nw as i64);
                        stream.dict.set("Height", nh as i64);
                        stream.dict.set("ColorSpace", "DeviceRGB");
                        stream.dict.set("BitsPerComponent", 8);
                        stream.dict.set("Length", stream.content.len() as i64);
                    }
                }
            }
        }
    }

    doc.prune_objects();
    doc.delete_zero_length_streams();
    doc.compress();
    doc.save(output_path)
        .map_err(|e| AppError::Pdf(format!("Gagal menyimpan PDF terkompresi: {e}")))?;

    let compressed_bytes = std::fs::metadata(output_path)?.len();
    Ok(CompressResult {
        original_bytes,
        compressed_bytes,
    })
}

pub fn add_page_numbers(
    source_path: &str,
    output_path: &str,
    opts: &PageNumberOptions,
) -> AppResult<()> {
    let mut doc = Document::load(source_path)
        .map_err(|e| AppError::Pdf(format!("Gagal membuka PDF: {e}")))?;

    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    });

    let pages: BTreeMap<u32, ObjectId> = doc.get_pages();
    let total = pages.len();
    let font_size = opts.font_size.clamp(7.0, 48.0);
    let start_idx = opts.start_page.max(1) as usize;

    for (idx, (_, page_id)) in pages.into_iter().enumerate() {
        let page_num = idx + 1;
        if page_num < start_idx {
            continue;
        }
        let (x0, y0, x1, y1) = get_page_mediabox(&doc, page_id);
        let pw = (x1 - x0).max(100.0);
        let _ph = (y1 - y0).max(100.0);

        let label = opts
            .template
            .replace("{n}", &page_num.to_string())
            .replace("{total}", &total.to_string());
        let est_w = label.len() as f32 * font_size * 0.48;

        let (tx, ty) = match opts.position.as_str() {
            "bottom-left" => (x0 + 36.0, y0 + 24.0),
            "bottom-right" => (x1 - est_w - 36.0, y0 + 24.0),
            "top-center" => (x0 + (pw - est_w) * 0.5, y1 - 30.0),
            "top-right" => (x1 - est_w - 36.0, y1 - 30.0),
            _ => (x0 + (pw - est_w) * 0.5, y0 + 24.0),
        };

        let res_id = ensure_page_resources_dict(&mut doc, page_id)?;
        if let Ok(Object::Dictionary(res_dict)) = doc.get_object_mut(res_id) {
            if let Ok(Object::Dictionary(fonts)) = res_dict.get_mut(b"Font") {
                fonts.set("F_PG", Object::Reference(font_id));
            } else {
                res_dict.set("Font", dictionary! { "F_PG" => Object::Reference(font_id) });
            }
        }

        let content = Content {
            operations: vec![
                Operation::new("q", vec![]),
                Operation::new("BT", vec![]),
                Operation::new(
                    "Tf",
                    vec![Object::Name(b"F_PG".to_vec()), Object::Real(font_size)],
                ),
                Operation::new(
                    "rg",
                    vec![Object::Real(0.2), Object::Real(0.2), Object::Real(0.2)],
                ),
                Operation::new("Td", vec![Object::Real(tx), Object::Real(ty)]),
                Operation::new("Tj", vec![Object::string_literal(label)]),
                Operation::new("ET", vec![]),
                Operation::new("Q", vec![]),
            ],
        };
        let encoded = content
            .encode()
            .map_err(|e| AppError::Pdf(format!("Gagal encode nomor halaman: {e}")))?;
        let stream_id = doc.add_object(Stream::new(dictionary! {}, encoded));
        append_page_content(&mut doc, page_id, stream_id);
    }

    doc.save(output_path)
        .map_err(|e| AppError::Pdf(format!("Gagal menyimpan nomor halaman: {e}")))?;
    Ok(())
}

pub fn sign_pdf(source_path: &str, output_path: &str, opts: &SignOptions) -> AppResult<()> {
    let mut doc = Document::load(source_path)
        .map_err(|e| AppError::Pdf(format!("Gagal membuka PDF: {e}")))?;

    let pages: BTreeMap<u32, ObjectId> = doc.get_pages();
    let page_num = opts.page_index as u32 + 1;
    let &page_id = pages
        .get(&page_num)
        .ok_or_else(|| AppError::InvalidInput("Halaman tanda tangan tidak valid.".into()))?;

    let img = image::load_from_memory(&opts.png_bytes)
        .map_err(|e| AppError::Pdf(format!("Gagal membaca gambar tanda tangan: {e}")))?;
    let (w_px, h_px) = img.dimensions();
    let rgba = img.to_rgba8();

    let mut rgb_raw = Vec::with_capacity((w_px * h_px * 3) as usize);
    let mut alpha_raw = Vec::with_capacity((w_px * h_px) as usize);
    for p in rgba.pixels() {
        rgb_raw.extend_from_slice(&p.0[0..3]);
        alpha_raw.push(p.0[3]);
    }

    let mut smask_stream = Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Image",
            "Width" => w_px as i64,
            "Height" => h_px as i64,
            "ColorSpace" => "DeviceGray",
            "BitsPerComponent" => 8,
        },
        alpha_raw,
    );
    let _ = smask_stream.compress();
    let smask_id = doc.add_object(smask_stream);

    let mut sig_stream = Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Image",
            "Width" => w_px as i64,
            "Height" => h_px as i64,
            "ColorSpace" => "DeviceRGB",
            "BitsPerComponent" => 8,
            "SMask" => Object::Reference(smask_id),
        },
        rgb_raw,
    );
    let _ = sig_stream.compress();
    let sig_id = doc.add_object(sig_stream);

    let res_id = ensure_page_resources_dict(&mut doc, page_id)?;
    if let Ok(Object::Dictionary(res_dict)) = doc.get_object_mut(res_id) {
        if let Ok(Object::Dictionary(xobjs)) = res_dict.get_mut(b"XObject") {
            xobjs.set("ImSig", Object::Reference(sig_id));
        } else {
            res_dict.set("XObject", dictionary! { "ImSig" => Object::Reference(sig_id) });
        }
    }

    let (x0, y0, x1, y1) = get_page_mediabox(&doc, page_id);
    let pw = (x1 - x0).max(100.0);
    let ph = (y1 - y0).max(100.0);
    let draw_w = opts.w.clamp(0.05, 0.9) * pw;
    let draw_h = opts.h.clamp(0.03, 0.9) * ph;
    let draw_x = x0 + opts.x.clamp(0.0, 0.95) * pw;
    let draw_y = y0 + (1.0 - opts.y.clamp(0.0, 0.95) - opts.h.clamp(0.03, 0.9)) * ph;

    let content = Content {
        operations: vec![
            Operation::new("q", vec![]),
            Operation::new(
                "cm",
                vec![
                    Object::Real(draw_w),
                    Object::Real(0.0),
                    Object::Real(0.0),
                    Object::Real(draw_h),
                    Object::Real(draw_x),
                    Object::Real(draw_y),
                ],
            ),
            Operation::new("Do", vec![Object::Name(b"ImSig".to_vec())]),
            Operation::new("Q", vec![]),
        ],
    };
    let encoded = content
        .encode()
        .map_err(|e| AppError::Pdf(format!("Gagal encode tanda tangan: {e}")))?;
    let stream_id = doc.add_object(Stream::new(dictionary! {}, encoded));
    append_page_content(&mut doc, page_id, stream_id);

    doc.save(output_path)
        .map_err(|e| AppError::Pdf(format!("Gagal menyimpan PDF bertanda tangan: {e}")))?;
    Ok(())
}

pub fn get_metadata(source_path: &str) -> AppResult<PdfMetadata> {
    let doc = Document::load(source_path)
        .map_err(|e| AppError::Pdf(format!("Gagal membuka PDF: {e}")))?;
    let read_str = |key: &[u8]| -> String {
        doc.trailer
            .get(b"Info")
            .and_then(|o| o.as_reference())
            .and_then(|id| doc.get_dictionary(id))
            .and_then(|d| d.get(key))
            .and_then(|o| o.as_str())
            .map(|b| String::from_utf8_lossy(b).to_string())
            .unwrap_or_default()
    };
    Ok(PdfMetadata {
        title: read_str(b"Title"),
        author: read_str(b"Author"),
        subject: read_str(b"Subject"),
        keywords: read_str(b"Keywords"),
    })
}

pub fn save_metadata(
    source_path: &str,
    output_path: &str,
    meta: &PdfMetadata,
) -> AppResult<()> {
    let mut doc = Document::load(source_path)
        .map_err(|e| AppError::Pdf(format!("Gagal membuka PDF: {e}")))?;
    let info_id = if let Ok(id) = doc.trailer.get(b"Info").and_then(|o| o.as_reference()) {
        id
    } else {
        let id = doc.add_object(dictionary! {});
        doc.trailer.set("Info", Object::Reference(id));
        id
    };

    if let Ok(Object::Dictionary(info)) = doc.get_object_mut(info_id) {
        info.set("Title", Object::string_literal(meta.title.clone()));
        info.set("Author", Object::string_literal(meta.author.clone()));
        info.set("Subject", Object::string_literal(meta.subject.clone()));
        info.set("Keywords", Object::string_literal(meta.keywords.clone()));
        info.set("Producer", Object::string_literal("Rust-PDF by Mas Fuad"));
    }

    doc.save(output_path)
        .map_err(|e| AppError::Pdf(format!("Gagal menyimpan metadata: {e}")))?;
    Ok(())
}

// Standard PDF RC4-128 (V=2, R=3) Password Encryption
const PDF_PADDING: [u8; 32] = [
    0x28, 0xBF, 0x4E, 0x5E, 0x4E, 0x75, 0x8A, 0x41, 0x64, 0x00, 0x4E, 0x56, 0xFF, 0xFA, 0x01, 0x08,
    0x2E, 0x2E, 0x00, 0xB6, 0xD0, 0x68, 0x3E, 0x80, 0x2F, 0x0C, 0xA9, 0xFE, 0x64, 0x53, 0x69, 0x7A,
];

fn pad_password(pw: &str) -> [u8; 32] {
    let mut out = PDF_PADDING;
    let bytes = pw.as_bytes();
    let n = bytes.len().min(32);
    out[..n].copy_from_slice(&bytes[..n]);
    if n < 32 {
        out[n..].copy_from_slice(&PDF_PADDING[..(32 - n)]);
    }
    out
}

fn rc4_crypt(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut s: [u8; 256] = core::array::from_fn(|i| i as u8);
    let mut j: usize = 0;
    for i in 0..256 {
        j = (j + s[i] as usize + key[i % key.len()] as usize) & 0xff;
        s.swap(i, j);
    }
    let mut out = Vec::with_capacity(data.len());
    let (mut i, mut j) = (0usize, 0usize);
    for &b in data {
        i = (i + 1) & 0xff;
        j = (j + s[i] as usize) & 0xff;
        s.swap(i, j);
        let k = s[(s[i] as usize + s[j] as usize) & 0xff];
        out.push(b ^ k);
    }
    out
}

pub fn protect_pdf(
    source_path: &str,
    output_path: &str,
    user_password: &str,
    owner_password: &str,
) -> AppResult<()> {
    if user_password.is_empty() && owner_password.is_empty() {
        return Err(AppError::InvalidInput("Password tidak boleh kosong.".into()));
    }

    let mut doc = Document::load(source_path)
        .map_err(|e| AppError::Pdf(format!("Gagal membuka PDF: {e}")))?;

    let owner_pw = if owner_password.is_empty() {
        user_password
    } else {
        owner_password
    };
    let doc_id_bytes: [u8; 16] = [
        0x52, 0x75, 0x73, 0x74, 0x50, 0x44, 0x46, 0x4d, 0x61, 0x73, 0x46, 0x75, 0x61, 0x64, 0x30,
        0x31,
    ];
    let perm_p: i32 = -3904;

    // Step 1: Compute Owner key (/O)
    let mut o_hash = Md5::digest(pad_password(owner_pw)).to_vec();
    for _ in 0..50 {
        o_hash = Md5::digest(&o_hash[..16]).to_vec();
    }
    let mut o_val = pad_password(user_password).to_vec();
    for i in 0..20u8 {
        let iter_key: Vec<u8> = o_hash[..16].iter().map(|b| b ^ i).collect();
        o_val = rc4_crypt(&iter_key, &o_val);
    }

    // Step 2: Compute File Encryption Key
    let mut hasher = Md5::new();
    hasher.update(pad_password(user_password));
    hasher.update(&o_val);
    hasher.update(perm_p.to_le_bytes());
    hasher.update(doc_id_bytes);
    let mut file_key = hasher.finalize().to_vec();
    for _ in 0..50 {
        file_key = Md5::digest(&file_key[..16]).to_vec();
    }
    let file_key = &file_key[..16];

    // Step 3: Compute User key (/U)
    let mut u_hasher = Md5::new();
    u_hasher.update(PDF_PADDING);
    u_hasher.update(doc_id_bytes);
    let mut u_val = rc4_crypt(file_key, &u_hasher.finalize());
    for i in 1..20u8 {
        let iter_key: Vec<u8> = file_key.iter().map(|b| b ^ i).collect();
        u_val = rc4_crypt(&iter_key, &u_val);
    }
    u_val.extend_from_slice(&[0u8; 16]);

    // Step 4: Encrypt all String & Stream objects
    fn encrypt_obj_strings(key: &[u8], obj: &mut Object) {
        match obj {
            Object::String(bytes, _) => {
                *bytes = rc4_crypt(key, bytes);
            }
            Object::Array(arr) => {
                for item in arr.iter_mut() {
                    encrypt_obj_strings(key, item);
                }
            }
            Object::Dictionary(dict) => {
                for (_, val) in dict.iter_mut() {
                    encrypt_obj_strings(key, val);
                }
            }
            Object::Stream(stream) => {
                for (_, val) in stream.dict.iter_mut() {
                    encrypt_obj_strings(key, val);
                }
                stream.content = rc4_crypt(key, &stream.content);
                stream.dict.set("Length", stream.content.len() as i64);
            }
            _ => {}
        }
    }

    let ids: Vec<ObjectId> = doc.objects.keys().copied().collect();
    for id in ids {
        let mut key_in = Vec::with_capacity(21);
        key_in.extend_from_slice(file_key);
        key_in.extend_from_slice(&(id.0 as u32).to_le_bytes()[..3]);
        key_in.extend_from_slice(&(id.1 as u16).to_le_bytes());
        let obj_key = Md5::digest(&key_in);
        if let Some(obj) = doc.objects.get_mut(&id) {
            encrypt_obj_strings(&obj_key[..16], obj);
        }
    }

    let encrypt_id = doc.add_object(dictionary! {
        "Filter" => "Standard",
        "V" => 2,
        "R" => 3,
        "Length" => 128,
        "P" => perm_p,
        "O" => Object::string_literal(o_val),
        "U" => Object::string_literal(u_val),
    });

    doc.trailer.set("Encrypt", Object::Reference(encrypt_id));
    doc.trailer.set(
        "ID",
        Object::Array(vec![
            Object::string_literal(doc_id_bytes.to_vec()),
            Object::string_literal(doc_id_bytes.to_vec()),
        ]),
    );

    doc.save(output_path)
        .map_err(|e| AppError::Pdf(format!("Gagal menyimpan PDF terenkripsi: {e}")))?;
    Ok(())
}
