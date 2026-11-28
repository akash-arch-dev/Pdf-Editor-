import { bus, icon } from '../core/eventBus.js';
import { history } from '../core/historyManager.js';
import { projectManager } from '../core/projectManager.js';
import { storage } from '../core/storageManager.js';
import { ANNOTATION_TOOLS, annotationManager } from '../annotation/annotationManager.js';
import { DRAWING_TOOLS, drawingWorkspace } from '../drawing/drawingCanvas.js';
import { pageManager } from '../pdf/pageManager.js';
import { pdfViewer } from '../pdf/pdfViewer.js';
import { printLayout } from '../pdf/printLayout.js';
import { sheetCreator } from '../sheets/sheetCreator.js';
import { dialogs } from './dialogs.js';

class ToolbarController {
  constructor() {
    this.el = document.getElementById('workspace-toolbar');
    this.activeWorkspace = 'editor';
    this.saveState = 'saved';
    this.isDark = false;
    this.onRequestOpenPdf = null;
    this.onRequestMergePdf = null;
  }

  async init() {
    this.isDark = await storage.getSetting('darkMode', false);
    document.documentElement.classList.toggle('dark', !!this.isDark);

    bus.on('history:changed', () => this.render());
    bus.on('project:saveState', (st) => {
      this.saveState = st;
      this.render();
    });
    bus.on('annotation:toolChanged', () => {
      if (this.activeWorkspace === 'editor' || this.activeWorkspace === 'sheets') this.render();
    });
    bus.on('drawing:toolChanged', () => {
      if (this.activeWorkspace === 'drawing') this.render();
    });
    bus.on('viewer:handToolChanged', () => this.render());
    bus.on('viewer:fullscreenChanged', () => this.render());
    bus.on('document:pagesChanged', () => this.render());
    bus.on('imposition:selectionChanged', () => {
      if (this.activeWorkspace === 'imposition') this.render();
    });
    bus.on('imposition:changed', () => {
      if (this.activeWorkspace === 'imposition') this.render();
    });

    this.render();
  }

  setWorkspace(ws) {
    this.activeWorkspace = ws;
    this.render();
  }

  _getHistoryScope() {
    if (this.activeWorkspace === 'drawing') return 'drawing';
    if (this.activeWorkspace === 'imposition') return 'imposition';
    return 'document';
  }

  _performUndo() {
    const scope = this._getHistoryScope();
    const snap = history.undo(scope);
    if (!snap) return;
    if (scope === 'drawing') drawingWorkspace.applyHistorySnapshot(snap);
    else if (scope === 'imposition') printLayout.applyHistorySnapshot(snap);
    else pageManager.applyHistorySnapshot(snap);
  }

  _performRedo() {
    const scope = this._getHistoryScope();
    const snap = history.redo(scope);
    if (!snap) return;
    if (scope === 'drawing') drawingWorkspace.applyHistorySnapshot(snap);
    else if (scope === 'imposition') printLayout.applyHistorySnapshot(snap);
    else pageManager.applyHistorySnapshot(snap);
  }

