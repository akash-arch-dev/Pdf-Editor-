import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { bus } from './eventBus.js';
import { storage } from './storageManager.js';
import { history } from './historyManager.js';
import { deepClone, getPresetDimensions, uid } from './units.js';
import { pdfCache } from '../pdf/pdfDocument.js';

function createEmptyImpositionState() {
  const a4 = getPresetDimensions('A4', 'portrait');
  return {
    unit: 'mm',
    destPreset: 'A4',
    orientation: 'portrait',
    widthPt: a4.widthPt,
    heightPt: a4.heightPt,
    marginsPt: { top: 28.35, right: 28.35, bottom: 28.35, left: 28.35 }, // 10mm
    spacingPt: 17.01, // 6mm
    gridSizeMm: 5,
    snapToGrid: true,
    snapToGuides: true,
    showMargins: true,
    showUnusedSpace: true,
    showOverlapWarnings: true,
    syncAllMode: 'off',
    advOptConfig: {
      sheetMarginMm: 4,
      slideGapMm: 3,
      trimWhitespace: true,
      innerPaddingMm: 1,
      minSlicePct: 6,
      sliceOverlapPct: 10,
      columns: 1,
      showBorders: true,
      defaultSliceRule: 'auto',
      perPage: {},
    },
    sheets: [
      {
        id: uid('sheet'),
        backgroundColor: '#ffffff',
        showBorders: true,
        borderColor: '#cbd5e1',
        showPageNumbers: false,
        items: [],
      },
    ],
    activeSheetIndex: 0,
  };
}

function createEmptyDrawingBoard() {
  return {
    id: uid('board'),
    name: 'Concept Diagram 1',
    sketchMode: true,
    gridEnabled: true,
    snapToGrid: true,
    gridSize: 20,
    backgroundColor: '#ffffff',
    objects: [],
    viewport: { x: 0, y: 0, scale: 1 },
  };
}

export function createBlankProjectModel(name = 'Untitled Study Project') {
  return {
    id: uid('proj'),
    name,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sourceFiles: {}, // fileId -> { fileId, name, sizeBytes }
    pages: [],
    activePageIndex: 0,
    selectedPageIds: [],
    drawings: [createEmptyDrawingBoard()],
    activeDrawingIndex: 0,
    imposition: createEmptyImpositionState(),
  };
}

class ProjectManager {
  constructor() {
    this.project = createBlankProjectModel('Untitled Study Project');
    this.saveState = 'saved'; // 'saved' | 'saving' | 'unsaved' | 'error'
    this.autoSaveTimer = null;
    this.passwordHandler = null;
  }

  setPasswordHandler(fn) {
    this.passwordHandler = fn;
  }

  async init() {
    await storage.init();
    const lastId = await storage.getSetting('lastProjectId', null);
    if (lastId) {
      const saved = await storage.getProject(lastId);
      if (saved) {
        await this.loadProjectObject(saved);
        return;
      }
    }
    const projects = await storage.listProjects();
    if (projects.length > 0) {
      await this.loadProjectObject(projects[0]);
      return;
    }
    this.project = createBlankProjectModel('Untitled Study Project');
    await this.saveNow();
    bus.emit('project:loaded', this.project);
  }

  getProject() {
    return this.project;
  }

  getPages() {
    return this.project?.pages || [];
  }

  getActivePage() {
    if (!this.project || !this.project.pages.length) return null;
    const idx = Math.max(0, Math.min(this.project.activePageIndex, this.project.pages.length - 1));
    return this.project.pages[idx];
  }

  getPageById(pageId) {
    return this.project?.pages.find((p) => p.id === pageId) || null;
  }

  getActiveDrawing() {
    if (!this.project) return null;
    if (!this.project.drawings || !this.project.drawings.length) {
      this.project.drawings = [createEmptyDrawingBoard()];
      this.project.activeDrawingIndex = 0;
    }
    return this.project.drawings[this.project.activeDrawingIndex || 0];
  }

