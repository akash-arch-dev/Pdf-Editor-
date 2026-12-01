import { icon } from '../core/eventBus.js';
import { getPresetDimensions, PAPER_PRESETS } from '../core/units.js';
import * as pdfjsLib from 'pdfjs-dist';

class DialogsManager {
  constructor() {
    this.modalRoot = document.getElementById('modal-root');
    this.ctxRoot = document.getElementById('context-menu-root');
    this.toastRoot = document.getElementById('toast-root');

    document.addEventListener('click', (e) => {
      if (this.ctxRoot && !this.ctxRoot.hidden && !this.ctxRoot.contains(e.target)) {
        this.hideContextMenu();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        this.hideContextMenu();
        this.closeModal();
      }
    });
  }

  toast(message, variant = 'info', duration = 3000) {
    if (!this.toastRoot) return;
    const el = document.createElement('div');
    el.className = `toast ${variant === 'error' ? 'is-error' : variant === 'success' ? 'is-success' : ''}`;
    const span = document.createElement('span');
    span.textContent = message;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-btn';
    closeBtn.appendChild(icon('X'));
    closeBtn.addEventListener('click', () => el.remove());
    el.append(span, closeBtn);
    this.toastRoot.appendChild(el);
    setTimeout(() => el.remove(), duration);
  }

