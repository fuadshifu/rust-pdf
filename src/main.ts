import { open, save } from "@tauri-apps/plugin-dialog";
import { readFile } from "@tauri-apps/plugin-fs";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  addPageNumbers,
  applyHighlights,
  applyWatermark,
  cleanupTempPdf,
  closePdf,
  combinePdfs,
  compressPdf,
  extractAllText,
  getPageText,
  getPdfMetadata,
  getTempPdfPath,
  idCardToPdf,
  imagesToPdf,
  openPdf,
  pdfToImages,
  processScanImage,
  protectPdf,
  renderPage,
  saveFileCopy,
  saveOrganizedPages,
  savePdfBookmarks,
  savePdfMetadata,
  searchPdf,
  signPdf,
  splitPdf,
  takeInitialFile,
  unlockPdf,
  writeTempBytes,
} from "./api";
import type {
  BookmarkInput,
  BookmarkItem,
  DocumentInfo,
  HighlightInput,
  ImageToPdfOptions,
  PageNumberOptions,
  PageOp,
  PdfMetadata,
  SearchMatch,
  TextSegment,
  WatermarkOptions,
} from "./types";

interface TabState {
  info: DocumentInfo;
  isTemp: boolean;
  displayName: string;
  zoom: number;
  rotationDeg: number;
  currentPage: number;
  pageUrls: Map<number, string>;
  thumbUrls: Map<number, string>;
  searchMatches: SearchMatch[];
  activeMatchIndex: number;
  highlightMode: boolean;
  pendingHighlights: HighlightInput[];
  textSegments: Map<number, TextSegment[]>;
  editableBookmarks: BookmarkInput[];
  bookmarksDirty: boolean;
}

const tabs: TabState[] = [];
let activeTabId: string | null = null;
let pageObserver: IntersectionObserver | null = null;

const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

const tabsContainer = $<HTMLDivElement>("tabs-container");
const welcomeScreen = $<HTMLDivElement>("welcome-screen");
const pagesContainer = $<HTMLDivElement>("pages-container");
const viewport = $<HTMLElement>("viewport");
const sidebar = $<HTMLElement>("sidebar");
const panelThumbnails = $<HTMLDivElement>("panel-thumbnails");
const bookmarkList = $<HTMLDivElement>("bookmark-list");
const statusLeft = $<HTMLSpanElement>("status-left");
const zoomLabel = $<HTMLSpanElement>("zoom-label");
const inputPageNum = $<HTMLInputElement>("input-page-num");
const totalPagesLabel = $<HTMLSpanElement>("total-pages-label");
const inputSearch = $<HTMLInputElement>("input-search");
const searchCount = $<HTMLSpanElement>("search-count");
const btnModeHighlight = $<HTMLButtonElement>("btn-mode-highlight");
const btnSaveHighlights = $<HTMLButtonElement>("btn-save-highlights");
const btnSaveBm = $<HTMLButtonElement>("btn-save-bm");
const btnSaveTab = $<HTMLButtonElement>("btn-save-tab");
const modalBackdrop = $<HTMLDivElement>("modal-backdrop");
const modalTitle = $<HTMLHeadingElement>("modal-title");
const modalBody = $<HTMLDivElement>("modal-body");
const modalFooter = $<HTMLDivElement>("modal-footer");

function getActiveTab(): TabState | undefined {
  return tabs.find((t) => t.info.doc_id === activeTabId);
}

function toast(message: string, isError = false) {
  const el = document.createElement("div");
  el.className = `toast${isError ? " error" : ""}`;
  el.textContent = message;
  $("toast-container").appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function flattenBookmarks(items: BookmarkItem[]): BookmarkInput[] {
  const out: BookmarkInput[] = [];
  const walk = (list: BookmarkItem[]) => {
    for (const item of list) {
      out.push({ title: item.title, page_index: item.page_index ?? 0 });
      if (item.children?.length) walk(item.children);
    }
  };
  walk(items);
  return out;
}

async function openPdfDialog() {
  if (!("__TAURI_INTERNALS__" in window)) {
    toast("Mode Preview Browser: fitur buka file native aktif saat dijalankan di APK Android / EXE Windows.");
    return;
  }
  const selected = await open({
    multiple: true,
    filters: [{ name: "PDF Files", extensions: ["pdf"] }],
  });
  if (!selected) return;
  const paths = Array.isArray(selected) ? selected : [selected];
  for (const p of paths) {
    await loadPdfPath(p);
  }
}

async function resolveInputPath(rawPath: string, fallbackExt = "pdf"): Promise<string> {
  if (!rawPath.startsWith("content://")) return rawPath;
  const bytes = await readFile(rawPath);
  const extMatch = rawPath.match(/\.([a-z0-9]+)(?:\?|$)/i);
  return writeTempBytes("android_pick", extMatch ? extMatch[1] : fallbackExt, bytes);
}

async function loadPdfPath(
  rawPath: string,
  opts?: { isTemp?: boolean; displayName?: string; password?: string }
) {
  const path = await resolveInputPath(rawPath, "pdf");
  const existing = tabs.find(
    (t) => t.info.path.toLowerCase() === path.toLowerCase()
  );
  if (existing) {
    switchTab(existing.info.doc_id);
    return;
  }
  try {
    statusLeft.textContent = `Membuka ${opts?.displayName ?? path}...`;
    const info = await openPdf(path, opts?.password);
    let initialZoom = 1.0;
    if (window.innerWidth <= 768 && info.pages.length > 0) {
      const baseW = info.pages[0].width_pt * (96 / 72);
      initialZoom = Math.max(0.35, Math.min(1.5, +((viewport.clientWidth - 20) / baseW).toFixed(2)));
    }
    const tab: TabState = {
      info,
      isTemp: Boolean(opts?.isTemp),
      displayName: opts?.displayName ?? info.file_name,
      zoom: initialZoom,
      rotationDeg: 0,
      currentPage: 1,
      pageUrls: new Map(),
      thumbUrls: new Map(),
      searchMatches: [],
      activeMatchIndex: -1,
      highlightMode: false,
      pendingHighlights: [],
      textSegments: new Map(),
      editableBookmarks: flattenBookmarks(info.bookmarks),
      bookmarksDirty: false,
    };
    tabs.push(tab);
    switchTab(info.doc_id);
  } catch (err) {
    const msg = String(err);
    if (!opts?.password && /password/i.test(msg)) {
      promptPdfPassword(path, opts);
      return;
    }
    toast(`Gagal membuka PDF: ${err}`, true);
    statusLeft.textContent = "Gagal membuka file";
  }
}

function promptPdfPassword(
  path: string,
  opts?: { isTemp?: boolean; displayName?: string }
) {
  const form = document.createElement("div");
  form.className = "form-field";
  form.innerHTML = `<label>PDF ini dilindungi password. Masukkan password untuk membukanya:</label><input id="open-pw" type="password" placeholder="Password PDF..." />`;
  const openBtn = document.createElement("button");
  openBtn.className = "btn btn-primary";
  openBtn.textContent = "Buka PDF";
  openBtn.onclick = async () => {
    const pw = (form.querySelector("#open-pw") as HTMLInputElement).value;
    closeModal();
    await loadPdfPath(path, { ...opts, password: pw });
  };
  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Batal";
  cancelBtn.onclick = closeModal;
  openModal("PDF Terproteksi Password", form, [cancelBtn, openBtn]);
  setTimeout(() => (form.querySelector("#open-pw") as HTMLInputElement)?.focus(), 50);
}

function switchTab(docId: string) {
  activeTabId = docId;
  renderTabsBar();
  renderActiveDocument();
}

async function removeTab(docId: string) {
  const idx = tabs.findIndex((t) => t.info.doc_id === docId);
  if (idx === -1) return;
  const [removed] = tabs.splice(idx, 1);
  removed.pageUrls.forEach((u) => URL.revokeObjectURL(u));
  removed.thumbUrls.forEach((u) => URL.revokeObjectURL(u));
  await closePdf(docId).catch(() => {});
  if (removed.isTemp) {
    await cleanupTempPdf(removed.info.path).catch(() => {});
  }

  if (activeTabId === docId) {
    activeTabId = tabs.length ? tabs[Math.max(0, idx - 1)].info.doc_id : null;
  }
  renderTabsBar();
  renderActiveDocument();
}

function renderTabsBar() {
  tabsContainer.innerHTML = "";
  for (const tab of tabs) {
    const item = document.createElement("div");
    item.className = `tab-item${tab.info.doc_id === activeTabId ? " active" : ""}`;
    item.onclick = () => switchTab(tab.info.doc_id);
    // R3 Middle-Click (Chrome-style close tab)
    item.addEventListener("mousedown", (e) => {
      if (e.button === 1) e.preventDefault();
    });
    item.addEventListener("auxclick", (e) => {
      if (e.button === 1) {
        e.preventDefault();
        e.stopPropagation();
        removeTab(tab.info.doc_id);
      }
    });

    if (tab.isTemp) {
      const badge = document.createElement("span");
      badge.className = "tab-temp-badge";
      badge.textContent = "TEMP";
      item.appendChild(badge);
    }

    const title = document.createElement("span");
    title.className = "tab-title";
    title.textContent = tab.displayName;
    title.title = tab.isTemp ? `${tab.displayName} (Sementara — belum disimpan)` : tab.info.path;

    const closeBtn = document.createElement("button");
    closeBtn.className = "tab-close";
    closeBtn.textContent = "✕";
    closeBtn.onclick = (e) => {
      e.stopPropagation();
      removeTab(tab.info.doc_id);
    };

    item.append(title, closeBtn);
    tabsContainer.appendChild(item);
  }
}

function renderActiveDocument() {
  const tab = getActiveTab();
  $("m-tabs-label").textContent = `Tab (${tabs.length})`;
  if (!tab) {
    welcomeScreen.classList.remove("hidden");
    pagesContainer.classList.add("hidden");
    pagesContainer.innerHTML = "";
    panelThumbnails.innerHTML = "";
    bookmarkList.innerHTML = "";
    totalPagesLabel.textContent = "/ 0";
    statusLeft.textContent = "Siap";
    btnSaveTab.classList.add("hidden");
    $("mobile-title").textContent = "Rust-PDF";
    $("mobile-reader-pill").classList.add("hidden");
    return;
  }

  welcomeScreen.classList.add("hidden");
  pagesContainer.classList.remove("hidden");
  $("mobile-title").textContent = tab.displayName;
  $("mobile-reader-pill").classList.remove("hidden");
  $("m-page-indicator").textContent = `${tab.currentPage} / ${tab.info.page_count}`;
  zoomLabel.textContent = `${Math.round(tab.zoom * 100)}%`;
  inputPageNum.value = String(tab.currentPage);
  totalPagesLabel.textContent = `/ ${tab.info.page_count}`;
  statusLeft.textContent = `${tab.isTemp ? "[Sementara] " : ""}${tab.info.path} • ${tab.info.page_count} halaman`;
  btnModeHighlight.classList.toggle("active", tab.highlightMode);
  btnSaveHighlights.classList.toggle("hidden", tab.pendingHighlights.length === 0);
  btnSaveBm.classList.toggle("hidden", !tab.bookmarksDirty);
  btnSaveTab.classList.toggle("hidden", !tab.isTemp);

  buildPagePlaceholders(tab);
  buildThumbnails(tab);
  renderBookmarksPanel(tab);
}

function getPageDisplaySize(tab: TabState, pageIndex: number) {
  const dim = tab.info.pages[pageIndex];
  const rotated = tab.rotationDeg % 180 !== 0;
  const baseW = rotated ? dim.height_pt : dim.width_pt;
  const baseH = rotated ? dim.width_pt : dim.height_pt;
  const scale = (96 / 72) * tab.zoom;
  return {
    widthPx: Math.round(baseW * scale),
    heightPx: Math.round(baseH * scale),
  };
}

function buildPagePlaceholders(tab: TabState) {
  if (pageObserver) pageObserver.disconnect();
  pagesContainer.innerHTML = "";

  for (let i = 0; i < tab.info.page_count; i++) {
    const { widthPx, heightPx } = getPageDisplaySize(tab, i);
    const wrapper = document.createElement("div");
    wrapper.className = "page-wrapper";
    wrapper.dataset.pageIndex = String(i);
    wrapper.style.width = `${widthPx}px`;
    wrapper.style.height = `${heightPx}px`;

    const img = document.createElement("img");
    img.alt = `Halaman ${i + 1}`;
    const cached = tab.pageUrls.get(i);
    if (cached) img.src = cached;

    const overlay = document.createElement("div");
    overlay.className = `page-overlay${tab.highlightMode ? " interactive" : ""}`;
    renderPageOverlays(tab, i, overlay);

    wrapper.append(img, overlay);
    pagesContainer.appendChild(wrapper);
  }

  pageObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const wrapper = entry.target as HTMLDivElement;
        const idx = Number(wrapper.dataset.pageIndex);
        updateCurrentPageIndicator(idx + 1);
        ensurePageRendered(tab, idx, wrapper);
      }
    },
    { root: viewport, rootMargin: "350px 0px" }
  );

  pagesContainer
    .querySelectorAll(".page-wrapper")
    .forEach((el) => pageObserver!.observe(el));
}

