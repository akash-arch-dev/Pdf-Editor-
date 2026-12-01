import { PDFDocument } from 'pdf-lib';
import { bus } from '../core/eventBus.js';
import { projectManager } from '../core/projectManager.js';
import { formatBytes, getPresetDimensions, PT_PER_MM, uid } from '../core/units.js';
import { pdfCache } from './pdfDocument.js';
import {
  batchEmbedSourcePages,
  drawPageRecordIntoBox,
  exportDocumentPdf,
  exportImpositionPdf,
  triggerPdfDownload,
} from './pdfExporter.js';
import { pageManager } from './pageManager.js';

const PRESETS = {
  vector: { label: 'Vector Clean (No Rasterization)', dpi: 0, quality: 1 },
  low: { label: 'Low Compression (180 DPI · 85%)', dpi: 180, quality: 0.85 },
  medium: { label: 'Medium Compression (130 DPI · 70%)', dpi: 130, quality: 0.7 },
  high: { label: 'High Compression (90 DPI · 52%)', dpi: 90, quality: 0.52 },
  custom: { label: 'Custom DPI & Quality', dpi: 120, quality: 0.65 },
};

export async function rasterizePdfBytes(
  pdfBytes,
  { dpi = 150, quality = 0.78, colorMode = 'original', stripMetadata = true, duplexPadEven = false, onProgress = null } = {}
) {
  const tempId = uid('temp_opt');
  pdfCache.registerFileBytes(tempId, 'optimize.pdf', pdfBytes);
  const outDoc = await PDFDocument.create();
  const scale = Math.max(0.5, dpi / 72);

  try {
    const pdfDoc = await pdfCache.loadPdfJsDoc(tempId);
    const total = pdfDoc.numPages;

    for (let i = 1; i <= total; i++) {
      const page = await pdfDoc.getPage(i);
      const baseVp = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      try {
        canvas.width = Math.max(1, Math.round(vp.width));
        canvas.height = Math.max(1, Math.round(vp.height));
        const ctx = canvas.getContext('2d', { alpha: false });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;

        if (colorMode === 'grayscale' || colorMode === 'bw') {
          const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const d = imgData.data;
          for (let p = 0; p < d.length; p += 4) {
            const lum = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
            const val = colorMode === 'bw' ? (lum > 180 ? 255 : 0) : lum;
            d[p] = d[p + 1] = d[p + 2] = val;
          }
          ctx.putImageData(imgData, 0, 0);
        }

        const jpgDataUrl = canvas.toDataURL('image/jpeg', quality);
        const jpgBytes = new Uint8Array(await (await fetch(jpgDataUrl)).arrayBuffer());
        const img = await outDoc.embedJpg(jpgBytes);
        const outPage = outDoc.addPage([baseVp.width, baseVp.height]);
        outPage.drawImage(img, { x: 0, y: 0, width: baseVp.width, height: baseVp.height });
      } finally {
        canvas.width = 0;
        canvas.height = 0;
        try {
          page.cleanup?.();
        } catch {
          // ignore cleanup failure
        }
      }

      if (i % 6 === 0) {
        onProgress?.(i, total);
        await new Promise((r) => setTimeout(r, 0));
      }
    }
  } finally {
    await pdfCache.releasePdfJsDoc(tempId);
    pdfCache.fileBytes.delete(tempId);
  }

  if (duplexPadEven && outDoc.getPageCount() % 2 === 1) {
    const last = outDoc.getPage(outDoc.getPageCount() - 1);
    const sz = last.getSize();
    outDoc.addPage([sz.width, sz.height]);
  }

  if (stripMetadata) {
    outDoc.setTitle('');
    outDoc.setAuthor('');
    outDoc.setSubject('');
    outDoc.setKeywords([]);
    outDoc.setProducer('StudyPrint Studio');
    outDoc.setCreator('StudyPrint Studio');
  }

  return outDoc.save({ useObjectStreams: true });
}

