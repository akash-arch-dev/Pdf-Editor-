import { bus, icon } from '../core/eventBus.js';
import { projectManager } from '../core/projectManager.js';
import { formatDim, getPresetDimensions, PAPER_PRESETS, ptToUnit, unitToPt } from '../core/units.js';
import { annotationManager } from '../annotation/annotationManager.js';
import { drawingWorkspace } from '../drawing/drawingCanvas.js';
import { pageManager } from '../pdf/pageManager.js';
import { IMPOSITION_SCALING_MODES, printLayout } from '../pdf/printLayout.js';
import { cropEdgesToRectPt, getEffectivePageSize, rectPtToCropEdges } from '../pdf/cropTool.js';
import { sheetCreator } from '../sheets/sheetCreator.js';
import { SHEET_TEMPLATES } from '../sheets/templates.js';
import { dialogs } from './dialogs.js';

const SWATCH_COLORS = ['#0f172a', '#2563eb', '#dc2626', '#16a34a', '#d97706', '#7c3aed', '#facc15', '#ffffff'];

class PropertiesPanelController {
  constructor() {
    this.contentEl = document.getElementById('right-sidebar-content');
    this.titleEl = document.getElementById('right-sidebar-title');
    this.sidebarEl = document.getElementById('right-sidebar');
    this.collapseBtn = document.getElementById('btn-collapse-right');
    this.activeWorkspace = 'editor';
  }

  init() {
    if (this.collapseBtn) {
      this.collapseBtn.replaceChildren(icon('PanelRightClose'));
      this.collapseBtn.addEventListener('click', () => {
        const collapsed = this.sidebarEl.classList.toggle('is-collapsed');
        this.collapseBtn.replaceChildren(icon(collapsed ? 'PanelRightOpen' : 'PanelRightClose'));
      });
    }

    bus.on('project:loaded', () => this.render());
    bus.on('document:activePageChanged', () => this.render());
    bus.on('document:pagesChanged', () => this.render());
    bus.on('annotation:selectionChanged', () => this.render());
    bus.on('annotation:toolChanged', () => this.render());
    bus.on('drawing:selectionChanged', () => this.render());
    bus.on('drawing:toolChanged', () => this.render());
    bus.on('sheets:configChanged', () => this.render());
    bus.on('imposition:changed', () => this.render());
    bus.on('imposition:selectionChanged', () => this.render());
    this.render();
  }

  setWorkspace(ws) {
    this.activeWorkspace = ws;
    this.render();
  }

  render() {
    if (!this.contentEl) return;
    this.contentEl.replaceChildren();

    if (this.activeWorkspace === 'editor') {
      this._renderEditorPanel();
    } else if (this.activeWorkspace === 'drawing') {
      this._renderDrawingPanel();
    } else if (this.activeWorkspace === 'sheets') {
      this._renderSheetPanel();
    } else if (this.activeWorkspace === 'imposition') {
      this._renderImpositionPanel();
    } else {
      this.titleEl.textContent = 'Workspace Guide';
      const note = document.createElement('div');
      note.className = 'info-banner';
      note.textContent =
        'Use the Optimization & Print panel in the center workspace to measure compressed file size, remove blank pages, convert to grayscale/B&W, or print.';
      this.contentEl.appendChild(note);
    }
  }

  _renderEditorPanel() {
    const selAnn = annotationManager.getSelectedAnnotation();
    const page = projectManager.getActivePage();

    if (selAnn) {
      this.titleEl.textContent = 'Annotation Properties';
      this._renderAnnotationProperties(selAnn);
      return;
    }

    if (annotationManager.activeTool !== 'select') {
      this.titleEl.textContent = `Tool: ${annotationManager.activeTool}`;
      this._renderAnnotationDefaults();
      return;
    }

    this.titleEl.textContent = 'Page Properties';
    if (!page) {
      const msg = document.createElement('div');
      msg.className = 'info-banner';
      msg.textContent = 'Import a PDF or create a Custom Sheet to inspect and edit page properties.';
      this.contentEl.appendChild(msg);
      return;
    }

    const sec1 = this._section('Dimensions & Orientation');
    const dimReadout = document.createElement('div');
    dimReadout.className = 'meta-line mono';
    dimReadout.textContent = `${formatDim(page.widthPt, 'mm')} × ${formatDim(page.heightPt, 'mm')} (${Math.round(page.widthPt)}×${Math.round(page.heightPt)} pt)`;

    const orientRow = document.createElement('div');
    orientRow.className = 'field-row';
    const pBtn = document.createElement('button');
    pBtn.type = 'button';
    pBtn.className = `btn btn-sm ${page.widthPt <= page.heightPt ? 'btn-primary' : 'btn-secondary'}`;
    pBtn.textContent = 'Portrait';
    pBtn.addEventListener('click', () => pageManager.setOrientation('portrait'));

    const lBtn = document.createElement('button');
    lBtn.type = 'button';
    lBtn.className = `btn btn-sm ${page.widthPt > page.heightPt ? 'btn-primary' : 'btn-secondary'}`;
    lBtn.textContent = 'Landscape';
    lBtn.addEventListener('click', () => pageManager.setOrientation('landscape'));
    orientRow.append(pBtn, lBtn);

    const docOrientRow = document.createElement('div');
    docOrientRow.className = 'field-row';
    const docP = document.createElement('button');
    docP.type = 'button';
    docP.className = 'btn btn-ghost btn-sm';
    docP.textContent = 'All Portrait';
    docP.addEventListener('click', () => pageManager.setOrientation('portrait', { all: true }));
    const docL = document.createElement('button');
    docL.type = 'button';
    docL.className = 'btn btn-ghost btn-sm';
    docL.textContent = 'All Landscape';
    docL.addEventListener('click', () => pageManager.setOrientation('landscape', { all: true }));
    docOrientRow.append(docP, docL);

    sec1.append(dimReadout, orientRow, docOrientRow);

    const sec2 = this._section('Rotation');
    const rotRow = document.createElement('div');
    rotRow.className = 'field-row-3';
    [
      ['+90°', 90],
      ['180°', 180],
      ['+270°', 270],
    ].forEach(([lbl, deg]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-secondary btn-sm';
      b.textContent = lbl;
      b.addEventListener('click', () => pageManager.rotatePages(deg));
      rotRow.appendChild(b);
    });
    const rotAllBtn = document.createElement('button');
    rotAllBtn.type = 'button';
    rotAllBtn.className = 'btn btn-ghost btn-sm';
    rotAllBtn.textContent = 'Rotate All Pages +90°';
    rotAllBtn.addEventListener('click', () => pageManager.rotatePages(90, { all: true }));
    sec2.append(rotRow, rotAllBtn);

    const sec3 = this._section('Page Actions');
    const resizeBtn = document.createElement('button');
    resizeBtn.type = 'button';
    resizeBtn.className = 'btn btn-secondary btn-sm';
    resizeBtn.textContent = 'Resize / Change Paper Size...';
    resizeBtn.addEventListener('click', () => {
      dialogs.openResizePagesDialog({
        currentPage: page,
        onApply: (opts) => pageManager.resizePages(opts),
      });
    });

    const dupBtn = document.createElement('button');
    dupBtn.type = 'button';
    dupBtn.className = 'btn btn-secondary btn-sm';
    dupBtn.textContent = 'Duplicate Selected Page(s)';
    dupBtn.addEventListener('click', () => pageManager.duplicatePages());

    const sendToPrintBtn = document.createElement('button');
    sendToPrintBtn.type = 'button';
    sendToPrintBtn.className = 'btn btn-primary btn-sm';
    sendToPrintBtn.textContent = 'Add Page to Smart Print Sheet';
    sendToPrintBtn.addEventListener('click', () => {
      printLayout.addSourcePageToActiveSheet(page.id);
      dialogs.toast('Added page to Smart Print Layout sheet.', 'success');
    });

    const cropToPrintBtn = document.createElement('button');
    cropToPrintBtn.type = 'button';
    cropToPrintBtn.className = 'btn btn-secondary btn-sm';
    cropToPrintBtn.textContent = 'Crop Region to Smart Print...';
    cropToPrintBtn.addEventListener('click', () => {
      printLayout.openCropStudio({ mode: 'extract', sourcePageId: page.id });
    });

    sec3.append(resizeBtn, dupBtn, sendToPrintBtn, cropToPrintBtn);
    this.contentEl.append(sec1, sec2, sec3);
  }