function updateCurrentPageIndicator(pageNum: number) {
  const tab = getActiveTab();
  if (!tab) return;
  tab.currentPage = pageNum;
  inputPageNum.value = String(pageNum);
}

async function ensurePageRendered(
  tab: TabState,
  pageIndex: number,
  wrapper: HTMLDivElement
) {
  if (tab.pageUrls.has(pageIndex)) return;
  const { widthPx } = getPageDisplaySize(tab, pageIndex);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  try {
    const url = await renderPage(
      tab.info.doc_id,
      pageIndex,
      Math.round(widthPx * dpr),
      tab.rotationDeg
    );
    tab.pageUrls.set(pageIndex, url);
    const img = wrapper.querySelector("img");
    if (img) img.src = url;
  } catch (err) {
    console.error("Render error:", err);
  }

  if (tab.highlightMode && !tab.textSegments.has(pageIndex)) {
    const segs = await getPageText(tab.info.doc_id, pageIndex).catch(() => []);
    tab.textSegments.set(pageIndex, segs);
    const overlay = wrapper.querySelector(".page-overlay") as HTMLDivElement | null;
    if (overlay) renderPageOverlays(tab, pageIndex, overlay);
  }
}

function renderPageOverlays(
  tab: TabState,
  pageIndex: number,
  overlay: HTMLDivElement
) {
  overlay.innerHTML = "";

  // Search highlights
  for (const m of tab.searchMatches) {
    if (m.page_index !== pageIndex) continue;
    for (const r of m.rects) {
      const box = document.createElement("div");
      box.className = "search-rect";
      box.style.left = `${r.x * 100}%`;
      box.style.top = `${r.y * 100}%`;
      box.style.width = `${r.w * 100}%`;
      box.style.height = `${r.h * 100}%`;
      overlay.appendChild(box);
    }
  }

  // Pending user highlights
  for (const hl of tab.pendingHighlights) {
    if (hl.page_index !== pageIndex) continue;
    for (const r of hl.rects) {
      const box = document.createElement("div");
      box.className = "hl-rect";
      box.style.left = `${r.x * 100}%`;
      box.style.top = `${r.y * 100}%`;
      box.style.width = `${r.w * 100}%`;
      box.style.height = `${r.h * 100}%`;
      overlay.appendChild(box);
    }
  }

  // Interactive text segments when Highlight Mode is active
  if (tab.highlightMode) {
    const segs = tab.textSegments.get(pageIndex) ?? [];
    for (const seg of segs) {
      const hit = document.createElement("div");
      hit.className = "text-seg-hit";
      hit.title = `Klik untuk highlight: ${seg.text}`;
      hit.style.left = `${seg.rect.x * 100}%`;
      hit.style.top = `${seg.rect.y * 100}%`;
      hit.style.width = `${seg.rect.w * 100}%`;
      hit.style.height = `${seg.rect.h * 100}%`;
      hit.onclick = () => {
        tab.pendingHighlights.push({
          page_index: pageIndex,
          rects: [seg.rect],
          color_rgb: [1.0, 0.92, 0.23],
        });
        btnSaveHighlights.classList.remove("hidden");
        renderPageOverlays(tab, pageIndex, overlay);
      };
      overlay.appendChild(hit);
    }
  }
}

async function buildThumbnails(tab: TabState) {
  panelThumbnails.innerHTML = "";
  for (let i = 0; i < tab.info.page_count; i++) {
    const card = document.createElement("div");
    card.className = `thumb-card${i + 1 === tab.currentPage ? " active" : ""}`;
    card.onclick = () => scrollToPage(i + 1);

    const img = document.createElement("img");
    img.alt = `Hal ${i + 1}`;
    const label = document.createElement("span");
    label.className = "thumb-num";
    label.textContent = String(i + 1);

    card.append(img, label);
    panelThumbnails.appendChild(card);

    if (tab.thumbUrls.has(i)) {
      img.src = tab.thumbUrls.get(i)!;
    } else if (i < 24) {
      renderPage(tab.info.doc_id, i, 180, tab.rotationDeg)
        .then((url) => {
          tab.thumbUrls.set(i, url);
          img.src = url;
        })
        .catch(() => {});
    }
  }
}

function renderBookmarksPanel(tab: TabState) {
  bookmarkList.innerHTML = "";
  if (!tab.editableBookmarks.length) {
    bookmarkList.innerHTML = `<span style="color:var(--text-secondary);font-size:12px;">Belum ada bookmark.</span>`;
    return;
  }
  tab.editableBookmarks.forEach((bm, idx) => {
    const row = document.createElement("div");
    row.className = "bm-item";
    row.onclick = () => scrollToPage(bm.page_index + 1);

    const title = document.createElement("span");
    title.textContent = `${bm.title} (Hal. ${bm.page_index + 1})`;
    const del = document.createElement("button");
    del.className = "tab-close";
    del.textContent = "✕";
    del.onclick = (e) => {
      e.stopPropagation();
      tab.editableBookmarks.splice(idx, 1);
      tab.bookmarksDirty = true;
      btnSaveBm.classList.remove("hidden");
      renderBookmarksPanel(tab);
    };
    row.append(title, del);
    bookmarkList.appendChild(row);
  });
}

function scrollToPage(pageNum: number) {
  const target = pagesContainer.querySelector(
    `.page-wrapper[data-page-index="${pageNum - 1}"]`
  );
  if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
}

function invalidateTabRenders(tab: TabState) {
  tab.pageUrls.forEach((u) => URL.revokeObjectURL(u));
  tab.pageUrls.clear();
  buildPagePlaceholders(tab);
}

// Modal helpers
function openModal(title: string, bodyEl: HTMLElement, footerButtons: HTMLElement[]) {
  modalTitle.textContent = title;
  modalBody.innerHTML = "";
  modalBody.appendChild(bodyEl);
  modalFooter.innerHTML = "";
  footerButtons.forEach((b) => modalFooter.appendChild(b));
  modalBackdrop.classList.remove("hidden");
}

function closeModal() {
  modalBackdrop.classList.add("hidden");
}

// Feature: Combine PDFs Modal
function showCombineModal() {
  const files: string[] = [];
  const wrap = document.createElement("div");
  wrap.className = "file-list";

  const listEl = document.createElement("div");
  listEl.className = "file-list";

  const renderList = () => {
    listEl.innerHTML = "";
    if (!files.length) {
      listEl.innerHTML = `<p style="color:var(--text-secondary);">Tambahkan minimal 2 file PDF untuk digabungkan.</p>`;
      return;
    }
    files.forEach((f, idx) => {
      const row = document.createElement("div");
      row.className = "file-row";
      const nameSpan = document.createElement("span");
      nameSpan.style.overflow = "hidden";
      nameSpan.style.textOverflow = "ellipsis";
      nameSpan.style.whiteSpace = "nowrap";
      nameSpan.textContent = `${idx + 1}. ${f}`;
      row.appendChild(nameSpan);
      const actions = document.createElement("div");
      actions.style.display = "flex";
      actions.style.gap = "4px";
      const up = document.createElement("button");
      up.className = "btn-icon";
      up.textContent = "↑";
      up.onclick = () => {
        if (idx > 0) {
          [files[idx - 1], files[idx]] = [files[idx], files[idx - 1]];
          renderList();
        }
      };
      const down = document.createElement("button");
      down.className = "btn-icon";
      down.textContent = "↓";
      down.onclick = () => {
        if (idx < files.length - 1) {
          [files[idx + 1], files[idx]] = [files[idx], files[idx + 1]];
          renderList();
        }
      };
      const rm = document.createElement("button");
      rm.className = "btn-icon";
      rm.textContent = "✕";
      rm.onclick = () => {
        files.splice(idx, 1);
        renderList();
      };
      actions.append(up, down, rm);
      row.appendChild(actions);
      listEl.appendChild(row);
    });
  };

  const addBtn = document.createElement("button");
  addBtn.className = "btn btn-ghost";
  addBtn.textContent = "+ Tambah File PDF";
  addBtn.onclick = async () => {
    const picked = await open({
      multiple: true,
      filters: [{ name: "PDF Files", extensions: ["pdf"] }],
    });
    if (!picked) return;
    const arr = Array.isArray(picked) ? picked : [picked];
    files.push(...arr);
    renderList();
  };

  renderList();
  wrap.append(addBtn, listEl);

  const mergeBtn = document.createElement("button");
  mergeBtn.className = "btn btn-primary";
  mergeBtn.textContent = "Gabungkan & Simpan";
  mergeBtn.onclick = async () => {
    if (files.length < 1) {
      toast("Pilih minimal 1 file PDF.", true);
      return;
    }
    const out = await save({
      defaultPath: "Combined.pdf",
      filters: [{ name: "PDF Files", extensions: ["pdf"] }],
    });
    if (!out) return;
    try {
      await combinePdfs(files, out);
      closeModal();
      toast("PDF berhasil digabungkan!");
      await loadPdfPath(out);
    } catch (err) {
      toast(`Gagal combine: ${err}`, true);
    }
  };

  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Batal";
  cancelBtn.onclick = closeModal;

  openModal("Combine PDF (Gabung Dokumen)", wrap, [cancelBtn, mergeBtn]);
}

