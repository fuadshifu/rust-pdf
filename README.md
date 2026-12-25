# Rust-PDF v1.0.0.0

Pembaca & Editor PDF lintas-platform yang super ringan, instan, bebas iklan, dan 100% offline.  
**Dikembangkan oleh Mas Fuad** • [pdf.masfuad.my.id](https://pdf.masfuad.my.id)

---

## Unduh Rilis Terbaru (`v1.0.0.0`)

| Platform | Paket | Keterangan |
| :--- | :--- | :--- |
| **Windows (64-bit)** | [Rust-PDF_1.0.0_x64-setup.exe](https://github.com/fuadshifu/rust-pdf/releases/download/v1.0.0.0/Rust-PDF_1.0.0_x64-setup.exe) | Installer dengan asosiasi file `.pdf` |
| **Windows Portabel** | [Rust-PDF-v1.0.0-portable.zip](https://github.com/fuadshifu/rust-pdf/releases/download/v1.0.0.0/Rust-PDF-v1.0.0-portable.zip) | Langsung jalan tanpa instalasi |
| **macOS Apple Silicon** | [Rust-PDF_1.0.0_aarch64.dmg](https://github.com/fuadshifu/rust-pdf/releases/download/v1.0.0.0/Rust-PDF_1.0.0_aarch64.dmg) | Native ARM64 (M1–M4) |
| **macOS Intel** | [Rust-PDF_1.0.0_x64.dmg](https://github.com/fuadshifu/rust-pdf/releases/download/v1.0.0.0/Rust-PDF_1.0.0_x64.dmg) | Prosesor Intel x86_64 |
| **Android** | [Rust-PDF_1.0.0_universal.apk](https://github.com/fuadshifu/rust-pdf/releases/download/v1.0.0.0/Rust-PDF_1.0.0_universal.apk) | Universal (`arm64-v8a` & `armeabi-v7a`) |

---

## Fitur Utama
- **Multi-Tab Reader Instan & Single-Instance:** Buka banyak PDF sekaligus dalam satu jendela (*Open with* / klik 2x file `.pdf` langsung membuka tab baru di jendela yang sama), klik tengah (R3) atau `Ctrl+W` untuk menutup tab ala Chrome, lazy rendering HiDPI via PDFium, Zoom, Fit Width, Rotate, Print (`Ctrl+P`), Thumbnail & Bookmark Sidebar, Search (`Ctrl+F`).
- **Organisasi Halaman & Tab Sementara (`[TEMP]`):** Gabung PDF (*Combine*), Pisah PDF (*Split* ke tab baru atau folder), Kelola Halaman (*Extract* ke tab baru, *Delete*, *Insert* ke PDF lain di awal/akhir/halaman ke-N, *Reorder*, *Rotate*).
- **Buat PDF dari Gambar / Foto & Konversi:** Pilih banyak foto (`JPG`, `PNG`, `WebP`), atur urutan, pilih ukuran kertas (`A4`, `Letter`, `Pas Ukuran Gambar`), orientasi, dan margin; ekspor PDF ke gambar (`PNG`/`JPG`); ekstrak seluruh teks ke `.txt`; kompres PDF (*Ringan / Sedang / Maksimal*).
- **Anotasi, Tanda Tangan & Keamanan:** Tanda tangan (*Signature Pad*), Highlight permanen, Bookmark editor, Watermark teks kustom, Nomor Halaman otomatis, Edit Metadata, Lindungi PDF (RC4-128) & Buka Kunci PDF (*Unlock*).
- **Dual Mode & Cek Pembaruan:** Mendukung Light Mode & Dark Mode serta tombol cek pembaruan langsung via GitHub Releases.

---

## Pengembangan Lokal
1. Pastikan **Rust**, **Node.js**, dan library **PDFium** (`pdfium.dll` untuk Windows / `libpdfium.dylib` untuk macOS) tersedia di `src-tauri/resources/` dan `src-tauri/`.
2. Jalankan:
   ```powershell
   npm install
   npm run tauri dev
   ```
3. Jalankan pengujian otomatis pipeline PDF:
   ```powershell
   cd src-tauri
   cargo test
   ```