  showContextMenu(x, y, items) {
    if (!this.ctxRoot) return;
    this.ctxRoot.replaceChildren();
    items.forEach((it) => {
      if (it === 'sep') {
        const sep = document.createElement('div');
        sep.className = 'context-menu-sep';
        this.ctxRoot.appendChild(sep);
        return;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `context-menu-item ${it.danger ? 'is-danger' : ''}`;
      btn.disabled = !!it.disabled;
      const lbl = document.createElement('span');
      lbl.textContent = it.label;
      btn.appendChild(lbl);
      if (it.shortcut) {
        const sc = document.createElement('span');
        sc.className = 'mono';
        sc.style.fontSize = '10.5px';
        sc.style.color = 'var(--text-muted)';
        sc.textContent = it.shortcut;
        btn.appendChild(sc);
      }
      btn.addEventListener('click', () => {
        this.hideContextMenu();
        it.onClick?.();
      });
      this.ctxRoot.appendChild(btn);
    });

    this.ctxRoot.hidden = false;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = this.ctxRoot.getBoundingClientRect();
    this.ctxRoot.style.left = `${Math.max(8, Math.min(x, vw - rect.width - 10))}px`;
    this.ctxRoot.style.top = `${Math.max(8, Math.min(y, vh - rect.height - 10))}px`;
  }

  hideContextMenu() {
    if (this.ctxRoot) this.ctxRoot.hidden = true;
  }

  closeModal() {
    if (this._onModalClose) {
      const fn = this._onModalClose;
      this._onModalClose = null;
      try {
        fn();
      } catch {
        // ignore cleanup error
      }
    }
    if (this.modalRoot) {
      this.modalRoot.hidden = true;
      this.modalRoot.replaceChildren();
    }
  }

  openModal({ title, wide = false, studio = false, buildBody, buildFooter, onClose = null }) {
    if (!this.modalRoot) return;
    if (this._onModalClose) {
      try {
        this._onModalClose();
      } catch {
        // ignore cleanup error
      }
    }
    this._onModalClose = onClose;
    this.modalRoot.replaceChildren();

    const dialog = document.createElement('div');
    dialog.className = `modal-dialog ${wide ? 'modal-wide' : ''} ${studio ? 'modal-studio' : ''}`.trim();
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');

    const header = document.createElement('div');
    header.className = 'modal-header';
    const h3 = document.createElement('h3');
    h3.textContent = title;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-btn';
    closeBtn.appendChild(icon('X'));
    closeBtn.addEventListener('click', () => this.closeModal());
    header.append(h3, closeBtn);

    const body = document.createElement('div');
    body.className = studio ? 'modal-body crop-studio-body' : 'modal-body';
    buildBody(body);

    const footer = document.createElement('div');
    footer.className = 'modal-footer';
    buildFooter(footer);

    dialog.append(header, body, footer);
    this.modalRoot.appendChild(dialog);
    this.modalRoot.hidden = false;
  }

  promptPassword(fileName, incorrect = false) {
    return new Promise((resolve) => {
      let pwdValue = '';
      this.openModal({
        title: 'Password Protected PDF',
        buildBody: (body) => {
          const p = document.createElement('p');
          p.style.margin = '0';
          p.textContent = incorrect
            ? `Incorrect password for "${fileName}". Please try again.`
            : `"${fileName}" requires a password to open.`;
          const inp = document.createElement('input');
          inp.type = 'password';
          inp.className = 'input';
          inp.placeholder = 'Enter PDF password';
          inp.addEventListener('input', () => (pwdValue = inp.value));
          body.append(p, inp);
          setTimeout(() => inp.focus(), 40);
        },
        buildFooter: (footer) => {
          const cancel = document.createElement('button');
          cancel.type = 'button';
          cancel.className = 'btn btn-secondary';
          cancel.textContent = 'Cancel';
          cancel.addEventListener('click', () => {
            this.closeModal();
            resolve(null);
          });
          const ok = document.createElement('button');
          ok.type = 'button';
          ok.className = 'btn btn-primary';
          ok.textContent = 'Unlock PDF';
          ok.addEventListener('click', () => {
            this.closeModal();
            resolve(pwdValue);
          });
          footer.append(cancel, ok);
        },
      });
    });
  }

  promptText({ title, label, initial = '', multiline = false }) {
    return new Promise((resolve) => {
      let val = initial;
      this.openModal({
        title,
        buildBody: (body) => {
          const lbl = document.createElement('label');
          lbl.className = 'field-label';
          lbl.textContent = label;
          const inp = multiline ? document.createElement('textarea') : document.createElement('input');
          inp.className = multiline ? 'textarea' : 'input';
          if (multiline) inp.rows = 4;
          inp.value = initial;
          inp.addEventListener('input', () => (val = inp.value));
          body.append(lbl, inp);
          setTimeout(() => {
            inp.focus();
            inp.select?.();
          }, 40);
        },
        buildFooter: (footer) => {
          const cancel = document.createElement('button');
          cancel.type = 'button';
          cancel.className = 'btn btn-secondary';
          cancel.textContent = 'Cancel';
          cancel.addEventListener('click', () => {
            this.closeModal();
            resolve(null);
          });
          const ok = document.createElement('button');
          ok.type = 'button';
          ok.className = 'btn btn-primary';
          ok.textContent = 'Save';
          ok.addEventListener('click', () => {
            this.closeModal();
            resolve(val);
          });
          footer.append(cancel, ok);
        },
      });
    });
  }

  openSignaturePad(onDone) {
    let drawing = false;
    let hasInk = false;
    let canvas = null;
    let ctx = null;

    this.openModal({
      title: 'Draw Signature',
      buildBody: (body) => {
        const hint = document.createElement('div');
        hint.className = 'meta-line';
        hint.textContent = 'Draw your signature below. It will be inserted with a transparent background.';
        canvas = document.createElement('canvas');
        canvas.className = 'signature-pad';
        canvas.width = 500;
        canvas.height = 180;
        ctx = canvas.getContext('2d');
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 2.6;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        const getPos = (e) => {
          const r = canvas.getBoundingClientRect();
          return {
            x: ((e.clientX - r.left) / r.width) * canvas.width,
            y: ((e.clientY - r.top) / r.height) * canvas.height,
          };
        };

        canvas.addEventListener('pointerdown', (e) => {
          drawing = true;
          hasInk = true;
          const p = getPos(e);
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          canvas.setPointerCapture(e.pointerId);
        });
        canvas.addEventListener('pointermove', (e) => {
          if (!drawing) return;
          const p = getPos(e);
          ctx.lineTo(p.x, p.y);
          ctx.stroke();
        });
        canvas.addEventListener('pointerup', () => (drawing = false));

        body.append(hint, canvas);
      },
      buildFooter: (footer) => {
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'btn btn-secondary';
        clearBtn.textContent = 'Clear';
        clearBtn.addEventListener('click', () => {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          hasInk = false;
        });
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn btn-ghost';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', () => this.closeModal());
        const insertBtn = document.createElement('button');
        insertBtn.type = 'button';
        insertBtn.className = 'btn btn-primary';
        insertBtn.textContent = 'Insert Signature';
        insertBtn.addEventListener('click', () => {
          if (hasInk) onDone(canvas.toDataURL('image/png'));
          this.closeModal();
        });
        footer.append(clearBtn, cancelBtn, insertBtn);
      },
    });
  }