// Feature: Organize Pages (Extract, Delete, Insert, Rotate, Reorder)
function showOrganizeModal() {
  const tab = getActiveTab();
  if (!tab) return toast("Buka file PDF terlebih dahulu.", true);

  interface OrgItem {
    sourcePath: string | null;
    pageIndex: number;
    rotationDeg: number;
    thumbUrl?: string;
    selected: boolean;
    label: string;
  }

  const items: OrgItem[] = Array.from({ length: tab.info.page_count }, (_, i) => ({
    sourcePath: null,
    pageIndex: i,
    rotationDeg: 0,
    thumbUrl: tab.thumbUrls.get(i),
    selected: false,
    label: `Hal ${i + 1}`,
  }));

  const container = document.createElement("div");
  container.style.display = "flex";
  container.style.flexDirection = "column";
  container.style.gap = "12px";

  const actionBar = document.createElement("div");
  actionBar.style.display = "flex";
  actionBar.style.flexWrap = "wrap";
  actionBar.style.gap = "6px";

  const grid = document.createElement("div");
  grid.className = "org-grid";

  const renderGrid = () => {
    grid.innerHTML = "";
    items.forEach((item, idx) => {
      const card = document.createElement("div");
      card.className = `org-card${item.selected ? " selected" : ""}`;
      card.onclick = () => {
        item.selected = !item.selected;
        renderGrid();
      };

      const img = document.createElement("img");
      if (item.thumbUrl) img.src = item.thumbUrl;
      img.style.transform = `rotate(${item.rotationDeg}deg)`;

      const lbl = document.createElement("span");
      lbl.className = "thumb-num";
      lbl.textContent = `${idx + 1}. ${item.label}`;

      const ctrls = document.createElement("div");
      ctrls.className = "org-card-actions";
      ctrls.onclick = (e) => e.stopPropagation();

      const mkBtn = (txt: string, fn: () => void) => {
        const b = document.createElement("button");
        b.className = "btn-icon";
        b.textContent = txt;
        b.onclick = fn;
        return b;
      };

      ctrls.append(
        mkBtn("←", () => {
          if (idx > 0) {
            [items[idx - 1], items[idx]] = [items[idx], items[idx - 1]];
            renderGrid();
          }
        }),
        mkBtn("↻", () => {
          item.rotationDeg = (item.rotationDeg + 90) % 360;
          renderGrid();
        }),
        mkBtn("→", () => {
          if (idx < items.length - 1) {
            [items[idx + 1], items[idx]] = [items[idx], items[idx + 1]];
            renderGrid();
          }
        })
      );

      card.append(img, lbl, ctrls);
      grid.appendChild(card);
    });
  };

  const btnDeleteSel = document.createElement("button");
  btnDeleteSel.className = "btn btn-danger btn-xs";
  btnDeleteSel.textContent = "Hapus Terpilih";
  btnDeleteSel.onclick = () => {
    const remaining = items.filter((i) => !i.selected);
    if (!remaining.length) return toast("Minimal harus tersisa 1 halaman.", true);
    items.splice(0, items.length, ...remaining);
    renderGrid();
  };

  const btnExtractSel = document.createElement("button");
  btnExtractSel.className = "btn btn-primary btn-xs";
  btnExtractSel.textContent = "Extract Terpilih → Tab Baru";
  btnExtractSel.onclick = async () => {
    const sel = items.filter((i) => i.selected);
    if (!sel.length) return toast("Pilih minimal 1 halaman untuk di-extract.", true);
    const ops: PageOp[] = sel.map((s) => ({
      source_path: s.sourcePath,
      page_index: s.pageIndex,
      rotation_deg: s.rotationDeg,
    }));
    try {
      const tempPath = await getTempPdfPath("Extract");
      await saveOrganizedPages(tab.info.path, ops, tempPath);
      closeModal();
      await loadPdfPath(tempPath, {
        isTemp: true,
        displayName: `Extract_${tab.info.file_name}`,
      });
      toast(`${sel.length} halaman diekstrak ke tab sementara!`);
    } catch (err) {
      toast(`Gagal extract: ${err}`, true);
    }
  };

  const btnInsertIntoOther = document.createElement("button");
  btnInsertIntoOther.className = "btn btn-accent btn-xs";
  btnInsertIntoOther.textContent = "Sisipkan ke PDF Lain...";
  btnInsertIntoOther.onclick = async () => {
    const sel = items.filter((i) => i.selected);
    const chosen = sel.length ? sel : items;
    const targetPath = await open({
      multiple: false,
      filters: [{ name: "PDF Files", extensions: ["pdf"] }],
    });
    if (!targetPath || Array.isArray(targetPath)) return;
    try {
      const targetInfo = await openPdf(targetPath);
      await closePdf(targetInfo.doc_id);

      const posForm = document.createElement("div");
      posForm.className = "form-grid";
      posForm.innerHTML = `
        <div class="form-field" style="grid-column:1/-1;">
          <label>PDF Tujuan: <strong>${targetInfo.file_name}</strong> (${targetInfo.page_count} halaman)</label>
        </div>
        <div class="form-field">
          <label>Posisi Penyisipan</label>
          <select id="ins-pos">
            <option value="end">Di Akhir Dokumen</option>
            <option value="start">Di Awal Dokumen</option>
            <option value="after">Setelah Halaman ke-N</option>
          </select>
        </div>
        <div class="form-field">
          <label>Setelah Halaman ke- (jika pilih "Setelah")</label>
          <input id="ins-after" type="number" value="1" min="1" max="${targetInfo.page_count}" />
        </div>
      `;

      const goBtn = document.createElement("button");
      goBtn.className = "btn btn-primary";
      goBtn.textContent = "Sisipkan & Buka di Tab Baru";
      goBtn.onclick = async () => {
        const mode = (posForm.querySelector("#ins-pos") as HTMLSelectElement).value;
        const afterN = Math.max(
          1,
          Math.min(
            targetInfo.page_count,
            Number((posForm.querySelector("#ins-after") as HTMLInputElement).value) || 1
          )
        );
        const insertOps: PageOp[] = chosen.map((c) => ({
          source_path: c.sourcePath ?? tab.info.path,
          page_index: c.pageIndex,
          rotation_deg: c.rotationDeg,
        }));
        const targetOps: PageOp[] = Array.from({ length: targetInfo.page_count }, (_, i) => ({
          source_path: targetPath,
          page_index: i,
          rotation_deg: 0,
        }));
        let mergedOps: PageOp[];
        if (mode === "start") {
          mergedOps = [...insertOps, ...targetOps];
        } else if (mode === "after") {
          mergedOps = [
            ...targetOps.slice(0, afterN),
            ...insertOps,
            ...targetOps.slice(afterN),
          ];
        } else {
          mergedOps = [...targetOps, ...insertOps];
        }
        const tempPath = await getTempPdfPath("Inserted");
        await saveOrganizedPages(targetPath, mergedOps, tempPath);
        closeModal();
        await loadPdfPath(tempPath, {
          isTemp: true,
          displayName: `Merged_${targetInfo.file_name}`,
        });
        toast(`${chosen.length} halaman berhasil disisipkan ke tab baru!`);
      };
      const backBtn = document.createElement("button");
      backBtn.className = "btn btn-ghost";
      backBtn.textContent = "Batal";
      backBtn.onclick = closeModal;
      openModal("Sisipkan Halaman ke PDF Lain", posForm, [backBtn, goBtn]);
    } catch (err) {
      toast(`Gagal membaca PDF tujuan: ${err}`, true);
    }
  };

  const btnInsertPdf = document.createElement("button");
  btnInsertPdf.className = "btn btn-ghost btn-xs";
  btnInsertPdf.textContent = "+ Insert Halaman dari PDF Lain";
  btnInsertPdf.onclick = async () => {
    const picked = await open({
      multiple: false,
      filters: [{ name: "PDF Files", extensions: ["pdf"] }],
    });
    if (!picked || Array.isArray(picked)) return;
    try {
      const extInfo = await openPdf(picked);
      for (let i = 0; i < extInfo.page_count; i++) {
        items.push({
          sourcePath: picked,
          pageIndex: i,
          rotationDeg: 0,
          selected: false,
          label: `${extInfo.file_name} #${i + 1}`,
        });
      }
      await closePdf(extInfo.doc_id);
      renderGrid();
      toast(`Ditambahkan ${extInfo.page_count} halaman dari ${extInfo.file_name}`);
    } catch (err) {
      toast(`Gagal insert PDF: ${err}`, true);
    }
  };

  actionBar.append(btnInsertPdf, btnExtractSel, btnInsertIntoOther, btnDeleteSel);
  container.append(actionBar, grid);
  renderGrid();

  const saveBtn = document.createElement("button");
  saveBtn.className = "btn btn-primary";
  saveBtn.textContent = "Simpan Perubahan ke PDF";
  saveBtn.onclick = async () => {
    const out = await save({
      defaultPath: `Organized_${tab.info.file_name}`,
      filters: [{ name: "PDF Files", extensions: ["pdf"] }],
    });
    if (!out) return;
    const ops: PageOp[] = items.map((i) => ({
      source_path: i.sourcePath,
      page_index: i.pageIndex,
      rotation_deg: i.rotationDeg,
    }));
    try {
      await saveOrganizedPages(tab.info.path, ops, out);
      closeModal();
      toast("Dokumen berhasil disimpan!");
      await loadPdfPath(out);
    } catch (err) {
      toast(`Gagal menyimpan: ${err}`, true);
    }
  };

  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Tutup";
  cancelBtn.onclick = closeModal;

  openModal("Organize Pages (Extract, Delete, Insert, Reorder)", container, [
    cancelBtn,
    saveBtn,
  ]);
}

// Feature: Watermark Modal
function showWatermarkModal() {
  const tab = getActiveTab();
  if (!tab) return toast("Buka file PDF terlebih dahulu.", true);

  const form = document.createElement("div");
  form.className = "form-grid";
  form.innerHTML = `
    <div class="form-field" style="grid-column:1/-1;">
      <label>Teks Watermark</label>
      <input id="wm-text" type="text" value="" placeholder="Masukkan teks watermark..." />
    </div>
    <div class="form-field">
      <label>Ukuran Font (pt)</label>
      <input id="wm-size" type="number" value="48" min="8" max="160" />
    </div>
    <div class="form-field">
      <label>Opacity (0.1 - 1.0)</label>
      <input id="wm-opacity" type="number" value="0.25" step="0.05" min="0.05" max="1" />
    </div>
    <div class="form-field">
      <label>Rotasi (Derajat)</label>
      <input id="wm-rot" type="number" value="45" min="-180" max="180" />
    </div>
    <div class="form-field">
      <label>Warna</label>
      <input id="wm-color" type="color" value="#ef4444" style="height:36px;padding:2px;" />
    </div>
    <div class="form-field" style="grid-column:1/-1;">
      <label>Posisi</label>
      <select id="wm-pos">
        <option value="center">Tengah Halaman</option>
        <option value="top">Atas Halaman</option>
        <option value="bottom">Bawah Halaman</option>
      </select>
    </div>
  `;

  const applyBtn = document.createElement("button");
  applyBtn.className = "btn btn-primary";
  applyBtn.textContent = "Terapkan & Simpan PDF";
  applyBtn.onclick = async () => {
    const out = await save({
      defaultPath: `Watermarked_${tab.info.file_name}`,
      filters: [{ name: "PDF Files", extensions: ["pdf"] }],
    });
    if (!out) return;
    const opts: WatermarkOptions = {
      text: (form.querySelector("#wm-text") as HTMLInputElement).value,
      font_size: Number((form.querySelector("#wm-size") as HTMLInputElement).value),
      opacity: Number((form.querySelector("#wm-opacity") as HTMLInputElement).value),
      rotation_deg: Number((form.querySelector("#wm-rot") as HTMLInputElement).value),
      color_hex: (form.querySelector("#wm-color") as HTMLInputElement).value,
      position: (form.querySelector("#wm-pos") as HTMLSelectElement).value as
        | "center"
        | "top"
        | "bottom",
    };
    try {
      await applyWatermark(tab.info.path, out, opts);
      closeModal();
      toast("Watermark berhasil diterapkan!");
      await loadPdfPath(out);
    } catch (err) {
      toast(`Gagal watermark: ${err}`, true);
    }
  };

  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Batal";
  cancelBtn.onclick = closeModal;

  openModal("Tambah Watermark PDF", form, [cancelBtn, applyBtn]);
}