class PDFOptimizerWorkspace {
  constructor() {
    this.container = null;
    this.settings = {
      preset: 'medium',
      dpi: 130,
      quality: 0.7,
      stripMetadata: true,
      removeBlankPages: false,
      autoCropMargins: false,
      colorMode: 'original', // 'original' | 'grayscale' | 'bw'
      targetPaper: 'original', // 'original' | 'A4' | 'Letter' | 'A5'
      printSource: 'document', // 'document' | 'imposition'
      printRangeMode: 'all', // 'all' | 'selected' | 'custom'
      printRangeText: '1-2',
      duplexPadEven: false,
      printMarginMm: 0,
    };
    this.lastAnalyzedBytes = null;
    this.lastPreviewUrl = null;
    this.statusNote = '';
    this.isProcessing = false;
  }

  mount(container) {
    this.container = container;
    bus.on('project:loaded', () => {
      this.lastAnalyzedBytes = null;
      this.render();
    });
    bus.on('document:pagesChanged', () => {
      this.lastAnalyzedBytes = null;
      if (this.isVisible()) this.render();
    });
    this.render();
  }

  isVisible() {
    return this.container && this.container.classList.contains('is-active');
  }

  onShow() {
    this.render();
  }

  _getOriginalSizeBytes() {
    const project = projectManager.getProject();
    if (!project) return 0;
    return Object.values(project.sourceFiles || {}).reduce((acc, f) => acc + (f.sizeBytes || 0), 0);
  }

  _parsePageSelection(pages) {
    if (this.settings.printRangeMode === 'all') return pages;
    if (this.settings.printRangeMode === 'selected') {
      const sel = pageManager.getSelectedPages();
      return sel.length ? sel : pages;
    }
    const total = pages.length;
    const out = [];
    const parts = String(this.settings.printRangeText || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const part of parts) {
      if (part.includes('-')) {
        const [a, b] = part.split('-').map((n) => parseInt(n.trim(), 10));
        if (Number.isFinite(a) && Number.isFinite(b)) {
          const s = Math.max(1, Math.min(a, b));
          const e = Math.min(total, Math.max(a, b));
          for (let i = s; i <= e; i++) out.push(pages[i - 1]);
        }
      } else {
        const idx = parseInt(part, 10);
        if (Number.isFinite(idx) && idx >= 1 && idx <= total) out.push(pages[idx - 1]);
      }
    }
    return out.length ? out : pages;
  }

