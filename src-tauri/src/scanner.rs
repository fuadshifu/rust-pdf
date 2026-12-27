use crate::error::{AppError, AppResult};
use image::codecs::jpeg::JpegEncoder;
use image::{DynamicImage, GenericImageView, Rgb, RgbImage};
use lopdf::content::{Content, Operation};
use lopdf::{dictionary, Document, Object, Stream};

/// Solve 8x8 linear system Ax = b via Gaussian elimination with partial pivoting.
fn solve_linear_8x8(mut a: [[f64; 9]; 8]) -> Option<[f64; 8]> {
    for col in 0..8 {
        let mut pivot_row = col;
        let mut max_val = a[col][col].abs();
        for row in (col + 1)..8 {
            let v = a[row][col].abs();
            if v > max_val {
                max_val = v;
                pivot_row = row;
            }
        }
        if max_val < 1e-12 {
            return None;
        }
        a.swap(col, pivot_row);
        let div = a[col][col];
        for j in col..9 {
            a[col][j] /= div;
        }
        for row in 0..8 {
            if row == col {
                continue;
            }
            let factor = a[row][col];
            for j in col..9 {
                a[row][j] -= factor * a[col][j];
            }
        }
    }
    Some([
        a[0][8], a[1][8], a[2][8], a[3][8], a[4][8], a[5][8], a[6][8], a[7][8],
    ])
}

/// Compute homography mapping dst (u,v) -> src (x,y).
fn compute_inv_homography(dst: [(f64, f64); 4], src: [(f64, f64); 4]) -> Option<[f64; 8]> {
    let mut mat = [[0.0_f64; 9]; 8];
    for i in 0..4 {
        let (u, v) = dst[i];
        let (x, y) = src[i];
        mat[2 * i] = [u, v, 1.0, 0.0, 0.0, 0.0, -u * x, -v * x, x];
        mat[2 * i + 1] = [0.0, 0.0, 0.0, u, v, 1.0, -u * y, -v * y, y];
    }
    solve_linear_8x8(mat)
}

fn perspective_warp(img: &RgbImage, corners_norm: [[f32; 2]; 4]) -> RgbImage {
    let (sw, sh) = img.dimensions();
    let src = [
        (corners_norm[0][0].clamp(0.0, 1.0) as f64 * (sw - 1) as f64, corners_norm[0][1].clamp(0.0, 1.0) as f64 * (sh - 1) as f64),
        (corners_norm[1][0].clamp(0.0, 1.0) as f64 * (sw - 1) as f64, corners_norm[1][1].clamp(0.0, 1.0) as f64 * (sh - 1) as f64),
        (corners_norm[2][0].clamp(0.0, 1.0) as f64 * (sw - 1) as f64, corners_norm[2][1].clamp(0.0, 1.0) as f64 * (sh - 1) as f64),
        (corners_norm[3][0].clamp(0.0, 1.0) as f64 * (sw - 1) as f64, corners_norm[3][1].clamp(0.0, 1.0) as f64 * (sh - 1) as f64),
    ];

    let dist = |a: (f64, f64), b: (f64, f64)| ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt();
    let out_w = ((dist(src[0], src[1]) + dist(src[3], src[2])) * 0.5).round().clamp(100.0, 2600.0) as u32;
    let out_h = ((dist(src[0], src[3]) + dist(src[1], src[2])) * 0.5).round().clamp(100.0, 3400.0) as u32;

    let dst = [
        (0.0, 0.0),
        ((out_w - 1) as f64, 0.0),
        ((out_w - 1) as f64, (out_h - 1) as f64),
        (0.0, (out_h - 1) as f64),
    ];

    let Some(h) = compute_inv_homography(dst, src) else {
        return img.clone();
    };

    let mut out = RgbImage::new(out_w, out_h);
    let max_x = (sw - 1) as f64;
    let max_y = (sh - 1) as f64;

    for v in 0..out_h {
        let vf = v as f64;
        for u in 0..out_w {
            let uf = u as f64;
            let denom = h[6] * uf + h[7] * vf + 1.0;
            if denom.abs() < 1e-9 {
                continue;
            }
            let sx = ((h[0] * uf + h[1] * vf + h[2]) / denom).clamp(0.0, max_x);
            let sy = ((h[3] * uf + h[4] * vf + h[5]) / denom).clamp(0.0, max_y);

            let x0 = sx.floor() as u32;
            let y0 = sy.floor() as u32;
            let x1 = (x0 + 1).min(sw - 1);
            let y1 = (y0 + 1).min(sh - 1);
            let fx = sx - x0 as f64;
            let fy = sy - y0 as f64;

            let p00 = img.get_pixel(x0, y0).0;
            let p10 = img.get_pixel(x1, y0).0;
            let p01 = img.get_pixel(x0, y1).0;
            let p11 = img.get_pixel(x1, y1).0;

            let mut rgb = [0u8; 3];
            for c in 0..3 {
                let val = (1.0 - fx) * (1.0 - fy) * p00[c] as f64
                    + fx * (1.0 - fy) * p10[c] as f64
                    + (1.0 - fx) * fy * p01[c] as f64
                    + fx * fy * p11[c] as f64;
                rgb[c] = val.round().clamp(0.0, 255.0) as u8;
            }
            out.put_pixel(u, v, Rgb(rgb));
        }
    }
    out
}

