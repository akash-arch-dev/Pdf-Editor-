import { bus, icon } from './core/eventBus.js';
import { history } from './core/historyManager.js';
import { projectManager } from './core/projectManager.js';
import { annotationManager } from './annotation/annotationManager.js';
import { drawingWorkspace } from './drawing/drawingCanvas.js';
import { pageManager } from './pdf/pageManager.js';
import { exportDocumentPdf, triggerPdfDownload } from './pdf/pdfExporter.js';
import { pdfOptimizer } from './pdf/pdfOptimizer.js';
import { pdfViewer } from './pdf/pdfViewer.js';
import { printLayout } from './pdf/printLayout.js';
import { sheetCreator } from './sheets/sheetCreator.js';
import { dialogs } from './ui/dialogs.js';
import { propertiesPanel } from './ui/propertiesPanel.js';
import { leftSidebar } from './ui/sidebar.js';
import { toolbar } from './ui/toolbar.js';

class StudyPrintStudioApp {
  constructor() {
    this.activeWorkspace = 'editor';
    this.openPdfInput = document.getElementById('input-open-pdf');
    this.mergePdfInput = document.getElementById('input-merge-pdf');
    this.insertImageInput = document.getElementById('input-insert-image');
    this.pendingImageTarget = 'annotation';
  }

  async boot() {
    projectManager.setPasswordHandler((name, incorrect) => dialogs.promptPassword(name, incorrect));

    // Wire cross-module UI hooks
    pdfViewer.onOpenFileClick = () => this.openPdfInput.click();
    pdfViewer.onLoadSampleClick = async () => {
      await projectManager.loadSampleLectureDeck();
      dialogs.toast('Loaded 4-slide sample lecture deck.', 'success');
    };
    pdfViewer.onCreateSheetClick = () => this.switchWorkspace('sheets');

    leftSidebar.onRequestOpenPdf = () => this.openPdfInput.click();
    leftSidebar.onRequestMergePdf = () => this.mergePdfInput.click();
    toolbar.onRequestOpenPdf = () => this.openPdfInput.click();
    toolbar.onRequestMergePdf = () => this.mergePdfInput.click();

    annotationManager.onRequestImage = () => {
      this.pendingImageTarget = this.activeWorkspace === 'sheets' ? 'sheet' : 'annotation';
      this.insertImageInput.click();
    };
    annotationManager.onRequestSignature = () => {
      dialogs.openSignaturePad((dataUrl) => annotationManager.insertSignatureAnnotation(dataUrl));
    };
    annotationManager.onRequestTextEdit = async (ann) => {
      const updated = await dialogs.promptText({
        title: 'Edit Annotation Text',
        label: 'Text Content',
        initial: ann.text || '',
        multiline: true,
      });
      if (updated !== null) {
        annotationManager.selectAnnotation(ann.id);
        annotationManager.updateSelectedAnnotation({ text: updated });
      }
    };

    drawingWorkspace.onRequestImage = () => {
      this.pendingImageTarget = 'drawing';
      this.insertImageInput.click();
    };
    drawingWorkspace.onRequestTextEdit = async (obj) => {
      const updated = await dialogs.promptText({
        title: 'Edit Whiteboard Text',
        label: 'Text',
        initial: obj.text || '',
        multiline: true,
      });
      if (updated !== null) {
        drawingWorkspace.selectedIds = [obj.id];
        drawingWorkspace.updateSelected({ text: updated });
      }
    };

    printLayout.onRequestAutoOptimizePreview = (summary) => dialogs.openAutoOptimizePreview(summary);
    printLayout.onRequestLivePrintPreview = (bytes) =>
      dialogs.openLivePrintPreview(bytes, () => printLayout.exportComposedPdf());

    // Mount workspace views
    pdfViewer.mount(document.getElementById('view-editor'), annotationManager);
    drawingWorkspace.mount(document.getElementById('view-drawing'));
    sheetCreator.mount(document.getElementById('view-sheets'));
    printLayout.mount(document.getElementById('view-imposition'));
    pdfOptimizer.mount(document.getElementById('view-optimize'));

    // Initialize UI controllers
    leftSidebar.init();
    propertiesPanel.init();
    await toolbar.init();

    this._bindNavigation();
    this._bindMobileNavigationAndDrawers();
    this._bindFileInputs();
    this._bindDragAndDropImport();
    this._bindSidebarResizers();
    this._bindKeyboardShortcuts();

    bus.on('workspace:switch', (ws) => {
      if (ws && ws !== this.activeWorkspace) this.switchWorkspace(ws);
    });

    await projectManager.init();
  }

