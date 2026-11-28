import { bus } from '../core/eventBus.js';
import { history } from '../core/historyManager.js';
import { projectManager } from '../core/projectManager.js';
import { deepClone, getPresetDimensions, uid } from '../core/units.js';
import { exportDocumentPdf, triggerPdfDownload } from './pdfExporter.js';

class PageManager {
  _commit(label, beforePages, mutateFn) {
    const project = projectManager.getProject();
    if (!project) return;
    mutateFn(project);
    project.activePageIndex = Math.max(0, Math.min(project.activePageIndex, Math.max(0, project.pages.length - 1)));
    const validIds = new Set(project.pages.map((p) => p.id));
    project.selectedPageIds = (project.selectedPageIds || []).filter((id) => validIds.has(id));
    if (project.selectedPageIds.length === 0 && project.pages.length > 0) {
      project.selectedPageIds = [project.pages[project.activePageIndex].id];
    }
    history.push('document', label, beforePages, project.pages);
    projectManager.scheduleAutoSave();
    bus.emit('document:pagesChanged', { pages: project.pages });
    bus.emit('document:activePageChanged', { index: project.activePageIndex });
  }

  applyHistorySnapshot(pagesSnapshot) {
    const project = projectManager.getProject();
    if (!project) return;
    project.pages = deepClone(pagesSnapshot);
    project.activePageIndex = Math.max(0, Math.min(project.activePageIndex, Math.max(0, project.pages.length - 1)));
    project.selectedPageIds = project.pages[project.activePageIndex] ? [project.pages[project.activePageIndex].id] : [];
    projectManager.scheduleAutoSave();
    bus.emit('document:pagesChanged', { pages: project.pages });
    bus.emit('document:activePageChanged', { index: project.activePageIndex });
  }

  setActivePage(index, { toggleSelect = false, rangeSelect = false } = {}) {
    const project = projectManager.getProject();
    if (!project || !project.pages.length) return;
    const clamped = Math.max(0, Math.min(index, project.pages.length - 1));
    const page = project.pages[clamped];

    if (rangeSelect && project.pages[project.activePageIndex]) {
      const start = Math.min(project.activePageIndex, clamped);
      const end = Math.max(project.activePageIndex, clamped);
      const rangeIds = project.pages.slice(start, end + 1).map((p) => p.id);
      const merged = new Set([...(project.selectedPageIds || []), ...rangeIds]);
      project.selectedPageIds = [...merged];
    } else if (toggleSelect) {
      const set = new Set(project.selectedPageIds || []);
      if (set.has(page.id) && set.size > 1) set.delete(page.id);
      else set.add(page.id);
      project.selectedPageIds = [...set];
    } else {
      project.selectedPageIds = [page.id];
    }

    project.activePageIndex = clamped;
    bus.emit('document:activePageChanged', { index: clamped });
    bus.emit('document:selectionChanged', { selectedIds: project.selectedPageIds });
  }

  selectAllPages() {
    const project = projectManager.getProject();
    if (!project) return;
    project.selectedPageIds = project.pages.map((p) => p.id);
    bus.emit('document:selectionChanged', { selectedIds: project.selectedPageIds });
  }

  getSelectedPages() {
    const project = projectManager.getProject();
    if (!project) return [];
    const set = new Set(project.selectedPageIds || []);
    const selected = project.pages.filter((p) => set.has(p.id));
    if (selected.length === 0 && project.pages[project.activePageIndex]) {
      return [project.pages[project.activePageIndex]];
    }
    return selected;
  }

  insertBlankPage(position = null, preset = 'A4', orientation = 'portrait') {
    const project = projectManager.getProject();
    if (!project) return;
    const before = deepClone(project.pages);
    const active = projectManager.getActivePage();
    const dims = active
      ? { widthPt: active.widthPt, heightPt: active.heightPt }
      : getPresetDimensions(preset, orientation);

    const newPage = {
      id: uid('pg'),
      type: 'blank',
      sourceFileId: null,
      sourcePageIndex: null,
      widthPt: dims.widthPt,
      heightPt: dims.heightPt,
      originalWidthPt: dims.widthPt,
      originalHeightPt: dims.heightPt,
      rotation: 0,
      resizeMode: 'fit',
      annotations: [],
    };

    const insertIdx = position !== null ? position : project.pages.length ? project.activePageIndex + 1 : 0;
    this._commit('Insert blank page', before, (p) => {
      p.pages.splice(insertIdx, 0, newPage);
      p.activePageIndex = insertIdx;
      p.selectedPageIds = [newPage.id];
    });
    return newPage;
  }

