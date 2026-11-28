import Konva from 'konva';
import { icon } from '../core/eventBus.js';
import { projectManager } from '../core/projectManager.js';
import { attachKonvaPinchZoom, isCoarsePointer } from '../core/touchGestures.js';
import { formatDim, ptToUnit, uid, unitToPt } from '../core/units.js';
import { pdfCache } from './pdfDocument.js';
import { dialogs } from '../ui/dialogs.js';

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

export function getEffectivePageSize(pageRec) {
  const rot = ((pageRec.rotation || 0) % 360 + 360) % 360;
  return {
    widthPt: rot === 90 || rot === 270 ? pageRec.heightPt : pageRec.widthPt,
    heightPt: rot === 90 || rot === 270 ? pageRec.widthPt : pageRec.heightPt,
  };
}

export function cropEdgesToRectPt(crop, srcW, srcH) {
  const c = crop || { top: 0, right: 0, bottom: 0, left: 0 };
  const left = clamp(c.left || 0, 0, 0.96);
  const top = clamp(c.top || 0, 0, 0.96);
  const right = clamp(c.right || 0, 0, 0.96 - left);
  const bottom = clamp(c.bottom || 0, 0, 0.96 - top);
  return {
    xPt: left * srcW,
    yPt: top * srcH,
    widthPt: Math.max(8, (1 - left - right) * srcW),
    heightPt: Math.max(8, (1 - top - bottom) * srcH),
  };
}

export function rectPtToCropEdges(rect, srcW, srcH) {
  const x = clamp(rect.xPt, 0, Math.max(0, srcW - 8));
  const y = clamp(rect.yPt, 0, Math.max(0, srcH - 8));
  const w = clamp(rect.widthPt, 8, srcW - x);
  const h = clamp(rect.heightPt, 8, srcH - y);
  return {
    left: clamp(x / srcW, 0, 0.98),
    top: clamp(y / srcH, 0, 0.98),
    right: clamp(1 - (x + w) / srcW, 0, 0.98),
    bottom: clamp(1 - (y + h) / srcH, 0, 0.98),
  };
}

class CropRegionStudio {
  constructor() {
    this.stage = null;
    this.pageLayer = null;
    this.overlayLayer = null;
    this.transformer = null;
    this.imageCache = new Map();
    this.resizeHandler = null;
  }