  render() {
    if (!this.el) return;
    this.el.replaceChildren();

    const leftCluster = document.createElement('div');
    leftCluster.className = 'toolbar-cluster';

    const scope = this._getHistoryScope();
    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.className = 'icon-btn';
    undoBtn.disabled = !history.canUndo(scope);
    undoBtn.title = history.canUndo(scope) ? `Undo: ${history.getUndoLabel(scope)} (Ctrl+Z)` : 'Undo (Ctrl+Z)';
    undoBtn.appendChild(icon('Undo2'));
    undoBtn.addEventListener('click', () => this._performUndo());

    const redoBtn = document.createElement('button');
    redoBtn.type = 'button';
    redoBtn.className = 'icon-btn';
    redoBtn.disabled = !history.canRedo(scope);
    redoBtn.title = history.canRedo(scope) ? `Redo: ${history.getRedoLabel(scope)} (Ctrl+Y)` : 'Redo (Ctrl+Y)';
    redoBtn.appendChild(icon('Redo2'));
    redoBtn.addEventListener('click', () => this._performRedo());

    leftCluster.append(undoBtn, redoBtn, this._divider());

    if (this.activeWorkspace === 'editor') {
      this._buildEditorTools(leftCluster);
    } else if (this.activeWorkspace === 'drawing') {
      this._buildDrawingTools(leftCluster);
    } else if (this.activeWorkspace === 'sheets') {
      this._buildSheetTools(leftCluster);
    } else if (this.activeWorkspace === 'imposition') {
      this._buildImpositionTools(leftCluster);
    } else if (this.activeWorkspace === 'optimize') {
      const lbl = document.createElement('span');
      lbl.className = 'meta-line';
      lbl.textContent = 'PDF Compression, Margin Cropping, Grayscale & Print Preparation';
      leftCluster.appendChild(lbl);
    }

    const rightCluster = document.createElement('div');
    rightCluster.className = 'toolbar-cluster';

    const saveStatus = document.createElement('span');
    saveStatus.className = 'toolbar-status';
    saveStatus.textContent =
      this.saveState === 'saving'
        ? 'Saving...'
        : this.saveState === 'unsaved'
          ? 'Unsaved changes'
          : this.saveState === 'error'
            ? 'Save error'
            : 'Saved locally';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn btn-ghost btn-sm';
    saveBtn.title = 'Save Project (Ctrl+S)';
    saveBtn.appendChild(icon('Save'));
    saveBtn.appendChild(document.createTextNode('Save'));
    saveBtn.addEventListener('click', () => projectManager.saveNow());

    const themeBtn = document.createElement('button');
    themeBtn.type = 'button';
    themeBtn.className = 'icon-btn';
    themeBtn.title = this.isDark ? 'Switch to Light Theme' : 'Switch to Dark Theme';
    themeBtn.appendChild(icon(this.isDark ? 'Sun' : 'Moon'));
    themeBtn.addEventListener('click', async () => {
      this.isDark = !this.isDark;
      document.documentElement.classList.toggle('dark', this.isDark);
      await storage.setSetting('darkMode', this.isDark);
      if (this.activeWorkspace === 'drawing') drawingWorkspace.refreshFromProject();
      this.render();
    });

    const fsBtn = document.createElement('button');
    fsBtn.type = 'button';
    fsBtn.className = 'icon-btn';
    fsBtn.title = 'Toggle Fullscreen Workspace';
    fsBtn.appendChild(icon(document.getElementById('app')?.classList.contains('is-fullscreen') ? 'Minimize2' : 'Maximize2'));
    fsBtn.addEventListener('click', () => pdfViewer.toggleFullscreen());

    rightCluster.append(saveStatus, saveBtn, this._divider(), themeBtn, fsBtn);
    this.el.append(leftCluster, rightCluster);
  }

  _buildEditorTools(cluster) {
    const hasPages = projectManager.getPages().length > 0;

    // Document & Page Quick Tools
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'btn btn-secondary btn-sm';
    openBtn.title = 'Open PDF (Ctrl+O)';
    openBtn.appendChild(icon('FolderOpen'));
    openBtn.appendChild(document.createTextNode('Open'));
    openBtn.addEventListener('click', () => this.onRequestOpenPdf?.());

    const viewSeg = document.createElement('div');
    viewSeg.className = 'segmented';
    [
      ['single', 'Single'],
      ['scroll', 'Scroll'],
    ].forEach(([mode, lbl]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `segmented-btn ${pdfViewer.viewMode === mode ? 'is-active' : ''}`;
      b.textContent = lbl;
      b.addEventListener('click', () => {
        pdfViewer.setViewMode(mode);
        this.render();
      });
      viewSeg.appendChild(b);
    });

    cluster.append(openBtn, viewSeg, this._divider());

    // Annotation Tools
    ANNOTATION_TOOLS.forEach((tool) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isHand = tool.id === 'hand';
      const active = isHand ? pdfViewer.handToolActive : !pdfViewer.handToolActive && annotationManager.activeTool === tool.id;
      btn.className = `icon-btn ${active ? 'is-active' : ''}`;
      btn.title = tool.label;
      btn.disabled = !hasPages && tool.id !== 'select';
      btn.appendChild(icon(tool.icon));
      btn.addEventListener('click', () => {
        if (isHand) {
          pdfViewer.setHandTool(!pdfViewer.handToolActive);
        } else {
          pdfViewer.setHandTool(false);
          annotationManager.setTool(tool.id);
        }
      });
      cluster.appendChild(btn);
    });

    cluster.appendChild(this._divider());

    // Page Operation Buttons
    const rotBtn = document.createElement('button');
    rotBtn.type = 'button';
    rotBtn.className = 'icon-btn';
    rotBtn.title = 'Rotate Selected Page 90°';
    rotBtn.disabled = !hasPages;
    rotBtn.appendChild(icon('RotateCw'));
    rotBtn.addEventListener('click', () => pageManager.rotatePages(90));

    const resizeBtn = document.createElement('button');
    resizeBtn.type = 'button';
    resizeBtn.className = 'btn btn-ghost btn-sm';
    resizeBtn.disabled = !hasPages;
    resizeBtn.textContent = 'Resize';
    resizeBtn.addEventListener('click', () => {
      dialogs.openResizePagesDialog({
        currentPage: projectManager.getActivePage(),
        onApply: (opts) => pageManager.resizePages(opts),
      });
    });