  _bindMobileNavigationAndDrawers() {
    const leftSidebar = document.getElementById('left-sidebar');
    const rightSidebar = document.getElementById('right-sidebar');
    const backdrop = document.getElementById('mobile-drawer-backdrop');
    const btnLeft = document.getElementById('btn-mobile-left');
    const btnRight = document.getElementById('btn-mobile-right');

    const closeDrawers = () => {
      leftSidebar?.classList.remove('is-mobile-open');
      rightSidebar?.classList.remove('is-mobile-open');
      if (backdrop) backdrop.hidden = true;
    };

    const openDrawer = (side) => {
      if (side === 'left') {
        const opening = !leftSidebar?.classList.contains('is-mobile-open');
        closeDrawers();
        if (opening && leftSidebar) {
          leftSidebar.classList.remove('is-collapsed');
          leftSidebar.classList.add('is-mobile-open');
          if (backdrop) backdrop.hidden = false;
        }
      } else if (side === 'right') {
        const opening = !rightSidebar?.classList.contains('is-mobile-open');
        closeDrawers();
        if (opening && rightSidebar) {
          rightSidebar.classList.remove('is-collapsed');
          rightSidebar.classList.add('is-mobile-open');
          if (backdrop) backdrop.hidden = false;
        }
      }
    };

    btnLeft?.addEventListener('click', () => openDrawer('left'));
    btnRight?.addEventListener('click', () => openDrawer('right'));
    backdrop?.addEventListener('click', closeDrawers);

    // Close drawer if user taps collapse button while in mobile drawer mode (<=1024px)
    document.getElementById('btn-collapse-left')?.addEventListener('click', () => {
      if (window.innerWidth <= 1024) closeDrawers();
    });
    document.getElementById('btn-collapse-right')?.addEventListener('click', () => {
      if (window.innerWidth <= 1024) closeDrawers();
    });

    bus.on('ui:openDrawer', (side) => openDrawer(side));
    bus.on('ui:closeDrawers', closeDrawers);

    // Populate Lucide icons on mobile-only controls cleanly
    if (btnLeft) {
      btnLeft.replaceChildren(icon('PanelLeft'), document.createTextNode('Pages'));
    }
    this._syncMobileRightBtnLabel(this.activeWorkspace);

    const navIcons = {
      editor: 'FileText',
      drawing: 'PenTool',
      sheets: 'NotebookPen',
      imposition: 'LayoutGrid',
      optimize: 'Printer',
    };
    document.querySelectorAll('.mobile-nav-btn').forEach((btn) => {
      const ws = btn.dataset.workspace;
      const icName = navIcons[ws] || 'FileText';
      const lbl = btn.querySelector('span');
      if (lbl) btn.replaceChildren(icon(icName), lbl);
      btn.addEventListener('click', () => this.switchWorkspace(ws));
    });
  }

  _syncMobileRightBtnLabel(ws) {
    const btnRight = document.getElementById('btn-mobile-right');
    if (!btnRight) return;
    const labelMap = {
      editor: 'Props',
      drawing: 'Style',
      sheets: 'Template',
      imposition: 'Layout',
      optimize: 'Guide',
    };
    btnRight.replaceChildren(icon('SlidersHorizontal'), document.createTextNode(labelMap[ws] || 'Props'));
  }