  openResizePagesDialog({ currentPage, onApply }) {
    let preset = 'A4';
    let orientation = currentPage && currentPage.widthPt > currentPage.heightPt ? 'landscape' : 'portrait';
    let customW = Math.round(currentPage?.widthPt || 595);
    let customH = Math.round(currentPage?.heightPt || 842);
    let resizeMode = 'fit';
    let applyAll = false;

    this.openModal({
      title: 'Resize Pages & Content Placement',
      buildBody: (body) => {
        const row1 = document.createElement('div');
        row1.className = 'field-row';

        const presetSel = document.createElement('select');
        presetSel.className = 'select';
        [...Object.keys(PAPER_PRESETS), 'Custom'].forEach((k) => {
          const o = document.createElement('option');
          o.value = k;
          o.textContent = PAPER_PRESETS[k]?.label || 'Custom Dimensions (pt)';
          presetSel.appendChild(o);
        });

        const orientSel = document.createElement('select');
        orientSel.className = 'select';
        ['portrait', 'landscape'].forEach((oVal) => {
          const o = document.createElement('option');
          o.value = oVal;
          o.textContent = oVal[0].toUpperCase() + oVal.slice(1);
          if (oVal === orientation) o.selected = true;
          orientSel.appendChild(o);
        });

        row1.append(
          this._wrapField('Paper Size', presetSel),
          this._wrapField('Orientation', orientSel)
        );

        const customRow = document.createElement('div');
        customRow.className = 'field-row';
        const wInp = document.createElement('input');
        wInp.type = 'number';
        wInp.className = 'input input-mono';
        wInp.value = String(customW);
        const hInp = document.createElement('input');
        hInp.type = 'number';
        hInp.className = 'input input-mono';
        hInp.value = String(customH);
        customRow.append(this._wrapField('Width (pt)', wInp), this._wrapField('Height (pt)', hInp));
        customRow.style.display = 'none';

        const syncDims = () => {
          preset = presetSel.value;
          orientation = orientSel.value;
          customRow.style.display = preset === 'Custom' ? 'grid' : 'none';
          if (preset !== 'Custom') {
            const d = getPresetDimensions(preset, orientation);
            wInp.value = String(Math.round(d.widthPt));
            hInp.value = String(Math.round(d.heightPt));
          }
        };
        presetSel.addEventListener('change', syncDims);
        orientSel.addEventListener('change', syncDims);

        const modeSel = document.createElement('select');
        modeSel.className = 'select';
        [
          ['fit', 'Fit existing content proportionally'],
          ['margin', 'Scale proportionally with 10mm printable margins'],
          ['preserve', 'Preserve original content size (origin top-left)'],
          ['center', 'Center original content at 100% scale'],
          ['crop', 'Crop to new bounds without scaling'],
        ].forEach(([val, lbl]) => {
          const o = document.createElement('option');
          o.value = val;
          o.textContent = lbl;
          modeSel.appendChild(o);
        });
        modeSel.addEventListener('change', () => (resizeMode = modeSel.value));

        const scopeCb = document.createElement('label');
        scopeCb.className = 'checkbox-row';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.addEventListener('change', () => (applyAll = cb.checked));
        const sp = document.createElement('span');
        sp.textContent = 'Apply to all pages in document';
        scopeCb.append(cb, sp);

        const note = document.createElement('div');
        note.className = 'info-banner';
        note.textContent = 'Original source PDF content is never discarded—you can undo or switch placement modes anytime.';

        body.append(row1, customRow, this._wrapField('Content Scaling Behavior', modeSel), scopeCb, note);
        syncDims();
      },
      buildFooter: (footer) => {
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'btn btn-secondary';
        cancel.textContent = 'Cancel';
        cancel.addEventListener('click', () => this.closeModal());
        const apply = document.createElement('button');
        apply.type = 'button';
        apply.className = 'btn btn-primary';
        apply.textContent = 'Apply Resize';
        apply.addEventListener('click', () => {
          const d = preset === 'Custom' ? null : getPresetDimensions(preset, orientation);
          const inputs = this.modalRoot.querySelectorAll('input[type="number"]');
          const finalW = d ? d.widthPt : Number(inputs[0]?.value) || 595;
          const finalH = d ? d.heightPt : Number(inputs[1]?.value) || 842;
          onApply({ widthPt: finalW, heightPt: finalH, resizeMode, all: applyAll });
          this.closeModal();
        });
        footer.append(cancel, apply);
      },
    });
  }