// Helper: pick source PDF (active tab or file dialog)
async function pickSourcePdf(): Promise<string | null> {
  const tab = getActiveTab();
  if (tab) return tab.info.path;
  const picked = await open({
    multiple: false,
    filters: [{ name: "PDF Files", extensions: ["pdf"] }],
  });
  return picked && !Array.isArray(picked) ? picked : null;
}

// Pusat Alat PDF
function showToolsHubModal() {
  const wrap = document.createElement("div");
  wrap.style.display = "flex";
  wrap.style.flexDirection = "column";
  wrap.style.gap = "16px";

  const categories: Array<{
    title: string;
    items: Array<{ icon: string; title: string; desc: string; action: () => void }>;
  }> = [
    {
      title: "Organisasi & Optimasi Halaman",
      items: [
        { icon: "🔗", title: "Gabung PDF (Combine)", desc: "Satukan beberapa file PDF menjadi satu dokumen.", action: showCombineModal },
        { icon: "✂️", title: "Pisah PDF (Split)", desc: "Pecah PDF per halaman atau per rentang halaman.", action: showSplitModal },
        { icon: "🗜️", title: "Kompres PDF", desc: "Kecilkan ukuran file PDF tanpa merusak keterbacaan.", action: showCompressModal },
        { icon: "⊞", title: "Kelola Halaman", desc: "Extract, hapus, sisipkan, putar, dan urutkan halaman.", action: showOrganizeModal },
      ],
    },
    {
      title: "Scan & Konversi Dokumen",
      items: [
        { icon: "📸", title: "Scan Dokumen (Kamera)", desc: "Foto kertas, crop 4 sudut, filter Magic Color / B&W.", action: showScannerModal },
        { icon: "🪪", title: "Scan KTP / Kartu (2-Sisi)", desc: "Gabungkan foto depan & belakang kartu dalam 1 A4.", action: showIdCardScanModal },
        { icon: "🖼️", title: "PDF ke Gambar", desc: "Konversi setiap halaman PDF menjadi PNG atau JPG.", action: showPdfToImagesModal },
        { icon: "📷", title: "Gambar ke PDF", desc: "Gabungkan gambar JPG/PNG/WebP menjadi 1 file PDF.", action: showImagesToPdfModal },
        { icon: "📝", title: "Ekstrak Teks (.txt)", desc: "Simpan seluruh teks di dalam PDF ke file teks.", action: runExtractText },
      ],
    },
    {
      title: "Keamanan, Anotasi & Identitas",
      items: [
        { icon: "🔒", title: "Lindungi PDF (Password)", desc: "Kunci PDF dengan enkripsi password standar.", action: showProtectModal },
        { icon: "🔓", title: "Buka Kunci PDF (Unlock)", desc: "Hapus proteksi password dari file PDF.", action: showUnlockModal },
        { icon: "💧", title: "Tambah Watermark", desc: "Beri teks watermark diagonal/posisi kustom.", action: showWatermarkModal },
        { icon: "#️⃣", title: "Nomor Halaman", desc: "Tambahkan nomor halaman otomatis di header/footer.", action: showPageNumbersModal },
        { icon: "✍️", title: "Tanda Tangan (Sign PDF)", desc: "Gambar tanda tangan langsung & tempel ke halaman.", action: showSignModal },
        { icon: "🏷️", title: "Edit Metadata PDF", desc: "Ubah Judul, Penulis, Subjek, dan Kata Kunci PDF.", action: showMetadataModal },
      ],
    },
  ];

  for (const cat of categories) {
    const sec = document.createElement("div");
    const heading = document.createElement("div");
    heading.className = "tools-section-title";
    heading.textContent = cat.title;

    const grid = document.createElement("div");
    grid.className = "tools-grid";

    for (const t of cat.items) {
      const btn = document.createElement("button");
      btn.className = "tool-tile";
      btn.innerHTML = `<div class="tool-tile-icon">${t.icon}</div><div class="tool-tile-title">${t.title}</div><div class="tool-tile-desc">${t.desc}</div>`;
      btn.onclick = () => {
        closeModal();
        t.action();
      };
      grid.appendChild(btn);
    }

    sec.append(heading, grid);
    wrap.appendChild(sec);
  }

  const closeBtn = document.createElement("button");
  closeBtn.className = "btn btn-ghost";
  closeBtn.textContent = "Tutup";
  closeBtn.onclick = closeModal;

  openModal("Pusat Alat PDF — Rust-PDF", wrap, [closeBtn]);
}

// Feature: Document Scanner (Camera + 4-Corner Perspective Crop + Filters)
function showScannerModal() {
  const scannedPaths: string[] = [];
  const scannedUrls: string[] = [];
  let rawBytes: Uint8Array | null = null;
  let loadedImg: HTMLImageElement | null = null;
  let rotationDeg = 0;
  let corners: [[number, number], [number, number], [number, number], [number, number]] = [
    [0.06, 0.06],
    [0.94, 0.06],
    [0.94, 0.94],
    [0.06, 0.94],
  ];
  let activeHandle = -1;

  const wrap = document.createElement("div");
  wrap.style.display = "flex";
  wrap.style.flexDirection = "column";
  wrap.style.gap = "10px";

  const topBtns = document.createElement("div");
  topBtns.style.display = "flex";
  topBtns.style.flexWrap = "wrap";
  topBtns.style.gap = "8px";

  const camInput = document.createElement("input");
  camInput.type = "file";
  camInput.accept = "image/*";
  camInput.setAttribute("capture", "environment");
  camInput.className = "hidden";

  const galInput = document.createElement("input");
  galInput.type = "file";
  galInput.accept = "image/*";
  galInput.className = "hidden";

  const btnCam = document.createElement("button");
  btnCam.className = "btn btn-primary btn-xs";
  btnCam.textContent = "📷 Ambil Foto (Kamera)";
  btnCam.onclick = () => camInput.click();

  const btnGal = document.createElement("button");
  btnGal.className = "btn btn-ghost btn-xs";
  btnGal.textContent = "🖼️ Pilih Foto dari Galeri";
  btnGal.onclick = () => galInput.click();

  const filterSelect = document.createElement("select");
  filterSelect.style.padding = "5px 8px";
  filterSelect.style.borderRadius = "7px";
  filterSelect.style.background = "var(--bg-input)";
  filterSelect.style.color = "var(--text-primary)";
  filterSelect.style.border = "1px solid var(--border)";
  filterSelect.innerHTML = `
    <option value="magic" selected>Filter: Magic Color</option>
    <option value="bw">Filter: Hitam Putih (Scan)</option>
    <option value="grayscale">Filter: Grayscale</option>
    <option value="original">Filter: Original</option>
  `;

  const btnRot = document.createElement("button");
  btnRot.className = "btn btn-ghost btn-xs";
  btnRot.textContent = "↻ Putar 90°";

  topBtns.append(camInput, galInput, btnCam, btnGal, filterSelect, btnRot);

  const stage = document.createElement("div");
  stage.className = "scan-stage";
  const canvas = document.createElement("canvas");
  canvas.width = 480;
  canvas.height = 320;
  stage.appendChild(canvas);
  const ctx = canvas.getContext("2d")!;

  const drawStage = () => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!loadedImg) {
      ctx.fillStyle = "#94a3b8";
      ctx.font = "13px Segoe UI, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Ambil foto dokumen atau pilih dari galeri untuk mulai scan", canvas.width / 2, canvas.height / 2);
      return;
    }
    ctx.drawImage(loadedImg, 0, 0, canvas.width, canvas.height);
    const pts = corners.map(([nx, ny]) => [nx * canvas.width, ny * canvas.height]);
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < 4; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
    ctx.stroke();

    pts.forEach(([px, py], i) => {
      ctx.fillStyle = i === activeHandle ? "#f59e0b" : "#3b82f6";
      ctx.beginPath();
      ctx.arc(px, py, 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2;
      ctx.stroke();
    });
  };
  drawStage();

  const loadSelectedFile = async (file: File) => {
    const ab = await file.arrayBuffer();
    rawBytes = new Uint8Array(ab);
    rotationDeg = 0;
    corners = [
      [0.06, 0.06],
      [0.94, 0.06],
      [0.94, 0.94],
      [0.06, 0.94],
    ];
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      loadedImg = img;
      const maxW = 480;
      const maxH = 340;
      const ratio = Math.min(maxW / img.width, maxH / img.height);
      canvas.width = Math.max(160, Math.round(img.width * ratio));
      canvas.height = Math.max(160, Math.round(img.height * ratio));
      drawStage();
      URL.revokeObjectURL(url);
    };
    img.src = url;
  };

  camInput.onchange = () => {
    if (camInput.files?.[0]) loadSelectedFile(camInput.files[0]);
  };
  galInput.onchange = () => {
    if (galInput.files?.[0]) loadSelectedFile(galInput.files[0]);
  };
  btnRot.onclick = () => {
    if (!loadedImg) return;
    rotationDeg = (rotationDeg + 90) % 360;
    toast(`Rotasi disetel ${rotationDeg}° saat diproses`);
  };

  canvas.onpointerdown = (e) => {
    if (!loadedImg) return;
    const r = canvas.getBoundingClientRect();
    const nx = (e.clientX - r.left) / r.width;
    const ny = (e.clientY - r.top) / r.height;
    let best = -1;
    let bestDist = 0.09;
    corners.forEach(([cx, cy], idx) => {
      const d = Math.hypot(cx - nx, cy - ny);
      if (d < bestDist) {
        bestDist = d;
        best = idx;
      }
    });
    activeHandle = best;
    drawStage();
  };
  canvas.onpointermove = (e) => {
    if (activeHandle === -1) return;
    const r = canvas.getBoundingClientRect();
    corners[activeHandle] = [
      Math.max(0.01, Math.min(0.99, (e.clientX - r.left) / r.width)),
      Math.max(0.01, Math.min(0.99, (e.clientY - r.top) / r.height)),
    ];
    drawStage();
  };
  canvas.onpointerup = () => {
    activeHandle = -1;
    drawStage();
  };

  const thumbsRow = document.createElement("div");
  thumbsRow.className = "scan-thumbs-row";

  const renderThumbs = () => {
    thumbsRow.innerHTML = "";
    scannedUrls.forEach((u, idx) => {
      const chip = document.createElement("div");
      chip.className = "scan-thumb-chip";
      const im = document.createElement("img");
      im.src = u;
      const del = document.createElement("button");
      del.textContent = "✕";
      del.onclick = () => {
        URL.revokeObjectURL(u);
        scannedUrls.splice(idx, 1);
        scannedPaths.splice(idx, 1);
        renderThumbs();
      };
      chip.append(im, del);
      thumbsRow.appendChild(chip);
    });
  };

  const btnAddPage = document.createElement("button");
  btnAddPage.className = "btn btn-accent btn-xs";
  btnAddPage.textContent = "✓ Proses & Tambah ke Halaman Scan";
  btnAddPage.onclick = async () => {
    if (!rawBytes) return toast("Ambil atau pilih foto terlebih dahulu.", true);
    if (!("__TAURI_INTERNALS__" in window)) {
      toast("Pemrosesan scan Rust aktif di aplikasi Android/Windows native.");
      return;
    }
    try {
      const filter = filterSelect.value as "original" | "magic" | "grayscale" | "bw";
      const outBytes = await processScanImage(rawBytes, corners, filter, rotationDeg);
      const savedPath = await writeTempBytes("scan_page", "jpg", outBytes);
      scannedPaths.push(savedPath);
      scannedUrls.push(URL.createObjectURL(new Blob([new Uint8Array(outBytes)], { type: "image/jpeg" })));
      renderThumbs();
      toast(`Halaman ke-${scannedPaths.length} berhasil di-scan!`);
    } catch (err) {
      toast(`Gagal memproses scan: ${err}`, true);
    }
  };

  wrap.append(topBtns, stage, btnAddPage, thumbsRow);

  const makeTempBtn = document.createElement("button");
  makeTempBtn.className = "btn btn-primary";
  makeTempBtn.textContent = "Buat PDF (Tab Baru)";
  makeTempBtn.onclick = async () => {
    if (!scannedPaths.length) return toast("Tambahkan minimal 1 halaman hasil scan.", true);
    try {
      const tempPath = await getTempPdfPath("ScanDokumen");
      await imagesToPdf(scannedPaths, tempPath, { page_size: "a4", orientation: "auto", margin_pt: 16 });
      closeModal();
      await loadPdfPath(tempPath, { isTemp: true, displayName: "Scan_Dokumen.pdf" });
      toast(`PDF hasil scan (${scannedPaths.length} hal) dibuka!`);
    } catch (err) {
      toast(`Gagal membuat PDF scan: ${err}`, true);
    }
  };

  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Tutup";
  cancelBtn.onclick = () => {
    scannedUrls.forEach((u) => URL.revokeObjectURL(u));
    closeModal();
  };

  openModal("Scan Dokumen (Kamera & Crop 4 Sudut)", wrap, [cancelBtn, makeTempBtn]);
}