  async buildOptimizedPdfBytes({ forPrint = false } = {}) {
    const project = projectManager.getProject();
    if (!project) return null;

    if (this.settings.printSource === 'imposition') {
      const pagesById = new Map(project.pages.map((p) => [p.id, p]));
      let bytes = await exportImpositionPdf(project.imposition, pagesById);
      const needsRaster = this.settings.preset !== 'vector' || this.settings.colorMode !== 'original';
      if (needsRaster) {
        bytes = await rasterizePdfBytes(bytes, {
          dpi: this.settings.preset === 'vector' ? 150 : this.settings.dpi,
          quality: this.settings.quality,
          colorMode: this.settings.colorMode,
          stripMetadata: this.settings.stripMetadata,
          duplexPadEven: forPrint && this.settings.duplexPadEven,
        });
      } else if ((forPrint && this.settings.duplexPadEven) || this.settings.stripMetadata) {
        const doc = await PDFDocument.load(bytes);
        if (forPrint && this.settings.duplexPadEven && doc.getPageCount() % 2 === 1) {
          const last = doc.getPage(doc.getPageCount() - 1);
          const sz = last.getSize();
          doc.addPage([sz.width, sz.height]);
        }
        if (this.settings.stripMetadata) {
          doc.setTitle('');
          doc.setAuthor('');
          doc.setSubject('');
          doc.setKeywords([]);
          doc.setProducer('StudyPrint Studio');
          doc.setCreator('StudyPrint Studio');
        }
        bytes = await doc.save({ useObjectStreams: true });
      }
      return bytes;
    }

    let pages = this._parsePageSelection(project.pages);
    if (!pages.length) return null;

    if (this.settings.removeBlankPages) {
      const kept = [];
      for (let i = 0; i < pages.length; i++) {
        const pg = pages[i];
        const isBlank = await pdfCache.isPageEffectivelyBlank(pg);
        if (!isBlank) kept.push(pg);
        if (i > 0 && i % 10 === 0) await new Promise((r) => setTimeout(r, 0));
      }
      pages = kept.length ? kept : pages;
    }

    // Vector-only clean path when preset is vector and no color/crop/raster needed
    const needsRaster =
      this.settings.preset !== 'vector' ||
      this.settings.colorMode !== 'original' ||
      this.settings.autoCropMargins;

    if (!needsRaster && this.settings.targetPaper === 'original' && !this.settings.duplexPadEven && this.settings.printMarginMm === 0) {
      return exportDocumentPdf(pages, { stripMetadata: this.settings.stripMetadata });
    }

    const outDoc = await PDFDocument.create();
    const sourcePdfCache = new Map();
    const preEmbeddedMap = !needsRaster ? await batchEmbedSourcePages(outDoc, pages, sourcePdfCache) : null;
    const dpi = this.settings.preset === 'vector' ? 160 : this.settings.dpi;
    const renderScale = Math.max(0.5, dpi / 72);

    for (let i = 0; i < pages.length; i++) {
      const pg = { ...pages[i], _pageNumber: i + 1 };
      const rot = ((pg.rotation || 0) % 360 + 360) % 360;
      const dispW = rot === 90 || rot === 270 ? pg.heightPt : pg.widthPt;
      const dispH = rot === 90 || rot === 270 ? pg.widthPt : pg.heightPt;

      let targetW = dispW;
      let targetH = dispH;
      if (this.settings.targetPaper !== 'original') {
        const orient = dispW > dispH ? 'landscape' : 'portrait';
        const d = getPresetDimensions(this.settings.targetPaper, orient);
        targetW = d.widthPt;
        targetH = d.heightPt;
      }

      if (!needsRaster) {
        // Resize vector page cleanly via shared batch-embedded page (no duplicate resources!)
        const outPage = outDoc.addPage([targetW, targetH]);
        const marginPt = forPrint ? this.settings.printMarginMm * PT_PER_MM : 0;
        const availW = Math.max(20, targetW - marginPt * 2);
        const availH = Math.max(20, targetH - marginPt * 2);
        const s = Math.min(availW / dispW, availH / dispH);
        const boxW = dispW * s;
        const boxH = dispH * s;
        await drawPageRecordIntoBox(
          outDoc,
          outPage,
          pg,
          i + 1,
          { x: (targetW - boxW) / 2, y: (targetH - boxH) / 2, width: boxW, height: boxH },
          sourcePdfCache,
          preEmbeddedMap
        );
        if (i > 0 && i % 20 === 0) await new Promise((r) => setTimeout(r, 0));
        continue;
      }

      // Render page + annotations onto canvas for downsampling / crop / grayscale / B&W
      const rawCanvas = document.createElement('canvas');
      const procCanvas = document.createElement('canvas');
      try {
        await pdfCache.renderPageToCanvas(pg, rawCanvas, { scale: renderScale, dpr: 1 });

        let sx = 0;
        let sy = 0;
        let sw = rawCanvas.width;
        let sh = rawCanvas.height;
        if (this.settings.autoCropMargins) {
          const crop = await pdfCache.detectContentCrop(pg);
          sx = Math.round(crop.left * rawCanvas.width);
          sy = Math.round(crop.top * rawCanvas.height);
          sw = Math.max(10, Math.round((1 - crop.left - crop.right) * rawCanvas.width));
          sh = Math.max(10, Math.round((1 - crop.top - crop.bottom) * rawCanvas.height));
        }

        procCanvas.width = sw;
        procCanvas.height = sh;
        const pCtx = procCanvas.getContext('2d', { alpha: false });
        pCtx.fillStyle = '#ffffff';
        pCtx.fillRect(0, 0, sw, sh);
        pCtx.drawImage(rawCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

        if (this.settings.colorMode === 'grayscale' || this.settings.colorMode === 'bw') {
          const imgData = pCtx.getImageData(0, 0, sw, sh);
          const d = imgData.data;
          for (let p = 0; p < d.length; p += 4) {
            const lum = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
            const val = this.settings.colorMode === 'bw' ? (lum > 180 ? 255 : 0) : lum;
            d[p] = d[p + 1] = d[p + 2] = val;
          }
          pCtx.putImageData(imgData, 0, 0);
        }

        const jpgDataUrl = procCanvas.toDataURL('image/jpeg', this.settings.quality);
        const jpgBytes = new Uint8Array(await (await fetch(jpgDataUrl)).arrayBuffer());
        const jpgImg = await outDoc.embedJpg(jpgBytes);

        const outPage = outDoc.addPage([targetW, targetH]);
        const marginPt = forPrint ? this.settings.printMarginMm * PT_PER_MM : 0;
        const availW = Math.max(20, targetW - marginPt * 2);
        const availH = Math.max(20, targetH - marginPt * 2);
        const s = Math.min(availW / sw, availH / sh);
        const drawW = sw * s;
        const drawH = sh * s;
        outPage.drawImage(jpgImg, {
          x: (targetW - drawW) / 2,
          y: (targetH - drawH) / 2,
          width: drawW,
          height: drawH,
        });
      } finally {
        rawCanvas.width = 0;
        rawCanvas.height = 0;
        procCanvas.width = 0;
        procCanvas.height = 0;
      }

      if (i > 0 && i % 6 === 0) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    if (forPrint && this.settings.duplexPadEven && outDoc.getPageCount() % 2 === 1) {
      const last = outDoc.getPage(outDoc.getPageCount() - 1);
      const sz = last.getSize();
      outDoc.addPage([sz.width, sz.height]);
    }

    if (this.settings.stripMetadata) {
      outDoc.setTitle('');
      outDoc.setAuthor('');
      outDoc.setProducer('StudyPrint Studio');
    }

    return outDoc.save({ useObjectStreams: true });
  }

  async analyzeAndPreview() {
    if (this.isProcessing) return;
    this.isProcessing = true;
    this.statusNote = 'Computing exact output size & preview...';
    this.render();

    const tempId = 'opt_preview_doc';
    try {
      const bytes = await this.buildOptimizedPdfBytes({ forPrint: false });
      this.lastAnalyzedBytes = bytes;
      if (bytes) {
        const info = await pdfCache.inspectPdfBytes(bytes, 'preview.pdf');
        pdfCache.registerFileBytes(tempId, 'preview.pdf', bytes);
        await pdfCache.releasePdfJsDoc(tempId);
        const doc = await pdfCache.loadPdfJsDoc(tempId);
        const p1 = await doc.getPage(1);
        const vp = p1.getViewport({ scale: 0.7 });
        const c = document.createElement('canvas');
        try {
          c.width = vp.width;
          c.height = vp.height;
          await p1.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
          this.lastPreviewUrl = c.toDataURL('image/png');
        } finally {
          c.width = 0;
          c.height = 0;
          p1.cleanup?.();
        }

        const orig = this._getOriginalSizeBytes();
        if (orig > 0 && bytes.byteLength >= orig && this.settings.preset === 'vector') {
          this.statusNote = `Vector-clean output is ${formatBytes(bytes.byteLength)}. Vector-only PDFs cannot shrink significantly without rasterizing images.`;
        } else {
          this.statusNote = `Measured output: ${formatBytes(bytes.byteLength)} (${info.numPages} page${info.numPages > 1 ? 's' : ''}).`;
        }
      }
    } catch (err) {
      this.statusNote = `Optimization error: ${err.message}`;
    } finally {
      await pdfCache.releasePdfJsDoc(tempId);
      pdfCache.fileBytes.delete(tempId);
      this.isProcessing = false;
      this.render();
    }
  }

  async printViaIframe(bytes) {
    if (!bytes) return;
    const blob = new Blob([bytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '1px';
    iframe.style.height = '1px';
    iframe.style.opacity = '0';
    iframe.src = url;
    document.body.appendChild(iframe);
    iframe.onload = () => {
      try {
        iframe.contentWindow.focus();
        iframe.contentWindow.print();
      } catch {
        triggerPdfDownload(bytes, `${projectManager.getProject().name}_print_ready.pdf`);
      }
      setTimeout(() => {
        iframe.remove();
        URL.revokeObjectURL(url);
      }, 60000);
    };
  }

  render() {
    if (!this.container) return;
    const project = projectManager.getProject();
    const pages = project?.pages || [];
    this.container.replaceChildren();

    const scroll = document.createElement('div');
    scroll.className = 'optimize-scroll';

    if (!pages.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = '<h2>No Document Loaded</h2><p>Import a PDF or create custom sheets first to optimize file size and prepare print-ready output.</p>';
      scroll.appendChild(empty);
      this.container.appendChild(scroll);
      return;
    }

    const grid = document.createElement('div');
    grid.className = 'optimize-grid';

    // Left Column: Size Optimization & Compression Settings
    const optCard = document.createElement('section');
    optCard.className = 'surface-card';
    const optTitle = document.createElement('h3');
    optTitle.textContent = 'PDF Compression & Page Optimization';

    const presetField = this._makeField('Compression Preset', () => {
      const sel = document.createElement('select');
      sel.className = 'select';
      Object.entries(PRESETS).forEach(([k, v]) => {
        const o = document.createElement('option');
        o.value = k;
        o.textContent = v.label;
        if (this.settings.preset === k) o.selected = true;
        sel.appendChild(o);
      });
      sel.addEventListener('change', () => {
        this.settings.preset = sel.value;
        if (PRESETS[sel.value].dpi > 0) {
          this.settings.dpi = PRESETS[sel.value].dpi;
          this.settings.quality = PRESETS[sel.value].quality;
        }
        this.lastAnalyzedBytes = null;
        this.render();
      });
      return sel;
    });

    const customRow = document.createElement('div');
    customRow.className = 'field-row';
    if (this.settings.preset !== 'vector') {
      customRow.append(
        this._makeField(`Image Resolution (${this.settings.dpi} DPI)`, () => {
          const inp = document.createElement('input');
          inp.type = 'range';
          inp.min = '60';
          inp.max = '300';
          inp.step = '10';
          inp.value = String(this.settings.dpi);
          inp.className = 'range-input';
          inp.addEventListener('input', () => {
            this.settings.preset = 'custom';
            this.settings.dpi = Number(inp.value);
            this.lastAnalyzedBytes = null;
          });
          inp.addEventListener('change', () => this.render());
          return inp;
        }),
        this._makeField(`JPEG Quality (${Math.round(this.settings.quality * 100)}%)`, () => {
          const inp = document.createElement('input');
          inp.type = 'range';
          inp.min = '25';
          inp.max = '95';
          inp.step = '5';
          inp.value = String(Math.round(this.settings.quality * 100));
          inp.className = 'range-input';
          inp.addEventListener('input', () => {
            this.settings.preset = 'custom';
            this.settings.quality = Number(inp.value) / 100;
            this.lastAnalyzedBytes = null;
          });
          inp.addEventListener('change', () => this.render());
          return inp;
        })
      );
    }

    const colorAndSizeRow = document.createElement('div');
    colorAndSizeRow.className = 'field-row';
    colorAndSizeRow.append(
      this._makeField('Color Output Mode', () => {
        const sel = document.createElement('select');
        sel.className = 'select';
        [
          ['original', 'Original Color'],
          ['grayscale', 'Grayscale (Ink Saver)'],
          ['bw', 'High-Contrast B&W'],
        ].forEach(([val, lbl]) => {
          const o = document.createElement('option');
          o.value = val;
          o.textContent = lbl;
          if (this.settings.colorMode === val) o.selected = true;
          sel.appendChild(o);
        });
        sel.addEventListener('change', () => {
          this.settings.colorMode = sel.value;
          this.lastAnalyzedBytes = null;
          this.render();
        });
        return sel;
      }),
      this._makeField('Target Page Size', () => {
        const sel = document.createElement('select');
        sel.className = 'select';
        [
          ['original', 'Keep Current Sizes'],
          ['A4', 'Resize to A4'],
          ['Letter', 'Resize to Letter'],
          ['A5', 'Resize to A5'],
        ].forEach(([val, lbl]) => {
          const o = document.createElement('option');
          o.value = val;
          o.textContent = lbl;
          if (this.settings.targetPaper === val) o.selected = true;
          sel.appendChild(o);
        });
        sel.addEventListener('change', () => {
          this.settings.targetPaper = sel.value;
          this.lastAnalyzedBytes = null;
          this.render();
        });
        return sel;
      })
    );

    const checks = document.createElement('div');
    checks.style.display = 'flex';
    checks.style.flexDirection = 'column';
    checks.style.gap = '7px';
    checks.append(
      this._makeCheckbox('Remove unused metadata & author tags', 'stripMetadata'),
      this._makeCheckbox('Remove unnecessary blank pages automatically', 'removeBlankPages'),
      this._makeCheckbox('Auto-crop unnecessary whitespace margins', 'autoCropMargins')
    );

    const honestyBanner = document.createElement('div');
    honestyBanner.className = 'info-banner';
    honestyBanner.textContent =
      this.settings.preset === 'vector' && this.settings.colorMode === 'original' && !this.settings.autoCropMargins
        ? 'Vector Clean mode preserves sharp vector fonts & lines. Note: pure vector PDFs may remain near their original size.'
        : 'Selected image downsampling, auto-crop, or color conversion rasterizes affected pages at your chosen DPI so file size savings are real and measurable.';

    const optActions = document.createElement('div');
    optActions.style.display = 'flex';
    optActions.style.gap = '8px';
    optActions.style.flexWrap = 'wrap';

    const analyzeBtn = document.createElement('button');
    analyzeBtn.type = 'button';
    analyzeBtn.className = 'btn btn-secondary';
    analyzeBtn.disabled = this.isProcessing;
    analyzeBtn.textContent = this.isProcessing ? 'Calculating...' : 'Estimate Size & Preview';
    analyzeBtn.addEventListener('click', () => this.analyzeAndPreview());

    const exportOptBtn = document.createElement('button');
    exportOptBtn.type = 'button';
    exportOptBtn.className = 'btn btn-primary';
    exportOptBtn.disabled = this.isProcessing;
    exportOptBtn.textContent = 'Export Optimized PDF';
    exportOptBtn.addEventListener('click', async () => {
      const bytes = this.lastAnalyzedBytes || (await this.buildOptimizedPdfBytes({ forPrint: false }));
      if (bytes) triggerPdfDownload(bytes, `${project.name}_optimized.pdf`);
    });

    optActions.append(analyzeBtn, exportOptBtn);
    optCard.append(optTitle, presetField, customRow, colorAndSizeRow, checks, honestyBanner, optActions);

    // Right Column: Document Size Telemetry + Print Preparation Workspace
    const rightCol = document.createElement('div');
    rightCol.style.display = 'flex';
    rightCol.style.flexDirection = 'column';
    rightCol.style.gap = '18px';

    const infoCard = document.createElement('section');
    infoCard.className = 'surface-card';
    const infoTitle = document.createElement('h3');
    infoTitle.textContent = 'Document & Output Analysis';

    const origBytes = this._getOriginalSizeBytes();
    const outBytes = this.lastAnalyzedBytes?.byteLength || null;
    const activePg = projectManager.getActivePage();

    const table = document.createElement('table');
    table.className = 'stat-table';
    const rows = [
      ['Original Imported Size', origBytes ? formatBytes(origBytes) : 'Generated / Custom'],
      ['Estimated / Measured Output', outBytes ? formatBytes(outBytes) : 'Click Estimate to measure'],
      ['Page Count', `${pages.length} page${pages.length === 1 ? '' : 's'}`],
      ['Active Page Size', activePg ? `${Math.round(activePg.widthPt)} × ${Math.round(activePg.heightPt)} pt` : '—'],
      ['Active Compression', PRESETS[this.settings.preset].label],
    ];
    rows.forEach(([k, v]) => {
      const tr = document.createElement('tr');
      const td1 = document.createElement('td');
      td1.textContent = k;
      const td2 = document.createElement('td');
      td2.textContent = v;
      tr.append(td1, td2);
      table.appendChild(tr);
    });

    infoCard.append(infoTitle, table);

    if (this.statusNote) {
      const note = document.createElement('div');
      note.className = 'info-banner';
      note.textContent = this.statusNote;
      infoCard.appendChild(note);
    }

    if (this.lastPreviewUrl) {
      const prevWrap = document.createElement('div');
      prevWrap.style.display = 'flex';
      prevWrap.style.alignItems = 'center';
      prevWrap.style.gap = '12px';
      const img = document.createElement('img');
      img.src = this.lastPreviewUrl;
      img.alt = 'Optimized Page 1 Preview';
      img.style.maxHeight = '140px';
      img.style.border = '1px solid var(--border-hairline)';
      img.style.background = '#ffffff';
      const lbl = document.createElement('div');
      lbl.className = 'meta-line';
      lbl.textContent = 'Live preview of Page 1 with current optimization settings.';
      prevWrap.append(img, lbl);
      infoCard.appendChild(prevWrap);
    }

    // Print Preparation Card
    const printCard = document.createElement('section');
    printCard.className = 'surface-card';
    const printTitle = document.createElement('h3');
    printTitle.textContent = 'Print Preparation Workspace';

    const sourceField = this._makeField('Print Source', () => {
      const sel = document.createElement('select');
      sel.className = 'select';
      [
        ['document', `Document Pages (${pages.length} pages)`],
        ['imposition', `Smart Print Layout Sheets (${project.imposition?.sheets?.length || 1} sheets)`],
      ].forEach(([val, lbl]) => {
        const o = document.createElement('option');
        o.value = val;
        o.textContent = lbl;
        if (this.settings.printSource === val) o.selected = true;
        sel.appendChild(o);
      });
      sel.addEventListener('change', () => {
        this.settings.printSource = sel.value;
        this.render();
      });
      return sel;
    });

    const rangeRow = document.createElement('div');
    rangeRow.className = 'field-row';
    rangeRow.append(
      this._makeField('Page Range', () => {
        const sel = document.createElement('select');
        sel.className = 'select';
        [
          ['all', 'All Pages'],
          ['selected', 'Selected Pages'],
          ['custom', 'Custom Range (e.g. 1-3, 5)'],
        ].forEach(([val, lbl]) => {
          const o = document.createElement('option');
          o.value = val;
          o.textContent = lbl;
          if (this.settings.printRangeMode === val) o.selected = true;
          sel.appendChild(o);
        });
        sel.addEventListener('change', () => {
          this.settings.printRangeMode = sel.value;
          this.render();
        });
        return sel;
      }),
      this._makeField('Custom Range / Margin (mm)', () => {
        if (this.settings.printRangeMode === 'custom') {
          const inp = document.createElement('input');
          inp.type = 'text';
          inp.className = 'input input-mono';
          inp.value = this.settings.printRangeText;
          inp.placeholder = '1-3, 5';
          inp.addEventListener('change', () => (this.settings.printRangeText = inp.value));
          return inp;
        }
        const inp = document.createElement('input');
        inp.type = 'number';
        inp.min = '0';
        inp.max = '40';
        inp.className = 'input input-mono';
        inp.value = String(this.settings.printMarginMm);
        inp.addEventListener('change', () => (this.settings.printMarginMm = Number(inp.value) || 0));
        return inp;
      })
    );

    const duplexCheck = this._makeCheckbox('Prepare for double-sided printing (pad to even page count)', 'duplexPadEven');

    const printActions = document.createElement('div');
    printActions.style.display = 'flex';
    printActions.style.gap = '8px';
    printActions.style.flexWrap = 'wrap';

    const savePrintBtn = document.createElement('button');
    savePrintBtn.type = 'button';
    savePrintBtn.className = 'btn btn-secondary';
    savePrintBtn.textContent = 'Save Print-Ready PDF';
    savePrintBtn.addEventListener('click', async () => {
      const bytes = await this.buildOptimizedPdfBytes({ forPrint: true });
      if (bytes) triggerPdfDownload(bytes, `${project.name}_print_ready.pdf`);
    });

    const printNowBtn = document.createElement('button');
    printNowBtn.type = 'button';
    printNowBtn.className = 'btn btn-primary';
    printNowBtn.textContent = 'Print Prepared PDF';
    printNowBtn.addEventListener('click', async () => {
      const bytes = await this.buildOptimizedPdfBytes({ forPrint: true });
      if (bytes) await this.printViaIframe(bytes);
    });

    printActions.append(savePrintBtn, printNowBtn);
    printCard.append(printTitle, sourceField, rangeRow, duplexCheck, printActions);

    rightCol.append(infoCard, printCard);
    grid.append(optCard, rightCol);
    scroll.appendChild(grid);
    this.container.appendChild(scroll);
  }

  _makeField(label, buildControl) {
    const grp = document.createElement('div');
    grp.className = 'field-group';
    const lbl = document.createElement('label');
    lbl.className = 'field-label';
    lbl.textContent = label;
    grp.append(lbl, buildControl());
    return grp;
  }

  _makeCheckbox(label, key) {
    const row = document.createElement('label');
    row.className = 'checkbox-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !!this.settings[key];
    cb.addEventListener('change', () => {
      this.settings[key] = cb.checked;
      this.lastAnalyzedBytes = null;
      this.render();
    });
    const span = document.createElement('span');
    span.textContent = label;
    row.append(cb, span);
    return row;
  }
}

export const pdfOptimizer = new PDFOptimizerWorkspace();