  insertCustomSheet(sheetConfig, { position = null, widthPt, heightPt } = {}) {
    const project = projectManager.getProject();
    if (!project) return;
    const before = deepClone(project.pages);
    const a4 = getPresetDimensions('A4', 'portrait');
    const newPage = {
      id: uid('pg'),
      type: 'custom-sheet',
      sourceFileId: null,
      sourcePageIndex: null,
      widthPt: widthPt || a4.widthPt,
      heightPt: heightPt || a4.heightPt,
      originalWidthPt: widthPt || a4.widthPt,
      originalHeightPt: heightPt || a4.heightPt,
      rotation: 0,
      resizeMode: 'fit',
      sheetConfig: deepClone(sheetConfig),
      annotations: [],
    };

    const insertIdx = position !== null ? position : project.pages.length ? project.activePageIndex + 1 : 0;
    this._commit('Insert custom sheet', before, (p) => {
      p.pages.splice(insertIdx, 0, newPage);
      p.activePageIndex = insertIdx;
      p.selectedPageIds = [newPage.id];
    });
    return newPage;
  }

  insertDrawingAsPage(dataUrl, widthPt, heightPt, position = null) {
    const project = projectManager.getProject();
    if (!project) return;
    const before = deepClone(project.pages);
    const newPage = {
      id: uid('pg'),
      type: 'drawing-page',
      sourceFileId: null,
      sourcePageIndex: null,
      widthPt,
      heightPt,
      originalWidthPt: widthPt,
      originalHeightPt: heightPt,
      rotation: 0,
      resizeMode: 'fit',
      drawingDataUrl: dataUrl,
      annotations: [],
    };
    const insertIdx = position !== null ? position : project.pages.length ? project.activePageIndex + 1 : 0;
    this._commit('Convert drawing to page', before, (p) => {
      p.pages.splice(insertIdx, 0, newPage);
      p.activePageIndex = insertIdx;
      p.selectedPageIds = [newPage.id];
    });
    return newPage;
  }

  duplicatePages(pageIds = null) {
    const project = projectManager.getProject();
    if (!project || !project.pages.length) return;
    const ids = new Set(pageIds || this.getSelectedPages().map((p) => p.id));
    if (!ids.size) return;

    const before = deepClone(project.pages);
    this._commit('Duplicate pages', before, (p) => {
      const next = [];
      let lastInsertedIdx = p.activePageIndex;
      p.pages.forEach((pg) => {
        next.push(pg);
        if (ids.has(pg.id)) {
          const copy = deepClone(pg);
          copy.id = uid('pg');
          copy.annotations = (copy.annotations || []).map((a) => ({ ...a, id: uid('ann') }));
          next.push(copy);
          lastInsertedIdx = next.length - 1;
        }
      });
      p.pages = next;
      p.activePageIndex = lastInsertedIdx;
    });
  }

  deletePages(pageIds = null) {
    const project = projectManager.getProject();
    if (!project || !project.pages.length) return;
    const ids = new Set(pageIds || this.getSelectedPages().map((p) => p.id));
    if (!ids.size) return;

    const before = deepClone(project.pages);
    this._commit('Delete pages', before, (p) => {
      p.pages = p.pages.filter((pg) => !ids.has(pg.id));
      if (p.pages.length === 0) {
        p.activePageIndex = 0;
        p.selectedPageIds = [];
      } else {
        p.activePageIndex = Math.min(p.activePageIndex, p.pages.length - 1);
        p.selectedPageIds = [p.pages[p.activePageIndex].id];
      }
    });
  }

  movePages(draggedIds, targetIndex) {
    const project = projectManager.getProject();
    if (!project || !project.pages.length) return;
    const idSet = new Set(draggedIds);
    const moving = project.pages.filter((p) => idSet.has(p.id));
    if (!moving.length) return;

    const before = deepClone(project.pages);
    const remaining = project.pages.filter((p) => !idSet.has(p.id));

    // Adjust targetIndex relative to remaining array
    let removedBeforeTarget = 0;
    for (let i = 0; i < Math.min(targetIndex, project.pages.length); i++) {
      if (idSet.has(project.pages[i].id)) removedBeforeTarget++;
    }
    const insertIdx = Math.max(0, Math.min(remaining.length, targetIndex - removedBeforeTarget));

    this._commit('Reorder pages', before, (p) => {
      remaining.splice(insertIdx, 0, ...moving);
      p.pages = remaining;
      p.activePageIndex = insertIdx;
      p.selectedPageIds = moving.map((m) => m.id);
    });
  }

