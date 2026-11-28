import { bus, icon } from '../core/eventBus.js';
import { attachElementPinchZoom } from '../core/touchGestures.js';
import { getPresetDimensions, uid } from '../core/units.js';
import { projectManager } from '../core/projectManager.js';
import { pageManager } from '../pdf/pageManager.js';
import { annotationManager } from '../annotation/annotationManager.js';
import { normalizeSheetConfig, renderSheetTemplateToCanvas } from './templates.js';

class SheetCreator {
  constructor() {
    this.container = null;
    this.paperPreset = 'A4';
    this.orientation = 'portrait';
    this.widthPt = 595.28;
    this.heightPt = 841.89;
    this.zoom = 0.85;
    this.userZoom = 1.0;
    this._resizeObs = null;
    this._resizeTimer = null;
    this.sheetConfig = normalizeSheetConfig({
      template: 'cornell',
      bgColor: '#ffffff',
      gridColor: '#cbd5e1',
      gridSpacingMm: 7.5,
      marginMm: 14,
      headerText: 'Study Notes',
      footerText: '',
      showPageNumber: true,
    });
    this.draftPageRecord = this._makeDraftPage();
  }

  _makeDraftPage() {
    return {
      id: uid('draft_sheet'),
      type: 'custom-sheet',
      widthPt: this.widthPt,
      heightPt: this.heightPt,
      rotation: 0,
      sheetConfig: { ...this.sheetConfig },
      annotations: this.draftPageRecord?.annotations || [],
    };
  }

