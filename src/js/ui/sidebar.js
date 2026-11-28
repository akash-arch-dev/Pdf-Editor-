import { bus, icon } from '../core/eventBus.js';
import { projectManager } from '../core/projectManager.js';
import { storage } from '../core/storageManager.js';
import { formatBytes, formatDim } from '../core/units.js';
import { pdfCache } from '../pdf/pdfDocument.js';
import { pageManager } from '../pdf/pageManager.js';
import { printLayout } from '../pdf/printLayout.js';
import { dialogs } from './dialogs.js';

class LeftSidebarController {
  constructor() {
    this.contentEl = document.getElementById('left-sidebar-content');
    this.sidebarEl = document.getElementById('left-sidebar');
    this.collapseBtn = document.getElementById('btn-collapse-left');
    this.activeTab = 'pages';
    this.draggedIds = [];
    this.thumbObserver = null;
    this.thumbScrollHandler = null;
    this.thumbRenderTicket = 0;
    this.onRequestOpenPdf = null;
    this.onRequestMergePdf = null;
  }

  init() {
    if (this.collapseBtn) {
      this.collapseBtn.replaceChildren(icon('PanelLeftClose'));
      this.collapseBtn.addEventListener('click', () => {
        const collapsed = this.sidebarEl.classList.toggle('is-collapsed');
        this.collapseBtn.replaceChildren(icon(collapsed ? 'PanelLeftOpen' : 'PanelLeftClose'));
      });
    }

    document.querySelectorAll('[data-left-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeTab = btn.dataset.leftTab;
        document.querySelectorAll('[data-left-tab]').forEach((b) => {
          const isAct = b === btn;
          b.classList.toggle('is-active', isAct);
          b.setAttribute('aria-selected', String(isAct));
        });
        this.render();
      });
    });

    bus.on('project:loaded', () => this.render());
    bus.on('document:pagesChanged', () => this.render());
    bus.on('document:activePageChanged', () => this._syncActiveStates());
    bus.on('document:selectionChanged', () => this._syncActiveStates());
    bus.on('projects:listChanged', () => {
      if (this.activeTab === 'projects') this.render();
    });
  }

  async render() {
    if (!this.contentEl) return;
    this.thumbRenderTicket++;
    if (this.thumbObserver) {
      this.thumbObserver.disconnect();
      this.thumbObserver = null;
    }
    if (this.thumbScrollHandler) {
      this.contentEl.removeEventListener('scroll', this.thumbScrollHandler);
      this.thumbScrollHandler = null;
    }

    if (this.activeTab === 'pages') this._renderPagesTab();
    else if (this.activeTab === 'projects') await this._renderProjectsTab();
    else this._renderInfoTab();
  }

  _renderPagesTab() {
    const project = projectManager.getProject();
    const pages = project?.pages || [];
    const ticket = this.thumbRenderTicket;
    this.contentEl.replaceChildren();

    const toolbar = document.createElement('div');
    toolbar.className = 'thumb-toolbar';

    const importBtn = document.createElement('button');
    importBtn.type = 'button';
    importBtn.className = 'btn btn-secondary btn-sm';
    importBtn.appendChild(icon('FileUp'));
    importBtn.appendChild(document.createTextNode('Import'));
    importBtn.addEventListener('click', () => this.onRequestOpenPdf?.());

    const mergeBtn = document.createElement('button');
    mergeBtn.type = 'button';
    mergeBtn.className = 'btn btn-secondary btn-sm';
    mergeBtn.appendChild(icon('Files'));
    mergeBtn.appendChild(document.createTextNode('Merge'));
    mergeBtn.addEventListener('click', () => this.onRequestMergePdf?.());

    const blankBtn = document.createElement('button');
    blankBtn.type = 'button';
    blankBtn.className = 'icon-btn';
    blankBtn.title = 'Insert Blank Page';
    blankBtn.appendChild(icon('FilePlus'));
    blankBtn.addEventListener('click', () => pageManager.insertBlankPage());

    toolbar.append(importBtn, mergeBtn, blankBtn);
    this.contentEl.appendChild(toolbar);

    if (!pages.length) {
      const msg = document.createElement('div');
      msg.className = 'info-banner';
      msg.textContent = 'No pages yet. Import a PDF or insert a blank/custom sheet to start.';
      this.contentEl.appendChild(msg);
      return;
    }

    const meta = document.createElement('div');
    meta.className = 'meta-line';
    meta.textContent = `${pages.length} page${pages.length === 1 ? '' : 's'} · Drag to reorder or drop onto Smart Print sheet`;
    this.contentEl.appendChild(meta);

    const list = document.createElement('div');
    list.className = 'thumb-list';
    this.contentEl.appendChild(list);

    const thumbJobs = new Map();
    const thumbQueue = [];
    let thumbWorkers = 0;
    const MAX_THUMB_WORKERS = 2;

    const runThumbJob = async (job) => {
      if (ticket !== this.thumbRenderTicket) return;
      job.state = 'rendering';
      try {
        const pg = projectManager.getPages()[job.idx];
        if (!pg) return;
        const rot = ((pg.rotation || 0) % 360 + 360) % 360;
        const dispW = rot === 90 || rot === 270 ? pg.heightPt : pg.widthPt;
        const scale = Math.min(0.32, 165 / Math.max(1, dispW));
        await pdfCache.renderPageToCanvas({ ...pg, _pageNumber: job.idx + 1 }, job.canvas, { scale, dpr: 1.5 });
        job.state = 'done';
      } catch (err) {
        console.warn(`Thumbnail render failed for page ${job.idx + 1}:`, err);
        job.state = 'error';
      }
    };

    const pumpThumbQueue = () => {
      if (ticket !== this.thumbRenderTicket) return;
      while (thumbWorkers < MAX_THUMB_WORKERS && thumbQueue.length > 0) {
        const job = thumbQueue.shift();
        if (!job || job.state === 'done' || job.state === 'rendering') continue;
        thumbWorkers++;
        runThumbJob(job).finally(() => {
          thumbWorkers--;
          pumpThumbQueue();
        });
      }
    };

    const enqueueThumb = (job, highPriority = false) => {
      if (!job || job.state === 'done' || job.state === 'rendering') return;
      if (job.state === 'queued') {
        if (highPriority) {
          const pos = thumbQueue.indexOf(job);
          if (pos > 0) {
            thumbQueue.splice(pos, 1);
            thumbQueue.unshift(job);
          }
        }
        return;
      }
      job.state = 'queued';
      if (highPriority) thumbQueue.unshift(job);
      else thumbQueue.push(job);
      pumpThumbQueue();
    };

    this.thumbObserver = new IntersectionObserver(
      (entries) => {
        if (ticket !== this.thumbRenderTicket) return;
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            const idx = Number(entry.target.dataset.pageIndex);
            const job = thumbJobs.get(idx);
            if (job) enqueueThumb(job, true);
          }
        });
      },
      { root: this.contentEl.clientHeight > 0 ? this.contentEl : null, rootMargin: '300px 0px' }
    );

    const selectedSet = new Set(project.selectedPageIds || []);

    pages.forEach((pg, idx) => {
      const card = document.createElement('div');
      card.className = `thumb-card ${idx === project.activePageIndex ? 'is-active' : ''} ${selectedSet.has(pg.id) ? 'is-selected' : ''}`;
      card.dataset.pageIndex = String(idx);
      card.dataset.pageId = pg.id;
      card.draggable = true;

      const wrap = document.createElement('div');
      wrap.className = 'thumb-preview-wrap';
      const canvas = document.createElement('canvas');
      wrap.appendChild(canvas);

      const rot = ((pg.rotation || 0) % 360 + 360) % 360;
      const dispW = rot === 90 || rot === 270 ? pg.heightPt : pg.widthPt;
      const dispH = rot === 90 || rot === 270 ? pg.widthPt : pg.heightPt;
      const orient = dispW > dispH ? 'L' : 'P';

      const footer = document.createElement('div');
      footer.className = 'thumb-meta';

      const label = document.createElement('span');
      label.className = 'mono';
      label.textContent = `${idx + 1} · ${orient}${rot ? ` · ${rot}°` : ''}`;

      const actions = document.createElement('div');
      actions.className = 'thumb-actions';

      const rotBtn = document.createElement('button');
      rotBtn.type = 'button';
      rotBtn.className = 'icon-btn';
      rotBtn.title = 'Rotate 90°';
      rotBtn.appendChild(icon('RotateCw'));
      rotBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pageManager.rotatePages(90, { pageIds: [pg.id] });
      });

      const dupBtn = document.createElement('button');
      dupBtn.type = 'button';
      dupBtn.className = 'icon-btn';
      dupBtn.title = 'Duplicate Page';
      dupBtn.appendChild(icon('Copy'));
      dupBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pageManager.duplicatePages([pg.id]);
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'icon-btn';
      delBtn.title = 'Delete Page';
      delBtn.appendChild(icon('Trash2'));
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pageManager.deletePages([pg.id]);
      });

      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'icon-btn mobile-only-btn';
      moreBtn.title = 'Page Actions';
      moreBtn.appendChild(icon('MoreVertical'));
      moreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const r = moreBtn.getBoundingClientRect();
        if (!selectedSet.has(pg.id)) pageManager.setActivePage(idx);
        dialogs.showContextMenu(r.left, r.bottom + 4, [
          { label: 'Rotate 90° Clockwise', onClick: () => pageManager.rotatePages(90) },
          { label: 'Move Up', disabled: idx === 0, onClick: () => pageManager.movePages([pg.id], Math.max(0, idx - 1)) },
          { label: 'Move Down', disabled: idx === pages.length - 1, onClick: () => pageManager.movePages([pg.id], Math.min(pages.length, idx + 2)) },
          { label: 'Duplicate Selected', onClick: () => pageManager.duplicatePages() },
          { label: 'Insert Blank Page After', onClick: () => pageManager.insertBlankPage(idx + 1) },
          'sep',
          { label: 'Place on Smart Print Sheet', onClick: () => { printLayout.addSourcePageToActiveSheet(pg.id); bus.emit('ui:closeDrawers'); } },
          {
            label: 'Crop & Extract Region to Smart Print...',
            onClick: () => { bus.emit('ui:closeDrawers'); printLayout.openCropStudio({ mode: 'extract', sourcePageId: pg.id }); },
          },
          { label: 'Extract Selected to PDF', onClick: () => pageManager.extractSelectedToPdf() },
          'sep',
          { label: 'Delete Selected', danger: true, onClick: () => pageManager.deletePages() },
        ]);
      });

      actions.append(rotBtn, dupBtn, delBtn, moreBtn);
      footer.append(label, actions);
      card.append(wrap, footer);

      card.addEventListener('click', (e) => {
        pageManager.setActivePage(idx, {
          toggleSelect: e.ctrlKey || e.metaKey,
          rangeSelect: e.shiftKey,
        });
        if (window.innerWidth <= 1024 && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
          bus.emit('ui:closeDrawers');
        }
      });

      card.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        if (!selectedSet.has(pg.id)) pageManager.setActivePage(idx);
        dialogs.showContextMenu(e.clientX, e.clientY, [
          { label: 'Rotate 90° Clockwise', onClick: () => pageManager.rotatePages(90) },
          { label: 'Rotate 180°', onClick: () => pageManager.rotatePages(180) },
          { label: 'Duplicate Selected', onClick: () => pageManager.duplicatePages() },
          { label: 'Insert Blank Page After', onClick: () => pageManager.insertBlankPage(idx + 1) },
          'sep',
          { label: 'Place on Smart Print Sheet', onClick: () => printLayout.addSourcePageToActiveSheet(pg.id) },
          {
            label: 'Crop & Extract Region to Smart Print...',
            onClick: () => printLayout.openCropStudio({ mode: 'extract', sourcePageId: pg.id }),
          },
          { label: 'Extract Selected to PDF', onClick: () => pageManager.extractSelectedToPdf() },
          'sep',
          { label: 'Delete Selected', danger: true, onClick: () => pageManager.deletePages() },
        ]);
      });

      // Drag and drop reordering + drag to Smart Print sheet
      card.addEventListener('dragstart', (e) => {
        const curSel = new Set(projectManager.getProject().selectedPageIds || []);
        this.draggedIds = curSel.has(pg.id) ? [...curSel] : [pg.id];
        e.dataTransfer.setData('text/studyprint-page-id', pg.id);
        e.dataTransfer.effectAllowed = 'copyMove';
      });

      card.addEventListener('dragover', (e) => {
        if (!this.draggedIds.length) return;
        e.preventDefault();
        const rect = card.getBoundingClientRect();
        const isTop = e.clientY < rect.top + rect.height / 2;
        card.classList.toggle('is-drag-over-top', isTop);
        card.classList.toggle('is-drag-over-bottom', !isTop);
      });

      card.addEventListener('dragleave', () => {
        card.classList.remove('is-drag-over-top', 'is-drag-over-bottom');
      });

      card.addEventListener('drop', (e) => {
        const isTop = card.classList.contains('is-drag-over-top');
        card.classList.remove('is-drag-over-top', 'is-drag-over-bottom');
        if (!this.draggedIds.length) return;
        e.preventDefault();
        pageManager.movePages(this.draggedIds, isTop ? idx : idx + 1);
        this.draggedIds = [];
      });

      list.appendChild(card);
      thumbJobs.set(idx, { idx, card, canvas, state: 'pending' });
      this.thumbObserver.observe(card);
    });

    // Seed visible/nearby thumbnails first, then gently queue the rest so every thumbnail renders
    const activeIdx = Math.max(0, Math.min(project.activePageIndex || 0, pages.length - 1));
    const orderedThumbJobs = [...thumbJobs.values()].sort(
      (a, b) => Math.abs(a.idx - activeIdx) - Math.abs(b.idx - activeIdx)
    );
    orderedThumbJobs.slice(0, 8).forEach((job) => enqueueThumb(job, false));
    setTimeout(() => {
      if (ticket !== this.thumbRenderTicket) return;
      orderedThumbJobs.forEach((job) => {
        if (job.state === 'pending') enqueueThumb(job, false);
      });
    }, 120);

    let thumbScrollTimer = null;
    this.thumbScrollHandler = () => {
      if (ticket !== this.thumbRenderTicket) return;
      clearTimeout(thumbScrollTimer);
      thumbScrollTimer = setTimeout(() => {
        const rootRect = this.contentEl.getBoundingClientRect();
        for (const job of thumbJobs.values()) {
          if (job.state === 'pending' || job.state === 'queued') {
            const r = job.card.getBoundingClientRect();
            if (r.bottom >= rootRect.top - 300 && r.top <= rootRect.bottom + 300) {
              enqueueThumb(job, true);
            }
          }
        }
      }, 40);
    };
    this.contentEl.addEventListener('scroll', this.thumbScrollHandler);
  }

  _syncActiveStates() {
    if (this.activeTab !== 'pages' || !this.contentEl) return;
    const project = projectManager.getProject();
    if (!project) return;
    const selectedSet = new Set(project.selectedPageIds || []);
    this.contentEl.querySelectorAll('.thumb-card').forEach((card) => {
      const idx = Number(card.dataset.pageIndex);
      const id = card.dataset.pageId;
      card.classList.toggle('is-active', idx === project.activePageIndex);
      card.classList.toggle('is-selected', selectedSet.has(id));
    });
  }

  async _renderProjectsTab() {
    this.contentEl.replaceChildren();
    const cur = projectManager.getProject();

    const row = document.createElement('div');
    row.className = 'field-row';

    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'btn btn-primary btn-sm';
    newBtn.textContent = 'New Project';
    newBtn.addEventListener('click', async () => {
      const name = await dialogs.promptText({
        title: 'Create New Project',
        label: 'Project Name',
        initial: 'Lecture Notes Workspace',
      });
      if (name) await projectManager.createNewProject(name);
    });

    const saveAsBtn = document.createElement('button');
    saveAsBtn.type = 'button';
    saveAsBtn.className = 'btn btn-secondary btn-sm';
    saveAsBtn.textContent = 'Save As...';
    saveAsBtn.addEventListener('click', async () => {
      const name = await dialogs.promptText({
        title: 'Save Project As',
        label: 'New Project Name',
        initial: `${cur?.name || 'Project'} (Copy)`,
      });
      if (name) await projectManager.saveAsNewProject(name);
    });

    row.append(newBtn, saveAsBtn);
    this.contentEl.appendChild(row);

    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'btn btn-secondary btn-sm';
    renameBtn.textContent = `Rename "${cur?.name || ''}"`;
    renameBtn.addEventListener('click', async () => {
      const name = await dialogs.promptText({
        title: 'Rename Project',
        label: 'Project Name',
        initial: cur?.name || '',
      });
      if (name) await projectManager.renameProject(name);
    });
    this.contentEl.appendChild(renameBtn);

    const heading = document.createElement('div');
    heading.className = 'panel-section-title';
    heading.textContent = 'Saved Local Projects (IndexedDB)';
    this.contentEl.appendChild(heading);

    const projects = await storage.listProjects();
    projects.forEach((p) => {
      const item = document.createElement('div');
      item.className = `project-item ${p.id === cur?.id ? 'is-current' : ''}`;

      const info = document.createElement('div');
      info.className = 'project-item-info';

      const name = document.createElement('div');
      name.className = 'project-item-name';
      name.textContent = p.name;

      const meta = document.createElement('div');
      meta.className = 'meta-line';
      meta.textContent = `${p.pages?.length || 0} pages · ${new Date(p.updatedAt || Date.now()).toLocaleDateString()}`;

      info.append(name, meta);

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'icon-btn';
      del.title = 'Delete Project';
      del.appendChild(icon('Trash2'));
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        projectManager.deleteProjectById(p.id);
      });

      item.append(info, del);
      item.addEventListener('click', () => {
        if (p.id !== cur?.id) projectManager.openProjectById(p.id);
      });
      this.contentEl.appendChild(item);
    });
  }

  _renderInfoTab() {
    this.contentEl.replaceChildren();
    const project = projectManager.getProject();
    if (!project) return;

    const pages = project.pages || [];
    const active = projectManager.getActivePage();
    const files = Object.values(project.sourceFiles || {});
    const totalBytes = files.reduce((s, f) => s + (f.sizeBytes || 0), 0);

    const table = document.createElement('table');
    table.className = 'stat-table';
    [
      ['Project Name', project.name],
      ['Total Pages', String(pages.length)],
      ['Imported Sources', `${files.length} PDF${files.length === 1 ? '' : 's'}`],
      ['Source File Size', formatBytes(totalBytes)],
      ['Active Page Size', active ? `${formatDim(active.widthPt, 'mm')} × ${formatDim(active.heightPt, 'mm')}` : '—'],
      ['Active Page Annotations', active ? String((active.annotations || []).length) : '0'],
    ].forEach(([k, v]) => {
      const tr = document.createElement('tr');
      const td1 = document.createElement('td');
      td1.textContent = k;
      const td2 = document.createElement('td');
      td2.textContent = v;
      tr.append(td1, td2);
      table.appendChild(tr);
    });

    this.contentEl.appendChild(table);

    if (files.length) {
      const secTitle = document.createElement('div');
      secTitle.className = 'panel-section-title';
      secTitle.textContent = 'Source PDF Files';
      this.contentEl.appendChild(secTitle);

      files.forEach((f) => {
        const row = document.createElement('div');
        row.className = 'info-banner';
        row.textContent = `${f.name} · ${f.numPages} pages · ${formatBytes(f.sizeBytes)}`;
        this.contentEl.appendChild(row);
      });
    }
  }
}

export const leftSidebar = new LeftSidebarController();
