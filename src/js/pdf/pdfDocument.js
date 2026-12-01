import * as pdfjsLib from 'pdfjs-dist';
import * as pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { renderSheetTemplateToCanvas } from '../sheets/templates.js';

// Register both URL worker and in-bundle fallback so PDFs open even if iframe CSP restricts Web Workers
if (typeof globalThis !== 'undefined' && !globalThis.pdfjsWorker) {
  globalThis.pdfjsWorker = pdfjsWorker;
}
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const MAX_CANVAS_DIM = 8192;
const MAX_CANVAS_AREA = 16_000_000;

function clampCanvasScale(widthPt, heightPt, desiredScale) {
  let scale = Math.max(0.1, desiredScale);
  const maxDim = Math.max(widthPt * scale, heightPt * scale);
  if (maxDim > MAX_CANVAS_DIM) {
    scale *= MAX_CANVAS_DIM / maxDim;
  }
  const area = widthPt * scale * (heightPt * scale);
  if (area > MAX_CANVAS_AREA) {
    scale *= Math.sqrt(MAX_CANVAS_AREA / area);
  }
  return Math.max(0.1, scale);
}

function buildGetDocumentOptions(data) {
  return {
    data,
    cMapUrl: '/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/pdfjs/standard_fonts/',
    wasmUrl: '/pdfjs/wasm/',
    iccUrl: '/pdfjs/iccs/',
    useSystemFonts: true,
    isEvalSupported: false,
  };
}

async function destroyPdfJsDoc(doc) {
  if (!doc) return;
  try {
    if (typeof doc.loadingTask?.destroy === 'function') {
      await doc.loadingTask.destroy();
    } else if (typeof doc.destroy === 'function') {
      await doc.destroy();
    } else if (typeof doc.cleanup === 'function') {
      await doc.cleanup();
    }
  } catch {
    // ignore cleanup errors
  }
}

class PDFDocumentCache {
  constructor() {
    this.fileBytes = new Map(); // fileId -> { name, bytes: Uint8Array, sizeBytes }
    this.pdfjsDocs = new Map(); // fileId -> PDFDocumentProxy
    this.pdfjsLoadPromises = new Map(); // fileId -> Promise<PDFDocumentProxy>
    this.contentCropCache = new Map(); // cacheKey -> { top, right, bottom, left }
  }

  clear() {
    for (const doc of this.pdfjsDocs.values()) {
      destroyPdfJsDoc(doc);
    }
    this.pdfjsDocs.clear();
    this.pdfjsLoadPromises.clear();
    this.fileBytes.clear();
    this.contentCropCache.clear();
  }

  async releasePdfJsDoc(fileId) {
    const doc = this.pdfjsDocs.get(fileId);
    this.pdfjsDocs.delete(fileId);
    if (doc) {
      await destroyPdfJsDoc(doc);
    }
  }

  registerFileBytes(fileId, name, bytes) {
    const uint8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.fileBytes.set(fileId, {
      fileId,
      name,
      bytes: uint8,
      sizeBytes: uint8.byteLength,
    });
  }

  getFileRecord(fileId) {
    return this.fileBytes.get(fileId) || null;
  }

  hasFile(fileId) {
    return this.fileBytes.has(fileId);
  }

  /**
   * Load a PDF into PDF.js safely by passing a cloned buffer and deduplicating concurrent loads.
   */
  async loadPdfJsDoc(fileId, passwordProvider = null) {
    if (this.pdfjsDocs.has(fileId)) {
      return this.pdfjsDocs.get(fileId);
    }
    if (this.pdfjsLoadPromises.has(fileId)) {
      return this.pdfjsLoadPromises.get(fileId);
    }
    const rec = this.fileBytes.get(fileId);
    if (!rec) {
      throw new Error(`Missing source PDF bytes for ${fileId}`);
    }

    const loadPromise = (async () => {
      const loadingTask = pdfjsLib.getDocument(buildGetDocumentOptions(rec.bytes.slice(0)));

      loadingTask.onPassword = async (updatePassword, reason) => {
        if (passwordProvider) {
          const pwd = await passwordProvider(rec.name, reason === 2);
          if (pwd !== null && pwd !== undefined) {
            updatePassword(pwd);
            return;
          }
        }
        loadingTask.destroy();
      };

      try {
        const doc = await loadingTask.promise;
        this.pdfjsDocs.set(fileId, doc);
        return doc;
      } finally {
        this.pdfjsLoadPromises.delete(fileId);
      }
    })();

    this.pdfjsLoadPromises.set(fileId, loadPromise);
    return loadPromise;
  }