  /**
   * Open interactive Crop Region Studio modal.
   * @param {object} opts
   *   mode: 'extract' | 'edit-item'
   *   sourcePageId: string
   *   item: existing placed item (for 'edit-item')
   *   impositionState: current imposition state
   *   onExtractRegions: (regions[]) => void
   *   onUpdateItemCrop: (itemId, cropEdges, sourcePageId) => void
   */
  open({
    mode = 'extract',
    sourcePageId = null,
    item = null,
    initialOptRegions = null,
    impositionState,
    onExtractRegions,
    onUpdateItemCrop,
    onPickOptRegions,
    onCancel,
  }) {
    const pages = projectManager.getPages();
    if (!pages.length || !impositionState) {
      dialogs.toast('Import or create a PDF page first.', 'error');
      return;
    }

    const unit = impositionState.unit || 'mm';
    const initialPage =
      projectManager.getPageById(item?.sourcePageId || sourcePageId) ||
      projectManager.getActivePage() ||
      pages[0];

    const srcDims = getEffectivePageSize(initialPage);
    const activeSheetIdx = Math.max(0, Math.min(impositionState.activeSheetIndex || 0, impositionState.sheets.length - 1));

    const initialRegions = [];
    if (mode === 'edit-item' && item) {
      const r = cropEdgesToRectPt(item.crop, srcDims.widthPt, srcDims.heightPt);
      initialRegions.push({
        id: uid('creg'),
        label: item.regionLabel || 'Selected Region',
        sourcePageId: initialPage.id,
        ...r,
        targetSheetIndex: activeSheetIdx,
      });
    } else if (mode === 'pick-opt-regions' && Array.isArray(initialOptRegions) && initialOptRegions.length) {
      initialOptRegions.forEach((reg, idx) => {
        const r = cropEdgesToRectPt(reg.crop, srcDims.widthPt, srcDims.heightPt);
        initialRegions.push({
          id: uid('creg'),
          label: reg.label || `Region ${idx + 1}`,
          sourcePageId: initialPage.id,
          ...r,
          targetSheetIndex: activeSheetIdx,
        });
      });
    } else {
      // Pre-seed a helpful centered/upper default selection OR let user draw immediately
      initialRegions.push({
        id: uid('creg'),
        label: 'Region 1',
        sourcePageId: initialPage.id,
        xPt: srcDims.widthPt * 0.08,
        yPt: srcDims.heightPt * 0.08,
        widthPt: srcDims.widthPt * 0.84,
        heightPt: srcDims.heightPt * 0.44,
        targetSheetIndex: activeSheetIdx,
      });
    }

    const state = {
      mode,
      sourcePageId: initialPage.id,
      regions: initialRegions,
      activeRegionId: initialRegions[0].id,
      toolMode: mode === 'edit-item' ? 'adjust' : 'draw', // 'draw' | 'adjust'
      zoom: 1,
      pan: { x: 24, y: 24 },
      spacePressed: false,
      pageImage: null,
      autoPlaceInFreeSpace: true,
      splitTopPct: 50,
      splitOverlapPct: Number(impositionState?.advOptConfig?.sliceOverlapPct ?? 10),
    };

    const getActiveRegion = () => state.regions.find((r) => r.id === state.activeRegionId) || state.regions[0] || null;
    const getCurrentPage = () => projectManager.getPageById(state.sourcePageId) || pages[0];

    let canvasHost = null;
    let sidebarEl = null;
    let zoomLabelEl = null;
    let footerExtractBtn = null;
    let drawModeBtn = null;
    let adjustModeBtn = null;

    const cleanup = () => {
      if (this.resizeHandler) {
        window.removeEventListener('resize', this.resizeHandler);
        this.resizeHandler = null;
      }
      if (this.keyDownHandler) {
        window.removeEventListener('keydown', this.keyDownHandler);
        this.keyDownHandler = null;
      }
      if (this.keyUpHandler) {
        window.removeEventListener('keyup', this.keyUpHandler);
        this.keyUpHandler = null;
      }
      if (this.resizeObs) {
        this.resizeObs.disconnect();
        this.resizeObs = null;
      }
      if (this.stage) {
        this.stage.destroy();
        this.stage = null;
      }
      this.pageLayer = null;
      this.overlayLayer = null;
      this.transformer = null;
    };

    const loadPagePreview = async (pageRec) => {
      const key = `${pageRec.id}_${pageRec.rotation}_${pageRec.widthPt}_${pageRec.heightPt}`;
      if (this.imageCache.has(key)) return this.imageCache.get(key);
      const dims = getEffectivePageSize(pageRec);
      const canvas = document.createElement('canvas');
      const renderScale = Math.min(3.0, 1280 / Math.max(1, dims.widthPt));
      await pdfCache.renderPageToCanvas(pageRec, canvas, { scale: renderScale, dpr: 1.5 });
      const img = new Image();
      await new Promise((resolve) => {
        img.onload = resolve;
        img.onerror = resolve;
        img.src = canvas.toDataURL('image/png');
      });
      this.imageCache.set(key, img);
      return img;
    };

    const fitStage = () => {
      if (!this.stage || !canvasHost) return;
      const pg = getCurrentPage();
      const dims = getEffectivePageSize(pg);
      const pad = window.innerWidth <= 768 ? 20 : 48;
      const availW = Math.max(160, canvasHost.clientWidth - pad);
      const availH = Math.max(160, canvasHost.clientHeight - pad);
      state.zoom = Math.max(0.2, Math.min(3.0, Math.min(availW / dims.widthPt, availH / dims.heightPt)));
      state.pan = {
        x: Math.round((canvasHost.clientWidth - dims.widthPt * state.zoom) / 2),
        y: Math.round((canvasHost.clientHeight - dims.heightPt * state.zoom) / 2),
      };
      applyViewport();
    };

    const applyViewport = () => {
      if (!this.stage) return;
      this.stage.position(state.pan);
      this.stage.scale({ x: state.zoom, y: state.zoom });
      if (zoomLabelEl) zoomLabelEl.textContent = `${Math.round(state.zoom * 100)}%`;
    };

    const renderOverlay = () => {
      if (!this.overlayLayer || !this.transformer) return;
      const pg = getCurrentPage();
      const dims = getEffectivePageSize(pg);
      const tr = this.transformer;
      this.overlayLayer.getChildren().forEach((c) => {
        if (c !== tr) c.destroy();
      });

      const pageRegions = state.regions.filter((r) => r.sourcePageId === pg.id);
      const activeReg = getActiveRegion();

      // Dim outside active selection when active region belongs to current page
      if (activeReg && activeReg.sourcePageId === pg.id) {
        const ax = activeReg.xPt;
        const ay = activeReg.yPt;
        const aw = activeReg.widthPt;
        const ah = activeReg.heightPt;
        const scrimColor = 'rgba(15, 23, 42, 0.42)';
        const rects = [
          { x: 0, y: 0, width: dims.widthPt, height: Math.max(0, ay) },
          { x: 0, y: ay + ah, width: dims.widthPt, height: Math.max(0, dims.heightPt - (ay + ah)) },
          { x: 0, y: ay, width: Math.max(0, ax), height: ah },
          { x: ax + aw, y: ay, width: Math.max(0, dims.widthPt - (ax + aw)), height: ah },
        ];
        rects.forEach((rc) => {
          if (rc.width > 0 && rc.height > 0) {
            this.overlayLayer.add(
              new Konva.Rect({ ...rc, fill: scrimColor, listening: false })
            );
          }
        });
      }

      let activeRectNode = null;

      pageRegions.forEach((reg, idx) => {
        const isActive = activeReg && reg.id === activeReg.id;
        const rectNode = new Konva.Rect({
          id: reg.id,
          x: reg.xPt,
          y: reg.yPt,
          width: reg.widthPt,
          height: reg.heightPt,
          stroke: isActive ? '#2563eb' : '#0ea5e9',
          strokeWidth: (isActive ? 1.8 : 1.2) / Math.max(0.4, state.zoom),
          dash: isActive ? undefined : [5 / state.zoom, 4 / state.zoom],
          fill: isActive ? 'rgba(37, 99, 235, 0.04)' : 'rgba(14, 165, 233, 0.08)',
          draggable: isActive && state.toolMode === 'adjust',
          dragBoundFunc: (pos) => {
            // pos is in absolute canvas pixels; convert to world coordinates to clamp cleanly
            const wx = (pos.x - state.pan.x) / state.zoom;
            const wy = (pos.y - state.pan.y) / state.zoom;
            const clampedX = clamp(wx, 0, Math.max(0, dims.widthPt - reg.widthPt));
            const clampedY = clamp(wy, 0, Math.max(0, dims.heightPt - reg.heightPt));
            return {
              x: clampedX * state.zoom + state.pan.x,
              y: clampedY * state.zoom + state.pan.y,
            };
          },
        });

        rectNode.on('mousedown touchstart', (e) => {
          if (state.toolMode === 'draw' && !isActive) return;
          if (isActive && state.toolMode === 'adjust') {
            e.cancelBubble = true;
          } else if (!isActive && state.toolMode === 'adjust') {
            e.cancelBubble = true;
            state.activeRegionId = reg.id;
            renderOverlay();
            renderSidebar();
          }
        });

        rectNode.on('dragmove', () => {
          reg.xPt = clamp(rectNode.x(), 0, Math.max(0, dims.widthPt - reg.widthPt));
          reg.yPt = clamp(rectNode.y(), 0, Math.max(0, dims.heightPt - reg.heightPt));
          updateScrimLive(reg, dims);
          syncSidebarInputsOnly(reg);
        });

        rectNode.on('dragend', () => {
          renderOverlay();
          renderSidebar();
        });

        rectNode.on('transform', () => {
          const sx = rectNode.scaleX();
          const sy = rectNode.scaleY();
          const nx = clamp(rectNode.x(), 0, dims.widthPt - 10);
          const ny = clamp(rectNode.y(), 0, dims.heightPt - 10);
          const nw = clamp(rectNode.width() * sx, 10, dims.widthPt - nx);
          const nh = clamp(rectNode.height() * sy, 10, dims.heightPt - ny);
          rectNode.setAttrs({ x: nx, y: ny, width: nw, height: nh, scaleX: 1, scaleY: 1 });
          reg.xPt = nx;
          reg.yPt = ny;
          reg.widthPt = nw;
          reg.heightPt = nh;
          updateScrimLive(reg, dims);
          syncSidebarInputsOnly(reg);
        });

        rectNode.on('transformend', () => {
          renderOverlay();
          renderSidebar();
        });

        // Tag showing region name & size
        const tagText = `${reg.label || `Region ${idx + 1}`} · ${ptToUnit(reg.widthPt, unit).toFixed(1)}×${ptToUnit(reg.heightPt, unit).toFixed(1)}${unit}`;
        const label = new Konva.Label({
          x: reg.xPt,
          y: Math.max(2, reg.yPt - 18 / Math.max(0.5, state.zoom)),
          scaleX: 1 / Math.max(0.5, state.zoom),
          scaleY: 1 / Math.max(0.5, state.zoom),
          listening: false,
        })
          .add(new Konva.Tag({ fill: isActive ? '#2563eb' : '#0f172a', cornerRadius: 3 }))
          .add(new Konva.Text({ text: tagText, fontSize: 10, padding: 3, fill: '#ffffff' }));

        this.overlayLayer.add(rectNode, label);
        if (isActive) activeRectNode = rectNode;
      });

      if (activeRectNode && state.toolMode === 'adjust') {
        tr.nodes([activeRectNode]);
        tr.moveToTop();
      } else {
        tr.nodes([]);
      }
      this.overlayLayer.batchDraw();
    };

    const updateScrimLive = () => {
      // Lightweight refresh occurs on dragend/transformend; keep smooth during move
    };

    const syncSidebarInputsOnly = (reg) => {
      if (!sidebarEl || !reg) return;
      const fx = sidebarEl.querySelector('[data-crop-field="x"]');
      const fy = sidebarEl.querySelector('[data-crop-field="y"]');
      const fw = sidebarEl.querySelector('[data-crop-field="w"]');
      const fh = sidebarEl.querySelector('[data-crop-field="h"]');
      if (fx) fx.value = ptToUnit(reg.xPt, unit).toFixed(1);
      if (fy) fy.value = ptToUnit(reg.yPt, unit).toFixed(1);
      if (fw) fw.value = ptToUnit(reg.widthPt, unit).toFixed(1);
      if (fh) fh.value = ptToUnit(reg.heightPt, unit).toFixed(1);
    };

    const renderPageLayer = async () => {
      if (!this.pageLayer) return;
      const pg = getCurrentPage();
      const dims = getEffectivePageSize(pg);
      const img = await loadPagePreview(pg);
      state.pageImage = img;
      if (!this.pageLayer) return;
      this.pageLayer.destroyChildren();
      this.pageLayer.add(
        new Konva.Rect({
          x: 0,
          y: 0,
          width: dims.widthPt,
          height: dims.heightPt,
          fill: '#ffffff',
          shadowColor: 'rgba(15,23,42,0.22)',
          shadowBlur: 14,
          stroke: '#94a3b8',
          strokeWidth: 0.8,
        })
      );
      this.pageLayer.add(
        new Konva.Image({
          image: img,
          x: 0,
          y: 0,
          width: dims.widthPt,
          height: dims.heightPt,
        })
      );
      this.pageLayer.batchDraw();
      renderOverlay();
    };

    const updateModeButtons = () => {
      if (drawModeBtn) drawModeBtn.classList.toggle('is-active', state.toolMode === 'draw');
      if (adjustModeBtn) adjustModeBtn.classList.toggle('is-active', state.toolMode === 'adjust');
      if (this.stage) {
        this.stage.container().style.cursor = state.toolMode === 'draw' ? 'crosshair' : 'default';
      }
    };

    const renderSidebar = () => {
      if (!sidebarEl) return;
      sidebarEl.replaceChildren();
      const pg = getCurrentPage();
      const dims = getEffectivePageSize(pg);
      const activeReg = getActiveRegion();
      const srcFile = pg.sourceFileId ? projectManager.getProject()?.sourceFiles?.[pg.sourceFileId] : null;
      const pageIdx = pages.findIndex((p) => p.id === pg.id) + 1;

      // Source Meta Section
      const srcSec = document.createElement('div');
      srcSec.className = 'panel-section';
      const srcTitle = document.createElement('div');
      srcTitle.className = 'panel-section-title';
      srcTitle.textContent = 'Source Page Reference';
      const srcMeta = document.createElement('div');
      srcMeta.className = 'meta-line';
      srcMeta.textContent = `${srcFile?.name || 'Study Page'} · Page ${pageIdx} · ${formatDim(dims.widthPt, unit)} × ${formatDim(dims.heightPt, unit)}`;
      srcSec.append(srcTitle, srcMeta);

      // Active Region Numeric Coordinates
      const coordSec = document.createElement('div');
      coordSec.className = 'panel-section';
      const coordTitle = document.createElement('div');
      coordTitle.className = 'panel-section-title';
      coordTitle.textContent = `Region Coordinates (${unit})`;
      coordSec.appendChild(coordTitle);

      if (activeReg) {
        const nameInp = document.createElement('input');
        nameInp.type = 'text';
        nameInp.className = 'input';
        nameInp.value = activeReg.label || '';
        nameInp.placeholder = 'Region label (e.g. Upper Chart)';
        nameInp.addEventListener('change', () => {
          activeReg.label = nameInp.value.trim() || 'Region';
          renderOverlay();
          renderSidebar();
        });
        const nameGrp = document.createElement('div');
        nameGrp.className = 'field-group';
        const nameLbl = document.createElement('label');
        nameLbl.className = 'field-label';
        nameLbl.textContent = 'Region Label';
        nameGrp.append(nameLbl, nameInp);
        coordSec.appendChild(nameGrp);

        const step = unit === 'in' ? 0.05 : unit === 'pt' ? 1 : 0.5;
        const makeNum = (label, fieldKey, val, min, max, onChange) => {
          const grp = document.createElement('div');
          grp.className = 'field-group';
          const lbl = document.createElement('label');
          lbl.className = 'field-label';
          lbl.textContent = label;
          const inp = document.createElement('input');
          inp.type = 'number';
          inp.className = 'input input-mono';
          inp.dataset.cropField = fieldKey;
          inp.value = String(Number(val.toFixed(1)));
          inp.min = String(min);
          inp.max = String(max);
          inp.step = String(step);
          inp.addEventListener('change', () => {
            const n = Number(inp.value);
            if (Number.isFinite(n)) onChange(n);
          });
          grp.append(lbl, inp);
          return grp;
        };

        const rowXY = document.createElement('div');
        rowXY.className = 'field-row';
        rowXY.append(
          makeNum(`X (${unit})`, 'x', ptToUnit(activeReg.xPt, unit), 0, ptToUnit(dims.widthPt - 8, unit), (v) => {
            const curDims = getEffectivePageSize(projectManager.getPageById(activeReg.sourcePageId) || pg);
            activeReg.xPt = clamp(unitToPt(v, unit), 0, Math.max(0, curDims.widthPt - 8));
            activeReg.widthPt = clamp(activeReg.widthPt, 8, curDims.widthPt - activeReg.xPt);
            renderOverlay();
            renderSidebar();
          }),
          makeNum(`Y (${unit})`, 'y', ptToUnit(activeReg.yPt, unit), 0, ptToUnit(dims.heightPt - 8, unit), (v) => {
            const curDims = getEffectivePageSize(projectManager.getPageById(activeReg.sourcePageId) || pg);
            activeReg.yPt = clamp(unitToPt(v, unit), 0, Math.max(0, curDims.heightPt - 8));
            activeReg.heightPt = clamp(activeReg.heightPt, 8, curDims.heightPt - activeReg.yPt);
            renderOverlay();
            renderSidebar();
          })
        );

        const rowWH = document.createElement('div');
        rowWH.className = 'field-row';
        rowWH.append(
          makeNum(`Width (${unit})`, 'w', ptToUnit(activeReg.widthPt, unit), 2, ptToUnit(dims.widthPt, unit), (v) => {
            const curDims = getEffectivePageSize(projectManager.getPageById(activeReg.sourcePageId) || pg);
            activeReg.widthPt = clamp(unitToPt(v, unit), 8, curDims.widthPt - activeReg.xPt);
            renderOverlay();
            renderSidebar();
          }),
          makeNum(`Height (${unit})`, 'h', ptToUnit(activeReg.heightPt, unit), 2, ptToUnit(dims.heightPt, unit), (v) => {
            const curDims = getEffectivePageSize(projectManager.getPageById(activeReg.sourcePageId) || pg);
            activeReg.heightPt = clamp(unitToPt(v, unit), 8, curDims.heightPt - activeReg.yPt);
            renderOverlay();
            renderSidebar();
          })
        );

        coordSec.append(rowXY, rowWH);

        if (state.mode === 'extract') {
          const sheetSel = document.createElement('select');
          sheetSel.className = 'select';
          impositionState.sheets.forEach((_, idx) => {
            const o = document.createElement('option');
            o.value = String(idx);
            o.textContent = idx === activeSheetIdx ? `Sheet ${idx + 1} (Current)` : `Sheet ${idx + 1}`;
            if (activeReg.targetSheetIndex === idx) o.selected = true;
            sheetSel.appendChild(o);
          });
          const newOpt = document.createElement('option');
          newOpt.value = 'new';
          newOpt.textContent = '+ Create New Destination Sheet';
          if (activeReg.targetSheetIndex === 'new') newOpt.selected = true;
          sheetSel.appendChild(newOpt);
          sheetSel.addEventListener('change', () => {
            activeReg.targetSheetIndex = sheetSel.value === 'new' ? 'new' : Number(sheetSel.value);
            renderSidebar();
          });

          const sheetGrp = document.createElement('div');
          sheetGrp.className = 'field-group';
          const sheetLbl = document.createElement('label');
          sheetLbl.className = 'field-label';
          sheetLbl.textContent = 'Place on Destination Sheet';
          sheetGrp.append(sheetLbl, sheetSel);
          coordSec.appendChild(sheetGrp);
        }
      }

      // Quick Presets
      const presetSec = document.createElement('div');
      presetSec.className = 'panel-section';
      const presetTitle = document.createElement('div');
      presetTitle.className = 'panel-section-title';
      presetTitle.textContent = 'Quick Selection Presets';
      const presetGrid = document.createElement('div');
      presetGrid.className = 'field-row-3';
      [
        ['Full', 0, 0, 1, 1],
        ['Top 1/2', 0, 0, 1, 0.5],
        ['Bot 1/2', 0, 0.5, 1, 0.5],
        ['Left 1/2', 0, 0, 0.5, 1],
        ['Right 1/2', 0.5, 0, 0.5, 1],
        ['Center', 0.15, 0.15, 0.7, 0.7],
      ].forEach(([lbl, fx, fy, fw, fh]) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-secondary btn-sm';
        b.textContent = lbl;
        b.addEventListener('click', () => {
          const target = getActiveRegion();
          if (!target) return;
          const p = projectManager.getPageById(target.sourcePageId) || pg;
          const d = getEffectivePageSize(p);
          target.xPt = d.widthPt * fx;
          target.yPt = d.heightPt * fy;
          target.widthPt = d.widthPt * fw;
          target.heightPt = d.heightPt * fh;
          state.toolMode = 'adjust';
          updateModeButtons();
          renderOverlay();
          renderSidebar();
        });
        presetGrid.appendChild(b);
      });
      presetSec.append(presetTitle, presetGrid);

      if (state.mode === 'extract' || state.mode === 'pick-opt-regions') {
        const splitRow = document.createElement('div');
        splitRow.className = 'field-row';

        const topGrp = document.createElement('div');
        topGrp.className = 'field-group';
        const topLbl = document.createElement('label');
        topLbl.className = 'field-label';
        topLbl.textContent = 'Split Top (%)';
        const topInp = document.createElement('input');
        topInp.type = 'number';
        topInp.className = 'input input-mono';
        topInp.min = '10';
        topInp.max = '90';
        topInp.step = '5';
        topInp.value = String(state.splitTopPct);
        topInp.addEventListener('change', () => {
          state.splitTopPct = clamp(Number(topInp.value) || 50, 10, 90);
          topInp.value = String(state.splitTopPct);
        });
        topGrp.append(topLbl, topInp);

        const ovGrp = document.createElement('div');
        ovGrp.className = 'field-group';
        const ovLbl = document.createElement('label');
        ovLbl.className = 'field-label';
        ovLbl.textContent = 'Overlap (%)';
        const ovInp = document.createElement('input');
        ovInp.type = 'number';
        ovInp.className = 'input input-mono';
        ovInp.min = '0';
        ovInp.max = '40';
        ovInp.step = '1';
        ovInp.value = String(state.splitOverlapPct);
        ovInp.title = 'Repeats this % from the bottom of Part 1 at the top of Part 2 so nothing is missed';
        ovInp.addEventListener('change', () => {
          state.splitOverlapPct = clamp(Number(ovInp.value) || 0, 0, 40);
          ovInp.value = String(state.splitOverlapPct);
        });
        ovGrp.append(ovLbl, ovInp);

        splitRow.append(topGrp, ovGrp);

        const splitTwoBtn = document.createElement('button');
        splitTwoBtn.type = 'button';
        splitTwoBtn.className = 'btn btn-secondary btn-sm';
        splitTwoBtn.textContent = 'Split into Upper & Lower w/ Overlap';
        splitTwoBtn.addEventListener('click', () => {
          const topFrac = clamp(state.splitTopPct / 100, 0.1, 0.9);
          const ovFrac = clamp(state.splitOverlapPct / 100, 0, Math.min(0.4, topFrac * 0.75));
          const part2StartFrac = Math.max(0, topFrac - ovFrac);
          const part2Pct = Math.round((1 - part2StartFrac) * 100);
          const nextSheet = impositionState.sheets.length > activeSheetIdx + 1 ? activeSheetIdx + 1 : 'new';
          state.regions = [
            {
              id: uid('creg'),
              label: `Upper (${Math.round(topFrac * 100)}%)`,
              sourcePageId: pg.id,
              xPt: 0,
              yPt: 0,
              widthPt: dims.widthPt,
              heightPt: dims.heightPt * topFrac,
              targetSheetIndex: activeSheetIdx,
            },
            {
              id: uid('creg'),
              label: ovFrac > 0 ? `Lower (${part2Pct}% · ${Math.round(ovFrac * 100)}% overlap)` : `Lower (${part2Pct}%)`,
              sourcePageId: pg.id,
              xPt: 0,
              yPt: dims.heightPt * part2StartFrac,
              widthPt: dims.widthPt,
              heightPt: dims.heightPt * (1 - part2StartFrac),
              targetSheetIndex: nextSheet,
            },
          ];
          state.activeRegionId = state.regions[0].id;
          state.toolMode = 'adjust';
          updateModeButtons();
          renderOverlay();
          renderSidebar();
        });
        presetSec.append(splitRow, splitTwoBtn);
      }

      sidebarEl.append(srcSec, coordSec, presetSec);

      // Multi-region queue section (in extract or pick-opt-regions mode)
      if (state.mode === 'extract' || state.mode === 'pick-opt-regions') {
        const qSec = document.createElement('div');
        qSec.className = 'panel-section';
        const qHeader = document.createElement('div');
        qHeader.className = 'panel-section-title';
        const qTitle = document.createElement('span');
        qTitle.textContent = `Regions to Extract (${state.regions.length})`;
        const addRegBtn = document.createElement('button');
        addRegBtn.type = 'button';
        addRegBtn.className = 'btn btn-secondary btn-sm';
        addRegBtn.textContent = '+ Add Region';
        addRegBtn.addEventListener('click', () => {
          const n = state.regions.length + 1;
          const offset = ((n - 1) % 3) * 0.08;
          const newReg = {
            id: uid('creg'),
            label: `Region ${n}`,
            sourcePageId: pg.id,
            xPt: dims.widthPt * (0.1 + offset),
            yPt: dims.heightPt * (0.48 - offset * 0.5),
            widthPt: dims.widthPt * 0.5,
            heightPt: dims.heightPt * 0.4,
            targetSheetIndex: activeSheetIdx,
          };
          state.regions.push(newReg);
          state.activeRegionId = newReg.id;
          state.toolMode = 'draw';
          updateModeButtons();
          renderOverlay();
          renderSidebar();
        });
        qHeader.append(qTitle, addRegBtn);

        const list = document.createElement('div');
        list.className = 'crop-region-list';
        state.regions.forEach((reg, idx) => {
          const row = document.createElement('div');
          row.className = `crop-region-row ${reg.id === activeReg?.id ? 'is-active' : ''}`;

          const info = document.createElement('div');
          const rpIdx = pages.findIndex((p) => p.id === reg.sourcePageId) + 1;
          const destLbl = reg.targetSheetIndex === 'new' ? 'New Sheet' : `Sheet ${reg.targetSheetIndex + 1}`;
          const t1 = document.createElement('div');
          t1.style.fontWeight = '600';
          t1.textContent = reg.label || `Region ${idx + 1}`;
          const t2 = document.createElement('div');
          t2.className = 'meta-line mono';
          t2.textContent =
            state.mode === 'pick-opt-regions'
              ? `P${rpIdx} · ${ptToUnit(reg.widthPt, unit).toFixed(0)}×${ptToUnit(reg.heightPt, unit).toFixed(0)}${unit}`
              : `P${rpIdx} · ${ptToUnit(reg.widthPt, unit).toFixed(0)}×${ptToUnit(reg.heightPt, unit).toFixed(0)}${unit} → ${destLbl}`;
          info.append(t1, t2);

          row.appendChild(info);
          if (state.regions.length > 1) {
            const rm = document.createElement('button');
            rm.type = 'button';
            rm.className = 'icon-btn';
            rm.title = 'Remove region';
            rm.appendChild(icon('Trash2'));
            rm.addEventListener('click', (e) => {
              e.stopPropagation();
              state.regions = state.regions.filter((r) => r.id !== reg.id);
              if (state.activeRegionId === reg.id) {
                state.activeRegionId = state.regions[0]?.id || null;
              }
              renderOverlay();
              renderSidebar();
            });
            row.appendChild(rm);
          }

          row.addEventListener('click', async () => {
            state.activeRegionId = reg.id;
            state.toolMode = 'adjust';
            updateModeButtons();
            if (state.sourcePageId !== reg.sourcePageId) {
              state.sourcePageId = reg.sourcePageId;
              await renderPageLayer();
              fitStage();
            } else {
              renderOverlay();
            }
            renderSidebar();
          });
          list.appendChild(row);
        });

        if (state.mode === 'extract') {
          const freeCbRow = document.createElement('label');
          freeCbRow.className = 'checkbox-row';
          const fcb = document.createElement('input');
          fcb.type = 'checkbox';
          fcb.checked = state.autoPlaceInFreeSpace;
          fcb.addEventListener('change', () => (state.autoPlaceInFreeSpace = fcb.checked));
          const fsp = document.createElement('span');
          fsp.textContent = 'Auto-fit into unused sheet space';
          freeCbRow.append(fcb, fsp);
          qSec.append(qHeader, list, freeCbRow);
        } else {
          qSec.append(qHeader, list);
        }
        sidebarEl.appendChild(qSec);
      }

      if (footerExtractBtn) {
        if (state.mode === 'edit-item') {
          footerExtractBtn.textContent = 'Update Region Crop';
        } else if (state.mode === 'pick-opt-regions') {
          footerExtractBtn.textContent =
            state.regions.length > 1 ? `Use ${state.regions.length} Custom Regions` : 'Use Custom Region';
        } else {
          footerExtractBtn.textContent =
            state.regions.length > 1 ? `Extract ${state.regions.length} Regions` : 'Extract Region';
        }
      }
    };