  _renderAnnotationDefaults() {
    const d = annotationManager.defaults;
    const sec = this._section('Default Tool Style');
    sec.append(
      this._colorPicker('Stroke Color', d.strokeColor, (v) => (d.strokeColor = v)),
      this._colorPicker('Fill Color', d.fillColor, (v) => (d.fillColor = v), true),
      this._rangeField('Stroke Width', 1, 20, 0.5, d.strokeWidth, 'pt', (v) => (d.strokeWidth = v)),
      this._rangeField('Opacity', 0.1, 1, 0.05, d.opacity, '', (v) => (d.opacity = v))
    );
    if (annotationManager.activeTool === 'polygon') {
      sec.appendChild(
        this._numberField('Polygon Sides', d.sides, 3, 12, 1, (v) => (d.sides = Math.max(3, Math.round(v))))
      );
    }
    this.contentEl.appendChild(sec);
  }

  _renderAnnotationProperties(ann) {
    const sec = this._section('Appearance');
    sec.append(
      this._colorPicker('Stroke / Border', ann.strokeColor || '#2563eb', (v) =>
        annotationManager.updateSelectedAnnotation({ strokeColor: v })
      ),
      this._colorPicker(
        'Fill Color',
        ann.fillColor || 'transparent',
        (v) => annotationManager.updateSelectedAnnotation({ fillColor: v }),
        true
      ),
      this._rangeField('Stroke Width', 0, 20, 0.5, ann.strokeWidth ?? 2, 'pt', (v) =>
        annotationManager.updateSelectedAnnotation({ strokeWidth: v })
      ),
      this._rangeField('Opacity', 0.1, 1, 0.05, ann.opacity ?? 1, '', (v) =>
        annotationManager.updateSelectedAnnotation({ opacity: v })
      )
    );
    this.contentEl.appendChild(sec);

    if (['text', 'textbox', 'sticky', 'callout'].includes(ann.type)) {
      const txtSec = this._section('Text Formatting');
      const ta = document.createElement('textarea');
      ta.className = 'textarea';
      ta.rows = 3;
      ta.value = ann.text || '';
      ta.addEventListener('change', () => annotationManager.updateSelectedAnnotation({ text: ta.value }));

      const famSel = document.createElement('select');
      famSel.className = 'select';
      ['Helvetica', 'Times', 'Courier'].forEach((f) => {
        const o = document.createElement('option');
        o.value = f;
        o.textContent = f;
        if ((ann.fontFamily || 'Helvetica') === f) o.selected = true;
        famSel.appendChild(o);
      });
      famSel.addEventListener('change', () => annotationManager.updateSelectedAnnotation({ fontFamily: famSel.value }));

      const sizeInp = this._numberField('Font Size (pt)', ann.fontSize || 14, 8, 72, 1, (v) =>
        annotationManager.updateSelectedAnnotation({ fontSize: v })
      );

      const styleRow = document.createElement('div');
      styleRow.className = 'field-row';
      const boldBtn = document.createElement('button');
      boldBtn.type = 'button';
      boldBtn.className = `btn btn-sm ${ann.bold ? 'btn-primary' : 'btn-secondary'}`;
      boldBtn.textContent = 'Bold';
      boldBtn.addEventListener('click', () => annotationManager.updateSelectedAnnotation({ bold: !ann.bold }));
      const italBtn = document.createElement('button');
      italBtn.type = 'button';
      italBtn.className = `btn btn-sm ${ann.italic ? 'btn-primary' : 'btn-secondary'}`;
      italBtn.textContent = 'Italic';
      italBtn.addEventListener('click', () => annotationManager.updateSelectedAnnotation({ italic: !ann.italic }));
      styleRow.append(boldBtn, italBtn);

      const alignSeg = document.createElement('div');
      alignSeg.className = 'segmented';
      ['left', 'center', 'right'].forEach((al) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `segmented-btn ${(ann.align || 'left') === al ? 'is-active' : ''}`;
        b.textContent = al[0].toUpperCase() + al.slice(1);
        b.addEventListener('click', () => annotationManager.updateSelectedAnnotation({ align: al }));
        alignSeg.appendChild(b);
      });

      txtSec.append(
        this._wrapField('Text Content', ta),
        this._wrapField('Font Family', famSel),
        sizeInp,
        styleRow,
        this._wrapField('Alignment', alignSeg),
        this._colorPicker('Text Color', ann.textColor || '#0f172a', (v) =>
          annotationManager.updateSelectedAnnotation({ textColor: v })
        ),
        this._colorPicker(
          'Background Color',
          ann.bgColor || 'transparent',
          (v) => annotationManager.updateSelectedAnnotation({ bgColor: v }),
          true
        )
      );
      this.contentEl.appendChild(txtSec);
    }

    const actSec = this._section('Arrange & Actions');
    const orderRow = document.createElement('div');
    orderRow.className = 'field-row';
    const fwd = document.createElement('button');
    fwd.type = 'button';
    fwd.className = 'btn btn-secondary btn-sm';
    fwd.textContent = 'Bring Forward';
    fwd.addEventListener('click', () => annotationManager.reorderSelected('forward'));
    const bwd = document.createElement('button');
    bwd.type = 'button';
    bwd.className = 'btn btn-secondary btn-sm';
    bwd.textContent = 'Send Backward';
    bwd.addEventListener('click', () => annotationManager.reorderSelected('backward'));
    orderRow.append(fwd, bwd);