fn apply_document_filter(img: &mut RgbImage, filter: &str) {
    let (w, h) = img.dimensions();
    match filter {
        "grayscale" => {
            for p in img.pixels_mut() {
                let luma = (0.299 * p[0] as f32 + 0.587 * p[1] as f32 + 0.114 * p[2] as f32)
                    .clamp(0.0, 255.0);
                // Contrast stretch for clean document look
                let stretched = ((luma - 28.0) * 1.24).clamp(0.0, 255.0) as u8;
                *p = Rgb([stretched, stretched, stretched]);
            }
        }
        "magic" => {
            for p in img.pixels_mut() {
                let r = p[0] as f32;
                let g = p[1] as f32;
                let b = p[2] as f32;
                let luma = 0.299 * r + 0.587 * g + 0.114 * b;
                if luma > 165.0 {
                    // Lift paper background toward clean white
                    let factor = ((luma - 165.0) / 90.0).clamp(0.0, 1.0);
                    let nr = (r + (255.0 - r) * factor * 0.85).clamp(0.0, 255.0) as u8;
                    let ng = (g + (255.0 - g) * factor * 0.85).clamp(0.0, 255.0) as u8;
                    let nb = (b + (255.0 - b) * factor * 0.85).clamp(0.0, 255.0) as u8;
                    *p = Rgb([nr, ng, nb]);
                } else {
                    // Deepen ink & boost contrast
                    let nr = ((r - 20.0) * 1.15).clamp(0.0, 255.0) as u8;
                    let ng = ((g - 20.0) * 1.15).clamp(0.0, 255.0) as u8;
                    let nb = ((b - 20.0) * 1.15).clamp(0.0, 255.0) as u8;
                    *p = Rgb([nr, ng, nb]);
                }
            }
        }
        "bw" => {
            // Fast O(W*H) integral-image adaptive threshold
            let iw = w as usize + 1;
            let ih = h as usize + 1;
            let mut integral = vec![0u64; iw * ih];
            for y in 0..h as usize {
                let mut row_sum = 0u64;
                for x in 0..w as usize {
                    let p = img.get_pixel(x as u32, y as u32).0;
                    let luma = ((299 * p[0] as u64 + 587 * p[1] as u64 + 114 * p[2] as u64) / 1000) as u64;
                    row_sum += luma;
                    integral[(y + 1) * iw + (x + 1)] = integral[y * iw + (x + 1)] + row_sum;
                }
            }
            let radius = (w.min(h) as usize / 28).clamp(8, 28);
            for y in 0..h as usize {
                let y0 = y.saturating_sub(radius);
                let y1 = (y + radius + 1).min(h as usize);
                for x in 0..w as usize {
                    let x0 = x.saturating_sub(radius);
                    let x1 = (x + radius + 1).min(w as usize);
                    let area = ((x1 - x0) * (y1 - y0)) as u64;
                    let sum = integral[y1 * iw + x1]
                        + integral[y0 * iw + x0]
                        - integral[y0 * iw + x1]
                        - integral[y1 * iw + x0];
                    let mean = sum / area.max(1);
                    let p = img.get_pixel(x as u32, y as u32).0;
                    let luma = (299 * p[0] as u64 + 587 * p[1] as u64 + 114 * p[2] as u64) / 1000;
                    let v = if luma + 12 < mean { 0u8 } else { 255u8 };
                    img.put_pixel(x as u32, y as u32, Rgb([v, v, v]));
                }
            }
        }
        _ => {}
    }
}