// Feature: ID Card / KTP 2-in-1 A4 Scanner
function showIdCardScanModal() {
  let frontBytes: Uint8Array | null = null;
  let backBytes: Uint8Array | null = null;

  const form = document.createElement("div");
  form.className = "form-grid";
  form.innerHTML = `
    <div class="form-field">
      <label>Sisi Depan KTP / Kartu</label>
      <input id="id-front" type="file" accept="image/*" capture="environment" />
    </div>
    <div class="form-field">
      <label>Sisi Belakang KTP / Kartu</label>
      <input id="id-back" type="file" accept="image/*" capture="environment" />
    </div>
  `;

  (form.querySelector("#id-front") as HTMLInputElement).onchange = async (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) frontBytes = new Uint8Array(await f.arrayBuffer());
  };
  (form.querySelector("#id-back") as HTMLInputElement).onchange = async (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) backBytes = new Uint8Array(await f.arrayBuffer());
  };

  const goBtn = document.createElement("button");
  goBtn.className = "btn btn-primary";
  goBtn.textContent = "Gabung ke 1 Halaman A4 (Tab Baru)";
  goBtn.onclick = async () => {
    if (!frontBytes || !backBytes) return toast("Pilih/foto sisi depan dan sisi belakang.", true);
    if (!("__TAURI_INTERNALS__" in window)) {
      toast("Fitur Scan KTP aktif di aplikasi Android/Windows native.");
      return;
    }
    try {
      const tempPath = await getTempPdfPath("ScanKTP");
      await idCardToPdf(frontBytes, backBytes, tempPath);
      closeModal();
      await loadPdfPath(tempPath, { isTemp: true, displayName: "Scan_Kartu_2Sisi.pdf" });
      toast("PDF KTP 2-Sisi berhasil dibuat!");
    } catch (err) {
      toast(`Gagal membuat PDF KTP: ${err}`, true);
    }
  };

  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Batal";
  cancelBtn.onclick = closeModal;

  openModal("Scan KTP / Kartu Identitas (2-in-1 A4)", form, [cancelBtn, goBtn]);
}

async function showSplitModal() {
  const src = await pickSourcePdf();
  if (!src) return;
  const form = document.createElement("div");
  form.className = "form-grid";
  form.innerHTML = `
    <div class="form-field">
      <label>Mode Pemisahan</label>
      <select id="sp-mode">
        <option value="every_n">Setiap N Halaman</option>
        <option value="ranges">Rentang Halaman (Contoh: 1-3, 4-6)</option>
      </select>
    </div>
    <div class="form-field">
      <label>Nilai (Angka N atau Rentang)</label>
      <input id="sp-param" type="text" value="1" />
    </div>
  `;
  const splitTempBtn = document.createElement("button");
  splitTempBtn.className = "btn btn-primary";
  splitTempBtn.textContent = "Pisah ke Tab Baru (Temp)";
  splitTempBtn.onclick = async () => {
    const mode = (form.querySelector("#sp-mode") as HTMLSelectElement).value as "every_n" | "ranges";
    const param = (form.querySelector("#sp-param") as HTMLInputElement).value;
    try {
      const sampleTemp = await getTempPdfPath("Split");
      const tempDir = sampleTemp.replace(/\.pdf$/i, "");
      const files = await splitPdf(src, mode, param, tempDir);
      closeModal();
      for (let i = 0; i < files.length; i++) {
        await loadPdfPath(files[i], {
          isTemp: true,
          displayName: `Split_Part${i + 1}.pdf`,
        });
      }
      toast(`Berhasil dipisah menjadi ${files.length} tab sementara!`);
    } catch (err) {
      toast(`Gagal split: ${err}`, true);
    }
  };

  const runBtn = document.createElement("button");
  runBtn.className = "btn btn-ghost";
  runBtn.textContent = "Simpan ke Folder...";
  runBtn.onclick = async () => {
    const outDir = await open({ directory: true, multiple: false });
    if (!outDir || Array.isArray(outDir)) return;
    const mode = (form.querySelector("#sp-mode") as HTMLSelectElement).value as "every_n" | "ranges";
    const param = (form.querySelector("#sp-param") as HTMLInputElement).value;
    try {
      const files = await splitPdf(src, mode, param, outDir);
      closeModal();
      toast(`Berhasil dipisah menjadi ${files.length} file PDF!`);
    } catch (err) {
      toast(`Gagal split: ${err}`, true);
    }
  };
  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Batal";
  cancelBtn.onclick = closeModal;
  openModal("Pisah PDF (Split)", form, [cancelBtn, runBtn, splitTempBtn]);
}

async function showCompressModal() {
  const src = await pickSourcePdf();
  if (!src) return;
  const form = document.createElement("div");
  form.className = "form-field";
  form.innerHTML = `
    <label>Tingkat Kompresi</label>
    <select id="cmp-level">
      <option value="low">Ringan (Kualitas Tinggi)</option>
      <option value="medium" selected>Sedang (Seimbang - Direkomendasikan)</option>
      <option value="high">Maksimal (Ukuran Paling Kecil)</option>
    </select>
  `;
  const runBtn = document.createElement("button");
  runBtn.className = "btn btn-primary";
  runBtn.textContent = "Kompres & Simpan";
  runBtn.onclick = async () => {
    const out = await save({ defaultPath: "Compressed.pdf", filters: [{ name: "PDF Files", extensions: ["pdf"] }] });
    if (!out) return;
    const level = (form.querySelector("#cmp-level") as HTMLSelectElement).value as "low" | "medium" | "high";
    try {
      const res = await compressPdf(src, out, level);
      closeModal();
      const origKb = Math.round(res.original_bytes / 1024);
      const compKb = Math.round(res.compressed_bytes / 1024);
      toast(`Kompresi selesai: ${origKb} KB → ${compKb} KB`);
      await loadPdfPath(out);
    } catch (err) {
      toast(`Gagal kompres: ${err}`, true);
    }
  };
  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Batal";
  cancelBtn.onclick = closeModal;
  openModal("Kompres PDF", form, [cancelBtn, runBtn]);
}

async function showPdfToImagesModal() {
  const src = await pickSourcePdf();
  if (!src) return;
  const form = document.createElement("div");
  form.className = "form-grid";
  form.innerHTML = `
    <div class="form-field">
      <label>Format Gambar</label>
      <select id="p2i-fmt">
        <option value="png">PNG (Tajam / Lossless)</option>
        <option value="jpg">JPG (Ukuran Ringan)</option>
      </select>
    </div>
    <div class="form-field">
      <label>Lebar Resolusi (px)</label>
      <input id="p2i-width" type="number" value="1600" min="400" max="3600" />
    </div>
  `;
  const runBtn = document.createElement("button");
  runBtn.className = "btn btn-primary";
  runBtn.textContent = "Pilih Folder & Export";
  runBtn.onclick = async () => {
    const outDir = await open({ directory: true, multiple: false });
    if (!outDir || Array.isArray(outDir)) return;
    const fmt = (form.querySelector("#p2i-fmt") as HTMLSelectElement).value as "png" | "jpg";
    const width = Number((form.querySelector("#p2i-width") as HTMLInputElement).value);
    try {
      const files = await pdfToImages(src, fmt, width, outDir);
      closeModal();
      toast(`Berhasil export ${files.length} gambar!`);
    } catch (err) {
      toast(`Gagal export gambar: ${err}`, true);
    }
  };
  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Batal";
  cancelBtn.onclick = closeModal;
  openModal("PDF ke Gambar", form, [cancelBtn, runBtn]);
}