  async loadProjectObject(projectData) {
    pdfCache.clear();
    history.clear();
    this.project = deepClone(projectData);
    if (!this.project.imposition) {
      this.project.imposition = createEmptyImpositionState();
    }
    if (!this.project.drawings || !this.project.drawings.length) {
      this.project.drawings = [createEmptyDrawingBoard()];
    }

    // Hydrate PDF source bytes from IndexedDB
    const fileIds = Object.keys(this.project.sourceFiles || {});
    for (const fileId of fileIds) {
      const fileRec = await storage.getFile(fileId);
      if (fileRec && fileRec.bytes) {
        pdfCache.registerFileBytes(fileId, fileRec.name, fileRec.bytes);
      }
    }

    await storage.setSetting('lastProjectId', this.project.id);
    this.saveState = 'saved';
    bus.emit('project:loaded', this.project);
    bus.emit('project:saveState', this.saveState);
  }

  async createNewProject(name = 'Untitled Study Project') {
    pdfCache.clear();
    history.clear();
    this.project = createBlankProjectModel(name);
    await this.saveNow();
    bus.emit('project:loaded', this.project);
  }

  async openProjectById(id) {
    const proj = await storage.getProject(id);
    if (!proj) throw new Error('Project not found in local storage.');
    await this.loadProjectObject(proj);
  }

  async renameProject(newName) {
    const trimmed = (newName || '').trim();
    if (!trimmed || !this.project) return;
    this.project.name = trimmed;
    this.scheduleAutoSave();
    bus.emit('project:renamed', trimmed);
  }

  async saveAsNewProject(newName) {
    if (!this.project) return;
    const copy = deepClone(this.project);
    copy.id = uid('proj');
    copy.name = (newName || `${this.project.name} (Copy)`).trim();
    copy.createdAt = Date.now();
    copy.updatedAt = Date.now();
    this.project = copy;
    await this.saveNow();
    bus.emit('project:loaded', this.project);
  }

  async deleteProjectById(id) {
    await storage.deleteProject(id);
    if (this.project && this.project.id === id) {
      const remaining = await storage.listProjects();
      if (remaining.length > 0) {
        await this.loadProjectObject(remaining[0]);
      } else {
        await this.createNewProject('Untitled Study Project');
      }
    } else {
      bus.emit('projects:listChanged');
    }
  }

  scheduleAutoSave() {
    if (!this.project) return;
    this.project.updatedAt = Date.now();
    this.saveState = 'unsaved';
    bus.emit('project:saveState', this.saveState);
    clearTimeout(this.autoSaveTimer);
    this.autoSaveTimer = setTimeout(() => {
      this.saveNow();
    }, 650);
  }

  async saveNow() {
    if (!this.project) return;
    clearTimeout(this.autoSaveTimer);
    this.saveState = 'saving';
    bus.emit('project:saveState', this.saveState);
    try {
      this.project.updatedAt = Date.now();
      await storage.saveProject(this.project);
      await storage.setSetting('lastProjectId', this.project.id);
      this.saveState = 'saved';
      bus.emit('project:saveState', this.saveState);
      bus.emit('projects:listChanged');
    } catch (err) {
      console.error('Failed to save project to IndexedDB:', err);
      this.saveState = 'error';
      bus.emit('project:saveState', this.saveState);
    }
  }

