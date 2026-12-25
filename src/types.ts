export interface NormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PageDimension {
  index: number;
  width_pt: number;
  height_pt: number;
}

export interface BookmarkItem {
  title: string;
  page_index: number | null;
  children: BookmarkItem[];
}

export interface DocumentInfo {
  doc_id: string;
  path: string;
  file_name: string;
  page_count: number;
  pages: PageDimension[];
  bookmarks: BookmarkItem[];
}

export interface SearchMatch {
  page_index: number;
  snippet: string;
  rects: NormalizedRect[];
}

export interface TextSegment {
  text: string;
  rect: NormalizedRect;
}

export interface PageOp {
  source_path: string | null;
  page_index: number;
  rotation_deg: number;
}

export interface WatermarkOptions {
  text: string;
  font_size: number;
  opacity: number;
  rotation_deg: number;
  color_hex: string;
  position: "center" | "top" | "bottom";
}

export interface HighlightInput {
  page_index: number;
  rects: NormalizedRect[];
  color_rgb: [number, number, number];
}

export interface BookmarkInput {
  title: string;
  page_index: number;
}

export interface CompressResult {
  original_bytes: number;
  compressed_bytes: number;
}

export interface PageNumberOptions {
  template: string;
  font_size: number;
  position: "bottom-center" | "bottom-left" | "bottom-right" | "top-center" | "top-right";
  start_page: number;
}

export interface SignOptions {
  page_index: number;
  png_bytes: number[];
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PdfMetadata {
  title: string;
  author: string;
  subject: string;
  keywords: string;
}

export interface ImageToPdfOptions {
  page_size: "fit" | "a4" | "letter";
  orientation: "auto" | "portrait" | "landscape";
  margin_pt: number;
}