  openSplitDialog(totalPages, onSplit) {
    let mode = 'every';
    let everyN = 2;
    let rangesText = `1-${Math.max(1, Math.ceil(totalPages / 2))}`;

    this.openModal({
      title: 'Split PDF into Multiple Files',
      buildBody: (body) => {
        const modeSel = document.createElement('select');
        modeSel.className = 'select';
        [
          ['every', 'Split every N pages'],
          ['ranges', 'Split by custom page ranges'],
        ].forEach(([v, l]) => {
          const o = document.createElement('option');
          o.value = v;
          o.textContent = l;
          modeSel.appendChild(o);
        });

        const nInp = document.createElement('input');
        nInp.type = 'number';
        nInp.min = '1';
        nInp.max = String(Math.max(1, totalPages));
        nInp.value = '2';
        nInp.className = 'input input-mono';
        nInp.addEventListener('input', () => (everyN = Number(nInp.value) || 1));

        const rInp = document.createElement('input');
        rInp.type = 'text';
        rInp.value = rangesText;
        rInp.placeholder = 'e.g. 1-2, 3-5, 6';
        rInp.className = 'input input-mono';
        rInp.addEventListener('input', () => (rangesText = rInp.value));

        const nWrap = this._wrapField('Pages per output PDF', nInp);
        const rWrap = this._wrapField(`Page ranges (1–${totalPages}, comma-separated)`, rInp);
        rWrap.style.display = 'none';

        modeSel.addEventListener('change', () => {
          mode = modeSel.value;
          nWrap.style.display = mode === 'every' ? 'flex' : 'none';
          rWrap.style.display = mode === 'ranges' ? 'flex' : 'none';
        });

        body.append(this._wrapField('Split Mode', modeSel), nWrap, rWrap);
      },
      buildFooter: (footer) => {
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'btn btn-secondary';
        cancel.textContent = 'Cancel';
        cancel.addEventListener('click', () => this.closeModal());
        const ok = document.createElement('button');
        ok.type = 'button';
        ok.className = 'btn btn-primary';
        ok.textContent = 'Split & Download';
        ok.addEventListener('click', () => {
          this.closeModal();
          onSplit({ mode, everyN, rangesText });
        });
        footer.append(cancel, ok);
      },
    });
  }

  openCustomGridDialog(onApply) {
    let cols = 2;
    let rows = 3;
    this.openModal({
      title: 'Custom Sheet Grid Arrangement',
      buildBody: (body) => {
        const row = document.createElement('div');
        row.className = 'field-row';
        const cInp = document.createElement('input');
        cInp.type = 'number';
        cInp.min = '1';
        cInp.max = '6';
        cInp.value = '2';
        cInp.className = 'input input-mono';
        cInp.addEventListener('input', () => (cols = Math.max(1, Number(cInp.value) || 1)));

        const rInp = document.createElement('input');
        rInp.type = 'number';
        rInp.min = '1';
        rInp.max = '6';
        rInp.value = '3';
        rInp.className = 'input input-mono';
        rInp.addEventListener('input', () => (rows = Math.max(1, Number(rInp.value) || 1)));

        row.append(this._wrapField('Columns', cInp), this._wrapField('Rows', rInp));
        body.append(row);
      },
      buildFooter: (footer) => {
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'btn btn-secondary';
        cancel.textContent = 'Cancel';
        cancel.addEventListener('click', () => this.closeModal());
        const ok = document.createElement('button');
        ok.type = 'button';
        ok.className = 'btn btn-primary';
        ok.textContent = 'Apply Grid';
        ok.addEventListener('click', () => {
          this.closeModal();
          onApply(cols, rows);
        });
        footer.append(cancel, ok);
      },
    });
  }