  /**
   * Import a PDF file into the current project (replacing or appending pages).
   */
  async importPdfBytes(bytes, fileName, { replaceDocument = false, insertAt = null } = {}) {
    if (!this.project) {
      this.project = createBlankProjectModel('Untitled Study Project');
    }

    const uint8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const fileId = uid('file');

    if (replaceDocument && this.project.pages.length > 0) {
      pdfCache.clear();
      this.project.pages = [];
      this.project.sourceFiles = {};
      this.project.imposition = createEmptyImpositionState();
      history.clear();
    }

    const info = await pdfCache.inspectPdfBytes(uint8, fileName, this.passwordHandler, fileId);

    // Persist file bytes asynchronously without letting storage quota block viewing
    storage.saveFile({
      fileId,
      name: fileName,
      bytes: uint8,
      sizeBytes: uint8.byteLength,
      createdAt: Date.now(),
    });

    if (replaceDocument || this.project.name === 'Untitled Study Project') {
      this.project.name = fileName.replace(/\.pdf$/i, '');
    }

    this.project.sourceFiles[fileId] = {
      fileId,
      name: fileName,
      sizeBytes: uint8.byteLength,
      numPages: info.numPages,
      pdfInfo: info.info,
    };

    const newPages = info.pages.map((p) => ({
      id: uid('pg'),
      type: 'pdf',
      sourceFileId: fileId,
      sourcePageIndex: p.sourcePageIndex,
      widthPt: p.widthPt,
      heightPt: p.heightPt,
      originalWidthPt: p.widthPt,
      originalHeightPt: p.heightPt,
      rotation: 0,
      resizeMode: 'fit',
      annotations: [],
    }));

    const beforePages = deepClone(this.project.pages);
    if (insertAt !== null && insertAt >= 0 && insertAt <= this.project.pages.length) {
      this.project.pages.splice(insertAt, 0, ...newPages);
      this.project.activePageIndex = insertAt;
    } else {
      const startIdx = this.project.pages.length;
      this.project.pages.push(...newPages);
      this.project.activePageIndex = replaceDocument ? 0 : startIdx;
    }

    this.project.selectedPageIds = [this.project.pages[this.project.activePageIndex]?.id].filter(Boolean);

    if (!replaceDocument && beforePages.length > 0) {
      history.push('document', `Import ${newPages.length} pages`, beforePages, this.project.pages);
    }

    await this.saveNow();
    bus.emit('document:pagesChanged', { pages: this.project.pages });
    bus.emit('document:activePageChanged', { index: this.project.activePageIndex, fromImport: true });
    return newPages;
  }

