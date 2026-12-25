#[cfg(test)]
mod tests {
    use crate::pdf_engine::{BookmarkInput, HighlightInput, NormalizedRect, PageOp, PdfEngine, WatermarkOptions};
    use crate::pdf_ops::{
        add_highlights, add_page_numbers, add_watermark, compress_pdf, get_metadata,
        images_to_pdf, protect_pdf, save_bookmarks, save_metadata, sign_pdf, PageNumberOptions,
        PdfMetadata, SignOptions,
    };
    use image::{ImageBuffer, Rgba};
    use lopdf::content::{Content, Operation};
    use lopdf::{dictionary, Document, Object, Stream};
    use std::path::PathBuf;

    fn test_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join("rust_pdf_audit_tests").join(name);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn create_sample_pdf(path: &PathBuf, texts: &[&str]) {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
            "Encoding" => "WinAnsiEncoding",
        });

        let mut kids = Vec::new();
        for txt in texts {
            let content = Content {
                operations: vec![
                    Operation::new("BT", vec![]),
                    Operation::new("Tf", vec![Object::Name(b"F1".to_vec()), Object::Real(14.0)]),
                    Operation::new("Td", vec![Object::Real(72.0), Object::Real(720.0)]),
                    Operation::new("Tj", vec![Object::string_literal((*txt).to_string())]),
                    Operation::new("ET", vec![]),
                ],
            };
            let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode().unwrap()));
            let page_id = doc.add_object(dictionary! {
                "Type" => "Page",
                "Parent" => Object::Reference(pages_id),
                "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
                "Resources" => dictionary! { "Font" => dictionary! { "F1" => Object::Reference(font_id) } },
                "Contents" => Object::Reference(content_id),
            });
            kids.push(Object::Reference(page_id));
        }

        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => kids.clone(),
                "Count" => kids.len() as i64,
            }),
        );
        let cat_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => Object::Reference(pages_id),
        });
        doc.trailer.set("Root", Object::Reference(cat_id));
        doc.save(path).unwrap();
    }

    #[test]
    fn full_pdf_pipeline_audit() {
        let dir = test_dir("full_pipeline");
        let engine = PdfEngine::new().expect("PDFium engine must initialize");

        let pdf_a = dir.join("doc_a.pdf");
        let pdf_b = dir.join("doc_b.pdf");
        create_sample_pdf(&pdf_a, &["Hello Alpha Page 1", "Hello Alpha Page 2", "Hello Alpha Page 3"]);
        create_sample_pdf(&pdf_b, &["Beta Page 1"]);

        let a_str = pdf_a.to_string_lossy().to_string();
        let b_str = pdf_b.to_string_lossy().to_string();

        // 1. Open, Render PNG, Search, Extract Segments
        let info = engine.open(a_str.clone(), None).unwrap();
        assert_eq!(info.page_count, 3);
        let png = engine.render_page(info.doc_id.clone(), 0, 800, 90).unwrap();
        assert_eq!(&png[0..4], b"\x89PNG");
        let matches = engine.search_text(info.doc_id.clone(), "Alpha".into()).unwrap();
        assert_eq!(matches.len(), 3);
        let segs = engine.get_page_text(info.doc_id.clone(), 0).unwrap();
        assert!(!segs.is_empty());
        engine.close(info.doc_id).unwrap();

        // 2. Combine PDFs
        let combined = dir.join("combined.pdf");
        let comb_str = combined.to_string_lossy().to_string();
        engine.combine_pdfs(vec![a_str.clone(), b_str.clone()], comb_str.clone()).unwrap();
        let comb_info = engine.open(comb_str.clone(), None).unwrap();
        assert_eq!(comb_info.page_count, 4);
        engine.close(comb_info.doc_id).unwrap();

        // 3. Organize Pages (Reorder, Rotate, Insert)
        let organized = dir.join("organized.pdf");
        let org_str = organized.to_string_lossy().to_string();
        engine
            .save_organized_pages(
                a_str.clone(),
                vec![
                    PageOp { source_path: None, page_index: 2, rotation_deg: 90 },
                    PageOp { source_path: Some(b_str.clone()), page_index: 0, rotation_deg: 0 },
                ],
                org_str.clone(),
            )
            .unwrap();
        let org_info = engine.open(org_str.clone(), None).unwrap();
        assert_eq!(org_info.page_count, 2);
        engine.close(org_info.doc_id).unwrap();

        // 4. Split PDF (every_n & ranges)
        let split_dir = dir.join("splits");
        std::fs::create_dir_all(&split_dir).unwrap();
        let split_files = engine
            .split_pdf(a_str.clone(), "ranges".into(), "1-2, 3".into(), split_dir.to_string_lossy().to_string())
            .unwrap();
        assert_eq!(split_files.len(), 2);

        // 5. PDF to Images & Images to PDF & Compress
        let img_dir = dir.join("imgs");
        std::fs::create_dir_all(&img_dir).unwrap();
        let jpgs = engine
            .pdf_to_images(a_str.clone(), "jpg".into(), 800, img_dir.to_string_lossy().to_string())
            .unwrap();
        assert_eq!(jpgs.len(), 3);
        let from_imgs = dir.join("from_imgs.pdf");
        let from_imgs_str = from_imgs.to_string_lossy().to_string();
        images_to_pdf(&jpgs, &from_imgs_str, None).unwrap();
        let compressed = dir.join("compressed.pdf");
        let cmp_res = compress_pdf(&from_imgs_str, &compressed.to_string_lossy(), "high").unwrap();
        assert!(cmp_res.compressed_bytes > 0);

        // 6. Watermark & Page Numbers
        let wm_out = dir.join("watermarked.pdf");
        let wm_str = wm_out.to_string_lossy().to_string();
        add_watermark(
            &a_str,
            &wm_str,
            &WatermarkOptions {
                text: "CONFIDENTIAL".into(),
                font_size: 40.0,
                opacity: 0.3,
                rotation_deg: 45.0,
                color_hex: "#FF0000".into(),
                position: "center".into(),
            },
        )
        .unwrap();
        let pn_out = dir.join("numbered.pdf");
        let pn_str = pn_out.to_string_lossy().to_string();
        add_page_numbers(
            &wm_str,
            &pn_str,
            &PageNumberOptions {
                template: "Hal {n}/{total}".into(),
                font_size: 10.0,
                position: "bottom-center".into(),
                start_page: 1,
            },
        )
        .unwrap();
        let txt_out = dir.join("extracted.txt");
        engine.extract_all_text(pn_str.clone(), txt_out.to_string_lossy().to_string()).unwrap();
        let txt_content = std::fs::read_to_string(&txt_out).unwrap();
        assert!(txt_content.contains("CONFIDENTIAL"));
        assert!(txt_content.contains("Hal 1/3"));

        // 7. Highlight, Sign, Bookmarks, Metadata
        let hl_out = dir.join("highlighted.pdf");
        add_highlights(
            &a_str,
            &hl_out.to_string_lossy(),
            &[HighlightInput {
                page_index: 0,
                rects: vec![NormalizedRect { x: 0.1, y: 0.1, w: 0.2, h: 0.05 }],
                color_rgb: [1.0, 0.9, 0.2],
            }],
        )
        .unwrap();

        let mut sig_img: ImageBuffer<Rgba<u8>, Vec<u8>> = ImageBuffer::new(40, 20);
        sig_img.put_pixel(10, 10, Rgba([0, 0, 255, 255]));
        let mut sig_png = Vec::new();
        sig_img
            .write_to(&mut std::io::Cursor::new(&mut sig_png), image::ImageFormat::Png)
            .unwrap();
        let sig_out = dir.join("signed.pdf");
        sign_pdf(
            &hl_out.to_string_lossy(),
            &sig_out.to_string_lossy(),
            &SignOptions {
                page_index: 0,
                png_bytes: sig_png,
                x: 0.5,
                y: 0.7,
                w: 0.2,
                h: 0.1,
            },
        )
        .unwrap();

        let bm_out = dir.join("bookmarked.pdf");
        save_bookmarks(
            &sig_out.to_string_lossy(),
            &bm_out.to_string_lossy(),
            &[BookmarkInput { title: "Bab 1".into(), page_index: 0 }],
        )
        .unwrap();
        let bm_info = engine.open(bm_out.to_string_lossy().to_string(), None).unwrap();
        assert_eq!(bm_info.bookmarks.len(), 1);
        assert_eq!(bm_info.bookmarks[0].title, "Bab 1");
        engine.close(bm_info.doc_id).unwrap();

        let meta_out = dir.join("meta.pdf");
        save_metadata(
            &bm_out.to_string_lossy(),
            &meta_out.to_string_lossy(),
            &PdfMetadata {
                title: "Laporan Uji".into(),
                author: "Mas Fuad".into(),
                subject: "Audit".into(),
                keywords: "rust,pdf".into(),
            },
        )
        .unwrap();
        let read_meta = get_metadata(&meta_out.to_string_lossy()).unwrap();
        assert_eq!(read_meta.title, "Laporan Uji");
        assert_eq!(read_meta.author, "Mas Fuad");

        // 8. Protect & Unlock PDF
        let prot_out = dir.join("protected.pdf");
        let prot_str = prot_out.to_string_lossy().to_string();
        protect_pdf(&meta_out.to_string_lossy(), &prot_str, "rahasia123", "owner123").unwrap();
        assert!(engine.open(prot_str.clone(), None).is_err(), "Protected PDF must fail without password");
        let prot_info = engine.open(prot_str.clone(), Some("rahasia123".into())).unwrap();
        assert_eq!(prot_info.page_count, 3);
        engine.close(prot_info.doc_id).unwrap();

        let unlocked_out = dir.join("unlocked.pdf");
        let unlocked_str = unlocked_out.to_string_lossy().to_string();
        engine.unlock_pdf(prot_str, "rahasia123".into(), unlocked_str.clone()).unwrap();
        let unlocked_info = engine.open(unlocked_str, None).unwrap();
        assert_eq!(unlocked_info.page_count, 3);
        engine.close(unlocked_info.doc_id).unwrap();

        let _ = std::fs::remove_dir_all(&dir);
    }
}
