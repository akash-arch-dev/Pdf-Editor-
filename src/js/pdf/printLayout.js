import Konva from 'konva';
import { bus, icon } from '../core/eventBus.js';
import { history } from '../core/historyManager.js';
import { projectManager } from '../core/projectManager.js';
import { attachKonvaPinchZoom, isCoarsePointer } from '../core/touchGestures.js';
import {
  deepClone,
  formatBytes,
  formatDim,
  getPresetDimensions,
  PT_PER_MM,
  ptToUnit,
  uid,
  unitToPt,
} from '../core/units.js';
import { pdfCache } from './pdfDocument.js';
import { exportImpositionPdf, triggerPdfDownload } from './pdfExporter.js';
import { rasterizePdfBytes } from './pdfOptimizer.js';
import { cropTool } from './cropTool.js';
import { dialogs } from '../ui/dialogs.js';

export const IMPOSITION_SCALING_MODES = [
  { id: 'preserve', label: 'Preserve Aspect Ratio' },
  { id: 'stretch', label: 'Stretch' },
  { id: 'crop-fill', label: 'Crop to Fill' },
  { id: 'content-aware', label: 'Content-Aware Fit' },
];

class PrintLayoutEngine {
  constructor() {
    this.container = null;
    this.stage = null;
    this.bgLayer = null;
    this.itemsLayer = null;
    this.guideLayer = null;
    this.transformer = null;

    this.selectedItemIds = [];
    this.zoom = 0.85;
    this.pan = { x: 40, y: 28 };
    this.spacePressed = false;
    this.previewImageCache = new Map(); // cacheKey -> HTMLImageElement
    this.onRequestAutoOptimizePreview = null;
    this.onRequestLivePrintPreview = null;
  }