    const dupDelRow = document.createElement('div');
    dupDelRow.className = 'field-row';
    const dup = document.createElement('button');
    dup.type = 'button';
    dup.className = 'btn btn-secondary btn-sm';
    dup.textContent = 'Duplicate';
    dup.addEventListener('click', () => annotationManager.duplicateSelected());
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'btn btn-danger btn-sm';
    del.textContent = 'Delete';
    del.addEventListener('click', () => annotationManager.deleteSelected());
    dupDelRow.append(dup, del);

    actSec.append(orderRow, dupDelRow);
    this.contentEl.appendChild(actSec);
  }

  _renderDrawingPanel() {
    this.titleEl.textContent = 'Whiteboard Properties';
    const sel = drawingWorkspace.getSelectedObjects();
    const d = drawingWorkspace.defaults;
    const first = sel[0];

    const styleSec = this._section(sel.length ? `Selected (${sel.length})` : 'Drawing Style');
    styleSec.append(
      this._colorPicker('Stroke Color', first?.strokeColor || d.strokeColor, (v) => {
        d.strokeColor = v;
        if (sel.length) drawingWorkspace.updateSelected({ strokeColor: v });
      }),
      this._colorPicker(
        'Fill Color',
        first?.fillColor || d.fillColor,
        (v) => {
          d.fillColor = v;
          if (sel.length) drawingWorkspace.updateSelected({ fillColor: v });
        },
        true
      ),
      this._rangeField('Stroke Width', 1, 14, 0.5, first?.strokeWidth ?? d.strokeWidth, 'px', (v) => {
        d.strokeWidth = v;
        if (sel.length) drawingWorkspace.updateSelected({ strokeWidth: v });
      }),
      this._rangeField('Opacity', 0.1, 1, 0.05, first?.opacity ?? d.opacity, '', (v) => {
        d.opacity = v;
        if (sel.length) drawingWorkspace.updateSelected({ opacity: v });
      })
    );

    const dashCb = document.createElement('label');
    dashCb.className = 'checkbox-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !!(first ? first.dashed : d.dashed);
    cb.addEventListener('change', () => {
      d.dashed = cb.checked;
      if (sel.length) drawingWorkspace.updateSelected({ dashed: cb.checked });
    });
    const sp = document.createElement('span');
    sp.textContent = 'Dashed stroke';
    dashCb.append(cb, sp);
    styleSec.appendChild(dashCb);

    if (first?.type === 'text') {
      const ta = document.createElement('input');
      ta.type = 'text';
      ta.className = 'input';
      ta.value = first.text || '';
      ta.addEventListener('change', () => drawingWorkspace.updateSelected({ text: ta.value }));
      styleSec.append(
        this._wrapField('Text', ta),
        this._numberField('Font Size', first.fontSize || 18, 10, 72, 1, (v) =>
          drawingWorkspace.updateSelected({ fontSize: v })
        )
      );
    }
    this.contentEl.appendChild(styleSec);

    if (sel.length > 0) {
      const arrSec = this._section('Arrange & Group');
      const grpRow = document.createElement('div');
      grpRow.className = 'field-row';
      const grpBtn = document.createElement('button');
      grpBtn.type = 'button';
      grpBtn.className = 'btn btn-secondary btn-sm';
      grpBtn.disabled = sel.length < 2;
      grpBtn.textContent = 'Group';
      grpBtn.addEventListener('click', () => drawingWorkspace.groupSelected());

      const ungrpBtn = document.createElement('button');
      ungrpBtn.type = 'button';
      ungrpBtn.className = 'btn btn-secondary btn-sm';
      ungrpBtn.textContent = 'Ungroup';
      ungrpBtn.addEventListener('click', () => drawingWorkspace.ungroupSelected());
      grpRow.append(grpBtn, ungrpBtn);

      const layRow = document.createElement('div');
      layRow.className = 'field-row';
      const fBtn = document.createElement('button');
      fBtn.type = 'button';
      fBtn.className = 'btn btn-secondary btn-sm';
      fBtn.textContent = 'Bring Front';
      fBtn.addEventListener('click', () => drawingWorkspace.reorderSelected('forward'));
      const bBtn = document.createElement('button');
      bBtn.type = 'button';
      bBtn.className = 'btn btn-secondary btn-sm';
      bBtn.textContent = 'Send Back';
      bBtn.addEventListener('click', () => drawingWorkspace.reorderSelected('backward'));
      layRow.append(fBtn, bBtn);

      if (sel.length >= 2) {
        const alRow = document.createElement('div');
        alRow.className = 'field-row-3';
        [
          ['Left', 'left'],
          ['Center', 'center'],
          ['Right', 'right'],
          ['Top', 'top'],
          ['Middle', 'middle'],
          ['Bottom', 'bottom'],
        ].forEach(([lbl, m]) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'btn btn-ghost btn-sm';
          b.textContent = lbl;
          b.addEventListener('click', () => drawingWorkspace.alignSelected(m));
          alRow.appendChild(b);
        });
        arrSec.appendChild(alRow);
      }
      if (sel.length >= 3) {
        const distRow = document.createElement('div');
        distRow.className = 'field-row';
        const dh = document.createElement('button');
        dh.type = 'button';
        dh.className = 'btn btn-ghost btn-sm';
        dh.textContent = 'Distribute H';
        dh.addEventListener('click', () => drawingWorkspace.distributeSelected('horizontal'));
        const dv = document.createElement('button');
        dv.type = 'button';
        dv.className = 'btn btn-ghost btn-sm';
        dv.textContent = 'Distribute V';
        dv.addEventListener('click', () => drawingWorkspace.distributeSelected('vertical'));
        distRow.append(dh, dv);
        arrSec.appendChild(distRow);
      }

      const dupDel = document.createElement('div');
      dupDel.className = 'field-row';
      const dup = document.createElement('button');
      dup.type = 'button';
      dup.className = 'btn btn-secondary btn-sm';
      dup.textContent = 'Duplicate';
      dup.addEventListener('click', () => drawingWorkspace.duplicateSelected());
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn btn-danger btn-sm';
      del.textContent = 'Delete';
      del.addEventListener('click', () => drawingWorkspace.deleteSelected());
      dupDel.append(dup, del);

      arrSec.append(grpRow, layRow, dupDel);
      this.contentEl.appendChild(arrSec);
    }

    const expSec = this._section('Export Drawing');
    const expRow = document.createElement('div');
    expRow.className = 'field-row-3';
    [
      ['PNG', () => drawingWorkspace.downloadPng()],
      ['SVG', () => drawingWorkspace.downloadSvg()],
      ['PDF', () => drawingWorkspace.downloadPdf()],
    ].forEach(([lbl, fn]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-secondary btn-sm';
      b.textContent = lbl;
      b.addEventListener('click', fn);
      expRow.appendChild(b);
    });
    expSec.appendChild(expRow);
    this.contentEl.appendChild(expSec);
  }

  _renderSheetPanel() {
    this.titleEl.textContent = 'Custom Sheet Settings';
    const cfg = sheetCreator.sheetConfig;

    const tmplSec = this._section('Paper & Template');
    const tmplSel = document.createElement('select');
    tmplSel.className = 'select';
    SHEET_TEMPLATES.forEach((t) => {
      const o = document.createElement('option');
      o.value = t.id;
      o.textContent = t.label;
      if (cfg.template === t.id) o.selected = true;
      tmplSel.appendChild(o);
    });
    tmplSel.addEventListener('change', () => sheetCreator.updateConfig({ template: tmplSel.value }));

    const paperSel = document.createElement('select');
    paperSel.className = 'select';
    ['A4', 'A3', 'A5', 'Letter', 'Legal'].forEach((p) => {
      const o = document.createElement('option');
      o.value = p;
      o.textContent = p;
      if (sheetCreator.paperPreset === p) o.selected = true;
      paperSel.appendChild(o);
    });
    paperSel.addEventListener('change', () => sheetCreator.setPaper(paperSel.value, sheetCreator.orientation));

    const orientSel = document.createElement('select');
    orientSel.className = 'select';
    ['portrait', 'landscape'].forEach((or) => {
      const o = document.createElement('option');
      o.value = or;
      o.textContent = or[0].toUpperCase() + or.slice(1);
      if (sheetCreator.orientation === or) o.selected = true;
      orientSel.appendChild(o);
    });
    orientSel.addEventListener('change', () => sheetCreator.setPaper(sheetCreator.paperPreset, orientSel.value));

    const rowSize = document.createElement('div');
    rowSize.className = 'field-row';
    rowSize.append(this._wrapField('Paper Size', paperSel), this._wrapField('Orientation', orientSel));

    tmplSec.append(
      this._wrapField('Study Template', tmplSel),
      rowSize,
      this._numberField('Grid / Line Spacing (mm)', cfg.gridSpacingMm, 3, 25, 0.5, (v) =>
        sheetCreator.updateConfig({ gridSpacingMm: v })
      ),
      this._numberField('Margins (mm)', cfg.marginMm, 0, 40, 1, (v) =>
        sheetCreator.updateConfig({ marginMm: v })
      ),
      this._colorPicker('Paper Color', cfg.bgColor, (v) => sheetCreator.updateConfig({ bgColor: v })),
      this._colorPicker('Grid / Line Color', cfg.gridColor, (v) => sheetCreator.updateConfig({ gridColor: v }))
    );

    const hfSec = this._section('Header & Footer');
    const hInp = document.createElement('input');
    hInp.type = 'text';
    hInp.className = 'input';
    hInp.value = cfg.headerText || '';
    hInp.placeholder = 'Course / Topic Header';
    hInp.addEventListener('change', () => sheetCreator.updateConfig({ headerText: hInp.value }));

    const fInp = document.createElement('input');
    fInp.type = 'text';
    fInp.className = 'input';
    fInp.value = cfg.footerText || '';
    fInp.placeholder = 'Footer note';
    fInp.addEventListener('change', () => sheetCreator.updateConfig({ footerText: fInp.value }));

    const pgCb = document.createElement('label');
    pgCb.className = 'checkbox-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !!cfg.showPageNumber;
    cb.addEventListener('change', () => sheetCreator.updateConfig({ showPageNumber: cb.checked }));
    const sp = document.createElement('span');
    sp.textContent = 'Show page number';
    pgCb.append(cb, sp);
    hfSec.append(this._wrapField('Header', hInp), this._wrapField('Footer', fInp), pgCb);

    const insSec = this._section('Insert Into PDF Document');
    const insRow = document.createElement('div');
    insRow.className = 'field-row-3';
    [
      ['At Start', 'start'],
      ['After Page', 'after'],
      ['At End', 'end'],
    ].forEach(([lbl, pos]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-primary btn-sm';
      b.textContent = lbl;
      b.addEventListener('click', () => {
        sheetCreator.insertIntoDocument(pos);
        dialogs.toast('Inserted custom sheet into document.', 'success');
      });
      insRow.appendChild(b);
    });
    insSec.appendChild(insRow);

    this.contentEl.append(tmplSec, hfSec, insSec);
  }

  _renderImpositionPanel() {
    const st = printLayout.getState();
    const sheet = printLayout.getActiveSheet();
    const sel = printLayout.getSelectedItem();

    this.titleEl.textContent = sel
      ? sel.isCroppedRegion
        ? 'Extracted Region Properties'
        : 'Placed Page Properties'
      : 'Smart Print Sheet Setup';

    if (sel && st) {
      const proj = projectManager.getProject();
      const pages = projectManager.getPages();
      const pg = projectManager.getPageById(sel.sourcePageId);
      const pageNum = pg ? pages.findIndex((p) => p.id === pg.id) + 1 : 0;
      const srcFile = pg?.sourceFileId ? proj?.sourceFiles?.[pg.sourceFileId] : null;
      const srcDims = pg ? getEffectivePageSize(pg) : { widthPt: sel.widthPt, heightPt: sel.heightPt };
      const cropRect = cropEdgesToRectPt(sel.crop, srcDims.widthPt, srcDims.heightPt);

      const u = st.unit;
      const step = u === 'in' ? 0.05 : u === 'pt' ? 1 : 0.5;
      const scalePct = Math.round((sel.widthPt / Math.max(1, cropRect.widthPt)) * 100);

      // Source & Region Management
      const srcSec = this._section('Source & Region');
      const srcInfo = document.createElement('div');
      srcInfo.className = 'meta-line';
      srcInfo.textContent = `${srcFile?.name || 'Study Page'} · Page ${pageNum || '?'} · ${sel.isCroppedRegion ? 'Cropped Region' : 'Full Page'}`;
      srcSec.appendChild(srcInfo);

      if (sel.isCroppedRegion) {
        const lblInp = document.createElement('input');
        lblInp.type = 'text';
        lblInp.className = 'input';
        lblInp.value = sel.regionLabel || '';
        lblInp.placeholder = 'Region name (e.g. Upper Graph)';
        lblInp.addEventListener('change', () =>
          printLayout.updateSelectedItem({ regionLabel: lblInp.value.trim() || 'Region' }, 'Rename region')
        );
        srcSec.appendChild(this._wrapField('Region Label', lblInp));
      }

      const cropBtnRow = document.createElement('div');
      cropBtnRow.className = 'field-row';
      const editCropBtn = document.createElement('button');
      editCropBtn.type = 'button';
      editCropBtn.className = 'btn btn-primary btn-sm';
      editCropBtn.textContent = sel.isCroppedRegion ? 'Adjust Crop Region...' : 'Crop Region...';
      editCropBtn.addEventListener('click', () =>
        printLayout.openCropStudio({ mode: 'edit-item', item: sel })
      );
      const extractMoreBtn = document.createElement('button');
      extractMoreBtn.type = 'button';
      extractMoreBtn.className = 'btn btn-secondary btn-sm';
      extractMoreBtn.textContent = 'Extract Another...';
      extractMoreBtn.addEventListener('click', () =>
        printLayout.openCropStudio({ mode: 'extract', sourcePageId: sel.sourcePageId })
      );
      cropBtnRow.append(editCropBtn, extractMoreBtn);
      srcSec.appendChild(cropBtnRow);

      // Live Sync & Apply Size & Position Across All Pages
      const syncSec = this._section('Sync & Apply to All Pages');
      const curSync = printLayout.getSyncAllMode();
      const maxItems = Math.max(...st.sheets.map((sh) => sh.items?.length || 0), 0);
      const defaultScope = st.sheets.length <= 1 && maxItems > 1 ? 'all-items-size' : 'matching-slot';

      const syncScopeSel = document.createElement('select');
      syncScopeSel.className = 'select';
      [
        ['matching-slot', 'Matching Slot (Size & Pos across sheets)'],
        ['all-items-size', 'Size Only (Every page, keep positions)'],
        ['all-items-exact', 'Exact X, Y & Size (Every page)'],
      ].forEach(([val, lbl]) => {
        const o = document.createElement('option');
        o.value = val;
        o.textContent = lbl;
        if ((curSync === 'off' ? defaultScope : curSync) === val) o.selected = true;
        syncScopeSel.appendChild(o);
      });

      const syncCb = this._stateCheckbox(curSync !== 'off', 'Auto-sync edits on this page to all pages', (on) => {
        if (on) {
          printLayout.setSyncAllMode(syncScopeSel.value, { applyImmediately: true });
        } else {
          printLayout.setSyncAllMode('off');
        }
      });

      syncScopeSel.addEventListener('change', () => {
        if (printLayout.getSyncAllMode() !== 'off') {
          printLayout.setSyncAllMode(syncScopeSel.value, { applyImmediately: true });
        }
      });

      const applyNowBtn = document.createElement('button');
      applyNowBtn.type = 'button';
      applyNowBtn.className = 'btn btn-primary btn-sm';
      applyNowBtn.textContent = 'Apply Current Size & Position to All';
      applyNowBtn.addEventListener('click', () => printLayout.applyLayoutToAllPages(syncScopeSel.value));

      syncSec.append(syncCb, this._wrapField('Sync / Apply Scope', syncScopeSel), applyNowBtn);

      // Per-Page Optimization Policy for this source page
      if (pg) {
        const advCfg = printLayout.getAdvOptConfig();
        const pRule = advCfg.perPage?.[pg.id] || {
          include: true,
          sliceRule: advCfg.defaultSliceRule || 'auto',
          splitPct: 50,
          customRegions: [],
        };
        const ruleSec = this._section(`Page ${pageNum} Optimization Rule`);
        const ruleSel = document.createElement('select');
        ruleSel.className = 'select';
        [
          ['auto', 'Auto Slice if Leftover Space'],
          ['never', 'Keep Whole (Never Slice)'],
          ['custom-split', 'Custom Split %'],
          ['custom-regions', 'Custom Crop Region(s)'],
        ].forEach(([val, lbl]) => {
          const o = document.createElement('option');
          o.value = val;
          o.textContent = lbl;
          if (pRule.sliceRule === val) o.selected = true;
          ruleSel.appendChild(o);
        });
        ruleSel.addEventListener('change', () => {
          printLayout.updatePageOptimizationRule(pg.id, { sliceRule: ruleSel.value });
        });
        ruleSec.appendChild(this._wrapField('Slice Behavior', ruleSel));

        if (pRule.sliceRule === 'custom-split') {
          ruleSec.appendChild(
            this._numberField('Top Portion (%)', pRule.splitPct ?? 50, 10, 90, 5, (v) =>
              printLayout.updatePageOptimizationRule(pg.id, { splitPct: v })
            )
          );
        }

        if (pRule.sliceRule === 'auto' || pRule.sliceRule === 'custom-split') {
          ruleSec.appendChild(
            this._numberField('Slice Overlap (%)', advCfg.sliceOverlapPct ?? 10, 0, 40, 1, (v) =>
              printLayout.updateAdvOptConfig({ sliceOverlapPct: v })
            )
          );
        }

        const openAdvBtn = document.createElement('button');
        openAdvBtn.type = 'button';
        openAdvBtn.className = 'btn btn-secondary btn-sm';
        openAdvBtn.textContent = 'Open Advanced Space Optimizer...';
        openAdvBtn.addEventListener('click', () => printLayout.openAdvancedSpaceOptimization());
        ruleSec.appendChild(openAdvBtn);
        srcSec.appendChild(ruleSec);
      }

      // Destination Coordinates & Scaling
      const geomSec = this._section(`Destination Geometry (${u})`);
      const xyRow = document.createElement('div');
      xyRow.className = 'field-row';
      xyRow.append(
        this._numberField(`Dest X (${u})`, Number(ptToUnit(sel.xPt, u).toFixed(2)), -200, 2000, step, (v) =>
          printLayout.updateSelectedItem({ xPt: unitToPt(v, u) }, 'Set X position')
        ),
        this._numberField(`Dest Y (${u})`, Number(ptToUnit(sel.yPt, u).toFixed(2)), -200, 2000, step, (v) =>
          printLayout.updateSelectedItem({ yPt: unitToPt(v, u) }, 'Set Y position')
        )
      );

      const whRow = document.createElement('div');
      whRow.className = 'field-row';
      whRow.append(
        this._numberField(`Dest Width (${u})`, Number(ptToUnit(sel.widthPt, u).toFixed(2)), 5, 2000, step, (v) => {
          const newW = Math.max(18, unitToPt(v, u));
          if (sel.aspectLocked && sel.scalingMode !== 'stretch') {
            const ratio = sel.heightPt / Math.max(1, sel.widthPt);
            printLayout.updateSelectedItem({ widthPt: newW, heightPt: newW * ratio }, 'Resize width');
          } else {
            printLayout.updateSelectedItem({ widthPt: newW }, 'Resize width');
          }
        }),
        this._numberField(`Dest Height (${u})`, Number(ptToUnit(sel.heightPt, u).toFixed(2)), 5, 2000, step, (v) => {
          const newH = Math.max(18, unitToPt(v, u));
          if (sel.aspectLocked && sel.scalingMode !== 'stretch') {
            const ratio = sel.widthPt / Math.max(1, sel.heightPt);
            printLayout.updateSelectedItem({ heightPt: newH, widthPt: newH * ratio }, 'Resize height');
          } else {
            printLayout.updateSelectedItem({ heightPt: newH }, 'Resize height');
          }
        })
      );

      const rsRow = document.createElement('div');
      rsRow.className = 'field-row';
      rsRow.append(
        this._numberField('Rotation (°)', sel.rotation || 0, -360, 360, 1, (v) =>
          printLayout.updateSelectedItem({ rotation: v }, 'Rotate placed page')
        ),
        this._numberField('Scale (%)', scalePct, 5, 400, 1, (v) => {
          const s = Math.max(0.05, v / 100);
          printLayout.updateSelectedItem(
            { widthPt: cropRect.widthPt * s, heightPt: cropRect.heightPt * s },
            'Scale placed page'
          );
        })
      );

      const lockCb = document.createElement('label');
      lockCb.className = 'checkbox-row';
      const lcb = document.createElement('input');
      lcb.type = 'checkbox';
      lcb.checked = sel.aspectLocked !== false;
      lcb.addEventListener('change', () =>
        printLayout.updateSelectedItem({ aspectLocked: lcb.checked }, 'Toggle aspect lock')
      );
      const lsp = document.createElement('span');
      lsp.textContent = 'Lock aspect ratio';
      lockCb.append(lcb, lsp);

      const modeSel = document.createElement('select');
      modeSel.className = 'select';
      IMPOSITION_SCALING_MODES.forEach((m) => {
        const o = document.createElement('option');
        o.value = m.id;
        o.textContent = m.label;
        if (sel.scalingMode === m.id) o.selected = true;
        modeSel.appendChild(o);
      });
      modeSel.addEventListener('change', async () => {
        if (modeSel.value === 'content-aware') {
          await printLayout.applyContentAwareToSelected();
        } else {
          printLayout.updateSelectedItem(
            {
              scalingMode: modeSel.value,
              aspectLocked: modeSel.value === 'stretch' ? false : sel.aspectLocked,
            },
            'Change scaling mode'
          );
        }
      });

      const detectBtn = document.createElement('button');
      detectBtn.type = 'button';
      detectBtn.className = 'btn btn-secondary btn-sm';
      detectBtn.textContent = 'Detect & Crop Whitespace Margins';
      detectBtn.addEventListener('click', () => printLayout.applyContentAwareToSelected());

      geomSec.append(xyRow, whRow, rsRow, lockCb, this._wrapField('Scaling Mode', modeSel), detectBtn);

      // Numeric Source Crop Region Coordinates (X, Y, W, H on source page)
      const cropSec = this._section(`Source Crop Region (${u})`);
      const cropXY = document.createElement('div');
      cropXY.className = 'field-row';
      cropXY.append(
        this._numberField(
          `Crop X (${u})`,
          Number(ptToUnit(cropRect.xPt, u).toFixed(1)),
          0,
          Number(ptToUnit(srcDims.widthPt - 8, u).toFixed(1)),
          step,
          (v) => {
            const xPt = Math.max(0, Math.min(unitToPt(v, u), srcDims.widthPt - 8));
            const wPt = Math.min(cropRect.widthPt, srcDims.widthPt - xPt);
            printLayout.updateItemCrop(sel.id, rectPtToCropEdges({ ...cropRect, xPt, widthPt: wPt }, srcDims.widthPt, srcDims.heightPt));
          }
        ),
        this._numberField(
          `Crop Y (${u})`,
          Number(ptToUnit(cropRect.yPt, u).toFixed(1)),
          0,
          Number(ptToUnit(srcDims.heightPt - 8, u).toFixed(1)),
          step,
          (v) => {
            const yPt = Math.max(0, Math.min(unitToPt(v, u), srcDims.heightPt - 8));
            const hPt = Math.min(cropRect.heightPt, srcDims.heightPt - yPt);
            printLayout.updateItemCrop(sel.id, rectPtToCropEdges({ ...cropRect, yPt, heightPt: hPt }, srcDims.widthPt, srcDims.heightPt));
          }
        )
      );

      const cropWH = document.createElement('div');
      cropWH.className = 'field-row';
      cropWH.append(
        this._numberField(
          `Crop W (${u})`,
          Number(ptToUnit(cropRect.widthPt, u).toFixed(1)),
          2,
          Number(ptToUnit(srcDims.widthPt - cropRect.xPt, u).toFixed(1)),
          step,
          (v) => {
            const wPt = Math.max(8, Math.min(unitToPt(v, u), srcDims.widthPt - cropRect.xPt));
            printLayout.updateItemCrop(sel.id, rectPtToCropEdges({ ...cropRect, widthPt: wPt }, srcDims.widthPt, srcDims.heightPt));
          }
        ),
        this._numberField(
          `Crop H (${u})`,
          Number(ptToUnit(cropRect.heightPt, u).toFixed(1)),
          2,
          Number(ptToUnit(srcDims.heightPt - cropRect.yPt, u).toFixed(1)),
          step,
          (v) => {
            const hPt = Math.max(8, Math.min(unitToPt(v, u), srcDims.heightPt - cropRect.yPt));
            printLayout.updateItemCrop(sel.id, rectPtToCropEdges({ ...cropRect, heightPt: hPt }, srcDims.widthPt, srcDims.heightPt));
          }
        )
      );

      const resetCropBtn = document.createElement('button');
      resetCropBtn.type = 'button';
      resetCropBtn.className = 'btn btn-ghost btn-sm';
      resetCropBtn.textContent = 'Reset Crop to Full Page';
      resetCropBtn.addEventListener('click', () =>
        printLayout.updateItemCrop(sel.id, { top: 0, right: 0, bottom: 0, left: 0 })
      );
      cropSec.append(cropXY, cropWH, resetCropBtn);

      // Sheet placement, alignment & actions
      const actSec = this._section('Sheet Placement & Actions');
      const sheetSel = document.createElement('select');
      sheetSel.className = 'select';
      st.sheets.forEach((_, idx) => {
        const o = document.createElement('option');
        o.value = String(idx);
        o.textContent = `Sheet ${idx + 1}${idx === st.activeSheetIndex ? ' (Current)' : ''}`;
        if (idx === st.activeSheetIndex) o.selected = true;
        sheetSel.appendChild(o);
      });
      const newSheetOpt = document.createElement('option');
      newSheetOpt.value = 'new';
      newSheetOpt.textContent = '+ Move to New Sheet';
      sheetSel.appendChild(newSheetOpt);
      sheetSel.addEventListener('change', () => {
        printLayout.moveItemToSheet(sel.id, sheetSel.value === 'new' ? 'new' : Number(sheetSel.value));
      });

      const alRow = document.createElement('div');
      alRow.className = 'field-row-3';
      [
        ['Left', 'left'],
        ['Center', 'center'],
        ['Right', 'right'],
        ['Top', 'top'],
        ['Middle', 'middle'],
        ['Bottom', 'bottom'],
      ].forEach(([lbl, m]) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-ghost btn-sm';
        b.textContent = lbl;
        b.addEventListener('click', () => printLayout.alignSelectedToSheet(m));
        alRow.appendChild(b);
      });

      const orderRow = document.createElement('div');
      orderRow.className = 'field-row';
      const fwd = document.createElement('button');
      fwd.type = 'button';
      fwd.className = 'btn btn-secondary btn-sm';
      fwd.textContent = 'Bring Forward';
      fwd.addEventListener('click', () => printLayout.reorderSelectedItem('forward'));
      const bwd = document.createElement('button');
      bwd.type = 'button';
      bwd.className = 'btn btn-secondary btn-sm';
      bwd.textContent = 'Send Backward';
      bwd.addEventListener('click', () => printLayout.reorderSelectedItem('backward'));
      orderRow.append(fwd, bwd);

      const dupDelRow = document.createElement('div');
      dupDelRow.className = 'field-row';
      const dup = document.createElement('button');
      dup.type = 'button';
      dup.className = 'btn btn-secondary btn-sm';
      dup.textContent = 'Duplicate';
      dup.addEventListener('click', () => printLayout.duplicateSelectedItem());
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn btn-danger btn-sm';
      del.textContent = 'Remove';
      del.addEventListener('click', () => printLayout.deleteSelectedItem());
      dupDelRow.append(dup, del);

      actSec.append(this._wrapField('Destination Sheet', sheetSel), alRow, orderRow, dupDelRow);
      this.contentEl.append(srcSec, syncSec, geomSec, cropSec, actSec);
      return;
    }

    if (!st || !sheet) return;

    // Sheet-Level Configuration
    const unitSec = this._section('Measurement Units');
    const unitSeg = document.createElement('div');
    unitSeg.className = 'segmented';
    ['mm', 'in', 'pt'].forEach((u) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `segmented-btn ${st.unit === u ? 'is-active' : ''}`;
      b.textContent = u;
      b.addEventListener('click', () => {
        printLayout.setUnit(u);
        this.render();
      });
      unitSeg.appendChild(b);
    });
    unitSec.appendChild(unitSeg);

    const destSec = this._section('Destination Paper');
    const paperSel = document.createElement('select');
    paperSel.className = 'select';
    [...Object.keys(PAPER_PRESETS), 'Custom'].forEach((p) => {
      const o = document.createElement('option');
      o.value = p;
      o.textContent = PAPER_PRESETS[p]?.label || 'Custom';
      if (st.destPreset === p) o.selected = true;
      paperSel.appendChild(o);
    });
    const orientSel = document.createElement('select');
    orientSel.className = 'select';
    ['portrait', 'landscape'].forEach((or) => {
      const o = document.createElement('option');
      o.value = or;
      o.textContent = or[0].toUpperCase() + or.slice(1);
      if (st.orientation === or) o.selected = true;
      orientSel.appendChild(o);
    });
    paperSel.addEventListener('change', () => printLayout.setDestinationSize(paperSel.value, orientSel.value));
    orientSel.addEventListener('change', () => printLayout.setDestinationSize(paperSel.value, orientSel.value));

    const sizeRow = document.createElement('div');
    sizeRow.className = 'field-row';
    sizeRow.append(this._wrapField('Paper', paperSel), this._wrapField('Orientation', orientSel));
    destSec.appendChild(sizeRow);

    if (st.destPreset === 'Custom') {
      const u = st.unit;
      const customDims = document.createElement('div');
      customDims.className = 'field-row';
      customDims.append(
        this._numberField(`Width (${u})`, Number(ptToUnit(st.widthPt, u).toFixed(1)), 50, 2000, 1, (v) =>
          printLayout.setDestinationSize('Custom', st.orientation, unitToPt(v, u), st.heightPt)
        ),
        this._numberField(`Height (${u})`, Number(ptToUnit(st.heightPt, u).toFixed(1)), 50, 2000, 1, (v) =>
          printLayout.setDestinationSize('Custom', st.orientation, st.widthPt, unitToPt(v, u))
        )
      );
      destSec.appendChild(customDims);
    }

    const u = st.unit;
    const step = u === 'in' ? 0.05 : u === 'pt' ? 1 : 1;
    const margSec = this._section(`Margins & Spacing (${u})`);
    const mGrid = document.createElement('div');
    mGrid.className = 'field-row';
    ['top', 'bottom', 'left', 'right'].forEach((edge) => {
      mGrid.appendChild(
        this._numberField(edge[0].toUpperCase() + edge.slice(1), Number(ptToUnit(st.marginsPt[edge], u).toFixed(1)), 0, 200, step, (v) =>
          printLayout.updateMarginsAndSpacing({ [edge]: unitToPt(v, u) })
        )
      );
    });
    margSec.append(
      mGrid,
      this._numberField(`Inter-Page Spacing (${u})`, Number(ptToUnit(st.spacingPt, u).toFixed(1)), 0, 100, step, (v) =>
        printLayout.updateMarginsAndSpacing({ spacingPt: unitToPt(v, u) })
      )
    );

    const optSec = this._section('Sheet Overlays & Appearance');
    optSec.append(
      this._stateCheckbox(st.snapToGrid, 'Snap to grid', (v) => {
        st.snapToGrid = v;
        projectManager.scheduleAutoSave();
      }),
      this._stateCheckbox(st.snapToGuides, 'Smart alignment guides', (v) => {
        st.snapToGuides = v;
        projectManager.scheduleAutoSave();
      }),
      this._stateCheckbox(st.showMargins, 'Show printable margins', (v) => {
        st.showMargins = v;
        printLayout.refresh();
      }),
      this._stateCheckbox(st.showUnusedSpace, 'Highlight unused printable area', (v) => {
        st.showUnusedSpace = v;
        printLayout.refresh();
      }),
      this._stateCheckbox(st.showOverlapWarnings, 'Show overlap & margin warnings', (v) => {
        st.showOverlapWarnings = v;
        printLayout.refresh();
      }),
      this._stateCheckbox(sheet.showBorders, 'Draw borders in exported PDF', (v) => {
        sheet.showBorders = v;
        printLayout.refresh();
      }),
      this._stateCheckbox(sheet.showPageNumbers, 'Print sheet numbers (Sheet X / Y)', (v) => {
        sheet.showPageNumbers = v;
        projectManager.scheduleAutoSave();
      }),
      this._colorPicker('Sheet Background', sheet.backgroundColor || '#ffffff', (v) => {
        sheet.backgroundColor = v;
        printLayout.refresh();
      })
    );

    // Quick Add Source Page Dropdown + Export CTA
    const addSec = this._section('Place Source Pages & Export');
    const pages = projectManager.getPages();
    if (pages.length) {
      const advOptBtn = document.createElement('button');
      advOptBtn.type = 'button';
      advOptBtn.className = 'btn btn-primary btn-sm';
      advOptBtn.textContent = 'Advanced Space Optimization...';
      advOptBtn.addEventListener('click', () => printLayout.openAdvancedSpaceOptimization());

      const addAllBtn = document.createElement('button');
      addAllBtn.type = 'button';
      addAllBtn.className = 'btn btn-secondary btn-sm';
      addAllBtn.textContent = 'Add Active Page to Sheet';
      addAllBtn.addEventListener('click', () => {
        const act = projectManager.getActivePage();
        if (act) printLayout.addSourcePageToActiveSheet(act.id);
      });

      const cropRegionBtn = document.createElement('button');
      cropRegionBtn.type = 'button';
      cropRegionBtn.className = 'btn btn-secondary btn-sm';
      cropRegionBtn.textContent = 'Crop & Extract Page Region...';
      cropRegionBtn.addEventListener('click', () => {
        const act = projectManager.getActivePage();
        printLayout.openCropStudio({ mode: 'extract', sourcePageId: act?.id || null });
      });

      addSec.append(advOptBtn, addAllBtn, cropRegionBtn);
    }

    if (sheet.items.length >= 3) {
      const distRow = document.createElement('div');
      distRow.className = 'field-row';
      const dh = document.createElement('button');
      dh.type = 'button';
      dh.className = 'btn btn-ghost btn-sm';
      dh.textContent = 'Distribute H';
      dh.addEventListener('click', () => printLayout.distributeSheetItems('horizontal'));
      const dv = document.createElement('button');
      dv.type = 'button';
      dv.className = 'btn btn-ghost btn-sm';
      dv.textContent = 'Distribute V';
      dv.addEventListener('click', () => printLayout.distributeSheetItems('vertical'));
      distRow.append(dh, dv);
      addSec.appendChild(distRow);
    }

    const expBtn = document.createElement('button');
    expBtn.type = 'button';
    expBtn.className = 'btn btn-primary btn-sm';
    expBtn.disabled = !pages.length;
    expBtn.textContent = 'Export Composed Vector PDF';
    expBtn.addEventListener('click', () => printLayout.exportComposedPdf());

    const compactExpBtn = document.createElement('button');
    compactExpBtn.type = 'button';
    compactExpBtn.className = 'btn btn-secondary btn-sm';
    compactExpBtn.disabled = !pages.length;
    compactExpBtn.title = 'Downsamples heavy scanned pages to 150 DPI JPEG for smallest print file size';
    compactExpBtn.textContent = 'Export Compact PDF (150 DPI)';
    compactExpBtn.addEventListener('click', () => printLayout.exportComposedPdf({ compact: true, dpi: 150, quality: 0.78 }));

    addSec.append(expBtn, compactExpBtn);

    if (st.sheets.length > 1) {
      const delSheet = document.createElement('button');
      delSheet.type = 'button';
      delSheet.className = 'btn btn-danger btn-sm';
      delSheet.textContent = 'Delete Active Sheet';
      delSheet.addEventListener('click', () => printLayout.deleteActiveSheet());
      addSec.appendChild(delSheet);
    }

    this.contentEl.append(unitSec, destSec, margSec, optSec, addSec);
  }

  _section(title) {
    const sec = document.createElement('div');
    sec.className = 'panel-section';
    const h = document.createElement('div');
    h.className = 'panel-section-title';
    h.textContent = title;
    sec.appendChild(h);
    return sec;
  }

  _wrapField(label, el) {
    const grp = document.createElement('div');
    grp.className = 'field-group';
    const lbl = document.createElement('label');
    lbl.className = 'field-label';
    lbl.textContent = label;
    grp.append(lbl, el);
    return grp;
  }

  _numberField(label, value, min, max, step, onChange) {
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.className = 'input input-mono';
    inp.value = String(value);
    inp.min = String(min);
    inp.max = String(max);
    inp.step = String(step);
    inp.addEventListener('change', () => {
      const n = Number(inp.value);
      if (Number.isFinite(n)) onChange(n);
    });
    return this._wrapField(label, inp);
  }

  _rangeField(label, min, max, step, value, unit, onChange) {
    const grp = document.createElement('div');
    grp.className = 'field-group';
    const lbl = document.createElement('div');
    lbl.className = 'field-label';
    const sp1 = document.createElement('span');
    sp1.textContent = label;
    const sp2 = document.createElement('span');
    sp2.className = 'mono';
    sp2.textContent = `${value}${unit ? ` ${unit}` : ''}`;
    lbl.append(sp1, sp2);

    const inp = document.createElement('input');
    inp.type = 'range';
    inp.className = 'range-input';
    inp.min = String(min);
    inp.max = String(max);
    inp.step = String(step);
    inp.value = String(value);
    inp.addEventListener('input', () => {
      sp2.textContent = `${inp.value}${unit ? ` ${unit}` : ''}`;
    });
    inp.addEventListener('change', () => onChange(Number(inp.value)));
    grp.append(lbl, inp);
    return grp;
  }

  _colorPicker(label, current, onChange, allowTransparent = false) {
    const grp = document.createElement('div');
    grp.className = 'field-group';
    const lbl = document.createElement('div');
    lbl.className = 'field-label';
    lbl.textContent = label;

    const row = document.createElement('div');
    row.className = 'swatch-row';

    if (allowTransparent) {
      const trBtn = document.createElement('button');
      trBtn.type = 'button';
      trBtn.className = `btn btn-ghost btn-sm ${current === 'transparent' ? 'is-active' : ''}`;
      trBtn.style.padding = '2px 6px';
      trBtn.style.border = '1px solid var(--border-hairline)';
      trBtn.textContent = 'None';
      trBtn.addEventListener('click', () => onChange('transparent'));
      row.appendChild(trBtn);
    }

    SWATCH_COLORS.forEach((hex) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `swatch-btn ${current === hex ? 'is-active' : ''}`;
      b.style.backgroundColor = hex;
      b.title = hex;
      b.addEventListener('click', () => onChange(hex));
      row.appendChild(b);
    });

    const native = document.createElement('input');
    native.type = 'color';
    native.value = current && current.startsWith('#') ? current : '#2563eb';
    native.style.width = '24px';
    native.style.height = '22px';
    native.style.padding = '0';
    native.style.border = 'none';
    native.style.background = 'transparent';
    native.title = 'Custom color';
    native.addEventListener('change', () => onChange(native.value));
    row.appendChild(native);

    grp.append(lbl, row);
    return grp;
  }

  _stateCheckbox(checked, label, onChange) {
    const row = document.createElement('label');
    row.className = 'checkbox-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !!checked;
    cb.addEventListener('change', () => onChange(cb.checked));
    const sp = document.createElement('span');
    sp.textContent = label;
    row.append(cb, sp);
    return row;
  }
}

export const propertiesPanel = new PropertiesPanelController();