async function showImagesToPdfModal() {
  const imgs: string[] = [];
  const wrap = document.createElement("div");
  wrap.style.display = "flex";
  wrap.style.flexDirection = "column";
  wrap.style.gap = "12px";

  const optsForm = document.createElement("div");
  optsForm.className = "form-grid";
  optsForm.innerHTML = `
    <div class="form-field">
      <label>Ukuran Halaman</label>
      <select id="i2p-size">
        <option value="a4" selected>A4 (Standar Dokumen)</option>
        <option value="letter">Letter</option>
        <option value="fit">Pas Ukuran Gambar</option>
      </select>
    </div>
    <div class="form-field">
      <label>Orientasi</label>
      <select id="i2p-orient">
        <option value="auto" selected>Otomatis (Sesuai Foto)</option>
        <option value="portrait">Portrait (Tegak)</option>
        <option value="landscape">Landscape (Mendatar)</option>
      </select>
    </div>
    <div class="form-field" style="grid-column:1/-1;">
      <label>Margin Halaman</label>
      <select id="i2p-margin">
        <option value="20" selected>Tipis (20 pt)</option>
        <option value="0">Tanpa Margin (Full Page)</option>
        <option value="36">Standar (36 pt)</option>
      </select>
    </div>
  `;

  const listEl = document.createElement("div");
  listEl.className = "file-list";

  const renderList = () => {
    listEl.innerHTML = "";
    if (!imgs.length) {
      listEl.innerHTML = `<p style="color:var(--text-secondary);">Belum ada gambar/foto dipilih. Klik "+ Tambah Gambar / Foto" di atas.</p>`;
      return;
    }
    imgs.forEach((f, idx) => {
      const row = document.createElement("div");
      row.className = "file-row";
      const nameSpan = document.createElement("span");
      nameSpan.style.overflow = "hidden";
      nameSpan.style.textOverflow = "ellipsis";
      nameSpan.style.whiteSpace = "nowrap";
      nameSpan.textContent = `${idx + 1}. ${f}`;
      row.appendChild(nameSpan);

      const actions = document.createElement("div");
      actions.style.display = "flex";
      actions.style.gap = "4px";
      const up = document.createElement("button");
      up.className = "btn-icon";
      up.textContent = "↑";
      up.onclick = () => {
        if (idx > 0) {
          [imgs[idx - 1], imgs[idx]] = [imgs[idx], imgs[idx - 1]];
          renderList();
        }
      };
      const down = document.createElement("button");
      down.className = "btn-icon";
      down.textContent = "↓";
      down.onclick = () => {
        if (idx < imgs.length - 1) {
          [imgs[idx + 1], imgs[idx]] = [imgs[idx], imgs[idx + 1]];
          renderList();
        }
      };
      const rm = document.createElement("button");
      rm.className = "btn-icon";
      rm.textContent = "✕";
      rm.onclick = () => {
        imgs.splice(idx, 1);
        renderList();
      };
      actions.append(up, down, rm);
      row.appendChild(actions);
      listEl.appendChild(row);
    });
  };

  const addBtn = document.createElement("button");
  addBtn.className = "btn btn-ghost";
  addBtn.textContent = "+ Tambah Gambar / Foto (JPG, PNG, WebP)";
  addBtn.onclick = async () => {
    const picked = await open({
      multiple: true,
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] }],
    });
    if (!picked) return;
    const arr = Array.isArray(picked) ? picked : [picked];
    imgs.push(...arr);
    renderList();
  };

  renderList();
  wrap.append(optsForm, addBtn, listEl);

  const readOpts = (): ImageToPdfOptions => ({
    page_size: (optsForm.querySelector("#i2p-size") as HTMLSelectElement).value as ImageToPdfOptions["page_size"],
    orientation: (optsForm.querySelector("#i2p-orient") as HTMLSelectElement).value as ImageToPdfOptions["orientation"],
    margin_pt: Number((optsForm.querySelector("#i2p-margin") as HTMLSelectElement).value),
  });

  const tempBtn = document.createElement("button");
  tempBtn.className = "btn btn-primary";
  tempBtn.textContent = "Buat & Buka di Tab Baru (Temp)";
  tempBtn.onclick = async () => {
    if (!imgs.length) return toast("Pilih minimal 1 gambar/foto.", true);
    try {
      const tempPath = await getTempPdfPath("FotoToPDF");
      await imagesToPdf(imgs, tempPath, readOpts());
      closeModal();
      await loadPdfPath(tempPath, { isTemp: true, displayName: "Foto_ke_PDF.pdf" });
      toast(`PDF dibuat dari ${imgs.length} gambar di tab sementara!`);
    } catch (err) {
      toast(`Gagal Gambar ke PDF: ${err}`, true);
    }
  };

  const saveBtn = document.createElement("button");
  saveBtn.className = "btn btn-ghost";
  saveBtn.textContent = "Simpan ke PDF...";
  saveBtn.onclick = async () => {
    if (!imgs.length) return toast("Pilih minimal 1 gambar/foto.", true);
    const out = await save({ defaultPath: "Foto_ke_PDF.pdf", filters: [{ name: "PDF Files", extensions: ["pdf"] }] });
    if (!out) return;
    try {
      await imagesToPdf(imgs, out, readOpts());
      closeModal();
      toast(`Berhasil membuat PDF dari ${imgs.length} gambar!`);
      await loadPdfPath(out);
    } catch (err) {
      toast(`Gagal Gambar ke PDF: ${err}`, true);
    }
  };

  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Batal";
  cancelBtn.onclick = closeModal;

  openModal("Buat PDF dari Gambar / Foto", wrap, [cancelBtn, saveBtn, tempBtn]);
}

async function showProtectModal() {
  const src = await pickSourcePdf();
  if (!src) return;
  const form = document.createElement("div");
  form.className = "form-grid";
  form.innerHTML = `
    <div class="form-field">
      <label>Password Buka PDF (User Password)</label>
      <input id="pr-user" type="password" placeholder="Masukkan password..." />
    </div>
    <div class="form-field">
      <label>Owner Password (Opsional)</label>
      <input id="pr-owner" type="password" placeholder="Kosongkan jika sama" />
    </div>
  `;
  const runBtn = document.createElement("button");
  runBtn.className = "btn btn-primary";
  runBtn.textContent = "Kunci & Simpan PDF";
  runBtn.onclick = async () => {
    const userPw = (form.querySelector("#pr-user") as HTMLInputElement).value;
    const ownerPw = (form.querySelector("#pr-owner") as HTMLInputElement).value;
    const out = await save({ defaultPath: "Protected.pdf", filters: [{ name: "PDF Files", extensions: ["pdf"] }] });
    if (!out) return;
    try {
      await protectPdf(src, out, userPw, ownerPw);
      closeModal();
      toast("PDF berhasil dikunci dengan password!");
    } catch (err) {
      toast(`Gagal protect: ${err}`, true);
    }
  };
  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Batal";
  cancelBtn.onclick = closeModal;
  openModal("Lindungi PDF dengan Password", form, [cancelBtn, runBtn]);
}

async function showUnlockModal() {
  const picked = await open({ multiple: false, filters: [{ name: "PDF Files", extensions: ["pdf"] }] });
  if (!picked || Array.isArray(picked)) return;
  const form = document.createElement("div");
  form.className = "form-field";
  form.innerHTML = `<label>Password PDF Saat Ini</label><input id="ul-pw" type="password" placeholder="Masukkan password..." />`;
  const runBtn = document.createElement("button");
  runBtn.className = "btn btn-primary";
  runBtn.textContent = "Buka Kunci & Simpan";
  runBtn.onclick = async () => {
    const pw = (form.querySelector("#ul-pw") as HTMLInputElement).value;
    const out = await save({ defaultPath: "Unlocked.pdf", filters: [{ name: "PDF Files", extensions: ["pdf"] }] });
    if (!out) return;
    try {
      await unlockPdf(picked, pw, out);
      closeModal();
      toast("Password PDF berhasil dihapus!");
      await loadPdfPath(out);
    } catch (err) {
      toast(`Gagal unlock: ${err}`, true);
    }
  };
  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Batal";
  cancelBtn.onclick = closeModal;
  openModal("Buka Kunci PDF (Unlock)", form, [cancelBtn, runBtn]);
}

async function showPageNumbersModal() {
  const src = await pickSourcePdf();
  if (!src) return;
  const form = document.createElement("div");
  form.className = "form-grid";
  form.innerHTML = `
    <div class="form-field">
      <label>Format Nomor</label>
      <input id="pn-tpl" type="text" value="Halaman {n} dari {total}" />
    </div>
    <div class="form-field">
      <label>Posisi</label>
      <select id="pn-pos">
        <option value="bottom-center">Bawah Tengah</option>
        <option value="bottom-right">Bawah Kanan</option>
        <option value="bottom-left">Bawah Kiri</option>
        <option value="top-center">Atas Tengah</option>
        <option value="top-right">Atas Kanan</option>
      </select>
    </div>
    <div class="form-field">
      <label>Ukuran Font (pt)</label>
      <input id="pn-size" type="number" value="10" min="7" max="36" />
    </div>
    <div class="form-field">
      <label>Mulai dari Halaman</label>
      <input id="pn-start" type="number" value="1" min="1" />
    </div>
  `;
  const runBtn = document.createElement("button");
  runBtn.className = "btn btn-primary";
  runBtn.textContent = "Terapkan & Simpan";
  runBtn.onclick = async () => {
    const out = await save({ defaultPath: "Numbered.pdf", filters: [{ name: "PDF Files", extensions: ["pdf"] }] });
    if (!out) return;
    const opts: PageNumberOptions = {
      template: (form.querySelector("#pn-tpl") as HTMLInputElement).value,
      position: (form.querySelector("#pn-pos") as HTMLSelectElement).value as PageNumberOptions["position"],
      font_size: Number((form.querySelector("#pn-size") as HTMLInputElement).value),
      start_page: Number((form.querySelector("#pn-start") as HTMLInputElement).value),
    };
    try {
      await addPageNumbers(src, out, opts);
      closeModal();
      toast("Nomor halaman berhasil ditambahkan!");
      await loadPdfPath(out);
    } catch (err) {
      toast(`Gagal nomor halaman: ${err}`, true);
    }
  };
  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Batal";
  cancelBtn.onclick = closeModal;
  openModal("Tambah Nomor Halaman", form, [cancelBtn, runBtn]);
}

async function showSignModal() {
  const src = await pickSourcePdf();
  if (!src) return;
  const tab = getActiveTab();
  const defaultPage = tab ? tab.currentPage : 1;

  const wrap = document.createElement("div");
  wrap.style.display = "flex";
  wrap.style.flexDirection = "column";
  wrap.style.gap = "10px";
  wrap.innerHTML = `
    <canvas id="sig-pad" class="sig-canvas" width="600" height="180"></canvas>
    <div class="form-grid">
      <div class="form-field"><label>Halaman Target</label><input id="sig-page" type="number" value="${defaultPage}" min="1" /></div>
      <div class="form-field"><label>Posisi</label><select id="sig-pos"><option value="br">Kanan Bawah</option><option value="bl">Kiri Bawah</option><option value="c">Tengah</option></select></div>
    </div>
  `;

  const canvas = wrap.querySelector("#sig-pad") as HTMLCanvasElement;
  const ctx = canvas.getContext("2d")!;
  ctx.strokeStyle = "#0f172a";
  ctx.lineWidth = 3;
  ctx.lineCap = "round";
  let drawing = false;
  let hasDrawn = false;
  canvas.onpointerdown = (e) => {
    drawing = true;
    hasDrawn = true;
    const r = canvas.getBoundingClientRect();
    ctx.beginPath();
    ctx.moveTo(((e.clientX - r.left) / r.width) * canvas.width, ((e.clientY - r.top) / r.height) * canvas.height);
  };
  canvas.onpointermove = (e) => {
    if (!drawing) return;
    const r = canvas.getBoundingClientRect();
    ctx.lineTo(((e.clientX - r.left) / r.width) * canvas.width, ((e.clientY - r.top) / r.height) * canvas.height);
    ctx.stroke();
  };
  canvas.onpointerup = () => (drawing = false);

  const clearBtn = document.createElement("button");
  clearBtn.className = "btn btn-ghost";
  clearBtn.textContent = "Bersihkan";
  clearBtn.onclick = () => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    hasDrawn = false;
  };

  const saveBtn = document.createElement("button");
  saveBtn.className = "btn btn-primary";
  saveBtn.textContent = "Tempel & Simpan PDF";
  saveBtn.onclick = async () => {
    if (!hasDrawn) {
      toast("Silakan gambar tanda tangan terlebih dahulu.", true);
      return;
    }
    const out = await save({ defaultPath: "Signed.pdf", filters: [{ name: "PDF Files", extensions: ["pdf"] }] });
    if (!out) return;
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
    if (!blob) return;
    const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
    const pageNum = Math.max(1, Number((wrap.querySelector("#sig-page") as HTMLInputElement).value));
    const pos = (wrap.querySelector("#sig-pos") as HTMLSelectElement).value;
    const [x, y] = pos === "bl" ? [0.08, 0.78] : pos === "c" ? [0.35, 0.45] : [0.65, 0.78];
    try {
      await signPdf(src, out, { page_index: pageNum - 1, png_bytes: bytes, x, y, w: 0.25, h: 0.1 });
      closeModal();
      toast("Tanda tangan berhasil ditempelkan ke PDF!");
      await loadPdfPath(out);
    } catch (err) {
      toast(`Gagal sign PDF: ${err}`, true);
    }
  };
  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Batal";
  cancelBtn.onclick = closeModal;
  openModal("Tanda Tangan PDF (Sign)", wrap, [clearBtn, cancelBtn, saveBtn]);
}