  rotatePages(deltaDeg, { all = false, pageIds = null } = {}) {
    const project = projectManager.getProject();
    if (!project || !project.pages.length) return;
    const targetIds = all
      ? new Set(project.pages.map((p) => p.id))
      : new Set(pageIds || this.getSelectedPages().map((p) => p.id));

    const before = deepClone(project.pages);
    this._commit(all ? `Rotate all pages ${deltaDeg}°` : `Rotate page ${deltaDeg}°`, before, (p) => {
      p.pages.forEach((pg) => {
        if (targetIds.has(pg.id)) {
          pg.rotation = (((pg.rotation || 0) + deltaDeg) % 360 + 360) % 360;
        }
      });
    });
  }

  setOrientation(orientation, { all = false, pageIds = null } = {}) {
    const project = projectManager.getProject();
    if (!project || !project.pages.length) return;
    const targetIds = all
      ? new Set(project.pages.map((p) => p.id))
      : new Set(pageIds || this.getSelectedPages().map((p) => p.id));

    const before = deepClone(project.pages);
    this._commit(`Set orientation to ${orientation}`, before, (p) => {
      p.pages.forEach((pg) => {
        if (!targetIds.has(pg.id)) return;
        const rot = ((pg.rotation || 0) % 360 + 360) % 360;
        const dispW = rot === 90 || rot === 270 ? pg.heightPt : pg.widthPt;
        const dispH = rot === 90 || rot === 270 ? pg.widthPt : pg.heightPt;
        const isCurrentlyLandscape = dispW > dispH;
        if ((orientation === 'landscape' && !isCurrentlyLandscape) || (orientation === 'portrait' && isCurrentlyLandscape)) {
          const tmp = pg.widthPt;
          pg.widthPt = pg.heightPt;
          pg.heightPt = tmp;
        }
      });
    });
  }

  resizePages({ widthPt, heightPt, resizeMode = 'fit', all = false, pageIds = null }) {
    const project = projectManager.getProject();
    if (!project || !project.pages.length) return;
    const targetIds = all
      ? new Set(project.pages.map((p) => p.id))
      : new Set(pageIds || this.getSelectedPages().map((p) => p.id));

    const before = deepClone(project.pages);
    this._commit('Resize pages', before, (p) => {
      p.pages.forEach((pg) => {
        if (!targetIds.has(pg.id)) return;
        pg.widthPt = Math.max(72, widthPt);
        pg.heightPt = Math.max(72, heightPt);
        pg.rotation = 0;
        pg.resizeMode = resizeMode;
      });
    });
  }

  async extractSelectedToPdf() {
    const selected = this.getSelectedPages();
    if (!selected.length) return;
    const bytes = await exportDocumentPdf(selected);
    const name = `${projectManager.getProject().name}_extracted_${selected.length}p.pdf`;
    triggerPdfDownload(bytes, name);
  }

  async splitDocument({ mode = 'every', everyN = 1, rangesText = '' } = {}) {
    const project = projectManager.getProject();
    if (!project || !project.pages.length) return 0;

    const total = project.pages.length;
    const groups = [];

    if (mode === 'every') {
      const step = Math.max(1, Number(everyN) || 1);
      for (let i = 0; i < total; i += step) {
        groups.push(project.pages.slice(i, i + step));
      }
    } else {
      // Parse comma-separated ranges like "1-3, 4-6, 7"
      const parts = String(rangesText)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const part of parts) {
        if (part.includes('-')) {
          const [a, b] = part.split('-').map((n) => parseInt(n.trim(), 10));
          if (Number.isFinite(a) && Number.isFinite(b)) {
            const start = Math.max(1, Math.min(a, b));
            const end = Math.min(total, Math.max(a, b));
            if (start <= end) groups.push(project.pages.slice(start - 1, end));
          }
        } else {
          const idx = parseInt(part, 10);
          if (Number.isFinite(idx) && idx >= 1 && idx <= total) {
            groups.push([project.pages[idx - 1]]);
          }
        }
      }
    }

    for (let i = 0; i < groups.length; i++) {
      if (!groups[i].length) continue;
      const bytes = await exportDocumentPdf(groups[i]);
      triggerPdfDownload(bytes, `${project.name}_part_${i + 1}.pdf`);
    }
    return groups.length;
  }
}

export const pageManager = new PageManager();