  openAutoOptimizePreview(summary) {
    this.openModal({
      title:
        summary.strategy === 'maximize'
          ? 'Preview: Auto Optimize (Maximize Content & Crop Margins)'
          : 'Preview: Auto Optimize (Preserve Original Content)',
      wide: true,
      buildBody: (body) => {
        const stats = document.createElement('div');
        stats.className = 'info-banner';
        stats.textContent = `Usable sheet utilization: ${summary.beforePct.toFixed(1)}% -> ${summary.afterPct.toFixed(1)}% (${summary.items.length} placed page${summary.items.length === 1 ? '' : 's'}). Review the proposed bounding boxes below before applying.`;

        const canvas = document.createElement('canvas');
        const scale = Math.min(0.48, 380 / summary.sheetHeightPt);
        canvas.width = Math.round(summary.sheetWidthPt * scale);
        canvas.height = Math.round(summary.sheetHeightPt * scale);
        canvas.style.border = '1px solid var(--border-strong)';
        canvas.style.background = '#ffffff';
        canvas.style.alignSelf = 'center';

        const ctx = canvas.getContext('2d');
        ctx.scale(scale, scale);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, summary.sheetWidthPt, summary.sheetHeightPt);
        ctx.strokeStyle = '#3b82f6';
        ctx.setLineDash([4, 4]);
        ctx.strokeRect(
          summary.marginsPt.left,
          summary.marginsPt.top,
          summary.sheetWidthPt - summary.marginsPt.left - summary.marginsPt.right,
          summary.sheetHeightPt - summary.marginsPt.top - summary.marginsPt.bottom
        );
        ctx.setLineDash([]);

        summary.items.forEach((it, idx) => {
          ctx.save();
          ctx.translate(it.xPt + it.widthPt / 2, it.yPt + it.heightPt / 2);
          ctx.rotate(((it.rotation || 0) * Math.PI) / 180);
          ctx.fillStyle = 'rgba(37, 99, 235, 0.12)';
          ctx.strokeStyle = '#2563eb';
          ctx.lineWidth = 1.5;
          ctx.fillRect(-it.widthPt / 2, -it.heightPt / 2, it.widthPt, it.heightPt);
          ctx.strokeRect(-it.widthPt / 2, -it.heightPt / 2, it.widthPt, it.heightPt);
          ctx.fillStyle = '#0f172a';
          ctx.font = 'bold 14px sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          const cropInfo = summary.strategy === 'maximize' ? ' (cropped)' : '';
          ctx.fillText(`Item ${idx + 1}${cropInfo}`, 0, 0);
          ctx.restore();
        });

        body.append(stats, canvas);
      },
      buildFooter: (footer) => {
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'btn btn-secondary';
        cancel.textContent = 'Cancel';
        cancel.addEventListener('click', () => this.closeModal());
        const apply = document.createElement('button');
        apply.type = 'button';
        apply.className = 'btn btn-primary';
        apply.textContent = 'Apply Optimized Layout';
        apply.addEventListener('click', () => {
          this.closeModal();
          summary.onApprove();
        });
        footer.append(cancel, apply);
      },
    });
  }

  async openLivePrintPreview(pdfBytes, onDownload) {
    const task = pdfjsLib.getDocument({
      data: pdfBytes.slice(0),
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/',
      wasmUrl: '/pdfjs/wasm/',
      iccUrl: '/pdfjs/iccs/',
      useSystemFonts: true,
    });
    const doc = await task.promise;
    let closed = false;
    let renderedUpTo = 0;
    const BATCH_SIZE = 12;

    this.openModal({
      title: `Live Composed Print Preview (${doc.numPages} Sheet${doc.numPages === 1 ? '' : 's'})`,
      wide: true,
      onClose: () => {
        closed = true;
        task.destroy().catch(() => {});
      },
      buildBody: (body) => {
        const strip = document.createElement('div');
        strip.className = 'preview-strip';
        const moreBtn = document.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'btn btn-secondary btn-sm';
        moreBtn.style.alignSelf = 'center';
        moreBtn.hidden = true;
        body.append(strip, moreBtn);

        const renderNextBatch = async () => {
          moreBtn.disabled = true;
          const start = renderedUpTo + 1;
          const end = Math.min(doc.numPages, renderedUpTo + BATCH_SIZE);
          for (let i = start; i <= end; i++) {
            if (closed) return;
            const page = await doc.getPage(i);
            const vp = page.getViewport({ scale: 0.65 });
            const tile = document.createElement('div');
            tile.className = 'preview-tile';
            const canvas = document.createElement('canvas');
            canvas.width = Math.round(vp.width);
            canvas.height = Math.round(vp.height);
            await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
            page.cleanup?.();
            const cap = document.createElement('span');
            cap.className = 'mono';
            cap.style.fontSize = '11px';
            cap.textContent = `Sheet ${i}`;
            tile.append(canvas, cap);
            strip.appendChild(tile);
            renderedUpTo = i;
          }
          if (!closed && renderedUpTo < doc.numPages) {
            const rem = doc.numPages - renderedUpTo;
            moreBtn.hidden = false;
            moreBtn.disabled = false;
            moreBtn.textContent = `Load Next ${Math.min(BATCH_SIZE, rem)} Sheets (${rem} remaining)`;
          } else {
            moreBtn.hidden = true;
          }
        };

        moreBtn.addEventListener('click', renderNextBatch);
        renderNextBatch();
      },
      buildFooter: (footer) => {
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'btn btn-secondary';
        close.textContent = 'Close';
        close.addEventListener('click', () => this.closeModal());
        const dl = document.createElement('button');
        dl.type = 'button';
        dl.className = 'btn btn-primary';
        dl.textContent = 'Export Composed PDF';
        dl.addEventListener('click', () => {
          this.closeModal();
          onDownload?.();
        });
        footer.append(close, dl);
      },
    });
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
}

export const dialogs = new DialogsManager();