async function runExtractText() {
  const src = await pickSourcePdf();
  if (!src) return;
  const out = await save({ defaultPath: "ExtractedText.txt", filters: [{ name: "Text File", extensions: ["txt"] }] });
  if (!out) return;
  try {
    await extractAllText(src, out);
    toast("Seluruh teks berhasil diekstrak ke .txt!");
  } catch (err) {
    toast(`Gagal ekstrak teks: ${err}`, true);
  }
}

async function showMetadataModal() {
  const src = await pickSourcePdf();
  if (!src) return;
  const meta: PdfMetadata = await getPdfMetadata(src).catch(() => ({ title: "", author: "", subject: "", keywords: "" }));
  const form = document.createElement("div");
  form.className = "form-grid";
  form.innerHTML = `
    <div class="form-field"><label>Judul (Title)</label><input id="md-title" type="text" /></div>
    <div class="form-field"><label>Penulis (Author)</label><input id="md-author" type="text" /></div>
    <div class="form-field"><label>Subjek (Subject)</label><input id="md-subject" type="text" /></div>
    <div class="form-field"><label>Kata Kunci (Keywords)</label><input id="md-kw" type="text" /></div>
  `;
  (form.querySelector("#md-title") as HTMLInputElement).value = meta.title;
  (form.querySelector("#md-author") as HTMLInputElement).value = meta.author;
  (form.querySelector("#md-subject") as HTMLInputElement).value = meta.subject;
  (form.querySelector("#md-kw") as HTMLInputElement).value = meta.keywords;
  const runBtn = document.createElement("button");
  runBtn.className = "btn btn-primary";
  runBtn.textContent = "Simpan Metadata";
  runBtn.onclick = async () => {
    const out = await save({ defaultPath: "MetadataUpdated.pdf", filters: [{ name: "PDF Files", extensions: ["pdf"] }] });
    if (!out) return;
    try {
      await savePdfMetadata(src, out, {
        title: (form.querySelector("#md-title") as HTMLInputElement).value,
        author: (form.querySelector("#md-author") as HTMLInputElement).value,
        subject: (form.querySelector("#md-subject") as HTMLInputElement).value,
        keywords: (form.querySelector("#md-kw") as HTMLInputElement).value,
      });
      closeModal();
      toast("Metadata PDF berhasil diperbarui!");
    } catch (err) {
      toast(`Gagal simpan metadata: ${err}`, true);
    }
  };
  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Batal";
  cancelBtn.onclick = closeModal;
  openModal("Edit Metadata PDF", form, [cancelBtn, runBtn]);
}

// Dual Theme (Light / Dark)
function applyTheme(theme: "dark" | "light") {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("rust-pdf-theme", theme);
  $("icon-sun").classList.toggle("hidden", theme === "dark");
  $("icon-moon").classList.toggle("hidden", theme === "light");
}

applyTheme((localStorage.getItem("rust-pdf-theme") as "dark" | "light") || "dark");

$("btn-theme-toggle").onclick = () => {
  const current = document.documentElement.getAttribute("data-theme");
  applyTheme(current === "dark" ? "light" : "dark");
};

// Quick tools on Welcome Screen
document.querySelectorAll(".quick-tool-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const action = (btn as HTMLElement).dataset.quick;
    if (action === "scan") showScannerModal();
    else if (action === "split") showSplitModal();
    else if (action === "compress") showCompressModal();
    else if (action === "img2pdf") showImagesToPdfModal();
    else if (action === "sign") showSignModal();
  });
});

// Mobile / Android UI Controls
function showMobileTabsSheet() {
  const list = document.createElement("div");
  list.className = "file-list";
  if (!tabs.length) {
    list.innerHTML = `<p style="color:var(--text-secondary);">Belum ada file PDF yang terbuka.</p>`;
  } else {
    tabs.forEach((t) => {
      const row = document.createElement("div");
      row.className = "file-row";
      row.style.cursor = "pointer";
      if (t.info.doc_id === activeTabId) row.style.borderColor = "var(--accent)";
      row.onclick = () => {
        switchTab(t.info.doc_id);
        closeModal();
      };
      const lbl = document.createElement("span");
      lbl.textContent = `${t.isTemp ? "[TEMP] " : ""}${t.displayName} (${t.info.page_count} hal)`;
      const closeBtn = document.createElement("button");
      closeBtn.className = "btn-icon";
      closeBtn.textContent = "✕";
      closeBtn.onclick = (e) => {
        e.stopPropagation();
        removeTab(t.info.doc_id);
        closeModal();
        if (tabs.length) showMobileTabsSheet();
      };
      row.append(lbl, closeBtn);
      list.appendChild(row);
    });
  }
  const openNew = document.createElement("button");
  openNew.className = "btn btn-primary";
  openNew.textContent = "+ Buka PDF Baru";
  openNew.onclick = () => {
    closeModal();
    openPdfDialog();
  };
  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "Tutup";
  cancelBtn.onclick = closeModal;
  openModal(`Tab Terbuka (${tabs.length})`, list, [cancelBtn, openNew]);
}

function showMobileMenuSheet() {
  const grid = document.createElement("div");
  grid.className = "tools-grid";
  const items: Array<{ icon: string; title: string; fn: () => void }> = [
    { icon: "⊞", title: "Kelola Halaman", fn: showOrganizeModal },
    { icon: "💧", title: "Watermark", fn: showWatermarkModal },
    { icon: "🖍️", title: "Highlight", fn: () => btnModeHighlight.click() },
    { icon: "💾", title: "Simpan PDF", fn: saveActiveTab },
    { icon: "🖨️", title: "Cetak PDF", fn: printActivePdf },
    { icon: "🔄", title: "Cek Pembaruan", fn: checkForUpdates },
  ];
  items.forEach((it) => {
    const b = document.createElement("button");
    b.className = "tool-tile";
    b.innerHTML = `<div class="tool-tile-icon">${it.icon}</div><div class="tool-tile-title">${it.title}</div>`;
    b.onclick = () => {
      closeModal();
      it.fn();
    };
    grid.appendChild(b);
  });
  const closeBtn = document.createElement("button");
  closeBtn.className = "btn btn-ghost";
  closeBtn.textContent = "Tutup";
  closeBtn.onclick = closeModal;
  openModal("Menu Lainnya", grid, [closeBtn]);
}

function showMobileSearchSheet() {
  const tab = getActiveTab();
  if (!tab) return toast("Buka file PDF terlebih dahulu.", true);
  const form = document.createElement("div");
  form.className = "form-field";
  form.innerHTML = `<label>Cari teks di dalam dokumen</label><input id="m-search-in" type="text" placeholder="Ketik kata kunci..." />`;
  const inp = form.querySelector("#m-search-in") as HTMLInputElement;
  inp.value = inputSearch.value;
  const goBtn = document.createElement("button");
  goBtn.className = "btn btn-primary";
  goBtn.textContent = "Cari";
  goBtn.onclick = async () => {
    inputSearch.value = inp.value;
    closeModal();
    await runSearch();
    if (tab.searchMatches.length) {
      toast(`Ditemukan ${tab.searchMatches.length} hasil`);
    } else if (inp.value.trim()) {
      toast("Teks tidak ditemukan.", true);
    }
  };
  const closeBtn = document.createElement("button");
  closeBtn.className = "btn btn-ghost";
  closeBtn.textContent = "Batal";
  closeBtn.onclick = closeModal;
  openModal("Cari Teks", form, [closeBtn, goBtn]);
  setTimeout(() => inp.focus(), 50);
}

$("m-btn-open").onclick = openPdfDialog;
$("m-btn-theme").onclick = () => $("btn-theme-toggle").click();
$("m-btn-search").onclick = showMobileSearchSheet;
$("m-zoom-in").onclick = () => $("btn-zoom-in").click();
$("m-zoom-out").onclick = () => $("btn-zoom-out").click();
$("m-rotate").onclick = () => $("btn-rotate-right").click();

document.querySelectorAll(".m-nav-item").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".m-nav-item").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    const nav = (btn as HTMLElement).dataset.mnav;
    if (nav === "tabs") showMobileTabsSheet();
    else if (nav === "tools") showToolsHubModal();
    else if (nav === "menu") showMobileMenuSheet();
    else closeModal();
  });
});

// Event Listeners
$("btn-tools-hub").onclick = showToolsHubModal;
$("btn-welcome-tools").onclick = showToolsHubModal;
$("btn-open-top").onclick = openPdfDialog;
$("btn-welcome-open").onclick = openPdfDialog;
$("btn-combine-top").onclick = showCombineModal;
$("btn-welcome-combine").onclick = showCombineModal;
$("btn-organize").onclick = showOrganizeModal;
$("btn-watermark").onclick = showWatermarkModal;
$("modal-close").onclick = closeModal;

$("btn-sidebar-toggle").onclick = () => sidebar.classList.toggle("collapsed");

document.querySelectorAll(".sidebar-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document
      .querySelectorAll(".sidebar-tab")
      .forEach((b) => b.classList.remove("active"));
    document
      .querySelectorAll(".sidebar-panel")
      .forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    const target = (btn as HTMLElement).dataset.panel!;
    $(`panel-${target}`).classList.add("active");
  });
});

$("btn-zoom-in").onclick = () => {
  const tab = getActiveTab();
  if (!tab) return;
  tab.zoom = Math.min(2.5, +(tab.zoom + 0.15).toFixed(2));
  zoomLabel.textContent = `${Math.round(tab.zoom * 100)}%`;
  invalidateTabRenders(tab);
};

$("btn-zoom-out").onclick = () => {
  const tab = getActiveTab();
  if (!tab) return;
  tab.zoom = Math.max(0.4, +(tab.zoom - 0.15).toFixed(2));
  zoomLabel.textContent = `${Math.round(tab.zoom * 100)}%`;
  invalidateTabRenders(tab);
};

$("btn-fit-width").onclick = () => {
  const tab = getActiveTab();
  if (!tab) return;
  const dim = tab.info.pages[tab.currentPage - 1];
  const baseW = (tab.rotationDeg % 180 !== 0 ? dim.height_pt : dim.width_pt) * (96 / 72);
  const avail = Math.max(320, viewport.clientWidth - 64);
  tab.zoom = Math.max(0.4, Math.min(2.5, +(avail / baseW).toFixed(2)));
  zoomLabel.textContent = `${Math.round(tab.zoom * 100)}%`;
  invalidateTabRenders(tab);
};