  mount(container) {
    this.container = container;
    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObs = new ResizeObserver(() => {
        if (!this.container?.classList.contains('is-active')) return;
        clearTimeout(this._resizeTimer);
        this._resizeTimer = setTimeout(() => this.render(), 80);
      });
      this._resizeObs.observe(container);
    }
    let pinchDebounce = null;
    attachElementPinchZoom({
      element: container,
      getZoom: () => this.userZoom,
      setZoom: (nextMult) => {
        this.userZoom = Math.max(0.5, Math.min(3.0, nextMult));
        clearTimeout(pinchDebounce);
        pinchDebounce = setTimeout(() => this.render(), 70);
      },
      minZoom: 0.5,
      maxZoom: 3.0,
    });
    this.render();
  }

  onShow() {
    this.userZoom = 1.0;
    this.render();
  }

  setUserZoom(nextMultiplier) {
    this.userZoom = Math.max(0.5, Math.min(3.0, Number(nextMultiplier) || 1.0));
    this.render();
  }

  setPaper(preset, orientation, customW = null, customH = null) {
    this.paperPreset = preset;
    this.orientation = orientation;
    if (preset === 'Custom' && customW && customH) {
      this.widthPt = customW;
      this.heightPt = customH;
    } else {
      const dims = getPresetDimensions(preset, orientation);
      this.widthPt = dims.widthPt;
      this.heightPt = dims.heightPt;
    }
    this.draftPageRecord = this._makeDraftPage();
    this.render();
    bus.emit('sheets:configChanged');
  }

  updateConfig(patch) {
    this.sheetConfig = normalizeSheetConfig({ ...this.sheetConfig, ...patch });
    this.draftPageRecord.sheetConfig = { ...this.sheetConfig };
    this.render();
    bus.emit('sheets:configChanged');
  }

  addMathBlock(expression) {
    if (!expression) return;
    const ann = {
      id: uid('ann'),
      type: 'textbox',
      x: 60,
      y: 120,
      width: 240,
      height: 44,
      text: expression,
      fontSize: 15,
      fontFamily: 'Courier',
      bold: true,
      italic: false,
      align: 'center',
      textColor: '#0f172a',
      bgColor: '#f8fafc',
      strokeColor: '#cbd5e1',
      strokeWidth: 1,
      opacity: 1,
      rotation: 0,
    };
    this.draftPageRecord.annotations.push(ann);
    this.render();
  }

  addTableBlock(rows = 3, cols = 3, title = '') {
    const startX = 64;
    const startY = 160;
    const cellW = Math.min(110, (this.widthPt - 128) / cols);
    const cellH = 28;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        this.draftPageRecord.annotations.push({
          id: uid('ann'),
          type: 'textbox',
          x: startX + c * cellW,
          y: startY + r * cellH,
          width: cellW,
          height: cellH,
          text: r === 0 ? (title && c === 0 ? title : `Col ${c + 1}`) : '',
          fontSize: 11,
          fontFamily: 'Helvetica',
          bold: r === 0,
          align: 'left',
          textColor: '#0f172a',
          bgColor: r === 0 ? '#f1f5f9' : '#ffffff',
          strokeColor: '#94a3b8',
          strokeWidth: 0.9,
          opacity: 1,
          rotation: 0,
        });
      }
    }
    this.render();
  }

  addImageToSheet(dataUrl, natW, natH) {
    const scale = Math.min(1, 220 / Math.max(1, natW));
    this.draftPageRecord.annotations.push({
      id: uid('ann'),
      type: 'image',
      x: 70,
      y: 180,
      width: natW * scale,
      height: natH * scale,
      dataUrl,
      opacity: 1,
      rotation: 0,
    });
    this.render();
  }

  insertIntoDocument(positionMode = 'after') {
    const project = projectManager.getProject();
    if (!project) return;
    let pos = project.pages.length;
    if (positionMode === 'start') pos = 0;
    else if (positionMode === 'after') pos = project.pages.length ? project.activePageIndex + 1 : 0;

    const created = pageManager.insertCustomSheet(this.sheetConfig, {
      position: pos,
      widthPt: this.widthPt,
      heightPt: this.heightPt,
    });
    if (created && this.draftPageRecord.annotations.length > 0) {
      created.annotations = this.draftPageRecord.annotations.map((a) => ({ ...a, id: uid('ann') }));
      projectManager.scheduleAutoSave();
      bus.emit('document:pagesChanged', { pages: project.pages });
    }
    this.draftPageRecord.annotations = [];
    this.render();
    return created;
  }

  render() {
    if (!this.container) return;
    this.container.replaceChildren();

    const scroll = document.createElement('div');
    scroll.className = 'pdf-scroll-area';

    const isCompact = window.innerWidth <= 768;
    const padX = isCompact ? 24 : 90;
    const padY = isCompact ? 56 : 90;
    const availH = Math.max(200, (this.container.clientHeight || window.innerHeight * 0.7) - padY);
    const availW = Math.max(180, (this.container.clientWidth || window.innerWidth) - padX);
    const fitZoom = Math.min(1.15, Math.min(availW / this.widthPt, availH / this.heightPt));
    this.zoom = Math.max(0.25, Math.min(3.5, fitZoom * this.userZoom));

    const frame = document.createElement('div');
    frame.className = 'pdf-page-frame';
    frame.style.width = `${Math.round(this.widthPt * this.zoom)}px`;
    frame.style.height = `${Math.round(this.heightPt * this.zoom)}px`;

    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-render-canvas';
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.style.width = frame.style.width;
    canvas.style.height = frame.style.height;
    canvas.width = Math.round(this.widthPt * this.zoom * dpr);
    canvas.height = Math.round(this.heightPt * this.zoom * dpr);

    const ctx = canvas.getContext('2d');
    ctx.scale(this.zoom * dpr, this.zoom * dpr);
    renderSheetTemplateToCanvas(ctx, this.widthPt, this.heightPt, this.sheetConfig, 1);

    const annHost = document.createElement('div');
    annHost.className = 'pdf-annotation-host';

    const caption = document.createElement('div');
    caption.className = 'pdf-page-caption';
    caption.textContent = `Custom Sheet Draft · ${this.paperPreset} ${this.orientation} · ${Math.round(this.widthPt)} × ${Math.round(this.heightPt)} pt`;

    frame.append(canvas, annHost, caption);
    scroll.appendChild(frame);
    this.container.appendChild(scroll);

    // Mobile & tablet floating sheet zoom + template quick bar (strictly hidden on desktop >= 1025px)
    const mobileBar = document.createElement('div');
    mobileBar.className = 'viewer-bottom-bar mobile-only-btn';

    const setupBtn = document.createElement('button');
    setupBtn.type = 'button';
    setupBtn.className = 'btn btn-secondary btn-sm';
    setupBtn.appendChild(icon('SlidersHorizontal'));
    setupBtn.appendChild(document.createTextNode('Template & Setup'));
    setupBtn.addEventListener('click', () => bus.emit('ui:openDrawer', 'right'));

    const div = document.createElement('div');
    div.className = 'toolbar-divider';

    const zOut = document.createElement('button');
    zOut.type = 'button';
    zOut.className = 'icon-btn';
    zOut.title = 'Zoom Out';
    zOut.appendChild(icon('ZoomOut'));
    zOut.addEventListener('click', () => this.setUserZoom(this.userZoom * 0.85));

    const zLbl = document.createElement('span');
    zLbl.className = 'mono';
    zLbl.style.fontSize = '11.5px';
    zLbl.style.minWidth = '40px';
    zLbl.style.textAlign = 'center';
    zLbl.textContent = `${Math.round(this.zoom * 100)}%`;

    const zIn = document.createElement('button');
    zIn.type = 'button';
    zIn.className = 'icon-btn';
    zIn.title = 'Zoom In';
    zIn.appendChild(icon('ZoomIn'));
    zIn.addEventListener('click', () => this.setUserZoom(this.userZoom * 1.18));

    const fitBtn = document.createElement('button');
    fitBtn.type = 'button';
    fitBtn.className = 'btn btn-ghost btn-sm';
    fitBtn.textContent = 'Fit';
    fitBtn.addEventListener('click', () => this.setUserZoom(1.0));

    mobileBar.append(setupBtn, div, zOut, zLbl, zIn, fitBtn);
    this.container.appendChild(mobileBar);

    if (this.container.classList.contains('is-active')) {
      annotationManager.attachToHost(annHost, this.draftPageRecord, this.zoom);
    }
  }
}

export const sheetCreator = new SheetCreator();