  switchWorkspace(ws) {
    const prevWorkspace = this.activeWorkspace;
    this.activeWorkspace = ws;
    document.querySelectorAll('.mode-link').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.workspace === ws);
    });
    document.querySelectorAll('.mobile-nav-btn').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.workspace === ws);
    });
    document.querySelectorAll('.workspace-view').forEach((v) => {
      v.classList.toggle('is-active', v.id === `view-${ws}`);
    });

    this._syncMobileRightBtnLabel(ws);
    if (window.innerWidth <= 1024) {
      bus.emit('ui:closeDrawers');
    }

    toolbar.setWorkspace(ws);
    propertiesPanel.setWorkspace(ws);

    if (ws === 'editor') {
      if (prevWorkspace !== 'editor') pdfViewer.render();
    } else if (ws === 'drawing') drawingWorkspace.onShow();
    else if (ws === 'sheets') sheetCreator.onShow();
    else if (ws === 'imposition') printLayout.onShow();
    else if (ws === 'optimize') pdfOptimizer.onShow();
  }

  _bindNavigation() {
    document.querySelectorAll('.mode-link').forEach((btn) => {
      btn.addEventListener('click', () => this.switchWorkspace(btn.dataset.workspace));
    });

    const exportBtn = document.getElementById('btn-export-pdf');
    exportBtn?.addEventListener('click', async () => {
      const pages = projectManager.getPages();
      if (!pages.length) {
        dialogs.toast('No pages to export yet.', 'error');
        return;
      }
      if (this.activeWorkspace === 'imposition') {
        await printLayout.exportComposedPdf();
        dialogs.toast('Exported composed Smart Print Layout PDF.', 'success');
        return;
      }
      const bytes = await exportDocumentPdf(pages);
      triggerPdfDownload(bytes, `${projectManager.getProject().name}.pdf`);
      dialogs.toast('Exported PDF document.', 'success');
    });
  }

  _bindFileInputs() {
    this.openPdfInput?.addEventListener('change', async () => {
      const file = this.openPdfInput.files?.[0];
      if (!file) return;
      try {
        dialogs.toast(`Opening "${file.name}"...`, 'info', 2000);
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        await projectManager.importPdfBytes(bytes, file.name, { replaceDocument: true });
        this.switchWorkspace('editor');
        dialogs.toast(`Opened "${file.name}".`, 'success');
      } catch (err) {
        console.error('Failed to open PDF:', err);
        dialogs.toast(`Could not open PDF: ${err?.message || 'Invalid or encrypted PDF'}`, 'error', 5000);
      } finally {
        this.openPdfInput.value = '';
      }
    });

    this.mergePdfInput?.addEventListener('change', async () => {
      const files = [...(this.mergePdfInput.files || [])];
      if (!files.length) return;
      try {
        let totalAdded = 0;
        for (const file of files) {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const added = await projectManager.importPdfBytes(bytes, file.name, { replaceDocument: false });
          totalAdded += added.length;
        }
        dialogs.toast(`Merged ${totalAdded} page(s) into project.`, 'success');
      } catch (err) {
        console.error('Failed to merge PDF:', err);
        dialogs.toast(`Could not merge PDF: ${err?.message || 'Unknown error'}`, 'error', 5000);
      } finally {
        this.mergePdfInput.value = '';
      }
    });

    this.insertImageInput?.addEventListener('change', () => {
      const file = this.insertImageInput.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        this.insertImageInput.value = '';
        const dataUrl = reader.result;
        const img = new Image();
        img.onload = () => {
          if (this.pendingImageTarget === 'drawing') {
            drawingWorkspace.insertImageObject(dataUrl, img.naturalWidth, img.naturalHeight);
          } else if (this.pendingImageTarget === 'sheet') {
            sheetCreator.addImageToSheet(dataUrl, img.naturalWidth, img.naturalHeight);
          } else {
            annotationManager.insertImageAnnotation(dataUrl, img.naturalWidth, img.naturalHeight);
          }
        };
        img.src = dataUrl;
      };
      reader.readAsDataURL(file);
    });
  }

  _bindDragAndDropImport() {
    const viewport = document.getElementById('main-viewport');

    window.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault();
        viewport?.querySelector('.dropzone-hint')?.classList.add('is-drag-active');
      }
    });
    window.addEventListener('dragleave', (e) => {
      if (e.relatedTarget === null) {
        viewport?.querySelector('.dropzone-hint')?.classList.remove('is-drag-active');
      }
    });
    window.addEventListener('drop', async (e) => {
      viewport?.querySelector('.dropzone-hint')?.classList.remove('is-drag-active');
      const files = [...(e.dataTransfer?.files || [])].filter(
        (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
      );
      if (!files.length) return;
      e.preventDefault();
      try {
        const first = files[0];
        const replace = projectManager.getPages().length === 0;
        const bytes = new Uint8Array(await first.arrayBuffer());
        await projectManager.importPdfBytes(bytes, first.name, { replaceDocument: replace });
        for (let i = 1; i < files.length; i++) {
          const b = new Uint8Array(await files[i].arrayBuffer());
          await projectManager.importPdfBytes(b, files[i].name, { replaceDocument: false });
        }
        this.switchWorkspace('editor');
        dialogs.toast(`Imported ${files.length} PDF file(s).`, 'success');
      } catch (err) {
        console.error('Drop import failed:', err);
        dialogs.toast(`Import failed: ${err?.message || 'Unknown error'}`, 'error', 5000);
      }
    });
  }

  _bindSidebarResizers() {
    const leftSidebarEl = document.getElementById('left-sidebar');
    const rightSidebarEl = document.getElementById('right-sidebar');

    document.querySelectorAll('.sidebar-resizer').forEach((resizer) => {
      resizer.addEventListener('pointerdown', (e) => {
        const side = resizer.dataset.resize;
        const target = side === 'left' ? leftSidebarEl : rightSidebarEl;
        if (!target || target.classList.contains('is-collapsed')) return;
        const startX = e.clientX;
        const startW = target.getBoundingClientRect().width;
        resizer.classList.add('is-dragging');
        resizer.setPointerCapture(e.pointerId);

        const onMove = (ev) => {
          const delta = side === 'left' ? ev.clientX - startX : startX - ev.clientX;
          const nextW = Math.max(210, Math.min(440, startW + delta));
          target.style.width = `${nextW}px`;
        };
        const onUp = () => {
          resizer.classList.remove('is-dragging');
          resizer.removeEventListener('pointermove', onMove);
          resizer.removeEventListener('pointerup', onUp);
          if (this.activeWorkspace === 'drawing') drawingWorkspace._resizeStage();
          if (this.activeWorkspace === 'imposition') printLayout._resizeStage();
        };
        resizer.addEventListener('pointermove', onMove);
        resizer.addEventListener('pointerup', onUp);
      });
    });
  }

  _bindKeyboardShortcuts() {
    window.addEventListener('keydown', async (e) => {
      const target = e.target;
      const isTyping = ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName) || target?.isContentEditable;
      const mod = e.ctrlKey || e.metaKey;

      if (mod && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        this.openPdfInput.click();
        return;
      }
      if (mod && e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        const name = await dialogs.promptText({
          title: 'Save Project As',
          label: 'Project Name',
          initial: `${projectManager.getProject()?.name || 'Project'} (Copy)`,
        });
        if (name) await projectManager.saveAsNewProject(name);
        return;
      }
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        await projectManager.saveNow();
        dialogs.toast('Project saved locally.', 'success', 1800);
        return;
      }

      if (isTyping) return;

      if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        toolbar._performUndo();
        return;
      }
      if ((mod && e.key.toLowerCase() === 'y') || (mod && e.shiftKey && e.key.toLowerCase() === 'z')) {
        e.preventDefault();
        toolbar._performRedo();
        return;
      }
      if (mod && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        if (this.activeWorkspace === 'editor') pdfViewer.zoomIn();
        return;
      }
      if (mod && e.key === '-') {
        e.preventDefault();
        if (this.activeWorkspace === 'editor') pdfViewer.zoomOut();
        return;
      }

      if (e.key === 'Escape') {
        if (this.activeWorkspace === 'editor') {
          pdfViewer.setHandTool(false);
          annotationManager.setTool('select');
          annotationManager.selectAnnotation(null);
        } else if (this.activeWorkspace === 'drawing') {
          drawingWorkspace.setTool('select');
        }
        return;
      }

      if (mod && e.key.toLowerCase() === 'c') {
        if (this.activeWorkspace === 'editor') annotationManager.copySelected();
        else if (this.activeWorkspace === 'drawing') drawingWorkspace.copySelected();
        return;
      }
      if (mod && e.key.toLowerCase() === 'v') {
        if (this.activeWorkspace === 'editor') annotationManager.pasteClipboard();
        else if (this.activeWorkspace === 'drawing') drawingWorkspace.pasteClipboard();
        return;
      }
      if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        if (this.activeWorkspace === 'editor') annotationManager.duplicateSelected();
        else if (this.activeWorkspace === 'drawing') drawingWorkspace.duplicateSelected();
        else if (this.activeWorkspace === 'imposition') printLayout.duplicateSelectedItem();
        return;
      }
      if (mod && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        if (this.activeWorkspace === 'drawing') drawingWorkspace.selectAll();
        else if (this.activeWorkspace === 'editor') pageManager.selectAllPages();
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (this.activeWorkspace === 'editor') annotationManager.deleteSelected();
        else if (this.activeWorkspace === 'drawing') drawingWorkspace.deleteSelected();
        else if (this.activeWorkspace === 'imposition') printLayout.deleteSelectedItem();
      }
    });
  }
}

const app = new StudyPrintStudioApp();
app.boot().catch((err) => {
  console.error('Failed to boot StudyPrint Studio:', err);
});
void bus;
void history;