pub fn process_scan_image(
    image_bytes: &[u8],
    corners: Option<[[f32; 2]; 4]>,
    filter: &str,
    rotation_deg: i32,
) -> AppResult<Vec<u8>> {
    let mut dyn_img = image::load_from_memory(image_bytes)
        .map_err(|e| AppError::Pdf(format!("Gagal membaca foto scan: {e}")))?;

    dyn_img = match rotation_deg.rem_euclid(360) {
        90 => dyn_img.rotate90(),
        180 => dyn_img.rotate180(),
        270 => dyn_img.rotate270(),
        _ => dyn_img,
    };

    // Cap overly huge phone photos to max 2200px for fast processing
    if dyn_img.width() > 2200 || dyn_img.height() > 2200 {
        dyn_img = dyn_img.resize(2200, 2200, image::imageops::FilterType::Triangle);
    }

    let mut rgb = dyn_img.to_rgb8();
    if let Some(c) = corners {
        rgb = perspective_warp(&rgb, c);
    }
    apply_document_filter(&mut rgb, filter);

    let mut out = Vec::new();
    let mut enc = JpegEncoder::new_with_quality(&mut out, 88);
    enc.encode_image(&rgb)
        .map_err(|e| AppError::Pdf(format!("Gagal encode hasil scan: {e}")))?;
    Ok(out)
}

pub fn id_card_to_pdf(
    front_bytes: &[u8],
    back_bytes: &[u8],
    output_path: &str,
) -> AppResult<()> {
    let front = image::load_from_memory(front_bytes)
        .map_err(|e| AppError::Pdf(format!("Gagal membaca foto sisi depan: {e}")))?;
    let back = image::load_from_memory(back_bytes)
        .map_err(|e| AppError::Pdf(format!("Gagal membaca foto sisi belakang: {e}")))?;

    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();

    let embed_img = |doc: &mut Document, img: DynamicImage| -> AppResult<(lopdf::ObjectId, f32, f32)> {
        let (w, h) = img.dimensions();
        let rgb = img.to_rgb8();
        let mut jpg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpg, 90)
            .encode_image(&rgb)
            .map_err(|e| AppError::Pdf(format!("Gagal encode gambar KTP: {e}")))?;
        let id = doc.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => w as i64,
                "Height" => h as i64,
                "ColorSpace" => "DeviceRGB",
                "BitsPerComponent" => 8,
                "Filter" => "DCTDecode",
            },
            jpg,
        ));
        Ok((id, w as f32, h as f32))
    };

    let (f_id, fw, fh) = embed_img(&mut doc, front)?;
    let (b_id, bw, bh) = embed_img(&mut doc, back)?;

    // A4 Portrait: 595.28 x 841.89 pt, standard ID card ratio ~85.6x54mm (~242x153pt)
    let pw = 595.28_f32;
    let ph = 841.89_f32;
    let card_w = 280.0_f32;
    let f_h = card_w * (fh / fw.max(1.0));
    let b_h = card_w * (bh / bw.max(1.0));
    let cx = (pw - card_w) * 0.5;

    let content = Content {
        operations: vec![
            Operation::new("q", vec![]),
            Operation::new(
                "cm",
                vec![
                    Object::Real(card_w),
                    Object::Real(0.0),
                    Object::Real(0.0),
                    Object::Real(f_h),
                    Object::Real(cx),
                    Object::Real(ph * 0.55),
                ],
            ),
            Operation::new("Do", vec![Object::Name(b"ImFront".to_vec())]),
            Operation::new("Q", vec![]),
            Operation::new("q", vec![]),
            Operation::new(
                "cm",
                vec![
                    Object::Real(card_w),
                    Object::Real(0.0),
                    Object::Real(0.0),
                    Object::Real(b_h),
                    Object::Real(cx),
                    Object::Real(ph * 0.20),
                ],
            ),
            Operation::new("Do", vec![Object::Name(b"ImBack".to_vec())]),
            Operation::new("Q", vec![]),
        ],
    };

    let content_id = doc.add_object(Stream::new(
        dictionary! {},
        content.encode().map_err(|e| AppError::Pdf(format!("Gagal encode KTP PDF: {e}")))?,
    ));

    let page_id = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => Object::Reference(pages_id),
        "MediaBox" => vec![Object::Real(0.0), Object::Real(0.0), Object::Real(pw), Object::Real(ph)],
        "Resources" => dictionary! {
            "XObject" => dictionary! {
                "ImFront" => Object::Reference(f_id),
                "ImBack" => Object::Reference(b_id),
            }
        },
        "Contents" => Object::Reference(content_id),
    });

    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![Object::Reference(page_id)],
            "Count" => 1_i64,
        }),
    );

    let cat_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => Object::Reference(pages_id),
    });
    doc.trailer.set("Root", Object::Reference(cat_id));
    doc.save(output_path)
        .map_err(|e| AppError::Pdf(format!("Gagal menyimpan PDF KTP: {e}")))?;
    Ok(())
}
