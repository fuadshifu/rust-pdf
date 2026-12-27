import { invoke } from "@tauri-apps/api/core";
import type {
  BookmarkInput,
  CompressResult,
  DocumentInfo,
  HighlightInput,
  ImageToPdfOptions,
  PageNumberOptions,
  PageOp,
  PdfMetadata,
  SearchMatch,
  SignOptions,
  TextSegment,
  WatermarkOptions,
} from "./types";

export async function takeInitialFile(): Promise<string | null> {
  return invoke<string | null>("take_initial_file");
}

export async function getTempPdfPath(prefix: string): Promise<string> {
  return invoke<string>("get_temp_pdf_path", { prefix });
}

export async function saveFileCopy(sourcePath: string, destPath: string): Promise<void> {
  return invoke("save_file_copy", { sourcePath, destPath });
}

export async function cleanupTempPdf(path: string): Promise<void> {
  return invoke("cleanup_temp_pdf", { path });
}

export async function writeTempBytes(
  prefix: string,
  ext: string,
  bytes: Uint8Array
): Promise<string> {
  return invoke<string>("write_temp_bytes", {
    prefix,
    ext,
    bytes: Array.from(bytes),
  });
}

export async function openPdf(path: string, password?: string): Promise<DocumentInfo> {
  return invoke<DocumentInfo>("open_pdf", { path, password: password ?? null });
}

export async function closePdf(docId: string): Promise<void> {
  return invoke("close_pdf", { docId });
}

export async function renderPage(
  docId: string,
  pageIndex: number,
  widthPx: number,
  rotationDeg: number
): Promise<string> {
  const bytes = await invoke<ArrayBuffer>("render_page", {
    docId,
    pageIndex,
    widthPx,
    rotationDeg,
  });
  const blob = new Blob([bytes], { type: "image/png" });
  return URL.createObjectURL(blob);
}

export async function searchPdf(
  docId: string,
  query: string
): Promise<SearchMatch[]> {
  return invoke<SearchMatch[]>("search_pdf", { docId, query });
}

export async function getPageText(
  docId: string,
  pageIndex: number
): Promise<TextSegment[]> {
  return invoke<TextSegment[]>("get_page_text", { docId, pageIndex });
}

export async function combinePdfs(
  inputPaths: string[],
  outputPath: string
): Promise<void> {
  return invoke("combine_pdfs", { inputPaths, outputPath });
}

export async function saveOrganizedPages(
  sourcePath: string,
  ops: PageOp[],
  outputPath: string
): Promise<void> {
  return invoke("save_organized_pages", { sourcePath, ops, outputPath });
}

export async function splitPdf(
  sourcePath: string,
  mode: "every_n" | "ranges",
  param: string,
  outputDir: string
): Promise<string[]> {
  return invoke<string[]>("split_pdf", { sourcePath, mode, param, outputDir });
}

export async function pdfToImages(
  sourcePath: string,
  format: "png" | "jpg",
  widthPx: number,
  outputDir: string
): Promise<string[]> {
  return invoke<string[]>("pdf_to_images", { sourcePath, format, widthPx, outputDir });
}

export async function extractAllText(
  sourcePath: string,
  outputPath: string
): Promise<void> {
  return invoke("extract_all_text", { sourcePath, outputPath });
}

export async function unlockPdf(
  sourcePath: string,
  password: string,
  outputPath: string
): Promise<void> {
  return invoke("unlock_pdf", { sourcePath, password, outputPath });
}

export async function applyWatermark(
  sourcePath: string,
  outputPath: string,
  options: WatermarkOptions
): Promise<void> {
  return invoke("apply_watermark", { sourcePath, outputPath, options });
}

export async function applyHighlights(
  sourcePath: string,
  outputPath: string,
  highlights: HighlightInput[]
): Promise<void> {
  return invoke("apply_highlights", { sourcePath, outputPath, highlights });
}

export async function savePdfBookmarks(
  sourcePath: string,
  outputPath: string,
  bookmarks: BookmarkInput[]
): Promise<void> {
  return invoke("save_pdf_bookmarks", { sourcePath, outputPath, bookmarks });
}

export async function imagesToPdf(
  imagePaths: string[],
  outputPath: string,
  options?: ImageToPdfOptions
): Promise<void> {
  return invoke("images_to_pdf", { imagePaths, outputPath, options: options ?? null });
}

export async function compressPdf(
  sourcePath: string,
  outputPath: string,
  level: "low" | "medium" | "high"
): Promise<CompressResult> {
  return invoke<CompressResult>("compress_pdf", { sourcePath, outputPath, level });
}

export async function addPageNumbers(
  sourcePath: string,
  outputPath: string,
  options: PageNumberOptions
): Promise<void> {
  return invoke("add_page_numbers", { sourcePath, outputPath, options });
}

export async function signPdf(
  sourcePath: string,
  outputPath: string,
  options: SignOptions
): Promise<void> {
  return invoke("sign_pdf", { sourcePath, outputPath, options });
}

export async function getPdfMetadata(sourcePath: string): Promise<PdfMetadata> {
  return invoke<PdfMetadata>("get_pdf_metadata", { sourcePath });
}

export async function savePdfMetadata(
  sourcePath: string,
  outputPath: string,
  metadata: PdfMetadata
): Promise<void> {
  return invoke("save_pdf_metadata", { sourcePath, outputPath, metadata });
}

export async function protectPdf(
  sourcePath: string,
  outputPath: string,
  userPassword: string,
  ownerPassword: string
): Promise<void> {
  return invoke("protect_pdf", {
    sourcePath,
    outputPath,
    userPassword,
    ownerPassword,
  });
}

export async function processScanImage(
  imageBytes: Uint8Array,
  corners: [[number, number], [number, number], [number, number], [number, number]] | null,
  filter: "original" | "magic" | "grayscale" | "bw",
  rotationDeg: number
): Promise<Uint8Array> {
  const buf = await invoke<ArrayBuffer>("process_scan_image", {
    imageBytes: Array.from(imageBytes),
    corners,
    filter,
    rotationDeg,
  });
  return new Uint8Array(buf);
}

export async function idCardToPdf(
  frontBytes: Uint8Array,
  backBytes: Uint8Array,
  outputPath: string
): Promise<void> {
  return invoke("id_card_to_pdf", {
    frontBytes: Array.from(frontBytes),
    backBytes: Array.from(backBytes),
    outputPath,
  });
}