    const extractBtn = document.createElement('button');
    extractBtn.type = 'button';
    extractBtn.className = 'btn btn-ghost btn-sm';
    extractBtn.disabled = !hasPages;
    extractBtn.textContent = 'Extract';
    extractBtn.addEventListener('click', () => pageManager.extractSelectedToPdf());

    const splitBtn = document.createElement('button');
    splitBtn.type = 'button';
    splitBtn.className = 'btn btn-ghost btn-sm';
    splitBtn.disabled = !hasPages;
    splitBtn.textContent = 'Split';
    splitBtn.addEventListener('click', () => {
      dialogs.openSplitDialog(projectManager.getPages().length, async (opts) => {
        const count = await pageManager.splitDocument(opts);
        dialogs.toast(`Exported ${count} split PDF file(s).`, 'success');
      });
    });

    cluster.append(rotBtn, resizeBtn, extractBtn, splitBtn);
  }

  _buildDrawingTools(cluster) {
    DRAWING_TOOLS.forEach((tool) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `icon-btn ${drawingWorkspace.activeTool === tool.id ? 'is-active' : ''}`;
      btn.title = tool.label;
      btn.appendChild(icon(tool.icon));
      btn.addEventListener('click', () => drawingWorkspace.setTool(tool.id));
      cluster.appendChild(btn);
    });

    cluster.appendChild(this._divider());

    const insertBtn = document.createElement('button');
    insertBtn.type = 'button';
    insertBtn.className = 'btn btn-secondary btn-sm';
    insertBtn.textContent = 'Insert into Active PDF Page';
    insertBtn.addEventListener('click', () => {
      const ok = drawingWorkspace.insertIntoCurrentPdfPage(annotationManager);
      if (ok) dialogs.toast('Inserted drawing into active PDF page.', 'success');
      else dialogs.toast('Open or create a PDF page first.', 'error');
    });

    const newPageBtn = document.createElement('button');
    newPageBtn.type = 'button';
    newPageBtn.className = 'btn btn-secondary btn-sm';
    newPageBtn.textContent = 'Convert to PDF Page';
    newPageBtn.addEventListener('click', () => {
      drawingWorkspace.convertToNewPdfPage();
      dialogs.toast('Converted drawing to a new PDF page.', 'success');
    });

    cluster.append(insertBtn, newPageBtn);
  }

  _buildSheetTools(cluster) {
    const allowed = ['select', 'pencil', 'pen', 'highlighter', 'eraser', 'line', 'arrow', 'rect', 'circle', 'text', 'textbox'];
    ANNOTATION_TOOLS.filter((t) => allowed.includes(t.id)).forEach((tool) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `icon-btn ${annotationManager.activeTool === tool.id ? 'is-active' : ''}`;
      btn.title = tool.label;
      btn.appendChild(icon(tool.icon));
      btn.addEventListener('click', () => annotationManager.setTool(tool.id));
      cluster.appendChild(btn);
    });

    cluster.appendChild(this._divider());

    const addMathBtn = document.createElement('button');
    addMathBtn.type = 'button';
    addMathBtn.className = 'btn btn-secondary btn-sm';
    addMathBtn.textContent = 'Add Math';
    addMathBtn.addEventListener('click', async () => {
      const expr = await dialogs.promptText({
        title: 'Insert Mathematical Expression',
        label: 'Expression / Formula',
        initial: 'f(x) = ∫_0^∞ e^{-x²} dx = √π / 2',
      });
      if (expr) sheetCreator.addMathBlock(expr);
    });

    const addTableBtn = document.createElement('button');
    addTableBtn.type = 'button';
    addTableBtn.className = 'btn btn-secondary btn-sm';
    addTableBtn.textContent = 'Add Table';
    addTableBtn.addEventListener('click', () => sheetCreator.addTableBlock(3, 3));

    const insertSheetBtn = document.createElement('button');
    insertSheetBtn.type = 'button';
    insertSheetBtn.className = 'btn btn-primary btn-sm';
    insertSheetBtn.textContent = 'Insert Sheet into PDF';
    insertSheetBtn.addEventListener('click', () => {
      sheetCreator.insertIntoDocument('after');
      dialogs.toast('Custom sheet added to your document.', 'success');
    });

    cluster.append(addMathBtn, addTableBtn, insertSheetBtn);
  }

  _buildImpositionTools(cluster) {
    const hasPages = projectManager.getPages().length > 0;

    const presets = [
      { label: '2/sheet', cols: 1, rows: 2 },
      { label: '4/sheet', cols: 2, rows: 2 },
      { label: '6/sheet', cols: 2, rows: 3 },
      { label: '8/sheet', cols: 2, rows: 4 },
      { label: '9/sheet', cols: 3, rows: 3 },
      { label: '12/sheet', cols: 3, rows: 4 },
    ];

    presets.forEach((p) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-secondary btn-sm';
      b.disabled = !hasPages;
      b.textContent = p.label;
      b.addEventListener('click', () => printLayout.applyGridPreset(p.cols, p.rows));
      cluster.appendChild(b);
    });

    const customBtn = document.createElement('button');
    customBtn.type = 'button';
    customBtn.className = 'btn btn-secondary btn-sm';
    customBtn.disabled = !hasPages;
    customBtn.textContent = 'Custom Grid';
    customBtn.addEventListener('click', () => {
      dialogs.openCustomGridDialog((c, r) => printLayout.applyGridPreset(c, r));
    });

    cluster.append(customBtn, this._divider());

    const optPreserveBtn = document.createElement('button');
    optPreserveBtn.type = 'button';
    optPreserveBtn.className = 'btn btn-secondary btn-sm';
    optPreserveBtn.disabled = !hasPages;
    optPreserveBtn.textContent = 'Auto Optimize: Preserve';
    optPreserveBtn.addEventListener('click', () => printLayout.runAutoOptimize('preserve'));

    const optMaxBtn = document.createElement('button');
    optMaxBtn.type = 'button';
    optMaxBtn.className = 'btn btn-secondary btn-sm';
    optMaxBtn.disabled = !hasPages;
    optMaxBtn.textContent = 'Auto Optimize: Maximize Content';
    optMaxBtn.addEventListener('click', () => printLayout.runAutoOptimize('maximize'));

    const advOptBtn = document.createElement('button');
    advOptBtn.type = 'button';
    advOptBtn.className = 'btn btn-primary btn-sm';
    advOptBtn.disabled = !hasPages;
    advOptBtn.title = 'Advanced Space Optimization with customizable margins, slide padding, auto-slicing, and per-page rules';
    advOptBtn.appendChild(icon('SlidersHorizontal'));
    advOptBtn.appendChild(document.createTextNode('Adv. Space Optimize'));
    advOptBtn.addEventListener('click', () => printLayout.openAdvancedSpaceOptimization());

    const cropRegionBtn = document.createElement('button');
    cropRegionBtn.type = 'button';
    cropRegionBtn.className = 'btn btn-secondary btn-sm';
    cropRegionBtn.disabled = !hasPages;
    cropRegionBtn.title = 'Open interactive Crop Region Studio to crop & extract regions onto sheets';
    cropRegionBtn.appendChild(icon('Crop'));
    cropRegionBtn.appendChild(document.createTextNode('Crop Region'));
    cropRegionBtn.addEventListener('click', () => {
      const sel = printLayout.getSelectedItem();
      printLayout.openCropStudio({ mode: sel ? 'edit-item' : 'extract', item: sel || null });
    });

    const syncOn = printLayout.getSyncAllMode() !== 'off';
    const syncToggleBtn = document.createElement('button');
    syncToggleBtn.type = 'button';
    syncToggleBtn.className = `btn btn-secondary btn-sm ${syncOn ? 'btn-toggle-active' : ''}`;
    syncToggleBtn.disabled = !hasPages;
    syncToggleBtn.title = syncOn
      ? 'Live Sync is ON: edits on one page apply to all matching pages'
      : 'Turn ON to auto-apply size & position edits from one page to all pages';
    syncToggleBtn.appendChild(icon('Link2'));
    syncToggleBtn.appendChild(document.createTextNode(syncOn ? 'Sync All: ON' : 'Sync All: OFF'));
    syncToggleBtn.addEventListener('click', () => printLayout.toggleSyncAll());

    const selectedItem = printLayout.getSelectedItem();
    const applyAllBtn = document.createElement('button');
    applyAllBtn.type = 'button';
    applyAllBtn.className = 'btn btn-secondary btn-sm';
    applyAllBtn.disabled = !selectedItem;
    applyAllBtn.title = selectedItem
      ? 'Apply selected item sizing & position across all pages'
      : 'Select a placed page on the sheet to apply sizing & position to all pages';
    applyAllBtn.appendChild(icon('CopyCheck'));
    applyAllBtn.appendChild(document.createTextNode('Apply to All'));
    applyAllBtn.addEventListener('click', () => printLayout.openApplyAllMenu(applyAllBtn));

    const previewBtn = document.createElement('button');
    previewBtn.type = 'button';
    previewBtn.className = 'btn btn-secondary btn-sm';
    previewBtn.disabled = !hasPages;
    previewBtn.textContent = 'Live Print Preview';
    previewBtn.addEventListener('click', () => printLayout.openLivePrintPreview());

    cluster.append(
      optPreserveBtn,
      optMaxBtn,
      advOptBtn,
      this._divider(),
      cropRegionBtn,
      syncToggleBtn,
      applyAllBtn,
      previewBtn
    );
  }

  _divider() {
    const d = document.createElement('div');
    d.className = 'toolbar-divider';
    return d;
  }
}

export const toolbar = new ToolbarController();