  mount(container) {
    this.container = container;
    this._renderShell();

    bus.on('project:loaded', () => {
      this.selectedItemIds = [];
      this.previewImageCache.clear();
      this.refresh();
    });

    bus.on('document:pagesChanged', () => {
      this.previewImageCache.clear();
      this.refresh();
    });

    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && this.isVisible() && !['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target?.tagName)) {
        this.spacePressed = true;
      }
    });
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') this.spacePressed = false;
    });
  }

  isVisible() {
    return this.container && this.container.classList.contains('is-active');
  }

  onShow() {
    this._initStageIfNeeded();
    this._resizeStage();
    this.fitCanvas();
    this.refresh();
  }

  getState() {
    return projectManager.getProject()?.imposition || null;
  }

  getActiveSheet() {
    const st = this.getState();
    if (!st || !st.sheets.length) return null;
    const idx = Math.max(0, Math.min(st.activeSheetIndex || 0, st.sheets.length - 1));
    st.activeSheetIndex = idx;
    return st.sheets[idx];
  }

  getSelectedItem() {
    const sheet = this.getActiveSheet();
    if (!sheet || !this.selectedItemIds.length) return null;
    return sheet.items.find((it) => it.id === this.selectedItemIds[0]) || null;
  }

  _commit(label, mutateFn) {
    const st = this.getState();
    if (!st) return;
    const before = deepClone(st);
    mutateFn(st);
    history.push('imposition', label, before, st);
    projectManager.scheduleAutoSave();
    this.refresh();
    bus.emit('imposition:changed', st);
  }

  applyHistorySnapshot(snapshot) {
    const proj = projectManager.getProject();
    if (!proj) return;
    proj.imposition = deepClone(snapshot);
    this.selectedItemIds = [];
    projectManager.scheduleAutoSave();
    this.refresh();
    bus.emit('imposition:changed', proj.imposition);
  }

  _renderShell() {
    this.container.replaceChildren();
    const shell = document.createElement('div');
    shell.className = 'imposition-shell';

    const subbar = document.createElement('div');
    subbar.className = 'imposition-subbar';
    subbar.id = 'imposition-subbar';

    const canvasWrap = document.createElement('div');
    canvasWrap.className = 'canvas-workspace-container';
    canvasWrap.id = 'imposition-canvas-wrap';

    const host = document.createElement('div');
    host.className = 'konva-host';
    host.id = 'imposition-konva-host';

    const hudBottom = document.createElement('div');
    hudBottom.className = 'canvas-hud-bottom-right';
    hudBottom.id = 'imposition-hud-bottom';

    canvasWrap.append(host, hudBottom);
    shell.append(subbar, canvasWrap);
    this.container.appendChild(shell);

    // Allow dropping source pages dragged from left sidebar directly onto destination canvas!
    canvasWrap.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types.includes('text/studyprint-page-id')) {
        e.preventDefault();
      }
    });
    canvasWrap.addEventListener('drop', (e) => {
      const pageId = e.dataTransfer?.getData('text/studyprint-page-id');
      if (!pageId) return;
      e.preventDefault();
      const rect = host.getBoundingClientRect();
      const worldX = (e.clientX - rect.left - this.pan.x) / this.zoom;
      const worldY = (e.clientY - rect.top - this.pan.y) / this.zoom;
      this.addSourcePageToActiveSheet(pageId, { dropX: worldX, dropY: worldY });
    });

    window.addEventListener('resize', () => {
      if (this.isVisible()) this._resizeStage();
    });
  }

  _initStageIfNeeded() {
    if (this.stage) return;
    const host = document.getElementById('imposition-konva-host');
    if (!host) return;
    const w = Math.max(240, host.clientWidth || 900);
    const h = Math.max(220, host.clientHeight || 600);
    const coarse = isCoarsePointer();

    this.stage = new Konva.Stage({ container: host, width: w, height: h });
    this.bgLayer = new Konva.Layer({ listening: false });
    this.itemsLayer = new Konva.Layer();
    this.guideLayer = new Konva.Layer({ listening: false });

    this.transformer = new Konva.Transformer({
      rotateEnabled: true,
      keepRatio: true,
      anchorSize: coarse ? 16 : 8,
      anchorCornerRadius: coarse ? 4 : 0,
      padding: coarse ? 4 : 0,
      borderStroke: '#2563eb',
      anchorStroke: '#2563eb',
      anchorFill: '#ffffff',
      ignoreStroke: true,
    });
    this.itemsLayer.add(this.transformer);
    this.stage.add(this.bgLayer, this.itemsLayer, this.guideLayer);

    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObs = new ResizeObserver(() => {
        if (this.isVisible()) this._resizeStage();
      });
      this._resizeObs.observe(host);
    }

    this._bindStageEvents();
  }

  _resizeStage() {
    const host = document.getElementById('imposition-konva-host');
    if (!this.stage || !host) return;
    this.stage.width(Math.max(240, host.clientWidth));
    this.stage.height(Math.max(200, host.clientHeight));
  }

  fitCanvas() {
    const st = this.getState();
    const host = document.getElementById('imposition-konva-host');
    if (!st || !host) return;
    const pad = window.innerWidth <= 768 ? 28 : 72;
    const availW = Math.max(180, host.clientWidth - pad);
    const availH = Math.max(180, host.clientHeight - pad);
    this.zoom = Math.max(0.22, Math.min(1.6, Math.min(availW / st.widthPt, availH / st.heightPt)));
    this.pan = {
      x: Math.round((host.clientWidth - st.widthPt * this.zoom) / 2),
      y: Math.round((host.clientHeight - st.heightPt * this.zoom) / 2),
    };
    this._applyViewport();
  }

  _applyViewport() {
    if (!this.stage) return;
    this.stage.position(this.pan);
    this.stage.scale({ x: this.zoom, y: this.zoom });
    this._renderHudBottom();
  }

  _bindStageEvents() {
    const stage = this.stage;
    let panning = false;
    let panStart = null;
    let panOrigin = null;
    let isPinching = false;

    attachKonvaPinchZoom({
      stage,
      getViewport: () => ({ x: this.pan.x, y: this.pan.y, scale: this.zoom }),
      setViewport: (vp) => {
        this.zoom = vp.scale;
        this.pan = { x: vp.x, y: vp.y };
        this._applyViewport();
      },
      minScale: 0.2,
      maxScale: 3.5,
      onPinchStart: () => {
        isPinching = true;
        panning = false;
      },
      onPinchEnd: () => {
        isPinching = false;
      },
    });

    stage.on('wheel', (e) => {
      e.evt.preventDefault();
      const oldZoom = this.zoom;
      const ptr = stage.getPointerPosition();
      if (!ptr) return;
      const worldPt = { x: (ptr.x - this.pan.x) / oldZoom, y: (ptr.y - this.pan.y) / oldZoom };
      const factor = e.evt.deltaY < 0 ? 1.08 : 0.92;
      this.zoom = Math.max(0.2, Math.min(3.5, oldZoom * factor));
      this.pan = { x: ptr.x - worldPt.x * this.zoom, y: ptr.y - worldPt.y * this.zoom };
      this._applyViewport();
    });

    stage.on('mousedown touchstart', (e) => {
      if (isPinching || (e.evt?.touches && e.evt.touches.length > 1)) return;
      if (this.spacePressed || e.evt.button === 1) {
        panning = true;
        panStart = stage.getPointerPosition();
        panOrigin = { ...this.pan };
        return;
      }
      if (e.target === stage) {
        this.selectedItemIds = [];
        this._syncTransformer();
        this._renderSubbar();
        bus.emit('imposition:selectionChanged', null);
      }
    });

    stage.on('mousemove touchmove', () => {
      if (isPinching || !panning || !panStart || !panOrigin) return;
      const ptr = stage.getPointerPosition();
      if (!ptr) return;
      this.pan = {
        x: panOrigin.x + (ptr.x - panStart.x),
        y: panOrigin.y + (ptr.y - panStart.y),
      };
      this._applyViewport();
    });

    stage.on('mouseup touchend', () => {
      panning = false;
    });
  }

  setDestinationSize(preset, orientation, customW = null, customH = null) {
    this._commit('Change destination sheet size', (st) => {
      st.destPreset = preset;
      st.orientation = orientation;
      if (preset === 'Custom' && customW && customH) {
        st.widthPt = Math.max(100, customW);
        st.heightPt = Math.max(100, customH);
      } else {
        const d = getPresetDimensions(preset, orientation);
        st.widthPt = d.widthPt;
        st.heightPt = d.heightPt;
      }
    });
    this.fitCanvas();
  }

  setUnit(unit) {
    const st = this.getState();
    if (!st) return;
    st.unit = unit;
    projectManager.scheduleAutoSave();
    this._renderSubbar();
    bus.emit('imposition:changed', st);
  }

  updateMarginsAndSpacing({ top, right, bottom, left, spacingPt }) {
    this._commit('Update sheet margins & spacing', (st) => {
      if (top !== undefined) st.marginsPt.top = Math.max(0, top);
      if (right !== undefined) st.marginsPt.right = Math.max(0, right);
      if (bottom !== undefined) st.marginsPt.bottom = Math.max(0, bottom);
      if (left !== undefined) st.marginsPt.left = Math.max(0, left);
      if (spacingPt !== undefined) st.spacingPt = Math.max(0, spacingPt);
    });
  }

  addBlankSheet() {
    this._commit('Add destination sheet', (st) => {
      st.sheets.push({
        id: uid('sheet'),
        backgroundColor: '#ffffff',
        showBorders: true,
        borderColor: '#cbd5e1',
        showPageNumbers: false,
        items: [],
      });
      st.activeSheetIndex = st.sheets.length - 1;
    });
    this.selectedItemIds = [];
  }

  deleteActiveSheet() {
    const st = this.getState();
    if (!st || st.sheets.length <= 1) return;
    this._commit('Delete destination sheet', (s) => {
      s.sheets.splice(s.activeSheetIndex, 1);
      s.activeSheetIndex = Math.max(0, Math.min(s.activeSheetIndex, s.sheets.length - 1));
    });
    this.selectedItemIds = [];
  }

  setActiveSheetIndex(idx) {
    const st = this.getState();
    if (!st) return;
    st.activeSheetIndex = Math.max(0, Math.min(idx, st.sheets.length - 1));
    this.selectedItemIds = [];
    this.refresh();
    bus.emit('imposition:changed', st);
  }

  _getPageEffectiveSize(pageRec) {
    const rot = ((pageRec.rotation || 0) % 360 + 360) % 360;
    const w = rot === 90 || rot === 270 ? pageRec.heightPt : pageRec.widthPt;
    const h = rot === 90 || rot === 270 ? pageRec.widthPt : pageRec.heightPt;
    return { widthPt: w, heightPt: h };
  }

  addSourcePageToActiveSheet(pageId, { dropX = null, dropY = null } = {}) {
    const pageRec = projectManager.getPageById(pageId);
    const st = this.getState();
    if (!pageRec || !st) return;

    const src = this._getPageEffectiveSize(pageRec);
    const usableW = Math.max(60, st.widthPt - st.marginsPt.left - st.marginsPt.right);
    const usableH = Math.max(60, st.heightPt - st.marginsPt.top - st.marginsPt.bottom);
    const initialScale = Math.min(0.95, Math.min((usableW * 0.85) / src.widthPt, (usableH * 0.44) / src.heightPt));
    const w = src.widthPt * initialScale;
    const h = src.heightPt * initialScale;

    const sheet = this.getActiveSheet();
    const x = dropX !== null ? Math.max(0, dropX - w / 2) : st.marginsPt.left;
    const y =
      dropY !== null
        ? Math.max(0, dropY - h / 2)
        : st.marginsPt.top + ((sheet.items.length % 2) * (h + st.spacingPt));

    const newItem = {
      id: uid('imp'),
      sourcePageId: pageId,
      xPt: x,
      yPt: y,
      widthPt: w,
      heightPt: h,
      rotation: 0,
      aspectLocked: true,
      scalingMode: 'preserve',
      crop: { top: 0, right: 0, bottom: 0, left: 0 },
      detectedContentBox: null,
      zIndex: sheet.items.length + 1,
    };

    this._commit('Place page on sheet', (s) => {
      s.sheets[s.activeSheetIndex].items.push(newItem);
    });
    this.selectedItemIds = [newItem.id];
    this._syncTransformer();
    bus.emit('imposition:selectionChanged', this.getSelectedItem());
  }

  /**
   * Apply N-up grid layout across all document pages (2, 4, 6, 8, 9, 12, or custom rows x cols).
   * Each placed item remains 100% independently resizable, croppable, rotatable, and draggable afterward.
   */
  applyGridPreset(cols, rows, pagesToPlace = null) {
    const pages = pagesToPlace || projectManager.getPages();
    const st = this.getState();
    if (!st || !pages.length) return;

    const perSheet = Math.max(1, cols * rows);
    const usableW = Math.max(40, st.widthPt - st.marginsPt.left - st.marginsPt.right);
    const usableH = Math.max(40, st.heightPt - st.marginsPt.top - st.marginsPt.bottom);
    const cellW = (usableW - Math.max(0, cols - 1) * st.spacingPt) / cols;
    const cellH = (usableH - Math.max(0, rows - 1) * st.spacingPt) / rows;

    this._commit(`Arrange ${cols}×${rows} (${perSheet} per sheet)`, (s) => {
      const sheets = [];
      for (let i = 0; i < pages.length; i += perSheet) {
        const chunk = pages.slice(i, i + perSheet);
        const items = chunk.map((pg, idx) => {
          const r = Math.floor(idx / cols);
          const c = idx % cols;
          const src = this._getPageEffectiveSize(pg);
          const scale = Math.min(cellW / src.widthPt, cellH / src.heightPt);
          const w = src.widthPt * scale;
          const h = src.heightPt * scale;
          const cellX = st.marginsPt.left + c * (cellW + st.spacingPt);
          const cellY = st.marginsPt.top + r * (cellH + st.spacingPt);
          return {
            id: uid('imp'),
            sourcePageId: pg.id,
            xPt: cellX + (cellW - w) / 2,
            yPt: cellY + (cellH - h) / 2,
            widthPt: w,
            heightPt: h,
            rotation: 0,
            aspectLocked: true,
            scalingMode: 'preserve',
            crop: { top: 0, right: 0, bottom: 0, left: 0 },
            detectedContentBox: null,
            zIndex: idx + 1,
          };
        });
        sheets.push({
          id: uid('sheet'),
          backgroundColor: '#ffffff',
          showBorders: true,
          borderColor: '#cbd5e1',
          showPageNumbers: s.sheets[0]?.showPageNumbers || false,
          items,
        });
      }
      s.sheets = sheets;
      s.activeSheetIndex = 0;
    });
    this.selectedItemIds = [];
  }

  /**
   * Auto Optimize Layout Solver:
   * Strategy 'preserve': tests grid & rotation configurations on active sheet (or selected pages) to maximize occupied printable area while preserving aspect ratios.
   * Strategy 'maximize': runs real whitespace crop detection on placed items, shows preview modal before applying, then packs tightly!
   */
  async runAutoOptimize(strategy = 'preserve') {
    const st = this.getState();
    const sheet = this.getActiveSheet();
    if (!st || !sheet) return;

    // If active sheet is empty, populate with current document pages (up to 4 or all)
    let sourceItems = sheet.items;
    if (!sourceItems.length) {
      const docPages = projectManager.getPages();
      if (!docPages.length) return;
      sourceItems = docPages.slice(0, Math.min(4, docPages.length)).map((pg, i) => ({
        id: uid('imp'),
        sourcePageId: pg.id,
        xPt: 0,
        yPt: 0,
        widthPt: pg.widthPt,
        heightPt: pg.heightPt,
        rotation: 0,
        aspectLocked: true,
        scalingMode: strategy === 'maximize' ? 'content-aware' : 'preserve',
        crop: { top: 0, right: 0, bottom: 0, left: 0 },
        detectedContentBox: null,
        zIndex: i + 1,
      }));
    }

    const candidateItems = deepClone(sourceItems);

    if (strategy === 'maximize') {
      for (const item of candidateItems) {
        const pg = projectManager.getPageById(item.sourcePageId);
        if (!pg) continue;
        const detected = await pdfCache.detectContentCrop(pg);
        item.detectedContentBox = detected;
        item.crop = { ...detected };
        item.scalingMode = 'content-aware';
      }
    }

    const optimizedItems = this._solveOptimalPacking(candidateItems, st);

    // Compute occupied area before and after
    const usableArea =
      Math.max(1, st.widthPt - st.marginsPt.left - st.marginsPt.right) *
      Math.max(1, st.heightPt - st.marginsPt.top - st.marginsPt.bottom);
    const beforeArea = sourceItems.reduce((sum, it) => sum + it.widthPt * it.heightPt, 0);
    const afterArea = optimizedItems.reduce((sum, it) => sum + it.widthPt * it.heightPt, 0);

    const applyFn = () => {
      this._commit(
        strategy === 'maximize' ? 'Auto Optimize (Maximize Content)' : 'Auto Optimize (Preserve Content)',
        (s) => {
          s.sheets[s.activeSheetIndex].items = optimizedItems;
        }
      );
    };

    if (this.onRequestAutoOptimizePreview) {
      this.onRequestAutoOptimizePreview({
        strategy,
        beforePct: Math.min(100, (beforeArea / usableArea) * 100),
        afterPct: Math.min(100, (afterArea / usableArea) * 100),
        items: optimizedItems,
        sheetWidthPt: st.widthPt,
        sheetHeightPt: st.heightPt,
        marginsPt: st.marginsPt,
        onApprove: applyFn,
      });
    } else {
      applyFn();
    }
  }

  _solveOptimalPacking(items, st) {
    const n = items.length;
    if (!n) return items;
    const usableW = Math.max(40, st.widthPt - st.marginsPt.left - st.marginsPt.right);
    const usableH = Math.max(40, st.heightPt - st.marginsPt.top - st.marginsPt.bottom);
    const gap = st.spacingPt;

    // Evaluate all grid factorizations (cols x rows >= n) AND 0deg vs 90deg orientation for uniform aspect-preserved packing
    let bestScore = -1;
    let bestLayout = null;

    for (let cols = 1; cols <= n; cols++) {
      const rows = Math.ceil(n / cols);
      const cellW = (usableW - Math.max(0, cols - 1) * gap) / cols;
      const cellH = (usableH - Math.max(0, rows - 1) * gap) / rows;
      if (cellW <= 10 || cellH <= 10) continue;

      for (const tryRotate90 of [false, true]) {
        let totalArea = 0;
        const placed = [];

        for (let idx = 0; idx < n; idx++) {
          const it = items[idx];
          const pg = projectManager.getPageById(it.sourcePageId);
          if (!pg) continue;
          const src = this._getPageEffectiveSize(pg);
          const crop = it.crop || { top: 0, right: 0, bottom: 0, left: 0 };
          const visW = src.widthPt * Math.max(0.02, 1 - (crop.left || 0) - (crop.right || 0));
          const visH = src.heightPt * Math.max(0.02, 1 - (crop.top || 0) - (crop.bottom || 0));

          // Compare rotated cell fit if allowed
          const effW = tryRotate90 ? visH : visW;
          const effH = tryRotate90 ? visW : visH;
          const scale = Math.min(cellW / effW, cellH / effH);
          const w = effW * scale;
          const h = effH * scale;
          totalArea += w * h;

          const r = Math.floor(idx / cols);
          const c = idx % cols;
          const cellX = st.marginsPt.left + c * (cellW + gap);
          const cellY = st.marginsPt.top + r * (cellH + gap);

          // If rotating 90 deg, box w/h in unrotated item coordinates swaps back while Konva rotation = 90
          const boxW = tryRotate90 ? h : w;
          const boxH = tryRotate90 ? w : h;

          placed.push({
            ...it,
            widthPt: boxW,
            heightPt: boxH,
            rotation: tryRotate90 ? 90 : 0,
            xPt: cellX + (cellW - boxW) / 2,
            yPt: cellY + (cellH - boxH) / 2,
          });
        }

        // Slight preference for unrotated 0 deg on tie
        const score = totalArea * (tryRotate90 ? 0.995 : 1);
        if (score > bestScore) {
          bestScore = score;
          bestLayout = placed;
        }
      }
    }

    return bestLayout || items;
  }

  async applyContentAwareToSelected() {
    const item = this.getSelectedItem();
    if (!item) return;
    const pg = projectManager.getPageById(item.sourcePageId);
    if (!pg) return;
    const detected = await pdfCache.detectContentCrop(pg);
    const src = this._getPageEffectiveSize(pg);
    const visW = src.widthPt * Math.max(0.02, 1 - detected.left - detected.right);
    const visH = src.heightPt * Math.max(0.02, 1 - detected.top - detected.bottom);

    this._commit('Apply Content-Aware Fit', (s) => {
      const target = s.sheets[s.activeSheetIndex].items.find((i) => i.id === item.id);
      if (!target) return;
      target.scalingMode = 'content-aware';
      target.detectedContentBox = { ...detected };
      target.crop = { ...detected };
      if (target.aspectLocked) {
        target.heightPt = target.widthPt * (visH / visW);
      }
    });
  }

  getSyncAllMode() {
    return this.getState()?.syncAllMode || 'off';
  }

  setSyncAllMode(mode, { applyImmediately = true } = {}) {
    const st = this.getState();
    if (!st) return;
    const valid = ['off', 'matching-slot', 'all-items-size', 'all-items-exact'];
    const next = valid.includes(mode) ? mode : 'off';
    st.syncAllMode = next;
    projectManager.scheduleAutoSave();

    let synced = 0;
    if (next !== 'off' && applyImmediately && this.getSelectedItem()) {
      synced = this.applyLayoutToAllPages(next, { silent: true });
    } else {
      this._renderSubbar();
      bus.emit('imposition:changed', st);
    }

    if (next === 'off') {
      dialogs.toast('Live Sync to All Pages turned off.', 'info', 2000);
    } else {
      const label =
        next === 'all-items-size'
          ? 'Size Only (All Pages)'
          : next === 'all-items-exact'
            ? 'Exact X, Y & Size (Every Page)'
            : 'Matching Slot (Size & Pos)';
      dialogs.toast(
        synced > 0
          ? `Live Sync ON (${label}) — synced ${synced} placed page${synced === 1 ? '' : 's'}.`
          : `Live Sync ON (${label}) — edits on any page now sync automatically.`,
        'success'
      );
    }
  }

  toggleSyncAll() {
    const st = this.getState();
    if (!st) return;
    if (this.getSyncAllMode() !== 'off') {
      this.setSyncAllMode('off');
      return;
    }
    const maxItems = Math.max(...st.sheets.map((sh) => sh.items?.length || 0), 0);
    const defaultMode = st.sheets.length <= 1 && maxItems > 1 ? 'all-items-size' : 'matching-slot';
    this.setSyncAllMode(defaultMode, { applyImmediately: true });
  }

  _syncItemLayoutToTargets(s, sourceSheetIdx, sourceItem, scope = 'matching-slot') {
    if (!s || !sourceItem || !scope || scope === 'off') return 0;
    const srcSheet = s.sheets[sourceSheetIdx];
    const slotIdx = srcSheet ? srcSheet.items.findIndex((i) => i.id === sourceItem.id) : -1;

    const template = {
      xPt: sourceItem.xPt,
      yPt: sourceItem.yPt,
      widthPt: sourceItem.widthPt,
      heightPt: sourceItem.heightPt,
      rotation: sourceItem.rotation || 0,
      scalingMode: sourceItem.scalingMode || 'preserve',
      aspectLocked: sourceItem.aspectLocked !== false,
    };

    let effectiveScope = scope;
    if (effectiveScope === 'matching-slot') {
      const maxItemsPerSheet = Math.max(...s.sheets.map((sh) => sh.items?.length || 0), 0);
      if (maxItemsPerSheet <= 1) effectiveScope = 'all-items-exact';
      else if (s.sheets.length <= 1) effectiveScope = 'all-items-size';
    }

    let updatedCount = 0;
    s.sheets.forEach((sh) => {
      if (effectiveScope === 'matching-slot') {
        if (slotIdx < 0) return;
        const target = sh.items[slotIdx];
        if (target && target.id !== sourceItem.id) {
          Object.assign(target, template);
          updatedCount++;
        }
      } else if (effectiveScope === 'all-items-exact') {
        sh.items.forEach((target) => {
          if (target.id !== sourceItem.id) {
            Object.assign(target, template);
            updatedCount++;
          }
        });
      } else if (effectiveScope === 'all-items-size') {
        sh.items.forEach((target) => {
          if (target.id !== sourceItem.id) {
            const cx = target.xPt + target.widthPt / 2;
            const cy = target.yPt + target.heightPt / 2;
            target.widthPt = template.widthPt;
            target.heightPt = template.heightPt;
            target.xPt = cx - template.widthPt / 2;
            target.yPt = cy - template.heightPt / 2;
            target.rotation = template.rotation;
            target.scalingMode = template.scalingMode;
            target.aspectLocked = template.aspectLocked;
            updatedCount++;
          }
        });
      }
    });
    return updatedCount;
  }

  updateSelectedItem(patch, label = 'Update placed page') {
    const item = this.getSelectedItem();
    if (!item) return;
    this._commit(label, (s) => {
      const target = s.sheets[s.activeSheetIndex].items.find((i) => i.id === item.id);
      if (!target) return;
      Object.assign(target, patch);
      if (s.syncAllMode && s.syncAllMode !== 'off') {
        this._syncItemLayoutToTargets(s, s.activeSheetIndex, target, s.syncAllMode);
      }
    });
  }

  /**
   * Apply the currently selected item's sizing & positioning across other pages/sheets.
   * scope: 'matching-slot' | 'all-items-exact' | 'all-items-size'
   */
  applyLayoutToAllPages(scope = 'matching-slot', { silent = false } = {}) {
    const st = this.getState();
    const activeSheet = this.getActiveSheet();
    const sel = this.getSelectedItem();
    if (!st || !activeSheet || !sel) return 0;

    let updatedCount = 0;
    this._commit('Apply size & position to all pages', (s) => {
      const target = s.sheets[s.activeSheetIndex]?.items.find((i) => i.id === sel.id);
      if (!target) return;
      updatedCount = this._syncItemLayoutToTargets(s, s.activeSheetIndex, target, scope);
    });

    if (!silent) {
      if (updatedCount > 0) {
        dialogs.toast(`Applied layout settings to ${updatedCount} placed page${updatedCount === 1 ? '' : 's'}.`, 'success');
      } else {
        dialogs.toast('No other matching pages found to update.', 'info');
      }
    }
    return updatedCount;
  }

  openApplyAllMenu(anchorEl) {
    const st = this.getState();
    const sel = this.getSelectedItem();
    if (!st || !sel) {
      dialogs.toast('Select a placed page on the sheet first.', 'info');
      return;
    }
    const rect = anchorEl.getBoundingClientRect();
    const curSync = this.getSyncAllMode();
    dialogs.showContextMenu(rect.left, rect.bottom + 4, [
      {
        label: 'Apply Size & Position to Matching Slot (All Sheets)',
        onClick: () => this.applyLayoutToAllPages('matching-slot'),
      },
      {
        label: 'Apply Size Only to Every Page (Keep Positions)',
        onClick: () => this.applyLayoutToAllPages('all-items-size'),
      },
      {
        label: 'Apply Exact X, Y & Size to Every Page',
        onClick: () => this.applyLayoutToAllPages('all-items-exact'),
      },
      'sep',
      {
        label: curSync === 'matching-slot' ? '✓ Live Sync: Matching Slot' : 'Enable Live Sync: Matching Slot',
        onClick: () => this.setSyncAllMode('matching-slot'),
      },
      {
        label: curSync === 'all-items-size' ? '✓ Live Sync: Size Only (All Pages)' : 'Enable Live Sync: Size Only (All Pages)',
        onClick: () => this.setSyncAllMode('all-items-size'),
      },
      {
        label: curSync === 'all-items-exact' ? '✓ Live Sync: Exact X, Y & Size' : 'Enable Live Sync: Exact X, Y & Size',
        onClick: () => this.setSyncAllMode('all-items-exact'),
      },
      ...(curSync !== 'off'
        ? [
            {
              label: 'Turn Off Live Sync',
              onClick: () => this.setSyncAllMode('off'),
            },
          ]
        : []),
    ]);
  }

  getAdvOptConfig() {
    const st = this.getState();
    const saved = st?.advOptConfig || {};
    const cfg = {
      sheetMarginMm: saved.sheetMarginMm ?? 4,
      slideGapMm: saved.slideGapMm ?? 3,
      trimWhitespace: saved.trimWhitespace !== undefined ? !!saved.trimWhitespace : true,
      innerPaddingMm: saved.innerPaddingMm ?? 1,
      minSlicePct: saved.minSlicePct ?? 6,
      columns: saved.columns === 2 ? 2 : 1,
      showBorders: saved.showBorders !== undefined ? !!saved.showBorders : true,
      defaultSliceRule: saved.defaultSliceRule === 'never' ? 'never' : 'auto',
      sliceOverlapPct: saved.sliceOverlapPct ?? 10,
      perPage: deepClone(saved.perPage || {}),
    };
    if (st && !st.advOptConfig) st.advOptConfig = deepClone(cfg);
    return cfg;
  }

  updateAdvOptConfig(patch) {
    const st = this.getState();
    if (!st) return;
    if (!st.advOptConfig) st.advOptConfig = this.getAdvOptConfig();
    st.advOptConfig = { ...st.advOptConfig, ...patch };
    projectManager.scheduleAutoSave();
    bus.emit('imposition:changed', st);
  }

  updatePageOptimizationRule(pageId, patch) {
    const st = this.getState();
    if (!st || !pageId) return;
    if (!st.advOptConfig) st.advOptConfig = this.getAdvOptConfig();
    if (!st.advOptConfig.perPage) st.advOptConfig.perPage = {};
    const prev = st.advOptConfig.perPage[pageId] || {
      include: true,
      sliceRule: st.advOptConfig.defaultSliceRule || 'auto',
      splitPct: 50,
      customRegions: [],
    };
    st.advOptConfig.perPage[pageId] = { ...prev, ...patch };
    projectManager.scheduleAutoSave();
    bus.emit('imposition:changed', st);
  }

  async computeAdvancedOptimizationPlan(rawCfg = null, { detectWhitespace = true, onProgress = null } = {}) {
    const st = this.getState();
    const pages = projectManager.getPages();
    if (!st || !pages.length) {
      return { sheets: [], stats: { totalPages: 0, sheetCount: 0, avgUsedPct: 0, slicedCount: 0, wholeCount: 0, customRegionCount: 0 } };
    }

    const cfg = rawCfg ? { ...this.getAdvOptConfig(), ...rawCfg } : this.getAdvOptConfig();
    const marginPt = Math.max(0, Number(cfg.sheetMarginMm) || 0) * PT_PER_MM;
    const gapPt = Math.max(0, Number(cfg.slideGapMm) || 0) * PT_PER_MM;
    const innerPadPt = Math.max(0, Number(cfg.innerPaddingMm) || 0) * PT_PER_MM;
    const usableW = Math.max(40, st.widthPt - marginPt * 2);
    const usableH = Math.max(40, st.heightPt - marginPt * 2);
    const colCount = cfg.columns === 2 ? 2 : 1;
    const colW = (usableW - Math.max(0, colCount - 1) * gapPt) / colCount;
    const minSliceFrac = Math.max(0.02, Math.min(0.45, (Number(cfg.minSlicePct) || 6) / 100));
    const minSliceH = Math.max(16, usableH * minSliceFrac);
    const overlapFrac = Math.max(0, Math.min(0.4, (Number(cfg.sliceOverlapPct) || 0) / 100));

    const queue = [];
    let slicedSourceCount = 0;
    let wholeSourceCount = 0;
    let customRegionCount = 0;

    for (let pIdx = 0; pIdx < pages.length; pIdx++) {
      const pg = pages[pIdx];
      const pCfg = cfg.perPage?.[pg.id] || {};
      if (pCfg.include === false) continue;

      const src = this._getPageEffectiveSize(pg);
      let baseCrop = { top: 0, right: 0, bottom: 0, left: 0 };
      if (cfg.trimWhitespace) {
        let det = { top: 0, right: 0, bottom: 0, left: 0 };
        if (detectWhitespace) {
          try {
            det = await pdfCache.detectContentCrop(pg);
          } catch {
            det = { top: 0, right: 0, bottom: 0, left: 0 };
          }
          if (pIdx > 0 && pIdx % 8 === 0) {
            onProgress?.(pIdx + 1, pages.length);
            await new Promise((r) => setTimeout(r, 0));
          }
        } else if (pdfCache.contentCropCache) {
          const cacheKey = `${pg.id}_${pg.rotation}_${pg.widthPt}_${pg.heightPt}`;
          det = pdfCache.contentCropCache.get(cacheKey) || det;
        }
        const padFracX = innerPadPt / Math.max(1, src.widthPt);
        const padFracY = innerPadPt / Math.max(1, src.heightPt);
        baseCrop = {
          left: Math.max(0, (det.left || 0) - padFracX),
          right: Math.max(0, (det.right || 0) - padFracX),
          top: Math.max(0, (det.top || 0) - padFracY),
          bottom: Math.max(0, (det.bottom || 0) - padFracY),
        };
      }

      const rule = pCfg.sliceRule || cfg.defaultSliceRule || 'auto';
      const visHFrac = Math.max(0.04, 1 - baseCrop.top - baseCrop.bottom);

      if (rule === 'custom-regions' && Array.isArray(pCfg.customRegions) && pCfg.customRegions.length > 0) {
        pCfg.customRegions.forEach((reg, rIdx) => {
          customRegionCount++;
          queue.push({
            sourcePageId: pg.id,
            pageNum: pIdx + 1,
            kind: 'custom-region',
            allowSlice: false,
            isCroppedRegion: true,
            regionLabel: reg.label || `P${pIdx + 1} Region ${rIdx + 1}`,
            crop: { ...reg.crop },
            scalingMode: 'preserve',
          });
        });
      } else if (rule === 'custom-split') {
        const splitFrac = Math.max(0.1, Math.min(0.9, (Number(pCfg.splitPct) || 50) / 100));
        const effOv = Math.min(overlapFrac, splitFrac * 0.75);
        const p2Start = Math.max(0, splitFrac - effOv);
        slicedSourceCount++;
        queue.push({
          sourcePageId: pg.id,
          pageNum: pIdx + 1,
          kind: 'custom-split-part',
          allowSlice: false,
          isCroppedRegion: true,
          regionLabel: `Split ${Math.round(splitFrac * 100)}% (1/2)`,
          crop: {
            left: baseCrop.left,
            right: baseCrop.right,
            top: baseCrop.top,
            bottom: baseCrop.bottom + visHFrac * (1 - splitFrac),
          },
          scalingMode: cfg.trimWhitespace ? 'content-aware' : 'preserve',
        });
        queue.push({
          sourcePageId: pg.id,
          pageNum: pIdx + 1,
          kind: 'custom-split-part',
          allowSlice: false,
          isCroppedRegion: true,
          regionLabel:
            effOv > 0
              ? `Split ${Math.round((1 - p2Start) * 100)}% (${Math.round(effOv * 100)}% overlap)`
              : `Split ${Math.round((1 - p2Start) * 100)}% (2/2)`,
          crop: {
            left: baseCrop.left,
            right: baseCrop.right,
            top: baseCrop.top + visHFrac * p2Start,
            bottom: baseCrop.bottom,
          },
          scalingMode: cfg.trimWhitespace ? 'content-aware' : 'preserve',
        });
      } else {
        if (rule === 'never') wholeSourceCount++;
        const isTrimmed = baseCrop.left > 0.002 || baseCrop.right > 0.002 || baseCrop.top > 0.002 || baseCrop.bottom > 0.002;
        queue.push({
          sourcePageId: pg.id,
          pageNum: pIdx + 1,
          kind: 'page',
          allowSlice: rule !== 'never',
          isCroppedRegion: isTrimmed,
          regionLabel: '',
          crop: baseCrop,
          scalingMode: cfg.trimWhitespace ? 'content-aware' : 'preserve',
        });
      }
    }

    const sheets = [];
    const createNewSheet = () => {
      const sh = {
        id: uid('sheet'),
        backgroundColor: '#ffffff',
        showBorders: cfg.showBorders !== false,
        borderColor: '#cbd5e1',
        showPageNumbers: st.sheets[0]?.showPageNumbers || false,
        items: [],
        _colY: Array(colCount).fill(marginPt),
      };
      sheets.push(sh);
      return sh;
    };

    const pickBestColumn = (sh) => {
      let bestCol = 0;
      for (let c = 1; c < colCount; c++) {
        if (sh._colY[c] < sh._colY[bestCol] - 0.5) bestCol = c;
      }
      return bestCol;
    };

    let activeSh = createNewSheet();
    let guard = 0;
    const maxIterations = Math.max(5000, queue.length * 25);

    while (queue.length > 0 && guard < maxIterations) {
      guard++;
      let colIdx = pickBestColumn(activeSh);
      let curY = activeSh._colY[colIdx];
      let availH = marginPt + usableH - curY;

      if (availH < minSliceH) {
        activeSh = createNewSheet();
        colIdx = 0;
        curY = activeSh._colY[0];
        availH = usableH;
      }

      const unit = queue.shift();
      const pg = projectManager.getPageById(unit.sourcePageId);
      if (!pg) continue;
      const src = this._getPageEffectiveSize(pg);
      const crop = unit.crop || { top: 0, right: 0, bottom: 0, left: 0 };
      const visW = src.widthPt * Math.max(0.02, 1 - (crop.left || 0) - (crop.right || 0));
      const visH = src.heightPt * Math.max(0.02, 1 - (crop.top || 0) - (crop.bottom || 0));

      const scaleFullW = colW / visW;
      const naturalH = visH * scaleFullW;
      const colX = marginPt + colIdx * (colW + gapPt);

      // 1. Fits completely at full column width inside remaining height
      if (naturalH <= availH + 0.5) {
        activeSh.items.push({
          id: uid('imp'),
          sourcePageId: pg.id,
          isCroppedRegion: !!unit.isCroppedRegion,
          regionLabel: unit.regionLabel || '',
          xPt: colX,
          yPt: curY,
          widthPt: colW,
          heightPt: Math.min(naturalH, availH),
          rotation: 0,
          aspectLocked: true,
          scalingMode: unit.scalingMode || 'preserve',
          crop: { ...crop },
          detectedContentBox: null,
          zIndex: activeSh.items.length + 1,
        });
        activeSh._colY[colIdx] = curY + Math.min(naturalH, availH) + gapPt;
        continue;
      }

      // 2. Doesn't fit whole in availH: can we auto-slice into remaining space?
      if (unit.allowSlice && availH >= minSliceH) {
        const splitFrac = availH / naturalH;
        if (splitFrac >= 0.08 && splitFrac <= 0.92) {
          if (!unit.isContinuation) slicedSourceCount++;
          const visCropH = Math.max(0.02, 1 - (crop.top || 0) - (crop.bottom || 0));
          const effOv = Math.min(overlapFrac, splitFrac * 0.75);
          const p2StartFrac = Math.max(0, splitFrac - effOv);
          const part1Crop = {
            left: crop.left || 0,
            right: crop.right || 0,
            top: crop.top || 0,
            bottom: (crop.bottom || 0) + visCropH * (1 - splitFrac),
          };
          const part2Crop = {
            left: crop.left || 0,
            right: crop.right || 0,
            top: (crop.top || 0) + visCropH * p2StartFrac,
            bottom: crop.bottom || 0,
          };

          activeSh.items.push({
            id: uid('imp'),
            sourcePageId: pg.id,
            isCroppedRegion: true,
            regionLabel: unit.isContinuation ? 'Slice Cont.' : `Slice 1 (${Math.round(splitFrac * 100)}%)`,
            xPt: colX,
            yPt: curY,
            widthPt: colW,
            heightPt: availH,
            rotation: 0,
            aspectLocked: true,
            scalingMode: unit.scalingMode || 'preserve',
            crop: part1Crop,
            detectedContentBox: null,
            zIndex: activeSh.items.length + 1,
          });
          activeSh._colY[colIdx] = curY + availH + gapPt;

          queue.unshift({
            ...unit,
            isContinuation: true,
            isCroppedRegion: true,
            regionLabel:
              effOv > 0
                ? `Slice 2 (${Math.round((1 - p2StartFrac) * 100)}% · ${Math.round(effOv * 100)}% overlap)`
                : `Slice 2 (${Math.round((1 - p2StartFrac) * 100)}%)`,
            crop: part2Crop,
          });
          continue;
        }
      }

      // 3. Custom region or custom split part that's slightly taller than leftover space -> scale proportionally if legible (>= 55% of full col width)
      if ((unit.kind === 'custom-region' || unit.kind === 'custom-split-part') && availH >= minSliceH) {
        const fitScale = Math.min(colW / visW, availH / visH);
        if (fitScale >= scaleFullW * 0.55) {
          const w = visW * fitScale;
          const h = visH * fitScale;
          activeSh.items.push({
            id: uid('imp'),
            sourcePageId: pg.id,
            isCroppedRegion: true,
            regionLabel: unit.regionLabel || '',
            xPt: colX + (colW - w) / 2,
            yPt: curY,
            widthPt: w,
            heightPt: h,
            rotation: 0,
            aspectLocked: true,
            scalingMode: unit.scalingMode || 'preserve',
            crop: { ...crop },
            detectedContentBox: null,
            zIndex: activeSh.items.length + 1,
          });
          activeSh._colY[colIdx] = curY + h + gapPt;
          continue;
        }
      }

      // 4. Whole page won't fit on current column/sheet: if column has space already used, move to next column/sheet intact
      const otherAvailCol = activeSh._colY.findIndex((cy, idx) => idx !== colIdx && marginPt + usableH - cy >= naturalH - 0.5);
      if (otherAvailCol >= 0) {
        // Re-try on the sheet's emptier column
        queue.unshift(unit);
        // Mark current column exhausted so pickBestColumn moves to otherAvailCol
        activeSh._colY[colIdx] = marginPt + usableH + 1;
        continue;
      }

      if (curY > marginPt + 1) {
        // Leave leftover space empty and start fresh sheet for whole slide
        activeSh = createNewSheet();
        queue.unshift(unit);
        continue;
      }

      // 5. Already at top of fresh sheet and taller than usableH -> scale proportionally to fit colW x usableH
      const fitScale = Math.min(colW / visW, usableH / visH);
      const w = visW * fitScale;
      const h = visH * fitScale;
      activeSh.items.push({
        id: uid('imp'),
        sourcePageId: pg.id,
        isCroppedRegion: !!unit.isCroppedRegion,
        regionLabel: unit.regionLabel || '',
        xPt: colX + (colW - w) / 2,
        yPt: marginPt,
        widthPt: w,
        heightPt: h,
        rotation: 0,
        aspectLocked: true,
        scalingMode: unit.scalingMode || 'preserve',
        crop: { ...crop },
        detectedContentBox: null,
        zIndex: activeSh.items.length + 1,
      });
      activeSh._colY[colIdx] = marginPt + h + gapPt;
    }

    const cleanSheets = sheets
      .filter((sh) => sh.items.length > 0)
      .map(({ _colY, ...rest }) => rest);

    const usableArea = usableW * usableH;
    const totalUsedArea = cleanSheets.reduce(
      (sum, sh) => sum + sh.items.reduce((s2, it) => s2 + it.widthPt * it.heightPt, 0),
      0
    );
    const avgUsedPct = cleanSheets.length ? Math.min(100, (totalUsedArea / (cleanSheets.length * usableArea)) * 100) : 0;

    return {
      sheets: cleanSheets,
      marginPt,
      gapPt,
      stats: {
        totalPages: pages.length,
        sheetCount: cleanSheets.length,
        avgUsedPct,
        slicedCount: slicedSourceCount,
        wholeCount: wholeSourceCount,
        customRegionCount,
      },
    };
  }

  async applyAdvancedOptimization(rawCfg = null, { onProgress = null } = {}) {
    const st = this.getState();
    if (!st) return null;
    const cfg = rawCfg ? deepClone(rawCfg) : this.getAdvOptConfig();
    const plan = await this.computeAdvancedOptimizationPlan(cfg, { detectWhitespace: true, onProgress });
    if (!plan.sheets.length) {
      dialogs.toast('No pages selected to optimize.', 'info');
      return null;
    }

    this._commit('Advanced Space Optimization', (s) => {
      s.advOptConfig = deepClone(cfg);
      s.marginsPt = { top: plan.marginPt, right: plan.marginPt, bottom: plan.marginPt, left: plan.marginPt };
      s.spacingPt = plan.gapPt;
      s.sheets = plan.sheets;
      s.activeSheetIndex = 0;
    });
    this.selectedItemIds = [];
    this.fitCanvas();
    dialogs.toast(
      `Packed into ${plan.stats.sheetCount} sheet${plan.stats.sheetCount === 1 ? '' : 's'} (${plan.stats.avgUsedPct.toFixed(1)}% avg space used${plan.stats.slicedCount ? `, ${plan.stats.slicedCount} sliced` : ''}).`,
      'success',
      4000
    );
    return plan;
  }

  async openAdvancedSpaceOptimization() {
    const st = this.getState();
    const pages = projectManager.getPages();
    if (!st || !pages.length) {
      dialogs.toast('Import or create PDF pages first.', 'error');
      return;
    }

    const cfg = this.getAdvOptConfig();
    if (!cfg.perPage) cfg.perPage = {};
    pages.forEach((pg) => {
      if (!cfg.perPage[pg.id]) {
        cfg.perPage[pg.id] = {
          include: true,
          sliceRule: cfg.defaultSliceRule || 'auto',
          splitPct: 50,
          customRegions: [],
        };
      }
    });

    const persistDraft = () => {
      st.advOptConfig = deepClone(cfg);
      projectManager.scheduleAutoSave();
    };

    let summaryEl = null;
    let pageListEl = null;

    const refreshSummary = async () => {
      if (!summaryEl) return;
      const plan = await this.computeAdvancedOptimizationPlan(cfg, { detectWhitespace: false });
      const s = plan.stats;
      summaryEl.replaceChildren();
      const left = document.createElement('span');
      left.style.fontWeight = '600';
      left.textContent = `Estimated Layout: ${s.sheetCount} ${st.destPreset} sheet${s.sheetCount === 1 ? '' : 's'} · Avg Used: ${s.avgUsedPct.toFixed(1)}%`;
      const right = document.createElement('span');
      right.className = 'mono';
      const parts = [];
      if (s.slicedCount > 0) parts.push(`${s.slicedCount} sliced`);
      if (s.wholeCount > 0) parts.push(`${s.wholeCount} kept whole`);
      if (s.customRegionCount > 0) parts.push(`${s.customRegionCount} custom region${s.customRegionCount === 1 ? '' : 's'}`);
      if (Number(cfg.sliceOverlapPct) > 0) parts.push(`${cfg.sliceOverlapPct}% overlap`);
      right.textContent = parts.length ? parts.join(' · ') : 'Auto-fit';
      summaryEl.append(left, right);
    };

    let splitHintUpdaters = [];

    const renderPageList = () => {
      if (!pageListEl) return;
      pageListEl.replaceChildren();
      splitHintUpdaters = [];
      const frag = document.createDocumentFragment();
      pages.forEach((pg, idx) => {
        const pCfg = cfg.perPage[pg.id];
        const dims = this._getPageEffectiveSize(pg);
        const orient = dims.widthPt > dims.heightPt ? 'L' : 'P';

        const row = document.createElement('div');
        row.className = `adv-opt-page-row ${pCfg.include === false ? 'is-excluded' : ''}`;

        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = pCfg.include !== false;
        cb.title = 'Include page in optimization';
        cb.addEventListener('change', () => {
          pCfg.include = cb.checked;
          row.classList.toggle('is-excluded', !cb.checked);
          persistDraft();
          refreshSummary();
        });

        const meta = document.createElement('div');
        meta.className = 'adv-opt-page-meta';
        const title = document.createElement('div');
        title.style.fontWeight = '600';
        title.textContent = `Page ${idx + 1}`;
        const sub = document.createElement('div');
        sub.className = 'meta-line mono';
        sub.textContent = `${formatDim(dims.widthPt, 'mm')} × ${formatDim(dims.heightPt, 'mm')} · ${orient}`;
        meta.append(title, sub);

        const ctrls = document.createElement('div');
        ctrls.className = 'adv-opt-page-controls';

        const ruleSel = document.createElement('select');
        ruleSel.className = 'select';
        [
          ['auto', 'Auto Slice (Fill Leftover)'],
          ['never', 'Keep Whole (Never Slice)'],
          ['custom-split', 'Custom Split %'],
          ['custom-regions', 'Custom Crop Region(s)'],
        ].forEach(([val, lbl]) => {
          const o = document.createElement('option');
          o.value = val;
          o.textContent = lbl;
          if (pCfg.sliceRule === val) o.selected = true;
          ruleSel.appendChild(o);
        });

        const inlineWrap = document.createElement('div');
        inlineWrap.style.display = 'flex';
        inlineWrap.style.alignItems = 'center';
        inlineWrap.style.gap = '6px';

        const renderInline = () => {
          inlineWrap.replaceChildren();
          if (pCfg.sliceRule === 'custom-split') {
            const pctLbl = document.createElement('span');
            pctLbl.className = 'meta-line mono';
            const updateSplitHint = () => {
              const pct = Math.max(10, Math.min(90, Number(pCfg.splitPct) || 50));
              const ov = Math.min(Number(cfg.sliceOverlapPct) || 0, Math.floor(pct * 0.75));
              const nextPct = Math.min(100, 100 - pct + ov);
              pctLbl.textContent = ov > 0 ? `% top → +${nextPct}% next` : '% top';
            };
            splitHintUpdaters.push(updateSplitHint);

            const pctInp = document.createElement('input');
            pctInp.type = 'number';
            pctInp.className = 'input input-mono input-split-pct';
            pctInp.min = '10';
            pctInp.max = '90';
            pctInp.step = '5';
            pctInp.value = String(pCfg.splitPct ?? 50);
            pctInp.title = 'Top portion percentage (rest + overlap flows to next sheet)';
            pctInp.addEventListener('change', () => {
              pCfg.splitPct = Math.max(10, Math.min(90, Number(pctInp.value) || 50));
              pctInp.value = String(pCfg.splitPct);
              updateSplitHint();
              persistDraft();
              refreshSummary();
            });
            updateSplitHint();
            inlineWrap.append(pctInp, pctLbl);
          } else if (pCfg.sliceRule === 'custom-regions') {
            const pickBtn = document.createElement('button');
            pickBtn.type = 'button';
            pickBtn.className = 'btn btn-secondary btn-sm';
            const cnt = (pCfg.customRegions || []).length;
            pickBtn.textContent = cnt ? `Edit Regions (${cnt})` : 'Pick Regions...';
            pickBtn.addEventListener('click', () => {
              persistDraft();
              dialogs.closeModal();
              cropTool.open({
                mode: 'pick-opt-regions',
                sourcePageId: pg.id,
                initialOptRegions: pCfg.customRegions || [],
                impositionState: st,
                onPickOptRegions: (picked) => {
                  pCfg.customRegions = picked.map((r) => ({ label: r.label, crop: r.crop }));
                  pCfg.sliceRule = 'custom-regions';
                  persistDraft();
                  this.openAdvancedSpaceOptimization();
                },
                onCancel: () => {
                  this.openAdvancedSpaceOptimization();
                },
              });
            });
            inlineWrap.appendChild(pickBtn);
          }
        };

        ruleSel.addEventListener('change', () => {
          pCfg.sliceRule = ruleSel.value;
          persistDraft();
          renderInline();
          refreshSummary();
        });
        renderInline();

        ctrls.append(ruleSel, inlineWrap);
        row.append(cb, meta, ctrls);
        frag.appendChild(row);
      });
      pageListEl.appendChild(frag);
    };

    dialogs.openModal({
      title: 'Advanced Space Optimization',
      wide: true,
      buildBody: (body) => {
        const intro = document.createElement('div');
        intro.className = 'meta-line';
        intro.textContent =
          'Pack pages tightly using compact sheet margins and slide spacing, automatically slicing into leftover space—or customize per-page rules to keep specific slides whole or extract custom regions.';

        const grid = document.createElement('div');
        grid.className = 'adv-opt-config-grid';

        const makeNumField = (label, val, min, max, step, onChange) => {
          const g = document.createElement('div');
          g.className = 'field-group';
          const l = document.createElement('label');
          l.className = 'field-label';
          l.textContent = label;
          const i = document.createElement('input');
          i.type = 'number';
          i.className = 'input input-mono';
          i.value = String(val);
          i.min = String(min);
          i.max = String(max);
          i.step = String(step);
          i.addEventListener('change', () => {
            const n = Number(i.value);
            if (Number.isFinite(n)) {
              onChange(Math.max(min, Math.min(max, n)));
              persistDraft();
              refreshSummary();
            }
          });
          g.append(l, i);
          return g;
        };

        const colSel = document.createElement('select');
        colSel.className = 'select';
        [
          ['1', '1 Column (Full Width)'],
          ['2', '2 Columns (Compact)'],
        ].forEach(([v, l]) => {
          const o = document.createElement('option');
          o.value = v;
          o.textContent = l;
          if (String(cfg.columns) === v) o.selected = true;
          colSel.appendChild(o);
        });
        colSel.addEventListener('change', () => {
          cfg.columns = colSel.value === '2' ? 2 : 1;
          persistDraft();
          refreshSummary();
        });
        const colGrp = document.createElement('div');
        colGrp.className = 'field-group';
        const colLbl = document.createElement('label');
        colLbl.className = 'field-label';
        colLbl.textContent = 'Sheet Columns';
        colGrp.append(colLbl, colSel);

        grid.append(
          makeNumField('Sheet Margin (mm)', cfg.sheetMarginMm, 0, 40, 0.5, (v) => (cfg.sheetMarginMm = v)),
          makeNumField('Slide Gap / Padding (mm)', cfg.slideGapMm, 0, 30, 0.5, (v) => (cfg.slideGapMm = v)),
          makeNumField('Inner Slide Pad (mm)', cfg.innerPaddingMm, 0, 15, 0.5, (v) => (cfg.innerPaddingMm = v)),
          makeNumField('Min Leftover to Slice (%)', cfg.minSlicePct, 2, 45, 1, (v) => (cfg.minSlicePct = v)),
          makeNumField('Slice Overlap (%)', cfg.sliceOverlapPct, 0, 40, 1, (v) => {
            cfg.sliceOverlapPct = v;
            splitHintUpdaters.forEach((fn) => fn());
          }),
          colGrp
        );

        const toggles = document.createElement('div');
        toggles.className = 'adv-opt-toggles';
        const makeCb = (checked, label, onChange) => {
          const l = document.createElement('label');
          l.className = 'checkbox-row';
          const c = document.createElement('input');
          c.type = 'checkbox';
          c.checked = !!checked;
          c.addEventListener('change', () => {
            onChange(c.checked);
            persistDraft();
            refreshSummary();
          });
          const s = document.createElement('span');
          s.textContent = label;
          l.append(c, s);
          return l;
        };
        toggles.append(
          makeCb(cfg.trimWhitespace, 'Auto-trim white slide borders', (v) => (cfg.trimWhitespace = v)),
          makeCb(cfg.showBorders, 'Draw subtle borders around slides & slices', (v) => (cfg.showBorders = v))
        );

        summaryEl = document.createElement('div');
        summaryEl.className = 'adv-opt-summary';

        const pageHdr = document.createElement('div');
        pageHdr.className = 'adv-opt-page-header';
        const pTitle = document.createElement('div');
        pTitle.className = 'panel-section-title';
        pTitle.textContent = `Per-Page Slicing & Region Rules (${pages.length} pages)`;

        const batchBtns = document.createElement('div');
        batchBtns.className = 'toolbar-cluster';
        const setAllAuto = document.createElement('button');
        setAllAuto.type = 'button';
        setAllAuto.className = 'btn btn-secondary btn-sm';
        setAllAuto.textContent = 'All: Auto Slice';
        setAllAuto.addEventListener('click', () => {
          cfg.defaultSliceRule = 'auto';
          pages.forEach((p) => (cfg.perPage[p.id].sliceRule = 'auto'));
          persistDraft();
          renderPageList();
          refreshSummary();
        });

        const setAllNever = document.createElement('button');
        setAllNever.type = 'button';
        setAllNever.className = 'btn btn-secondary btn-sm';
        setAllNever.textContent = 'All: Keep Whole';
        setAllNever.addEventListener('click', () => {
          cfg.defaultSliceRule = 'never';
          pages.forEach((p) => (cfg.perPage[p.id].sliceRule = 'never'));
          persistDraft();
          renderPageList();
          refreshSummary();
        });
        batchBtns.append(setAllAuto, setAllNever);
        pageHdr.append(pTitle, batchBtns);

        pageListEl = document.createElement('div');
        pageListEl.className = 'adv-opt-page-list';

        body.append(intro, grid, toggles, summaryEl, pageHdr, pageListEl);
        renderPageList();
        refreshSummary();
      },
      buildFooter: (footer) => {
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'btn btn-secondary';
        cancel.textContent = 'Cancel';
        cancel.addEventListener('click', () => dialogs.closeModal());

        const apply = document.createElement('button');
        apply.type = 'button';
        apply.className = 'btn btn-primary';
        apply.textContent = 'Apply Advanced Optimization';
        apply.addEventListener('click', async () => {
          apply.disabled = true;
          cancel.disabled = true;
          apply.textContent = pages.length > 20 ? `Analyzing 0 / ${pages.length}...` : 'Optimizing...';
          try {
            persistDraft();
            await this.applyAdvancedOptimization(cfg, {
              onProgress: (done, total) => {
                apply.textContent = `Analyzing ${done} / ${total}...`;
              },
            });
            dialogs.closeModal();
          } catch (err) {
            console.error('Advanced optimization failed:', err);
            dialogs.toast(`Optimization error: ${err?.message || 'Unknown error'}`, 'error');
            apply.disabled = false;
            cancel.disabled = false;
            apply.textContent = 'Apply Advanced Optimization';
          }
        });

        footer.append(cancel, apply);
      },
    });
  }

  openCropStudio({ mode = 'extract', sourcePageId = null, item = null } = {}) {
    const st = this.getState();
    if (!st) return;
    const targetItem = item || (mode === 'edit-item' ? this.getSelectedItem() : null);
    const fallbackPageId =
      targetItem?.sourcePageId ||
      sourcePageId ||
      this.getSelectedItem()?.sourcePageId ||
      projectManager.getActivePage()?.id ||
      null;

    cropTool.open({
      mode: targetItem ? mode : 'extract',
      sourcePageId: fallbackPageId,
      item: targetItem,
      impositionState: st,
      onExtractRegions: (regions) => this.extractRegionsFromSource(regions),
      onUpdateItemCrop: (itemId, cropEdges, label) => this.updateItemCrop(itemId, cropEdges, { label }),
    });
  }

  _findFreeRectOnSheet(sheet, st, desiredAspect) {
    const minX = st.marginsPt.left;
    const minY = st.marginsPt.top;
    const maxX = Math.max(minX + 40, st.widthPt - st.marginsPt.right);
    const maxY = Math.max(minY + 40, st.heightPt - st.marginsPt.bottom);
    const usableW = maxX - minX;
    const usableH = maxY - minY;
    const gap = Math.max(4, st.spacingPt || 12);

    const items = sheet.items || [];
    if (!items.length) {
      return { x: minX, y: minY, width: usableW, height: usableH };
    }

    const candidates = [];
    const maxItemBottom = Math.max(...items.map((it) => it.yPt + it.heightPt));
    const maxItemRight = Math.max(...items.map((it) => it.xPt + it.widthPt));
    const minItemTop = Math.min(...items.map((it) => it.yPt));
    const minItemLeft = Math.min(...items.map((it) => it.xPt));

    // Band below existing items
    if (maxItemBottom + gap + 30 <= maxY) {
      candidates.push({
        x: minX,
        y: maxItemBottom + gap,
        width: usableW,
        height: maxY - (maxItemBottom + gap),
      });
    }
    // Band to the right of existing items
    if (maxItemRight + gap + 30 <= maxX) {
      candidates.push({
        x: maxItemRight + gap,
        y: minY,
        width: maxX - (maxItemRight + gap),
        height: usableH,
      });
    }
    // Band above existing items
    if (minItemTop - gap - minY >= 30) {
      candidates.push({
        x: minX,
        y: minY,
        width: usableW,
        height: minItemTop - gap - minY,
      });
    }
    // Band left of existing items
    if (minItemLeft - gap - minX >= 30) {
      candidates.push({
        x: minX,
        y: minY,
        width: minItemLeft - gap - minX,
        height: usableH,
      });
    }

    if (!candidates.length) {
      return null;
    }

    // Score each candidate rectangle by how large the aspect-matched extracted region fits inside it
    let best = candidates[0];
    let bestFitArea = -1;
    for (const c of candidates) {
      const fitScaleW = c.width;
      const fitScaleH = fitScaleW / Math.max(0.05, desiredAspect);
      const fitW = fitScaleH <= c.height ? fitScaleW : c.height * desiredAspect;
      const fitH = fitScaleH <= c.height ? fitScaleH : c.height;
      const area = fitW * fitH;
      if (area > bestFitArea) {
        bestFitArea = area;
        best = c;
      }
    }
    return best;
  }

  extractRegionsFromSource(regions = []) {
    const st = this.getState();
    if (!st || !regions.length) return [];

    const createdIds = [];
    let focusSheetIdx = st.activeSheetIndex || 0;

    this._commit(`Extract ${regions.length} cropped region${regions.length > 1 ? 's' : ''}`, (s) => {
      regions.forEach((reg, idx) => {
        const pg = projectManager.getPageById(reg.sourcePageId);
        if (!pg) return;
        const src = this._getPageEffectiveSize(pg);
        const c = reg.crop || { top: 0, right: 0, bottom: 0, left: 0 };
        const visW = Math.max(8, src.widthPt * Math.max(0.02, 1 - (c.left || 0) - (c.right || 0)));
        const visH = Math.max(8, src.heightPt * Math.max(0.02, 1 - (c.top || 0) - (c.bottom || 0)));
        const aspect = visW / visH;

        let targetIdx = reg.targetSheetIndex;
        if (targetIdx === 'new' || targetIdx === undefined || targetIdx === null) {
          s.sheets.push({
            id: uid('sheet'),
            backgroundColor: '#ffffff',
            showBorders: s.sheets[0]?.showBorders !== false,
            borderColor: s.sheets[0]?.borderColor || '#cbd5e1',
            showPageNumbers: s.sheets[0]?.showPageNumbers || false,
            items: [],
          });
          targetIdx = s.sheets.length - 1;
        } else {
          targetIdx = Math.max(0, Math.min(Number(targetIdx), s.sheets.length - 1));
        }

        const sheet = s.sheets[targetIdx];
        const usableW = Math.max(60, s.widthPt - s.marginsPt.left - s.marginsPt.right);
        const usableH = Math.max(60, s.heightPt - s.marginsPt.top - s.marginsPt.bottom);

        let w = Math.min(visW, usableW * 0.85);
        let h = w / aspect;
        if (h > usableH * 0.45) {
          h = usableH * 0.45;
          w = h * aspect;
        }
        let x = s.marginsPt.left;
        let y = s.marginsPt.top + ((sheet.items.length % 3) * 24);

        if (reg.autoPlaceInFreeSpace !== false) {
          const free = this._findFreeRectOnSheet(sheet, s, aspect);
          if (free) {
            const fitScale = Math.min(free.width / visW, free.height / visH, 1.5);
            w = Math.max(28, visW * fitScale);
            h = w / aspect;
            x = free.x + Math.max(0, (free.width - w) / 2);
            y = free.y + Math.max(0, (free.height - h) / 2);
          }
        }

        const newItem = {
          id: uid('imp'),
          sourcePageId: pg.id,
          isCroppedRegion: true,
          regionLabel: reg.label || `Region ${idx + 1}`,
          xPt: x,
          yPt: y,
          widthPt: w,
          heightPt: h,
          rotation: 0,
          aspectLocked: true,
          scalingMode: 'preserve',
          crop: { ...c },
          detectedContentBox: null,
          zIndex: sheet.items.length + 1,
        };
        sheet.items.push(newItem);
        createdIds.push(newItem.id);
        if (idx === 0) focusSheetIdx = targetIdx;
      });

      s.activeSheetIndex = focusSheetIdx;
    });

    if (createdIds.length) {
      this.selectedItemIds = [createdIds[0]];
      this._syncTransformer();
      bus.emit('imposition:selectionChanged', this.getSelectedItem());
      if (!this.isVisible()) {
        bus.emit('workspace:switch', 'imposition');
      }
      dialogs.toast(
        `Extracted ${createdIds.length} independent region${createdIds.length > 1 ? 's' : ''} onto Sheet ${focusSheetIdx + 1}.`,
        'success'
      );
    }
    return createdIds;
  }

  updateItemCrop(itemId, newCrop, { adjustBoxAspect = true, label = null } = {}) {
    const st = this.getState();
    const sheet = this.getActiveSheet();
    if (!st || !sheet) return;
    const item = sheet.items.find((i) => i.id === itemId);
    if (!item) return;
    const pg = projectManager.getPageById(item.sourcePageId);
    if (!pg) return;

    const src = this._getPageEffectiveSize(pg);
    const visW = src.widthPt * Math.max(0.02, 1 - (newCrop.left || 0) - (newCrop.right || 0));
    const visH = src.heightPt * Math.max(0.02, 1 - (newCrop.top || 0) - (newCrop.bottom || 0));
    const isFull =
      (newCrop.left || 0) < 0.002 &&
      (newCrop.right || 0) < 0.002 &&
      (newCrop.top || 0) < 0.002 &&
      (newCrop.bottom || 0) < 0.002;

    this._commit('Update crop boundaries', (s) => {
      const target = s.sheets[s.activeSheetIndex].items.find((i) => i.id === itemId);
      if (!target) return;
      target.crop = { ...newCrop };
      target.isCroppedRegion = !isFull;
      if (label !== null) target.regionLabel = label;
      if (adjustBoxAspect && target.aspectLocked !== false && target.scalingMode !== 'stretch') {
        target.heightPt = Math.max(18, target.widthPt * (visH / Math.max(1, visW)));
      }
    });
  }

  moveItemToSheet(itemId, targetSheetIndexOrNew) {
    const st = this.getState();
    const srcSheet = this.getActiveSheet();
    if (!st || !srcSheet) return;
    const item = srcSheet.items.find((i) => i.id === itemId);
    if (!item) return;

    const srcIdx = st.activeSheetIndex;
    let destIdx = targetSheetIndexOrNew;

    this._commit('Move region to sheet', (s) => {
      const idxInSrc = s.sheets[srcIdx].items.findIndex((i) => i.id === itemId);
      if (idxInSrc < 0) return;
      const [moved] = s.sheets[srcIdx].items.splice(idxInSrc, 1);

      if (destIdx === 'new') {
        s.sheets.push({
          id: uid('sheet'),
          backgroundColor: '#ffffff',
          showBorders: s.sheets[0]?.showBorders !== false,
          borderColor: s.sheets[0]?.borderColor || '#cbd5e1',
          showPageNumbers: s.sheets[0]?.showPageNumbers || false,
          items: [],
        });
        destIdx = s.sheets.length - 1;
      } else {
        destIdx = Math.max(0, Math.min(Number(destIdx), s.sheets.length - 1));
      }

      if (destIdx === srcIdx) {
        s.sheets[srcIdx].items.splice(idxInSrc, 0, moved);
        return;
      }

      const destSheet = s.sheets[destIdx];
      const aspect = moved.widthPt / Math.max(1, moved.heightPt);
      const free = this._findFreeRectOnSheet(destSheet, s, aspect);
      if (free) {
        const fitW = Math.min(moved.widthPt, free.width);
        const fitH = fitW / aspect <= free.height ? fitW / aspect : free.height;
        moved.widthPt = Math.max(24, fitH * aspect);
        moved.heightPt = Math.max(24, fitH);
        moved.xPt = free.x + Math.max(0, (free.width - moved.widthPt) / 2);
        moved.yPt = free.y + Math.max(0, (free.height - moved.heightPt) / 2);
      }
      moved.zIndex = destSheet.items.length + 1;
      destSheet.items.push(moved);
      s.activeSheetIndex = destIdx;
    });

    this.selectedItemIds = [itemId];
    this._syncTransformer();
    bus.emit('imposition:selectionChanged', this.getSelectedItem());
    dialogs.toast(`Moved item to Sheet ${this.getState().activeSheetIndex + 1}.`, 'success');
  }

  duplicateSelectedItem() {
    const item = this.getSelectedItem();
    if (!item) return;
    const copy = deepClone(item);
    copy.id = uid('imp');
    copy.xPt += 16;
    copy.yPt += 16;
    this._commit('Duplicate placed page', (s) => {
      const items = s.sheets[s.activeSheetIndex].items;
      copy.zIndex = items.length + 1;
      items.push(copy);
    });
    this.selectedItemIds = [copy.id];
  }

  deleteSelectedItem() {
    const item = this.getSelectedItem();
    if (!item) return;
    this._commit('Remove placed page', (s) => {
      s.sheets[s.activeSheetIndex].items = s.sheets[s.activeSheetIndex].items.filter((i) => i.id !== item.id);
    });
    this.selectedItemIds = [];
  }

  reorderSelectedItem(dir) {
    const item = this.getSelectedItem();
    if (!item) return;
    this._commit(`Send ${dir}`, (s) => {
      const items = s.sheets[s.activeSheetIndex].items;
      const maxZ = Math.max(...items.map((i) => i.zIndex || 1), 1);
      const minZ = Math.min(...items.map((i) => i.zIndex || 1), 1);
      const target = items.find((i) => i.id === item.id);
      if (target) target.zIndex = dir === 'forward' ? maxZ + 1 : minZ - 1;
    });
  }

  alignSelectedToSheet(mode) {
    const item = this.getSelectedItem();
    const st = this.getState();
    if (!item || !st) return;
    const m = st.marginsPt;
    this._commit(`Align to ${mode}`, (s) => {
      const target = s.sheets[s.activeSheetIndex].items.find((i) => i.id === item.id);
      if (!target) return;
      if (mode === 'left') target.xPt = m.left;
      else if (mode === 'center') target.xPt = (st.widthPt - target.widthPt) / 2;
      else if (mode === 'right') target.xPt = st.widthPt - m.right - target.widthPt;
      else if (mode === 'top') target.yPt = m.top;
      else if (mode === 'middle') target.yPt = (st.heightPt - target.heightPt) / 2;
      else if (mode === 'bottom') target.yPt = st.heightPt - m.bottom - target.heightPt;
      if (s.syncAllMode && s.syncAllMode !== 'off') {
        this._syncItemLayoutToTargets(s, s.activeSheetIndex, target, s.syncAllMode);
      }
    });
  }

  distributeSheetItems(axis) {
    const sheet = this.getActiveSheet();
    if (!sheet || sheet.items.length < 3) return;
    this._commit(`Distribute ${axis}`, (s) => {
      const items = [...s.sheets[s.activeSheetIndex].items];
      if (axis === 'horizontal') {
        items.sort((a, b) => a.xPt - b.xPt);
        const first = items[0].xPt;
        const last = items[items.length - 1].xPt;
        const step = (last - first) / (items.length - 1);
        items.forEach((it, idx) => (it.xPt = first + idx * step));
      } else {
        items.sort((a, b) => a.yPt - b.yPt);
        const first = items[0].yPt;
        const last = items[items.length - 1].yPt;
        const step = (last - first) / (items.length - 1);
        items.forEach((it, idx) => (it.yPt = first + idx * step));
      }
    });
  }

  async exportComposedPdf({ compact = false, dpi = 150, quality = 0.78 } = {}) {
    const st = this.getState();
    if (!st) return;
    const totalSheets = st.sheets?.length || 0;
    if (totalSheets >= 20) {
      dialogs.toast(
        compact
          ? `Building compact ${dpi} DPI Smart Print PDF (${totalSheets} sheets)...`
          : `Exporting Smart Print PDF (${totalSheets} sheets)...`,
        'info',
        3500
      );
    }
    const pagesById = new Map(projectManager.getPages().map((p) => [p.id, p]));
    let bytes = await exportImpositionPdf(st, pagesById);
    if (compact) {
      bytes = await rasterizePdfBytes(bytes, { dpi, quality, colorMode: 'original', stripMetadata: true });
    }
    const suffix = compact ? `_smart_print_${dpi}dpi.pdf` : '_smart_print.pdf';
    const name = `${projectManager.getProject().name}${suffix}`;
    triggerPdfDownload(bytes, name);
    dialogs.toast(`Exported ${name} (${formatBytes(bytes.byteLength)}).`, 'success', 4000);
    return bytes;
  }

  async openLivePrintPreview() {
    const st = this.getState();
    if (!st) return;
    const pagesById = new Map(projectManager.getPages().map((p) => [p.id, p]));
    const bytes = await exportImpositionPdf(st, pagesById);
    this.onRequestLivePrintPreview?.(bytes);
  }

  computeSheetMetrics() {
    const st = this.getState();
    const sheet = this.getActiveSheet();
    if (!st || !sheet) return { usedPct: 0, unusedPct: 100, overlaps: 0, outOfMargin: 0 };

    const usableW = Math.max(1, st.widthPt - st.marginsPt.left - st.marginsPt.right);
    const usableH = Math.max(1, st.heightPt - st.marginsPt.top - st.marginsPt.bottom);
    const usableArea = usableW * usableH;

    let itemArea = 0;
    let overlaps = 0;
    let outOfMargin = 0;
    const overlappingIds = new Set();

    const items = sheet.items || [];
    for (let i = 0; i < items.length; i++) {
      const a = items[i];
      itemArea += a.widthPt * a.heightPt;
      if (
        a.xPt < st.marginsPt.left - 1 ||
        a.yPt < st.marginsPt.top - 1 ||
        a.xPt + a.widthPt > st.widthPt - st.marginsPt.right + 1 ||
        a.yPt + a.heightPt > st.heightPt - st.marginsPt.bottom + 1
      ) {
        outOfMargin++;
      }
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j];
        const inter =
          a.xPt < b.xPt + b.widthPt - 1 &&
          a.xPt + a.widthPt > b.xPt + 1 &&
          a.yPt < b.yPt + b.heightPt - 1 &&
          a.yPt + a.heightPt > b.yPt + 1;
        if (inter) {
          overlaps++;
          overlappingIds.add(a.id);
          overlappingIds.add(b.id);
        }
      }
    }

    const usedAreaPt2 = (sheet.items || []).reduce((sum, it) => sum + it.widthPt * it.heightPt, 0);
    const usableAreaPt2 =
      Math.max(1, st.widthPt - st.marginsPt.left - st.marginsPt.right) *
      Math.max(1, st.heightPt - st.marginsPt.top - st.marginsPt.bottom);
    const freeAreaCm2 = Math.max(0, usableAreaPt2 - usedAreaPt2) / (PT_PER_MM * PT_PER_MM * 100);

    const usedPct = Math.min(100, (usedAreaPt2 / usableAreaPt2) * 100);
    return {
      usedPct,
      unusedPct: Math.max(0, 100 - usedPct),
      freeAreaCm2,
      overlaps,
      outOfMargin,
      overlappingIds,
    };
  }

  async refresh() {
    if (!this.container) return;
    this._renderSubbar();
    this._renderHudBottom();
    if (!this.stage || !this.isVisible()) return;

    const st = this.getState();
    const sheet = this.getActiveSheet();
    if (!st || !sheet) return;

    const metrics = this.computeSheetMetrics();
    this._renderBackground(st, sheet);
    await this._renderItems(st, sheet, metrics);
    this._syncTransformer();
  }

  _renderSubbar() {
    const subbar = document.getElementById('imposition-subbar');
    const st = this.getState();
    const sheet = this.getActiveSheet();
    if (!subbar || !st || !sheet) return;

    const m = this.computeSheetMetrics();
    const sel = this.getSelectedItem();
    const hasPages = projectManager.getPages().length > 0;
    subbar.replaceChildren();

    const leftCluster = document.createElement('div');
    leftCluster.className = 'toolbar-cluster';

    const prevSheet = document.createElement('button');
    prevSheet.type = 'button';
    prevSheet.className = 'icon-btn';
    prevSheet.disabled = st.activeSheetIndex <= 0;
    prevSheet.appendChild(icon('ChevronLeft'));
    prevSheet.addEventListener('click', () => this.setActiveSheetIndex(st.activeSheetIndex - 1));

    const sheetLabel = document.createElement('span');
    sheetLabel.className = 'mono';
    sheetLabel.style.fontSize = '12px';
    sheetLabel.textContent = `Sheet ${st.activeSheetIndex + 1} / ${st.sheets.length}`;

    const nextSheet = document.createElement('button');
    nextSheet.type = 'button';
    nextSheet.className = 'icon-btn';
    nextSheet.disabled = st.activeSheetIndex >= st.sheets.length - 1;
    nextSheet.appendChild(icon('ChevronRight'));
    nextSheet.addEventListener('click', () => this.setActiveSheetIndex(st.activeSheetIndex + 1));

    const addSheetBtn = document.createElement('button');
    addSheetBtn.type = 'button';
    addSheetBtn.className = 'btn btn-secondary btn-sm';
    addSheetBtn.appendChild(icon('Plus'));
    addSheetBtn.appendChild(document.createTextNode('Add Sheet'));
    addSheetBtn.addEventListener('click', () => this.addBlankSheet());

    const advOptBtn = document.createElement('button');
    advOptBtn.type = 'button';
    advOptBtn.className = 'btn btn-primary btn-sm';
    advOptBtn.disabled = !hasPages;
    advOptBtn.title = 'Pack all pages with customizable small margins, slide padding, auto-slicing into leftover space, and per-page rules';
    advOptBtn.appendChild(icon('SlidersHorizontal'));
    advOptBtn.appendChild(document.createTextNode('Adv. Space Optimize'));
    advOptBtn.addEventListener('click', () => this.openAdvancedSpaceOptimization());

    const cropBtn = document.createElement('button');
    cropBtn.type = 'button';
    cropBtn.className = 'btn btn-secondary btn-sm';
    cropBtn.disabled = !hasPages;
    cropBtn.title = 'Draw a rectangular crop selection over any PDF page and extract it onto a sheet';
    cropBtn.appendChild(icon('Crop'));
    cropBtn.appendChild(document.createTextNode(sel?.isCroppedRegion ? 'Adjust Crop / Extract' : 'Crop & Extract Region'));
    cropBtn.addEventListener('click', () =>
      this.openCropStudio({ mode: sel ? 'edit-item' : 'extract', item: sel || null })
    );

    const syncMode = this.getSyncAllMode();
    const syncOn = syncMode !== 'off';
    const syncToggleBtn = document.createElement('button');
    syncToggleBtn.type = 'button';
    syncToggleBtn.className = `btn btn-secondary btn-sm ${syncOn ? 'btn-toggle-active' : ''}`;
    syncToggleBtn.disabled = !hasPages;
    syncToggleBtn.title = syncOn
      ? 'Live Sync is ON: editing one page automatically updates all matching pages. Click to turn off.'
      : 'Turn ON to automatically sync size & position edits from one page to all pages';
    syncToggleBtn.appendChild(icon('Link2'));
    syncToggleBtn.appendChild(document.createTextNode(syncOn ? 'Sync All: ON' : 'Sync All: OFF'));
    syncToggleBtn.addEventListener('click', () => this.toggleSyncAll());

    const applyAllBtn = document.createElement('button');
    applyAllBtn.type = 'button';
    applyAllBtn.className = 'btn btn-secondary btn-sm';
    applyAllBtn.disabled = !sel;
    applyAllBtn.title = sel
      ? 'Apply the selected page’s size & position across all pages/sheets or choose sync mode'
      : 'Select a placed page on the sheet first to apply its size & position to all pages';
    applyAllBtn.appendChild(icon('CopyCheck'));
    applyAllBtn.appendChild(document.createTextNode('Apply Size & Pos ▾'));
    applyAllBtn.addEventListener('click', () => this.openApplyAllMenu(applyAllBtn));

    leftCluster.append(prevSheet, sheetLabel, nextSheet, addSheetBtn, advOptBtn, cropBtn, syncToggleBtn, applyAllBtn);

    const metricsCluster = document.createElement('div');
    metricsCluster.className = 'imposition-metrics';

    const dimSpan = document.createElement('span');
    dimSpan.className = 'mono';
    dimSpan.textContent = `${st.destPreset} ${st.orientation} (${formatDim(st.widthPt, st.unit)} × ${formatDim(st.heightPt, st.unit)})`;

    const usedSpan = document.createElement('span');
    usedSpan.className = 'mono';
    usedSpan.textContent = `Used: ${m.usedPct.toFixed(1)}% · Unused: ${m.unusedPct.toFixed(1)}% (${m.freeAreaCm2.toFixed(1)} cm² free)`;

    metricsCluster.append(dimSpan, usedSpan);

    if (st.showOverlapWarnings && (m.overlaps > 0 || m.outOfMargin > 0)) {
      const warn = document.createElement('span');
      warn.className = 'warning-banner';
      warn.style.padding = '3px 8px';
      warn.appendChild(icon('AlertTriangle'));
      const msgs = [];
      if (m.overlaps > 0) msgs.push(`${m.overlaps} overlap${m.overlaps > 1 ? 's' : ''}`);
      if (m.outOfMargin > 0) msgs.push(`${m.outOfMargin} outside margins`);
      warn.appendChild(document.createTextNode(msgs.join(' · ')));
      metricsCluster.appendChild(warn);
    }

    subbar.append(leftCluster, metricsCluster);
  }

  _stepCanvasZoom(factor) {
    const host = document.getElementById('imposition-konva-host');
    if (!host) return;
    const oldZoom = this.zoom;
    const newZoom = Math.max(0.2, Math.min(3.5, oldZoom * factor));
    const cx = host.clientWidth / 2;
    const cy = host.clientHeight / 2;
    const worldPt = { x: (cx - this.pan.x) / oldZoom, y: (cy - this.pan.y) / oldZoom };
    this.zoom = newZoom;
    this.pan = { x: cx - worldPt.x * newZoom, y: cy - worldPt.y * newZoom };
    this._applyViewport();
  }

  _renderHudBottom() {
    const hud = document.getElementById('imposition-hud-bottom');
    if (!hud) return;
    hud.replaceChildren();

    const zOut = document.createElement('button');
    zOut.type = 'button';
    zOut.className = 'icon-btn';
    zOut.title = 'Zoom Out';
    zOut.appendChild(icon('ZoomOut'));
    zOut.addEventListener('click', () => this._stepCanvasZoom(0.85));

    const fitBtn = document.createElement('button');
    fitBtn.type = 'button';
    fitBtn.className = 'btn btn-ghost btn-sm';
    fitBtn.textContent = `Fit Sheet (${Math.round(this.zoom * 100)}%)`;
    fitBtn.addEventListener('click', () => this.fitCanvas());

    const zIn = document.createElement('button');
    zIn.type = 'button';
    zIn.className = 'icon-btn';
    zIn.title = 'Zoom In';
    zIn.appendChild(icon('ZoomIn'));
    zIn.addEventListener('click', () => this._stepCanvasZoom(1.18));

    hud.append(zOut, fitBtn, zIn);
  }

  _renderBackground(st, sheet) {
    this.bgLayer.destroyChildren();
    const w = st.widthPt;
    const h = st.heightPt;

    // Paper sheet surface + subtle shadow
    this.bgLayer.add(
      new Konva.Rect({
        x: 0,
        y: 0,
        width: w,
        height: h,
        fill: sheet.backgroundColor || '#ffffff',
        shadowColor: 'rgba(15,23,42,0.22)',
        shadowBlur: 18,
        shadowOffset: { x: 0, y: 4 },
        stroke: '#94a3b8',
        strokeWidth: 1,
      })
    );

    // Unused space subtle crosshatch/tint inside printable area
    if (st.showUnusedSpace) {
      this.bgLayer.add(
        new Konva.Rect({
          x: st.marginsPt.left,
          y: st.marginsPt.top,
          width: Math.max(0, w - st.marginsPt.left - st.marginsPt.right),
          height: Math.max(0, h - st.marginsPt.top - st.marginsPt.bottom),
          fill: 'rgba(37, 99, 235, 0.035)',
        })
      );
    }

    // Grid inside sheet
    const gridPt = Math.max(6, (st.gridSizeMm || 5) * PT_PER_MM);
    for (let x = gridPt; x < w; x += gridPt) {
      this.bgLayer.add(new Konva.Line({ points: [x, 0, x, h], stroke: 'rgba(148,163,184,0.16)', strokeWidth: 0.6 }));
    }
    for (let y = gridPt; y < h; y += gridPt) {
      this.bgLayer.add(new Konva.Line({ points: [0, y, w, y], stroke: 'rgba(148,163,184,0.16)', strokeWidth: 0.6 }));
    }

    // Printable margin guide
    if (st.showMargins) {
      this.bgLayer.add(
        new Konva.Rect({
          x: st.marginsPt.left,
          y: st.marginsPt.top,
          width: Math.max(0, w - st.marginsPt.left - st.marginsPt.right),
          height: Math.max(0, h - st.marginsPt.top - st.marginsPt.bottom),
          stroke: '#3b82f6',
          strokeWidth: 0.9,
          dash: [5, 4],
          opacity: 0.55,
        })
      );
    }

    this.bgLayer.batchDraw();
  }

  async _getPagePreviewImage(pageRec) {
    const key = `${pageRec.id}_${pageRec.rotation}_${pageRec.widthPt}_${pageRec.heightPt}`;
    if (this.previewImageCache.has(key)) {
      const existing = this.previewImageCache.get(key);
      // Refresh LRU order
      this.previewImageCache.delete(key);
      this.previewImageCache.set(key, existing);
      return existing;
    }

    const canvas = document.createElement('canvas');
    const img = new Image();
    try {
      const disp = this._getPageEffectiveSize(pageRec);
      const scale = Math.min(1.6, 840 / Math.max(1, disp.widthPt));
      await pdfCache.renderPageToCanvas(pageRec, canvas, { scale, dpr: 1.25 });
      const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
      await new Promise((resolve) => {
        img.onload = resolve;
        img.onerror = resolve;
        img.src = dataUrl;
      });
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }

    this.previewImageCache.set(key, img);
    if (this.previewImageCache.size > 40) {
      const oldestKey = this.previewImageCache.keys().next().value;
      if (oldestKey !== undefined) this.previewImageCache.delete(oldestKey);
    }
    return img;
  }

  async _renderItems(st, sheet, metrics) {
    const tr = this.transformer;
    this.itemsLayer.getChildren().forEach((c) => {
      if (c !== tr) c.destroy();
    });

    const sorted = [...(sheet.items || [])].sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));

    for (const item of sorted) {
      const pg = projectManager.getPageById(item.sourcePageId);
      if (!pg) continue;
      const previewImg = await this._getPagePreviewImage(pg);
      const crop = item.crop || { top: 0, right: 0, bottom: 0, left: 0 };
      const isOverlap = st.showOverlapWarnings && metrics.overlappingIds.has(item.id);
      const isOutOfBounds =
        st.showOverlapWarnings &&
        (item.xPt < st.marginsPt.left - 1 ||
          item.yPt < st.marginsPt.top - 1 ||
          item.xPt + item.widthPt > st.widthPt - st.marginsPt.right + 1 ||
          item.yPt + item.heightPt > st.heightPt - st.marginsPt.bottom + 1);

      const cx = item.xPt + item.widthPt / 2;
      const cy = item.yPt + item.heightPt / 2;

      const group = new Konva.Group({
        id: item.id,
        x: cx,
        y: cy,
        width: item.widthPt,
        height: item.heightPt,
        offsetX: item.widthPt / 2,
        offsetY: item.heightPt / 2,
        rotation: item.rotation || 0,
        draggable: true,
        clipX: 0,
        clipY: 0,
        clipWidth: item.widthPt,
        clipHeight: item.heightPt,
      });

      const src = this._getPageEffectiveSize(pg);
      const visFracW = Math.max(0.02, 1 - (crop.left || 0) - (crop.right || 0));
      const visFracH = Math.max(0.02, 1 - (crop.top || 0) - (crop.bottom || 0));

      const cropAspect = (src.widthPt * visFracW) / Math.max(0.01, src.heightPt * visFracH);
      const boxAspect = item.widthPt / Math.max(0.01, item.heightPt);

      let fullW = item.widthPt / visFracW;
      let fullH = item.heightPt / visFracH;
      if (item.scalingMode === 'crop-fill') {
        if (cropAspect > boxAspect) {
          fullH = item.heightPt / visFracH;
          fullW = fullH * (src.widthPt / src.heightPt);
        } else {
          fullW = item.widthPt / visFracW;
          fullH = fullW * (src.heightPt / src.widthPt);
        }
      } else if (item.scalingMode !== 'stretch') {
        if (cropAspect > boxAspect) {
          const croppedW = item.widthPt;
          const croppedH = item.widthPt / cropAspect;
          fullW = croppedW / visFracW;
          fullH = croppedH / visFracH;
        } else {
          const croppedH = item.heightPt;
          const croppedW = item.heightPt * cropAspect;
          fullW = croppedW / visFracW;
          fullH = croppedH / visFracH;
        }
      }

      const croppedDrawW = fullW * visFracW;
      const croppedDrawH = fullH * visFracH;
      const centerShiftX = (item.widthPt - croppedDrawW) / 2;
      const centerShiftY = (item.heightPt - croppedDrawH) / 2;
      const drawX = centerShiftX - (crop.left || 0) * fullW;
      const drawY = centerShiftY - (crop.top || 0) * fullH;

      const innerClipX = Math.max(0, centerShiftX);
      const innerClipY = Math.max(0, centerShiftY);
      const innerClipW = Math.max(1, Math.min(item.widthPt, centerShiftX + croppedDrawW) - innerClipX);
      const innerClipH = Math.max(1, Math.min(item.heightPt, centerShiftY + croppedDrawH) - innerClipY);

      const cropClipGroup = new Konva.Group({
        clipX: innerClipX,
        clipY: innerClipY,
        clipWidth: innerClipW,
        clipHeight: innerClipH,
        listening: false,
      });
      cropClipGroup.add(
        new Konva.Image({
          image: previewImg,
          x: drawX,
          y: drawY,
          width: fullW,
          height: fullH,
        })
      );
      group.add(cropClipGroup);

      // Border + warning color if overlapping or out of margins
      group.add(
        new Konva.Rect({
          x: 0,
          y: 0,
          width: item.widthPt,
          height: item.heightPt,
          stroke: isOverlap || isOutOfBounds ? '#dc2626' : sheet.showBorders ? sheet.borderColor || '#94a3b8' : '#cbd5e1',
          strokeWidth: isOverlap || isOutOfBounds ? 1.8 : 0.9,
          dash: isOverlap || isOutOfBounds ? [4, 3] : undefined,
        })
      );

      // Dimension badge overlay inside corner
      const pageIdx = projectManager.getPages().findIndex((p) => p.id === pg.id) + 1;
      const prefix = item.isCroppedRegion ? `P${pageIdx} Crop${item.regionLabel ? ` (${item.regionLabel})` : ''}` : `P${pageIdx}`;
      const labelText = `${prefix} · ${ptToUnit(item.widthPt, st.unit).toFixed(0)}×${ptToUnit(item.heightPt, st.unit).toFixed(0)}${st.unit}`;
      group.add(
        new Konva.Label({ x: 4, y: 4, listening: false })
          .add(new Konva.Tag({ fill: item.isCroppedRegion ? 'rgba(37,99,235,0.85)' : 'rgba(15,23,42,0.72)', cornerRadius: 3 }))
          .add(new Konva.Text({ text: labelText, fontSize: 9, padding: 3, fill: '#ffffff' }))
      );

      group.on('mousedown touchstart', (e) => {
        e.cancelBubble = true;
        this.selectedItemIds = [item.id];
        this._syncTransformer();
        this._renderSubbar();
        bus.emit('imposition:selectionChanged', this.getSelectedItem());
      });

      group.on('dblclick dbltap', (e) => {
        e.cancelBubble = true;
        this.openCropStudio({ mode: 'edit-item', item });
      });

      group.on('dragmove', () => {
        const curX = group.x() - item.widthPt / 2;
        const curY = group.y() - item.heightPt / 2;
        const snapped = this._snapAndGuide(item.id, curX, curY, item.widthPt, item.heightPt, st);
        group.x(snapped.x + item.widthPt / 2);
        group.y(snapped.y + item.heightPt / 2);
      });

      group.on('dragend', () => {
        this.guideLayer.destroyChildren();
        this.guideLayer.batchDraw();
        const nx = group.x() - item.widthPt / 2;
        const ny = group.y() - item.heightPt / 2;
        this._commit('Move placed page', (s) => {
          const target = s.sheets[s.activeSheetIndex].items.find((i) => i.id === item.id);
          if (target) {
            target.xPt = nx;
            target.yPt = ny;
            if (s.syncAllMode && s.syncAllMode !== 'off') {
              this._syncItemLayoutToTargets(s, s.activeSheetIndex, target, s.syncAllMode);
            }
          }
        });
      });

      group.on('transformend', () => {
        const sx = group.scaleX();
        const sy = group.scaleY();
        const rot = group.rotation();
        const newW = Math.max(24, item.widthPt * sx);
        const newH = Math.max(24, item.heightPt * sy);
        const newX = group.x() - newW / 2;
        const newY = group.y() - newH / 2;
        group.scaleX(1);
        group.scaleY(1);

        this._commit('Resize/Rotate placed page', (s) => {
          const target = s.sheets[s.activeSheetIndex].items.find((i) => i.id === item.id);
          if (!target) return;
          target.xPt = newX;
          target.yPt = newY;
          target.widthPt = newW;
          target.heightPt = newH;
          target.rotation = Math.round(rot * 10) / 10;
          if (s.syncAllMode && s.syncAllMode !== 'off') {
            this._syncItemLayoutToTargets(s, s.activeSheetIndex, target, s.syncAllMode);
          }
        });
      });

      this.itemsLayer.add(group);
    }

    tr.moveToTop();
    this.itemsLayer.batchDraw();
  }

  _snapAndGuide(movingId, x, y, w, h, st) {
    this.guideLayer.destroyChildren();
    let nx = x;
    let ny = y;

    if (st.snapToGrid) {
      const g = Math.max(4, (st.gridSizeMm || 5) * PT_PER_MM);
      nx = Math.round(nx / g) * g;
      ny = Math.round(ny / g) * g;
    }

    if (st.snapToGuides) {
      const tol = 6;
      const guidesX = [st.marginsPt.left, st.widthPt / 2, st.widthPt - st.marginsPt.right];
      const guidesY = [st.marginsPt.top, st.heightPt / 2, st.heightPt - st.marginsPt.bottom];

      const sheet = this.getActiveSheet();
      (sheet?.items || []).forEach((other) => {
        if (other.id === movingId) return;
        guidesX.push(other.xPt, other.xPt + other.widthPt / 2, other.xPt + other.widthPt);
        guidesY.push(other.yPt, other.yPt + other.heightPt / 2, other.yPt + other.heightPt);
      });

      for (const gx of guidesX) {
        if (Math.abs(nx - gx) < tol) {
          nx = gx;
          this._drawGuideLine(gx, 0, gx, st.heightPt);
          break;
        }
        if (Math.abs(nx + w / 2 - gx) < tol) {
          nx = gx - w / 2;
          this._drawGuideLine(gx, 0, gx, st.heightPt);
          break;
        }
        if (Math.abs(nx + w - gx) < tol) {
          nx = gx - w;
          this._drawGuideLine(gx, 0, gx, st.heightPt);
          break;
        }
      }

      for (const gy of guidesY) {
        if (Math.abs(ny - gy) < tol) {
          ny = gy;
          this._drawGuideLine(0, gy, st.widthPt, gy);
          break;
        }
        if (Math.abs(ny + h / 2 - gy) < tol) {
          ny = gy - h / 2;
          this._drawGuideLine(0, gy, st.widthPt, gy);
          break;
        }
        if (Math.abs(ny + h - gy) < tol) {
          ny = gy - h;
          this._drawGuideLine(0, gy, st.widthPt, gy);
          break;
        }
      }
    }

    this.guideLayer.batchDraw();
    return { x: nx, y: ny };
  }

  _drawGuideLine(x1, y1, x2, y2) {
    this.guideLayer.add(
      new Konva.Line({
        points: [x1, y1, x2, y2],
        stroke: '#2563eb',
        strokeWidth: 1,
        dash: [4, 3],
      })
    );
  }

  _syncTransformer() {
    if (!this.transformer || !this.itemsLayer) return;
    const sel = this.getSelectedItem();
    const node = sel ? this.itemsLayer.findOne(`#${sel.id}`) : null;
    if (sel && node) {
      const keep = sel.aspectLocked !== false && sel.scalingMode !== 'stretch';
      this.transformer.keepRatio(keep);
      this.transformer.nodes([node]);
    } else {
      this.transformer.nodes([]);
    }
    this.itemsLayer.batchDraw();
  }
}

export const printLayout = new PrintLayoutEngine();
void unitToPt;