  /**
   * Generate a realistic 4-slide landscape university lecture PDF using pdf-lib
   * so students can immediately test annotation, Smart Print Layout (2 landscape slides -> A4 portrait),
   * content-aware whitespace cropping, and optimization without needing to upload a file first.
   */
  async loadSampleLectureDeck() {
    const doc = await PDFDocument.create();
    const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
    const fontReg = await doc.embedFont(StandardFonts.Helvetica);

    const slides = [
      {
        tag: 'CS 301 · Algorithms & Data Structures',
        title: '1. Balanced Binary Search Trees',
        bullets: [
          'AVL invariant: |height(left) - height(right)| <= 1 at every node',
          'Worst-case search, insertion, and deletion run in O(log n) time',
          'Single (LL, RR) and double (LR, RL) rotations restore balance',
        ],
        diagram: 'tree',
      },
      {
        tag: 'CS 301 · Algorithms & Data Structures',
        title: '2. Dynamic Programming Optimal Substructure',
        bullets: [
          'Break problems into overlapping subproblems with memoized states',
          'Bottom-up tabulation eliminates recursion stack overhead',
          'Bellman equation: V(s) = max_a [ R(s,a) + gamma * V(s_next) ]',
        ],
        diagram: 'grid',
      },
      {
        tag: 'CS 301 · Algorithms & Data Structures',
        title: '3. Shortest Paths: Dijkstra vs Bellman-Ford',
        bullets: [
          'Dijkstra greedy relaxation requires non-negative edge weights',
          'Binary heap priority queue achieves O((V + E) log V) complexity',
          'Bellman-Ford detects negative weight cycles in O(V * E)',
        ],
        diagram: 'graph',
      },
      {
        tag: 'CS 301 · Algorithms & Data Structures',
        title: '4. Amortized Analysis & Potential Method',
        bullets: [
          'Aggregate method averages total cost over a sequence of n ops',
          'Potential function Phi(D_i) maps data structure state to energy',
          'Dynamic array doubling achieves O(1) amortized append cost',
        ],
        diagram: 'chart',
      },
    ];

    // Standard 16:9 presentation slide with generous outer whitespace margins (ideal for Content-Aware Fit demo!)
    const W = 792;
    const H = 445.5;

    slides.forEach((s, idx) => {
      const page = doc.addPage([W, H]);
      page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: rgb(1, 1, 1) });

      // Inner slide card area leaving intentional 54pt whitespace margin around content
      const mx = 64;
      const my = 52;
      page.drawRectangle({
        x: mx,
        y: my,
        width: W - mx * 2,
        height: H - my * 2,
        borderColor: rgb(0.84, 0.88, 0.94),
        borderWidth: 1,
        color: rgb(0.985, 0.99, 1),
      });

      page.drawText(s.tag, {
        x: mx + 24,
        y: H - my - 34,
        size: 11,
        font: fontBold,
        color: rgb(0.15, 0.39, 0.92),
      });

      page.drawText(s.title, {
        x: mx + 24,
        y: H - my - 64,
        size: 21,
        font: fontBold,
        color: rgb(0.06, 0.09, 0.16),
      });

      page.drawLine({
        start: { x: mx + 24, y: H - my - 78 },
        end: { x: W - mx - 24, y: H - my - 78 },
        thickness: 1,
        color: rgb(0.85, 0.89, 0.94),
      });

      s.bullets.forEach((b, bIdx) => {
        const yPos = H - my - 114 - bIdx * 34;
        page.drawCircle({ x: mx + 30, y: yPos + 4, size: 3, color: rgb(0.15, 0.39, 0.92) });
        page.drawText(b, {
          x: mx + 44,
          y: yPos,
          size: 12.5,
          font: fontReg,
          color: rgb(0.2, 0.25, 0.33),
        });
      });

      // Vector diagram on bottom right of slide
      const dx = W - mx - 190;
      const dy = my + 24;
      if (s.diagram === 'tree') {
        page.drawLine({ start: { x: dx + 80, y: dy + 86 }, end: { x: dx + 40, y: dy + 40 }, thickness: 1.5, color: rgb(0.39, 0.45, 0.55) });
        page.drawLine({ start: { x: dx + 80, y: dy + 86 }, end: { x: dx + 120, y: dy + 40 }, thickness: 1.5, color: rgb(0.39, 0.45, 0.55) });
        page.drawCircle({ x: dx + 80, y: dy + 86, size: 14, color: rgb(0.15, 0.39, 0.92) });
        page.drawCircle({ x: dx + 40, y: dy + 40, size: 12, color: rgb(0.06, 0.46, 0.43) });
        page.drawCircle({ x: dx + 120, y: dy + 40, size: 12, color: rgb(0.06, 0.46, 0.43) });
      } else if (s.diagram === 'grid') {
        for (let r = 0; r < 3; r++) {
          for (let c = 0; c < 4; c++) {
            page.drawRectangle({
              x: dx + c * 32,
              y: dy + r * 26,
              width: 28,
              height: 22,
              borderColor: rgb(0.15, 0.39, 0.92),
              borderWidth: 1,
              color: r === 2 && c === 3 ? rgb(0.86, 0.92, 1) : rgb(1, 1, 1),
            });
          }
        }
      } else if (s.diagram === 'graph') {
        const pts = [
          { x: dx + 20, y: dy + 50 },
          { x: dx + 75, y: dy + 85 },
          { x: dx + 75, y: dy + 20 },
          { x: dx + 135, y: dy + 50 },
        ];
        page.drawLine({ start: pts[0], end: pts[1], thickness: 1.5, color: rgb(0.15, 0.39, 0.92) });
        page.drawLine({ start: pts[0], end: pts[2], thickness: 1.2, color: rgb(0.58, 0.64, 0.72) });
        page.drawLine({ start: pts[1], end: pts[3], thickness: 1.5, color: rgb(0.15, 0.39, 0.92) });
        page.drawLine({ start: pts[2], end: pts[3], thickness: 1.2, color: rgb(0.58, 0.64, 0.72) });
        pts.forEach((pt) => page.drawCircle({ x: pt.x, y: pt.y, size: 10, color: rgb(0.09, 0.14, 0.24) }));
      } else {
        [24, 48, 36, 72, 58, 88].forEach((h, i) => {
          page.drawRectangle({
            x: dx + i * 24,
            y: dy + 10,
            width: 16,
            height: h,
            color: rgb(0.15, 0.39, 0.92),
          });
        });
      }

      page.drawText(`Slide ${idx + 1} / ${slides.length}`, {
        x: mx + 24,
        y: my + 16,
        size: 10,
        font: fontReg,
        color: rgb(0.45, 0.51, 0.6),
      });
    });

    const bytes = await doc.save();
    await this.importPdfBytes(bytes, 'CS301_Algorithms_Lecture_Slides.pdf', { replaceDocument: true });
  }
}

export const projectManager = new ProjectManager();