  async inspectPdfBytes(bytes, name, passwordProvider = null, keepFileId = null) {
    const uint8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const loadingTask = pdfjsLib.getDocument(buildGetDocumentOptions(uint8.slice(0)));

    loadingTask.onPassword = async (updatePassword, reason) => {
      if (passwordProvider) {
        const pwd = await passwordProvider(name, reason === 2);
        if (pwd !== null && pwd !== undefined) {
          updatePassword(pwd);
          return;
        }
      }
      loadingTask.destroy();
    };

    const doc = await loadingTask.promise;
    const pages = [];
    let lastWidthPt = 595.28;
    let lastHeightPt = 841.89;

    for (let i = 1; i <= doc.numPages; i++) {
      try {
        const page = await doc.getPage(i);
        const vp = page.getViewport({ scale: 1 });
        lastWidthPt = vp.width || lastWidthPt;
        lastHeightPt = vp.height || lastHeightPt;
        pages.push({
          sourcePageIndex: i - 1,
          widthPt: lastWidthPt,
          heightPt: lastHeightPt,
          rotation: 0,
        });
        try {
          page.cleanup?.();
        } catch {
          // ignore cleanup failure
        }
      } catch (err) {
        console.warn(`Failed inspecting page ${i} of "${name}", using fallback dimensions:`, err);
        pages.push({
          sourcePageIndex: i - 1,
          widthPt: lastWidthPt,
          heightPt: lastHeightPt,
          rotation: 0,
        });
      }
    }

    let metadata = null;
    try {
      metadata = await doc.getMetadata();
    } catch {
      metadata = null;
    }

    if (keepFileId) {
      this.registerFileBytes(keepFileId, name, uint8);
      this.pdfjsDocs.set(keepFileId, doc);
    } else {
      await destroyPdfJsDoc(doc);
    }

    return {
      numPages: pages.length,
      pages,
      info: metadata?.info || {},
    };
  }

  /**
   * Render any PageRecord (PDF, blank, custom-sheet, or drawing-page) onto a target canvas.
   * @param {object} pageRecord
   * @param {HTMLCanvasElement} canvas
   * @param {object} opts { scale: number, dpr?: number, includeCrop?: boolean }
   */
  async renderPageToCanvas(pageRecord, canvas, opts = {}) {
    const scale = opts.scale || 1;
    const rawDpr = opts.dpr ?? Math.min(window.devicePixelRatio || 1, 2);
    const totalRot = ((pageRecord.rotation || 0) % 360 + 360) % 360;

    // Effective displayed page dimensions in PDF points after rotation
    const dispWidthPt = totalRot === 90 || totalRot === 270 ? pageRecord.heightPt : pageRecord.widthPt;
    const dispHeightPt = totalRot === 90 || totalRot === 270 ? pageRecord.widthPt : pageRecord.heightPt;

    const cssWidth = Math.max(1, Math.round(dispWidthPt * scale));
    const cssHeight = Math.max(1, Math.round(dispHeightPt * scale));
    const clampedTotalScale = clampCanvasScale(dispWidthPt, dispHeightPt, scale * rawDpr);
    const effDpr = clampedTotalScale / Math.max(0.01, scale);

    canvas.style.width = `${cssWidth}px`;
    canvas.style.height = `${cssHeight}px`;
    canvas.width = Math.max(1, Math.round(dispWidthPt * clampedTotalScale));
    canvas.height = Math.max(1, Math.round(dispHeightPt * clampedTotalScale));

    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.save();
    ctx.fillStyle = pageRecord.sheetConfig?.bgColor || '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (pageRecord.type === 'blank') {
      ctx.restore();
      return { cssWidth, cssHeight, dispWidthPt, dispHeightPt };
    }