    const buildExtractPayload = () => {
      return state.regions.map((reg) => {
        const p = projectManager.getPageById(reg.sourcePageId) || getCurrentPage();
        const d = getEffectivePageSize(p);
        return {
          sourcePageId: p.id,
          crop: rectPtToCropEdges(reg, d.widthPt, d.heightPt),
          targetSheetIndex: reg.targetSheetIndex,
          label: reg.label,
          autoPlaceInFreeSpace: state.autoPlaceInFreeSpace,
        };
      });
    };

    dialogs.openModal({
      title:
        mode === 'edit-item'
          ? 'Adjust Extracted Region Crop'
          : mode === 'pick-opt-regions'
            ? 'Select Custom Regions for Space Optimization'
            : 'Crop Region & Split Tool',
      studio: true,
      onClose: cleanup,
      buildBody: (body) => {
        // Top Toolbar inside studio
        const topBar = document.createElement('div');
        topBar.className = 'crop-studio-toolbar';

        const leftTools = document.createElement('div');
        leftTools.className = 'toolbar-cluster';

        // Source page selector
        const pageSel = document.createElement('select');
        pageSel.className = 'select';
        pageSel.style.maxWidth = '190px';
        pageSel.disabled = state.mode === 'edit-item' || state.mode === 'pick-opt-regions';
        pages.forEach((p, idx) => {
          const o = document.createElement('option');
          o.value = p.id;
          o.textContent = `Source Page ${idx + 1} (${Math.round(p.widthPt)}×${Math.round(p.heightPt)} pt)`;
          if (p.id === state.sourcePageId) o.selected = true;
          pageSel.appendChild(o);
        });
        pageSel.addEventListener('change', async () => {
          state.sourcePageId = pageSel.value;
          const activeReg = getActiveRegion();
          if (activeReg && state.mode === 'extract') {
            const p = getCurrentPage();
            const d = getEffectivePageSize(p);
            activeReg.sourcePageId = p.id;
            activeReg.xPt = clamp(activeReg.xPt, 0, Math.max(0, d.widthPt - 20));
            activeReg.yPt = clamp(activeReg.yPt, 0, Math.max(0, d.heightPt - 20));
            activeReg.widthPt = clamp(activeReg.widthPt, 20, d.widthPt - activeReg.xPt);
            activeReg.heightPt = clamp(activeReg.heightPt, 20, d.heightPt - activeReg.yPt);
          }
          await renderPageLayer();
          fitStage();
          renderSidebar();
        });

        // Mode toggle: Draw vs Adjust
        const modeSeg = document.createElement('div');
        modeSeg.className = 'segmented';
        drawModeBtn = document.createElement('button');
        drawModeBtn.type = 'button';
        drawModeBtn.className = `segmented-btn ${state.toolMode === 'draw' ? 'is-active' : ''}`;
        drawModeBtn.textContent = 'Draw Region';
        drawModeBtn.addEventListener('click', () => {
          state.toolMode = 'draw';
          updateModeButtons();
          renderOverlay();
        });

        adjustModeBtn = document.createElement('button');
        adjustModeBtn.type = 'button';
        adjustModeBtn.className = `segmented-btn ${state.toolMode === 'adjust' ? 'is-active' : ''}`;
        adjustModeBtn.textContent = 'Move / Resize';
        adjustModeBtn.addEventListener('click', () => {
          state.toolMode = 'adjust';
          updateModeButtons();
          renderOverlay();
        });
        modeSeg.append(drawModeBtn, adjustModeBtn);

        leftTools.append(pageSel, modeSeg);

        // Zoom controls
        const rightTools = document.createElement('div');
        rightTools.className = 'toolbar-cluster';

        const hint = document.createElement('span');
        hint.className = 'meta-line';
        hint.textContent = 'Drag on page to crop · Scroll to zoom · Space+Drag to pan';

        const zOut = document.createElement('button');
        zOut.type = 'button';
        zOut.className = 'icon-btn';
        zOut.title = 'Zoom Out';
        zOut.appendChild(icon('ZoomOut'));
        zOut.addEventListener('click', () => {
          state.zoom = clamp(state.zoom * 0.85, 0.25, 4.0);
          applyViewport();
          renderOverlay();
        });

        zoomLabelEl = document.createElement('span');
        zoomLabelEl.className = 'mono';
        zoomLabelEl.style.fontSize = '11.5px';
        zoomLabelEl.style.minWidth = '42px';
        zoomLabelEl.style.textAlign = 'center';
        zoomLabelEl.textContent = '100%';

        const zIn = document.createElement('button');
        zIn.type = 'button';
        zIn.className = 'icon-btn';
        zIn.title = 'Zoom In';
        zIn.appendChild(icon('ZoomIn'));
        zIn.addEventListener('click', () => {
          state.zoom = clamp(state.zoom * 1.18, 0.25, 4.0);
          applyViewport();
          renderOverlay();
        });

        const zFit = document.createElement('button');
        zFit.type = 'button';
        zFit.className = 'btn btn-ghost btn-sm';
        zFit.textContent = 'Fit';
        zFit.addEventListener('click', () => {
          fitStage();
          renderOverlay();
        });

        rightTools.append(hint, zOut, zoomLabelEl, zIn, zFit);
        topBar.append(leftTools, rightTools);

        // Two-pane body
        const layout = document.createElement('div');
        layout.className = 'crop-studio-layout';

        canvasHost = document.createElement('div');
        canvasHost.className = 'crop-studio-canvas-pane';

        sidebarEl = document.createElement('div');
        sidebarEl.className = 'crop-studio-sidebar';

        layout.append(canvasHost, sidebarEl);
        body.append(topBar, layout);

        // Mount Konva Stage once modal is in DOM
        setTimeout(async () => {
          if (!canvasHost) return;
          const w = Math.max(220, canvasHost.clientWidth || 680);
          const h = Math.max(200, canvasHost.clientHeight || 500);
          const coarse = isCoarsePointer();

          this.stage = new Konva.Stage({ container: canvasHost, width: w, height: h });
          this.pageLayer = new Konva.Layer({ listening: false });
          this.overlayLayer = new Konva.Layer();
          this.transformer = new Konva.Transformer({
            rotateEnabled: false,
            keepRatio: false,
            anchorSize: coarse ? 16 : 9,
            anchorCornerRadius: coarse ? 4 : 0,
            padding: coarse ? 4 : 0,
            borderStroke: '#2563eb',
            anchorStroke: '#2563eb',
            anchorFill: '#ffffff',
            ignoreStroke: true,
          });
          this.overlayLayer.add(this.transformer);
          this.stage.add(this.pageLayer, this.overlayLayer);

          let panning = false;
          let panStart = null;
          let panOrigin = null;
          let drawing = false;
          let drawStart = null;
          let draftRect = null;
          let isPinching = false;

          attachKonvaPinchZoom({
            stage: this.stage,
            getViewport: () => ({ x: state.pan.x, y: state.pan.y, scale: state.zoom }),
            setViewport: (vp) => {
              state.zoom = vp.scale;
              state.pan = { x: vp.x, y: vp.y };
              applyViewport();
              renderOverlay();
            },
            minScale: 0.25,
            maxScale: 4.0,
            onPinchStart: () => {
              isPinching = true;
              panning = false;
              if (drawing && draftRect) {
                draftRect.destroy();
                draftRect = null;
                drawing = false;
                this.overlayLayer.batchDraw();
              }
            },
            onPinchEnd: () => {
              isPinching = false;
            },
          });

          this.stage.on('wheel', (e) => {
            e.evt.preventDefault();
            const ptr = this.stage.getPointerPosition();
            if (!ptr) return;
            const oldZ = state.zoom;
            const worldPt = { x: (ptr.x - state.pan.x) / oldZ, y: (ptr.y - state.pan.y) / oldZ };
            const factor = e.evt.deltaY < 0 ? 1.1 : 0.9;
            state.zoom = clamp(oldZ * factor, 0.25, 4.0);
            state.pan = { x: ptr.x - worldPt.x * state.zoom, y: ptr.y - worldPt.y * state.zoom };
            applyViewport();
            renderOverlay();
          });

          this.stage.on('mousedown touchstart', (e) => {
            if (isPinching || (e.evt?.touches && e.evt.touches.length > 1)) return;
            if (state.spacePressed || e.evt.button === 1) {
              panning = true;
              panStart = this.stage.getPointerPosition();
              panOrigin = { ...state.pan };
              return;
            }
            if (state.toolMode !== 'draw') return;
            const ptr = this.stage.getPointerPosition();
            if (!ptr) return;
            const pg = getCurrentPage();
            const dims = getEffectivePageSize(pg);
            const wx = clamp((ptr.x - state.pan.x) / state.zoom, 0, dims.widthPt);
            const wy = clamp((ptr.y - state.pan.y) / state.zoom, 0, dims.heightPt);
            drawing = true;
            drawStart = { x: wx, y: wy };
            draftRect = new Konva.Rect({
              x: wx,
              y: wy,
              width: 1,
              height: 1,
              stroke: '#2563eb',
              strokeWidth: 1.8 / Math.max(0.4, state.zoom),
              fill: 'rgba(37, 99, 235, 0.12)',
            });
            this.overlayLayer.add(draftRect);
          });

          this.stage.on('mousemove touchmove', () => {
            if (isPinching) return;
            const ptr = this.stage.getPointerPosition();
            if (!ptr) return;
            if (panning && panStart && panOrigin) {
              state.pan = {
                x: panOrigin.x + (ptr.x - panStart.x),
                y: panOrigin.y + (ptr.y - panStart.y),
              };
              applyViewport();
              return;
            }
            if (drawing && drawStart && draftRect) {
              const pg = getCurrentPage();
              const dims = getEffectivePageSize(pg);
              const wx = clamp((ptr.x - state.pan.x) / state.zoom, 0, dims.widthPt);
              const wy = clamp((ptr.y - state.pan.y) / state.zoom, 0, dims.heightPt);
              const x = Math.min(drawStart.x, wx);
              const y = Math.min(drawStart.y, wy);
              const rw = Math.abs(wx - drawStart.x);
              const rh = Math.abs(wy - drawStart.y);
              draftRect.setAttrs({ x, y, width: rw, height: rh });
              this.overlayLayer.batchDraw();
            }
          });

          this.stage.on('mouseup touchend', () => {
            panning = false;
            if (drawing && draftRect) {
              drawing = false;
              const rx = draftRect.x();
              const ry = draftRect.y();
              const rw = draftRect.width();
              const rh = draftRect.height();
              draftRect.destroy();
              draftRect = null;

              if (rw >= 12 && rh >= 12) {
                const activeReg = getActiveRegion();
                const pg = getCurrentPage();
                if (activeReg) {
                  activeReg.sourcePageId = pg.id;
                  activeReg.xPt = rx;
                  activeReg.yPt = ry;
                  activeReg.widthPt = rw;
                  activeReg.heightPt = rh;
                }
                // Switch directly into Move / Resize handles after drawing so boundary tweaks are instant
                state.toolMode = 'adjust';
                updateModeButtons();
                renderOverlay();
                renderSidebar();
              }
            }
          });

          this.keyDownHandler = (e) => {
            if (e.code === 'Space' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target?.tagName)) {
              state.spacePressed = true;
            }
          };
          this.keyUpHandler = (e) => {
            if (e.code === 'Space') state.spacePressed = false;
          };
          window.addEventListener('keydown', this.keyDownHandler);
          window.addEventListener('keyup', this.keyUpHandler);
          this.resizeHandler = () => {
            if (!this.stage || !canvasHost) return;
            this.stage.width(Math.max(220, canvasHost.clientWidth));
            this.stage.height(Math.max(200, canvasHost.clientHeight));
          };
          window.addEventListener('resize', this.resizeHandler);
          if (typeof ResizeObserver !== 'undefined') {
            this.resizeObs = new ResizeObserver(() => this.resizeHandler?.());
            this.resizeObs.observe(canvasHost);
          }

          await renderPageLayer();
          fitStage();
          updateModeButtons();
          renderSidebar();
        }, 30);
      },
      buildFooter: (footer) => {
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'btn btn-secondary';
        cancel.textContent = 'Cancel';
        cancel.addEventListener('click', () => {
          dialogs.closeModal();
          onCancel?.();
        });

        if (mode === 'edit-item' && item) {
          const dupAsNew = document.createElement('button');
          dupAsNew.type = 'button';
          dupAsNew.className = 'btn btn-secondary';
          dupAsNew.textContent = 'Extract as New Region';
          dupAsNew.addEventListener('click', () => {
            const payload = buildExtractPayload();
            dialogs.closeModal();
            onExtractRegions?.(payload);
          });

          footerExtractBtn = document.createElement('button');
          footerExtractBtn.type = 'button';
          footerExtractBtn.className = 'btn btn-primary';
          footerExtractBtn.textContent = 'Update Region Crop';
          footerExtractBtn.addEventListener('click', () => {
            const reg = getActiveRegion();
            if (reg) {
              const p = projectManager.getPageById(reg.sourcePageId) || getCurrentPage();
              const d = getEffectivePageSize(p);
              const edges = rectPtToCropEdges(reg, d.widthPt, d.heightPt);
              dialogs.closeModal();
              onUpdateItemCrop?.(item.id, edges, reg.label);
            }
          });
          footer.append(cancel, dupAsNew, footerExtractBtn);
        } else if (mode === 'pick-opt-regions') {
          footerExtractBtn = document.createElement('button');
          footerExtractBtn.type = 'button';
          footerExtractBtn.className = 'btn btn-primary';
          footerExtractBtn.textContent = 'Use Custom Region';
          footerExtractBtn.addEventListener('click', () => {
            const payload = buildExtractPayload();
            dialogs.closeModal();
            onPickOptRegions?.(payload);
          });
          footer.append(cancel, footerExtractBtn);
        } else {
          footerExtractBtn = document.createElement('button');
          footerExtractBtn.type = 'button';
          footerExtractBtn.className = 'btn btn-primary';
          footerExtractBtn.textContent = 'Extract Region';
          footerExtractBtn.addEventListener('click', () => {
            const payload = buildExtractPayload();
            dialogs.closeModal();
            onExtractRegions?.(payload);
          });
          footer.append(cancel, footerExtractBtn);
        }
      },
    });
  }
}

export const cropTool = new CropRegionStudio();
