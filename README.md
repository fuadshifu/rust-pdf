# Rust-PDF v1.1.1

Pembaca & Editor PDF Windows yang super ringan, instan, bebas iklan, dan 100% offline.  
**Dikembangkan oleh Mas Fuad** • [pdf.masfuad.my.id](https://pdf.masfuad.my.id)

## Fitur Utama
- **Multi-Tab Reader Instan:** Lazy rendering HiDPI via PDFium, Zoom, Fit Width, Rotate, Print, Thumbnail & Bookmark Sidebar, Search (`Ctrl+F`).
- **Organisasi Halaman:** Gabung PDF (Combine), Pisah PDF (Split), Kelola Halaman (Extract, Delete, Insert, Reorder, Rotate).
- **Optimasi & Konversi:** Kompres PDF (Ringan/Sedang/Maksimal), PDF ke PNG/JPG, Gambar ke PDF, Ekstrak Teks (`.txt`).
- **Anotasi & Keamanan:** Tanda Tangan (Signature Pad), Highlight permanen, Bookmark editor, Watermark, Nomor Halaman, Edit Metadata, Protect & Unlock Password.
- **Dual Mode:** Mendukung Light Mode & Dark Mode.

## Pengembangan Lokal
1. Unduh `pdfium.dll` (Windows x64) dari `bblanchon/pdfium-binaries` ke `src-tauri/resources/pdfium.dll` dan `src-tauri/pdfium.dll`.
2. Jalankan:
   ```powershell
   npm install
   npm run tauri dev
   ```