    if (pageRecord.type === 'custom-sheet') {
      ctx.scale(scale * effDpr, scale * effDpr);
      renderSheetTemplateToCanvas(ctx, dispWidthPt, dispHeightPt, pageRecord.sheetConfig || {}, pageRecord._pageNumber || 1);
      ctx.restore();
      return { cssWidth, cssHeight, dispWidthPt, dispHeightPt };
    }

    if (pageRecord.type === 'drawing-page' && pageRecord.drawingDataUrl) {
      await new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve();
        };
        img.onerror = () => resolve();
        img.src = pageRecord.drawingDataUrl;
      });
      ctx.restore();
      return { cssWidth, cssHeight, dispWidthPt, dispHeightPt };
    }

    if (pageRecord.type === 'pdf' && pageRecord.sourceFileId !== null && pageRecord.sourcePageIndex !== null) {
      let pdfDoc = await this.loadPdfJsDoc(pageRecord.sourceFileId);
      let pdfPage = null;
      try {
        try {
          pdfPage = await pdfDoc.getPage(pageRecord.sourcePageIndex + 1);
        } catch (err) {
          // If cached PDFDocumentProxy was destroyed/stale, reload once
          this.pdfjsDocs.delete(pageRecord.sourceFileId);
          pdfDoc = await this.loadPdfJsDoc(pageRecord.sourceFileId);
          pdfPage = await pdfDoc.getPage(pageRecord.sourcePageIndex + 1);
        }

        const baseVp = pdfPage.getViewport({ scale: 1 });

        // Compute placement transform inside current target page dimensions (resizeMode)
        const targetW = pageRecord.widthPt;
        const targetH = pageRecord.heightPt;
        const srcW = baseVp.width;
        const srcH = baseVp.height;
        const resizeMode = pageRecord.resizeMode || 'fit';

        let drawScaleX = 1;
        let drawScaleY = 1;
        let offsetX = 0;
        let offsetY = 0;

        if (resizeMode === 'fit') {
          const s = Math.min(targetW / srcW, targetH / srcH);
          drawScaleX = drawScaleY = s;
          offsetX = (targetW - srcW * s) / 2;
          offsetY = (targetH - srcH * s) / 2;
        } else if (resizeMode === 'margin') {
          const pad = 28; // ~10mm margin
          const availW = Math.max(20, targetW - pad * 2);
          const availH = Math.max(20, targetH - pad * 2);
          const s = Math.min(availW / srcW, availH / srcH);
          drawScaleX = drawScaleY = s;
          offsetX = (targetW - srcW * s) / 2;
          offsetY = (targetH - srcH * s) / 2;
        } else if (resizeMode === 'center') {
          drawScaleX = drawScaleY = 1;
          offsetX = (targetW - srcW) / 2;
          offsetY = (targetH - srcH) / 2;
        } else if (resizeMode === 'crop' || resizeMode === 'preserve') {
          drawScaleX = drawScaleY = 1;
          offsetX = 0;
          offsetY = 0;
        }

        // Render PDF page into an offscreen canvas at clamped matched scale then composite with rotation/offset
        const renderScale = clampCanvasScale(srcW, srcH, Math.max(0.25, scale * effDpr * drawScaleX));
        const offVp = pdfPage.getViewport({ scale: renderScale });
        const offCanvas = document.createElement('canvas');
        offCanvas.width = Math.max(1, Math.round(offVp.width));
        offCanvas.height = Math.max(1, Math.round(offVp.height));
        const offCtx = offCanvas.getContext('2d', { alpha: false });
        offCtx.fillStyle = '#ffffff';
        offCtx.fillRect(0, 0, offCanvas.width, offCanvas.height);
        await pdfPage.render({ canvasContext: offCtx, viewport: offVp }).promise;

        ctx.scale(scale * effDpr, scale * effDpr);
        // Apply page rotation around center
        ctx.translate(dispWidthPt / 2, dispHeightPt / 2);
        ctx.rotate((totalRot * Math.PI) / 180);
        ctx.translate(-targetW / 2, -targetH / 2);

        // Clip to page bounds
        ctx.beginPath();
        ctx.rect(0, 0, targetW, targetH);
        ctx.clip();

        ctx.drawImage(offCanvas, offsetX, offsetY, srcW * drawScaleX, srcH * drawScaleY);

        // Release temporary offscreen backing store immediately
        offCanvas.width = 0;
        offCanvas.height = 0;
      } finally {
        try {
          pdfPage?.cleanup?.();
        } catch {
          // ignore cleanup failure
        }
        ctx.restore();
      }
      return { cssWidth, cssHeight, dispWidthPt, dispHeightPt };
    }

    ctx.restore();
    return { cssWidth, cssHeight, dispWidthPt, dispHeightPt };
  }

  /**
   * Detect unnecessary white margins around page content for Content-Aware Fit.
   * Returns fractional crop margins { top, right, bottom, left } in [0..0.45].
   */
  async detectContentCrop(pageRecord) {
    const cacheKey = `${pageRecord.id}_${pageRecord.rotation}_${pageRecord.widthPt}_${pageRecord.heightPt}`;
    if (this.contentCropCache.has(cacheKey)) {
      return { ...this.contentCropCache.get(cacheKey) };
    }

    const totalRot = ((pageRecord.rotation || 0) % 360 + 360) % 360;
    const dispW = totalRot === 90 || totalRot === 270 ? pageRecord.heightPt : pageRecord.widthPt;
    const analysisScale = Math.min(1.2, 420 / Math.max(1, dispW));

    const canvas = document.createElement('canvas');
    let crop = { top: 0, right: 0, bottom: 0, left: 0 };
    try {
      await this.renderPageToCanvas(pageRecord, canvas, { scale: analysisScale, dpr: 1 });
      const ctx = canvas.getContext('2d');
      const { width, height } = canvas;
      const imgData = ctx.getImageData(0, 0, width, height).data;

      let minX = width;
      let minY = height;
      let maxX = -1;
      let maxY = -1;

      const threshold = 242; // detect non-white ink/content pixels
      for (let y = 0; y < height; y++) {
        const rowOffset = y * width * 4;
        for (let x = 0; x < width; x++) {
          const idx = rowOffset + x * 4;
          const r = imgData[idx];
          const g = imgData[idx + 1];
          const b = imgData[idx + 2];
          if (r < threshold || g < threshold || b < threshold) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }

      if (maxX > minX && maxY > minY) {
        const padX = Math.round(width * 0.015);
        const padY = Math.round(height * 0.015);
        minX = Math.max(0, minX - padX);
        minY = Math.max(0, minY - padY);
        maxX = Math.min(width - 1, maxX + padX);
        maxY = Math.min(height - 1, maxY + padY);

        crop = {
          left: Math.min(0.42, Number((minX / width).toFixed(3))),
          top: Math.min(0.42, Number((minY / height).toFixed(3))),
          right: Math.min(0.42, Number(((width - 1 - maxX) / width).toFixed(3))),
          bottom: Math.min(0.42, Number(((height - 1 - maxY) / height).toFixed(3))),
        };
      }
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }

    this.contentCropCache.set(cacheKey, crop);
    return { ...crop };
  }

  /**
   * Check whether a page is visually blank (used by PDF Optimizer).
   */
  async isPageEffectivelyBlank(pageRecord) {
    if (pageRecord.type === 'blank' && (!pageRecord.annotations || pageRecord.annotations.length === 0)) {
      return true;
    }
    if (pageRecord.type === 'custom-sheet' || pageRecord.type === 'drawing-page') {
      return false;
    }
    const canvas = document.createElement('canvas');
    try {
      await this.renderPageToCanvas(pageRecord, canvas, { scale: 0.35, dpr: 1 });
      const ctx = canvas.getContext('2d');
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let nonWhite = 0;
      const totalPixels = canvas.width * canvas.height;
      for (let i = 0; i < data.length; i += 16) {
        if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) {
          nonWhite++;
        }
      }
      const sampledPixels = totalPixels / 4;
      const hasAnnotations = (pageRecord.annotations || []).length > 0;
      return !hasAnnotations && nonWhite / Math.max(1, sampledPixels) < 0.002;
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

export const pdfCache = new PDFDocumentCache();