$("btn-rotate-left").onclick = () => {
  const tab = getActiveTab();
  if (!tab) return;
  tab.rotationDeg = (tab.rotationDeg + 270) % 360;
  invalidateTabRenders(tab);
};

$("btn-rotate-right").onclick = () => {
  const tab = getActiveTab();
  if (!tab) return;
  tab.rotationDeg = (tab.rotationDeg + 90) % 360;
  invalidateTabRenders(tab);
};

$("btn-prev-page").onclick = () => {
  const tab = getActiveTab();
  if (tab && tab.currentPage > 1) scrollToPage(tab.currentPage - 1);
};

$("btn-next-page").onclick = () => {
  const tab = getActiveTab();
  if (tab && tab.currentPage < tab.info.page_count) scrollToPage(tab.currentPage + 1);
};

inputPageNum.onchange = () => {
  const tab = getActiveTab();
  if (!tab) return;
  const n = Math.max(1, Math.min(tab.info.page_count, Number(inputPageNum.value) || 1));
  scrollToPage(n);
};

async function printActivePdf() {
  const tab = getActiveTab();
  if (!tab) return toast("Buka file PDF terlebih dahulu.", true);
  toast(`Menyiapkan ${tab.info.page_count} halaman untuk dicetak...`);
  const wrappers = Array.from(pagesContainer.querySelectorAll<HTMLDivElement>(".page-wrapper"));
  for (let i = 0; i < wrappers.length; i++) {
    await ensurePageRendered(tab, i, wrappers[i]);
  }
  await new Promise((r) => setTimeout(r, 120));
  window.print();
}

async function saveActiveTab() {
  const tab = getActiveTab();
  if (!tab) return;
  const out = await save({
    defaultPath: tab.displayName,
    filters: [{ name: "PDF Files", extensions: ["pdf"] }],
  });
  if (!out) return;
  try {
    await saveFileCopy(tab.info.path, out);
    toast("File PDF berhasil disimpan!");
    if (tab.isTemp) {
      const oldPath = tab.info.path;
      await removeTab(tab.info.doc_id);
      await cleanupTempPdf(oldPath).catch(() => {});
      await loadPdfPath(out);
    }
  } catch (err) {
    toast(`Gagal menyimpan PDF: ${err}`, true);
  }
}

function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

async function checkForUpdates() {
  const current = await getVersion().catch(() => "1.1.3");
  const body = document.createElement("div");
  body.style.display = "flex";
  body.style.flexDirection = "column";
  body.style.gap = "10px";
  body.textContent = `Versi terpasang: v${current}. Sedang memeriksa rilis terbaru di GitHub...`;

  const closeBtn = document.createElement("button");
  closeBtn.className = "btn btn-ghost";
  closeBtn.textContent = "Tutup";
  closeBtn.onclick = closeModal;

  openModal("Cek Pembaruan Rust-PDF", body, [closeBtn]);

  try {
    const res = await fetch("https://api.github.com/repos/fuadshifu/rust-pdf/releases/latest", {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (res.status === 404) {
      body.textContent = `Anda menggunakan Rust-PDF v${current}. Belum ada rilis publik baru di GitHub saat ini.`;
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const latestTag: string = data.tag_name || "";
    const latestUrl: string = data.html_url || "https://pdf.masfuad.my.id";
    if (compareSemver(latestTag, current) > 0) {
      body.innerHTML = "";
      const p = document.createElement("p");
      p.textContent = `Versi baru tersedia: ${latestTag} (Anda memakai v${current}).`;
      const notes = document.createElement("p");
      notes.style.color = "var(--text-secondary)";
      notes.textContent = data.body || "Pembaruan fitur dan perbaikan bug.";
      const dlLink = document.createElement("a");
      dlLink.href = latestUrl;
      dlLink.target = "_blank";
      dlLink.rel = "noopener";
      dlLink.className = "btn btn-primary";
      dlLink.textContent = `Unduh ${latestTag} di GitHub`;
      body.append(p, notes, dlLink);
    } else {
      body.textContent = `Anda sudah menggunakan versi terbaru (v${current}).`;
    }
  } catch (err) {
    body.textContent = `Tidak dapat terhubung ke server pembaruan (${err}). Versi saat ini: v${current}.`;
  }
}

if ("__TAURI_INTERNALS__" in window) {
  getVersion()
    .then((v) => {
      $("app-version-label").textContent = `v${v}`;
    })
    .catch(() => {});
} else {
  $("app-version-label").textContent = "v1.0.0";
}

$("btn-check-update").onclick = checkForUpdates;
btnSaveTab.onclick = saveActiveTab;
$("btn-print").onclick = printActivePdf;

// Highlight mode & save
btnModeHighlight.onclick = async () => {
  const tab = getActiveTab();
  if (!tab) return;
  tab.highlightMode = !tab.highlightMode;
  btnModeHighlight.classList.toggle("active", tab.highlightMode);
  if (tab.highlightMode && !tab.textSegments.has(tab.currentPage - 1)) {
    const segs = await getPageText(tab.info.doc_id, tab.currentPage - 1).catch(() => []);
    tab.textSegments.set(tab.currentPage - 1, segs);
  }
  pagesContainer.querySelectorAll(".page-wrapper").forEach((w) => {
    const idx = Number((w as HTMLElement).dataset.pageIndex);
    const ov = w.querySelector(".page-overlay") as HTMLDivElement;
    ov.classList.toggle("interactive", tab.highlightMode);
    renderPageOverlays(tab, idx, ov);
  });
};

btnSaveHighlights.onclick = async () => {
  const tab = getActiveTab();
  if (!tab || !tab.pendingHighlights.length) return;
  const out = await save({
    defaultPath: `Highlighted_${tab.info.file_name}`,
    filters: [{ name: "PDF Files", extensions: ["pdf"] }],
  });
  if (!out) return;
  try {
    await applyHighlights(tab.info.path, out, tab.pendingHighlights);
    tab.pendingHighlights = [];
    btnSaveHighlights.classList.add("hidden");
    toast("Highlight berhasil disimpan permanen ke PDF!");
    await loadPdfPath(out);
  } catch (err) {
    toast(`Gagal menyimpan highlight: ${err}`, true);
  }
};

// Bookmarks Add & Save
$("btn-add-bm").onclick = () => {
  const tab = getActiveTab();
  if (!tab) return;
  const titleInput = $<HTMLInputElement>("input-bm-title");
  const title = titleInput.value.trim() || `Halaman ${tab.currentPage}`;
  tab.editableBookmarks.push({ title, page_index: tab.currentPage - 1 });
  tab.bookmarksDirty = true;
  titleInput.value = "";
  btnSaveBm.classList.remove("hidden");
  renderBookmarksPanel(tab);
};

btnSaveBm.onclick = async () => {
  const tab = getActiveTab();
  if (!tab) return;
  const out = await save({
    defaultPath: `Bookmarked_${tab.info.file_name}`,
    filters: [{ name: "PDF Files", extensions: ["pdf"] }],
  });
  if (!out) return;
  try {
    await savePdfBookmarks(tab.info.path, out, tab.editableBookmarks);
    tab.bookmarksDirty = false;
    btnSaveBm.classList.add("hidden");
    toast("Bookmark berhasil disimpan ke PDF!");
    await loadPdfPath(out);
  } catch (err) {
    toast(`Gagal menyimpan bookmark: ${err}`, true);
  }
};

// Search
let searchTimer: number | undefined;
inputSearch.oninput = () => {
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(runSearch, 260);
};

async function runSearch() {
  const tab = getActiveTab();
  if (!tab) return;
  const q = inputSearch.value.trim();
  if (!q) {
    tab.searchMatches = [];
    tab.activeMatchIndex = -1;
    searchCount.textContent = "";
    refreshAllOverlays(tab);
    return;
  }
  const matches = await searchPdf(tab.info.doc_id, q).catch(() => []);
  tab.searchMatches = matches;
  tab.activeMatchIndex = matches.length ? 0 : -1;
  searchCount.textContent = matches.length ? `1/${matches.length}` : "0";
  refreshAllOverlays(tab);
  if (matches.length) scrollToPage(matches[0].page_index + 1);
}

function refreshAllOverlays(tab: TabState) {
  pagesContainer.querySelectorAll(".page-wrapper").forEach((w) => {
    const idx = Number((w as HTMLElement).dataset.pageIndex);
    const ov = w.querySelector(".page-overlay") as HTMLDivElement;
    renderPageOverlays(tab, idx, ov);
  });
}

$("btn-search-next").onclick = () => {
  const tab = getActiveTab();
  if (!tab || !tab.searchMatches.length) return;
  tab.activeMatchIndex = (tab.activeMatchIndex + 1) % tab.searchMatches.length;
  searchCount.textContent = `${tab.activeMatchIndex + 1}/${tab.searchMatches.length}`;
  scrollToPage(tab.searchMatches[tab.activeMatchIndex].page_index + 1);
};

$("btn-search-prev").onclick = () => {
  const tab = getActiveTab();
  if (!tab || !tab.searchMatches.length) return;
  tab.activeMatchIndex =
    (tab.activeMatchIndex - 1 + tab.searchMatches.length) % tab.searchMatches.length;
  searchCount.textContent = `${tab.activeMatchIndex + 1}/${tab.searchMatches.length}`;
  scrollToPage(tab.searchMatches[tab.activeMatchIndex].page_index + 1);
};

// Keyboard shortcuts (Chrome-style)
window.addEventListener("keydown", (e) => {
  if (e.ctrlKey && e.key.toLowerCase() === "o") {
    e.preventDefault();
    openPdfDialog();
  } else if (e.ctrlKey && e.key.toLowerCase() === "f") {
    e.preventDefault();
    inputSearch.focus();
    inputSearch.select();
  } else if (e.ctrlKey && e.key.toLowerCase() === "s") {
    e.preventDefault();
    saveActiveTab();
  } else if (e.ctrlKey && e.key.toLowerCase() === "p") {
    e.preventDefault();
    printActivePdf();
  } else if (e.ctrlKey && e.key.toLowerCase() === "w") {
    e.preventDefault();
    if (activeTabId) removeTab(activeTabId);
  } else if (e.ctrlKey && e.key === "Tab") {
    e.preventDefault();
    if (tabs.length > 1 && activeTabId) {
      const curIdx = tabs.findIndex((t) => t.info.doc_id === activeTabId);
      const nextIdx = e.shiftKey
        ? (curIdx - 1 + tabs.length) % tabs.length
        : (curIdx + 1) % tabs.length;
      switchTab(tabs[nextIdx].info.doc_id);
    }
  } else if (e.key === "Escape") {
    closeModal();
  }
});

// Tauri native drag-and-drop & startup hooks (only inside Tauri runtime)
if ("__TAURI_INTERNALS__" in window) {
  getCurrentWebview()
    .onDragDropEvent(async (event) => {
      if (event.payload.type === "drop") {
        for (const path of event.payload.paths) {
          if (path.toLowerCase().endsWith(".pdf")) {
            await loadPdfPath(path);
          }
        }
      }
    })
    .catch(() => {});

  takeInitialFile()
    .then((path) => {
      if (path) loadPdfPath(path);
    })
    .catch(() => {});

  listen<string>("open-pdf-external", (event) => {
    if (event.payload) loadPdfPath(event.payload);
  }).catch(() => {});
}
