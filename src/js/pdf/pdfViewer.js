import { bus, icon } from '../core/eventBus.js';
import { projectManager } from '../core/projectManager.js';
import { attachElementPinchZoom } from '../core/touchGestures.js';
import { pdfCache } from './pdfDocument.js';
import { pageManager } from './pageManager.js';

class PDFViewer {
  constructor() {
    this.container = null;
    this.scrollArea = null;
    this.zoom = 1.0;
    this.viewMode = 'scroll'; // 'scroll' | 'single'
    this.handToolActive = false;
    this.spacePressed = false;
    this.renderTicket = 0;
    this.zoomDebounce = null;
    this.annotationController = null;
    this.pageObserver = null;
    this.onOpenFileClick = null;
    this.onLoadSampleClick = null;
    this.onCreateSheetClick = null;
  }

  mount(container, annotationController) {
    this.container = container;
    this.annotationController = annotationController;
    this._bindGlobalEvents();
    this.render();
  }

  _bindGlobalEvents() {
    bus.on('project:loaded', () => this.render());
    bus.on('document:pagesChanged', () => this.render());
    bus.on('document:activePageChanged', ({ index, fromImport } = {}) => {
      if (fromImport && this.viewMode === 'scroll') {
        this._syncBottomBar();
        return;
      }
      if (this.viewMode === 'single') {
        this.render();
      } else {
        this._scrollToPage(index);
        this._attachAnnotationOverlayToPage(index);
      }
      this._syncBottomBar();
    });

    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && !this._isTypingTarget(e.target)) {
        if (!this.spacePressed) {
          this.spacePressed = true;
          this._updatePanCursor();
        }
      }
    });

    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') {
        this.spacePressed = false;
        this._updatePanCursor();
      }
    });
  }

  _isTypingTarget(el) {
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  }

  setViewMode(mode) {
    this.viewMode = mode === 'scroll' ? 'scroll' : 'single';
    this.render();
  }

  setHandTool(active) {
    this.handToolActive = !!active;
    this._updatePanCursor();
    bus.emit('viewer:handToolChanged', this.handToolActive);
  }

  _updatePanCursor() {
    if (!this.scrollArea) return;
    const panMode = this.handToolActive || this.spacePressed;
    this.scrollArea.classList.toggle('is-panning', panMode);
    if (this.annotationController) {
      this.annotationController.setPassThrough(panMode);
    }
  }

  setZoom(nextZoom) {
    this.zoom = Math.max(0.25, Math.min(4.0, Number(nextZoom) || 1));
    this._syncBottomBar();
    bus.emit('viewer:zoomChanged', this.zoom);
    clearTimeout(this.zoomDebounce);
    this.zoomDebounce = setTimeout(() => {
      this.render();
    }, 80);
  }

  zoomIn() {
    this.setZoom(Math.round((this.zoom + 0.15) * 100) / 100);
  }

  zoomOut() {
    this.setZoom(Math.round((this.zoom - 0.15) * 100) / 100);
  }

  fitWidth() {
    const page = projectManager.getActivePage();
    if (!page || !this.scrollArea) return;
    const rot = ((page.rotation || 0) % 360 + 360) % 360;
    const dispW = rot === 90 || rot === 270 ? page.heightPt : page.widthPt;
    const padX = window.innerWidth <= 768 ? 24 : 80;
    const availW = Math.max(180, this.scrollArea.clientWidth - padX);
    this.setZoom(availW / dispW);
  }

  fitPage() {
    const page = projectManager.getActivePage();
    if (!page || !this.scrollArea) return;
    const rot = ((page.rotation || 0) % 360 + 360) % 360;
    const dispW = rot === 90 || rot === 270 ? page.heightPt : page.widthPt;
    const dispH = rot === 90 || rot === 270 ? page.widthPt : page.heightPt;
    const padX = window.innerWidth <= 768 ? 24 : 80;
    const padY = window.innerWidth <= 768 ? 64 : 110;
    const availW = Math.max(180, this.scrollArea.clientWidth - padX);
    const availH = Math.max(180, this.scrollArea.clientHeight - padY);
    this.setZoom(Math.min(availW / dispW, availH / dispH));
  }

  toggleFullscreen() {
    const shell = document.getElementById('app');
    if (!shell) return;
    shell.classList.toggle('is-fullscreen');
    const isFs = shell.classList.contains('is-fullscreen');
    bus.emit('viewer:fullscreenChanged', isFs);
    setTimeout(() => this.fitPage(), 120);
  }

  async render() {
    if (!this.container) return;
    const ticket = ++this.renderTicket;
    if (this.pageObserver) {
      this.pageObserver.disconnect();
      this.pageObserver = null;
    }

    const pages = projectManager.getPages();
    const project = projectManager.getProject();

    this.container.replaceChildren();

    if (!pages.length) {
      this.scrollArea = null;
      this._renderEmptyState();
      return;
    }

    const scrollArea = document.createElement('div');
    scrollArea.className = 'pdf-scroll-area';
    this.scrollArea = scrollArea;
    this._setupPanAndWheel(scrollArea);
    this.container.appendChild(scrollArea);

    const activeIdx = Math.max(0, Math.min(project.activePageIndex, pages.length - 1));
    const indicesToRender =
      this.viewMode === 'single' ? [activeIdx] : pages.map((_, idx) => idx);

    const jobsByIndex = new Map();

    // 1. Mount ALL page frames synchronously so scroll height & every page exist immediately
    for (const idx of indicesToRender) {
      const pageRec = { ...pages[idx], _pageNumber: idx + 1 };

      const frame = document.createElement('div');
      frame.className = 'pdf-page-frame';
      frame.dataset.pageIndex = String(idx);
      frame.dataset.pageId = pageRec.id;

      const rot = ((pageRec.rotation || 0) % 360 + 360) % 360;
      const dispW = rot === 90 || rot === 270 ? pageRec.heightPt : pageRec.widthPt;
      const dispH = rot === 90 || rot === 270 ? pageRec.widthPt : pageRec.heightPt;
      const cssW = Math.max(1, Math.round(dispW * this.zoom));
      const cssH = Math.max(1, Math.round(dispH * this.zoom));
      frame.style.width = `${cssW}px`;
      frame.style.height = `${cssH}px`;

      const canvas = document.createElement('canvas');
      canvas.className = 'pdf-render-canvas';
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      frame.appendChild(canvas);

      const statusOverlay = document.createElement('div');
      statusOverlay.className = 'pdf-page-status';
      statusOverlay.textContent = `Rendering page ${idx + 1}...`;
      frame.appendChild(statusOverlay);

      const annHost = document.createElement('div');
      annHost.className = 'pdf-annotation-host';
      frame.appendChild(annHost);

      const caption = document.createElement('div');
      caption.className = 'pdf-page-caption';
      caption.textContent = `Page ${idx + 1} · ${Math.round(dispW)} × ${Math.round(dispH)} pt`;
      frame.appendChild(caption);

      frame.addEventListener('pointerdown', () => {
        if (this.viewMode === 'scroll' && project.activePageIndex !== idx) {
          pageManager.setActivePage(idx);
        }
      });

      scrollArea.appendChild(frame);

      if (idx === activeIdx && this.annotationController) {
        this.annotationController.attachToHost(annHost, pageRec, this.zoom);
      } else if (this.annotationController && (pageRec.annotations || []).length > 0) {
        this.annotationController.renderStaticPreview(annHost, pageRec, this.zoom);
      }

      jobsByIndex.set(idx, {
        idx,
        pageRec,
        frame,
        canvas,
        statusOverlay,
        state: 'pending', // 'pending' | 'queued' | 'rendering' | 'done' | 'error'
      });
    }

    this._renderBottomBar();
    this._updatePanCursor();

    if (this.viewMode === 'scroll' && activeIdx > 0) {
      this._scrollToPage(activeIdx);
    }

    // 2. Run a bounded concurrency priority queue + IntersectionObserver + scroll fallback
    // so visible pages render first AND every remaining page renders reliably without dropping or crashing.
    const queue = [];
    let activeWorkers = 0;
    const MAX_WORKERS = 2;

    const renderJob = async (job) => {
      if (ticket !== this.renderTicket) return;
      job.state = 'rendering';
      try {
        await pdfCache.renderPageToCanvas(job.pageRec, job.canvas, { scale: this.zoom });
        if (ticket !== this.renderTicket) return;
        job.state = 'done';
        job.statusOverlay.remove();
      } catch (err) {
        console.error(`Failed rendering page ${job.idx + 1}:`, err);
        if (ticket !== this.renderTicket) return;
        job.state = 'error';
        job.statusOverlay.className = 'pdf-page-status is-error';
        job.statusOverlay.replaceChildren();
        const msg = document.createElement('span');
        msg.textContent = `Page ${job.idx + 1} failed to render (${err?.message || 'error'})`;
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'btn btn-secondary btn-sm';
        retryBtn.textContent = 'Retry Page';
        retryBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          job.statusOverlay.className = 'pdf-page-status';
          job.statusOverlay.textContent = `Retrying page ${job.idx + 1}...`;
          enqueueJob(job, true);
        });
        job.statusOverlay.append(msg, retryBtn);
      }
    };

    const pumpQueue = () => {
      if (ticket !== this.renderTicket) return;
      while (activeWorkers < MAX_WORKERS && queue.length > 0) {
        const job = queue.shift();
        if (!job || job.state === 'done' || job.state === 'rendering') continue;
        activeWorkers++;
        renderJob(job).finally(() => {
          activeWorkers--;
          pumpQueue();
        });
      }
    };

    const enqueueJob = (job, highPriority = false) => {
      if (!job || job.state === 'done' || job.state === 'rendering') return;
      if (job.state === 'queued') {
        if (highPriority) {
          const pos = queue.indexOf(job);
          if (pos > 0) {
            queue.splice(pos, 1);
            queue.unshift(job);
          }
        }
        return;
      }
      job.state = 'queued';
      if (highPriority) {
        queue.unshift(job);
      } else {
        queue.push(job);
      }
      pumpQueue();
    };

    // Prioritize active page and surrounding pages first, then queue all remaining pages in background
    const orderedJobs = [...jobsByIndex.values()].sort(
      (a, b) => Math.abs(a.idx - activeIdx) - Math.abs(b.idx - activeIdx)
    );

    // Observe visibility to promote scrolled-to pages to the front of the queue
    this.pageObserver = new IntersectionObserver(
      (entries) => {
        if (ticket !== this.renderTicket) return;
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const idx = Number(entry.target.dataset.pageIndex);
            const job = jobsByIndex.get(idx);
            if (job) enqueueJob(job, true);
          }
        }
      },
      {
        root: scrollArea.clientHeight > 0 ? scrollArea : null,
        rootMargin: '500px 0px',
      }
    );

    orderedJobs.forEach((job, orderIdx) => {
      this.pageObserver?.observe(job.frame);
      if (orderIdx < 6) {
        enqueueJob(job, false);
      }
    });

    // Also enqueue the rest of the pages gently so even pages scrolled via jump or offscreen are guaranteed loaded
    const scheduleRemaining = () => {
      if (ticket !== this.renderTicket) return;
      for (const job of orderedJobs) {
        if (job.state === 'pending') {
          enqueueJob(job, false);
        }
      }
    };
    setTimeout(scheduleRemaining, 60);

    // Scroll fallback in case IntersectionObserver misses rapid programmatic jumps
    let scrollTimer = null;
    scrollArea.addEventListener('scroll', () => {
      if (ticket !== this.renderTicket) return;
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        const viewRect = scrollArea.getBoundingClientRect();
        for (const job of jobsByIndex.values()) {
          if (job.state === 'pending' || job.state === 'queued') {
            const r = job.frame.getBoundingClientRect();
            if (r.bottom >= viewRect.top - 500 && r.top <= viewRect.bottom + 500) {
              enqueueJob(job, true);
            }
          }
        }
      }, 40);
    });
  }

  _attachAnnotationOverlayToPage(activeIdx) {
    if (!this.scrollArea || !this.annotationController) return;
    const frames = this.scrollArea.querySelectorAll('.pdf-page-frame');
    const pages = projectManager.getPages();
    frames.forEach((frame) => {
      const idx = Number(frame.dataset.pageIndex);
      const host = frame.querySelector('.pdf-annotation-host');
      const pageRec = pages[idx];
      if (!host || !pageRec) return;
      if (idx === activeIdx) {
        this.annotationController.attachToHost(host, pageRec, this.zoom);
      } else {
        this.annotationController.renderStaticPreview(host, pageRec, this.zoom);
      }
    });
  }

  _scrollToPage(index) {
    if (!this.scrollArea) return;
    const frame = this.scrollArea.querySelector(`.pdf-page-frame[data-page-index="${index}"]`);
    if (frame) {
      frame.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  _setupPanAndWheel(scrollArea) {
    let panning = false;
    let startX = 0;
    let startY = 0;
    let startLeft = 0;
    let startTop = 0;

    scrollArea.addEventListener('pointerdown', (e) => {
      if (!(this.handToolActive || this.spacePressed || e.button === 1)) return;
      panning = true;
      startX = e.clientX;
      startY = e.clientY;
      startLeft = scrollArea.scrollLeft;
      startTop = scrollArea.scrollTop;
      scrollArea.setPointerCapture(e.pointerId);
      e.preventDefault();
    });

    scrollArea.addEventListener('pointermove', (e) => {
      if (!panning) return;
      scrollArea.scrollLeft = startLeft - (e.clientX - startX);
      scrollArea.scrollTop = startTop - (e.clientY - startY);
    });

    const endPan = () => {
      panning = false;
    };
    scrollArea.addEventListener('pointerup', endPan);
    scrollArea.addEventListener('pointercancel', endPan);

    scrollArea.addEventListener(
      'wheel',
      (e) => {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          const delta = e.deltaY < 0 ? 0.1 : -0.1;
          this.setZoom(this.zoom + delta);
        }
      },
      { passive: false }
    );

    attachElementPinchZoom({
      element: scrollArea,
      getZoom: () => this.zoom,
      setZoom: (next) => this.setZoom(next),
      minZoom: 0.25,
      maxZoom: 4.0,
    });
  }

  _renderEmptyState() {
    const empty = document.createElement('div');
    empty.className = 'empty-state';

    const title = document.createElement('h2');
    title.textContent = 'Prepare Lecture Slides & Study Notes';

    const desc = document.createElement('p');
    desc.textContent =
      'Import any PDF locally in your browser to annotate pages, rearrange slides into paper-efficient A4 sheets, draw diagrams, or build custom study paper.';

    const actions = document.createElement('div');
    actions.className = 'empty-actions';

    const btnOpen = document.createElement('button');
    btnOpen.type = 'button';
    btnOpen.className = 'btn btn-primary';
    btnOpen.appendChild(icon('FileUp'));
    btnOpen.appendChild(document.createTextNode('Import PDF'));
    btnOpen.addEventListener('click', () => this.onOpenFileClick?.());

    const btnSample = document.createElement('button');
    btnSample.type = 'button';
    btnSample.className = 'btn btn-secondary';
    btnSample.appendChild(icon('BookOpen'));
    btnSample.appendChild(document.createTextNode('Load Sample Lecture Slides'));
    btnSample.addEventListener('click', () => this.onLoadSampleClick?.());

    const btnBlank = document.createElement('button');
    btnBlank.type = 'button';
    btnBlank.className = 'btn btn-secondary';
    btnBlank.appendChild(icon('FilePlus'));
    btnBlank.appendChild(document.createTextNode('New Custom Sheet'));
    btnBlank.addEventListener('click', () => this.onCreateSheetClick?.());

    actions.append(btnOpen, btnSample, btnBlank);

    const dropHint = document.createElement('div');
    dropHint.className = 'dropzone-hint';
    dropHint.textContent = 'Drop a PDF file anywhere in this workspace to open it locally (0% uploaded to servers)';

    empty.append(title, desc, actions, dropHint);
    this.container.appendChild(empty);
  }

  _renderBottomBar() {
    const project = projectManager.getProject();
    if (!project || !project.pages.length) return;

    const bar = document.createElement('div');
    bar.className = 'viewer-bottom-bar';
    bar.id = 'viewer-bottom-bar';

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'icon-btn';
    prevBtn.title = 'Previous Page';
    prevBtn.appendChild(icon('ChevronLeft'));
    prevBtn.addEventListener('click', () => pageManager.setActivePage(project.activePageIndex - 1));

    const pageInput = document.createElement('input');
    pageInput.type = 'number';
    pageInput.min = '1';
    pageInput.max = String(project.pages.length);
    pageInput.value = String(project.activePageIndex + 1);
    pageInput.className = 'input input-mono page-jump-input';
    pageInput.title = 'Current Page';
    pageInput.addEventListener('change', () => {
      const n = parseInt(pageInput.value, 10);
      if (Number.isFinite(n)) pageManager.setActivePage(n - 1);
    });

    const totalSpan = document.createElement('span');
    totalSpan.className = 'mono';
    totalSpan.style.fontSize = '11.5px';
    totalSpan.style.color = 'var(--text-secondary)';
    totalSpan.textContent = `/ ${project.pages.length}`;

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'icon-btn';
    nextBtn.title = 'Next Page';
    nextBtn.appendChild(icon('ChevronRight'));
    nextBtn.addEventListener('click', () => pageManager.setActivePage(project.activePageIndex + 1));

    const div1 = document.createElement('div');
    div1.className = 'toolbar-divider';

    const zoomOutBtn = document.createElement('button');
    zoomOutBtn.type = 'button';
    zoomOutBtn.className = 'icon-btn';
    zoomOutBtn.title = 'Zoom Out (Ctrl + -)';
    zoomOutBtn.appendChild(icon('ZoomOut'));
    zoomOutBtn.addEventListener('click', () => this.zoomOut());

    const zoomLabel = document.createElement('span');
    zoomLabel.className = 'mono';
    zoomLabel.id = 'viewer-zoom-label';
    zoomLabel.style.fontSize = '11.5px';
    zoomLabel.style.minWidth = '44px';
    zoomLabel.style.textAlign = 'center';
    zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;

    const zoomInBtn = document.createElement('button');
    zoomInBtn.type = 'button';
    zoomInBtn.className = 'icon-btn';
    zoomInBtn.title = 'Zoom In (Ctrl + +)';
    zoomInBtn.appendChild(icon('ZoomIn'));
    zoomInBtn.addEventListener('click', () => this.zoomIn());

    const fitPageBtn = document.createElement('button');
    fitPageBtn.type = 'button';
    fitPageBtn.className = 'btn btn-ghost btn-sm';
    fitPageBtn.textContent = 'Fit Page';
    fitPageBtn.addEventListener('click', () => this.fitPage());

    const fitWidthBtn = document.createElement('button');
    fitWidthBtn.type = 'button';
    fitWidthBtn.className = 'btn btn-ghost btn-sm';
    fitWidthBtn.textContent = 'Fit Width';
    fitWidthBtn.addEventListener('click', () => this.fitWidth());

    const actualBtn = document.createElement('button');
    actualBtn.type = 'button';
    actualBtn.className = 'btn btn-ghost btn-sm';
    actualBtn.textContent = '100%';
    actualBtn.addEventListener('click', () => this.setZoom(1));

    bar.append(
      prevBtn,
      pageInput,
      totalSpan,
      nextBtn,
      div1,
      zoomOutBtn,
      zoomLabel,
      zoomInBtn,
      fitPageBtn,
      fitWidthBtn,
      actualBtn
    );
    this.container.appendChild(bar);
  }

  _syncBottomBar() {
    const project = projectManager.getProject();
    const zoomLabel = document.getElementById('viewer-zoom-label');
    if (zoomLabel) zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
    const bar = document.getElementById('viewer-bottom-bar');
    if (bar && project) {
      const inp = bar.querySelector('.page-jump-input');
      if (inp) inp.value = String(project.activePageIndex + 1);
    }
  }
}

export const pdfViewer = new PDFViewer();
