import { PT_PER_MM } from '../core/units.js';

export const SHEET_TEMPLATES = [
  { id: 'blank', label: 'Blank Paper' },
  { id: 'ruled', label: 'Ruled Notebook' },
  { id: 'college-ruled', label: 'College-Ruled' },
  { id: 'graph', label: 'Graph Paper' },
  { id: 'dot-grid', label: 'Dot-Grid Paper' },
  { id: 'engineering', label: 'Engineering Graph' },
  { id: 'isometric', label: 'Isometric Grid' },
  { id: 'cornell', label: 'Cornell Notes' },
  { id: 'mindmap', label: 'Mind-Map Canvas' },
];

export function normalizeSheetConfig(cfg = {}) {
  return {
    template: cfg.template || 'ruled',
    bgColor: cfg.bgColor || '#ffffff',
    gridColor: cfg.gridColor || '#cbd5e1',
    gridSpacingMm: Number(cfg.gridSpacingMm) || (cfg.template === 'college-ruled' ? 7.1 : cfg.template === 'ruled' ? 8.5 : 5),
    marginMm: cfg.marginMm !== undefined ? Number(cfg.marginMm) : 14,
    headerText: cfg.headerText || '',
    footerText: cfg.footerText || '',
    showPageNumber: cfg.showPageNumber !== false,
  };
}

/**
 * Render a custom sheet template onto a Canvas 2D context in PDF point coordinates (0..widthPt, 0..heightPt).
 */
export function renderSheetTemplateToCanvas(ctx, widthPt, heightPt, rawConfig = {}, pageNumber = 1) {
  const cfg = normalizeSheetConfig(rawConfig);
  const marginPt = Math.max(0, cfg.marginMm * PT_PER_MM);
  const spacingPt = Math.max(6, cfg.gridSpacingMm * PT_PER_MM);

  ctx.save();
  ctx.fillStyle = cfg.bgColor;
  ctx.fillRect(0, 0, widthPt, heightPt);

  ctx.strokeStyle = cfg.gridColor;
  ctx.fillStyle = cfg.gridColor;
  ctx.lineWidth = 0.65;

  const contentLeft = marginPt;
  const contentRight = widthPt - marginPt;
  const contentTop = marginPt + (cfg.headerText ? 22 : 0);
  const contentBottom = heightPt - marginPt - (cfg.footerText || cfg.showPageNumber ? 18 : 0);

  if (cfg.template === 'ruled' || cfg.template === 'college-ruled') {
    const lineStep = cfg.template === 'college-ruled' ? 7.1 * PT_PER_MM : spacingPt;
    ctx.beginPath();
    for (let y = contentTop + lineStep; y <= contentBottom; y += lineStep) {
      ctx.moveTo(contentLeft, y);
      ctx.lineTo(contentRight, y);
    }
    ctx.stroke();

    // Left vertical margin line
    const marginRuleX = Math.min(contentRight - 40, contentLeft + 22 * PT_PER_MM);
    ctx.save();
    ctx.strokeStyle = '#ef4444';
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 0.85;
    ctx.beginPath();
    ctx.moveTo(marginRuleX, contentTop);
    ctx.lineTo(marginRuleX, contentBottom);
    ctx.stroke();
    ctx.restore();
  } else if (cfg.template === 'graph') {
    ctx.beginPath();
    for (let x = contentLeft; x <= contentRight + 0.5; x += spacingPt) {
      ctx.moveTo(x, contentTop);
      ctx.lineTo(x, contentBottom);
    }
    for (let y = contentTop; y <= contentBottom + 0.5; y += spacingPt) {
      ctx.moveTo(contentLeft, y);
      ctx.lineTo(contentRight, y);
    }
    ctx.stroke();
  } else if (cfg.template === 'engineering') {
    // Minor 5mm grid + Major 5x grid + outer border
    let ix = 0;
    for (let x = contentLeft; x <= contentRight + 0.5; x += spacingPt) {
      ctx.save();
      ctx.lineWidth = ix % 5 === 0 ? 0.95 : 0.4;
      ctx.globalAlpha = ix % 5 === 0 ? 0.95 : 0.55;
      ctx.beginPath();
      ctx.moveTo(x, contentTop);
      ctx.lineTo(x, contentBottom);
      ctx.stroke();
      ctx.restore();
      ix++;
    }
    let iy = 0;
    for (let y = contentTop; y <= contentBottom + 0.5; y += spacingPt) {
      ctx.save();
      ctx.lineWidth = iy % 5 === 0 ? 0.95 : 0.4;
      ctx.globalAlpha = iy % 5 === 0 ? 0.95 : 0.55;
      ctx.beginPath();
      ctx.moveTo(contentLeft, y);
      ctx.lineTo(contentRight, y);
      ctx.stroke();
      ctx.restore();
      iy++;
    }
    ctx.lineWidth = 1.1;
    ctx.strokeRect(contentLeft, contentTop, contentRight - contentLeft, contentBottom - contentTop);
  } else if (cfg.template === 'dot-grid') {
    for (let x = contentLeft; x <= contentRight + 0.5; x += spacingPt) {
      for (let y = contentTop; y <= contentBottom + 0.5; y += spacingPt) {
        ctx.beginPath();
        ctx.arc(x, y, 0.95, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else if (cfg.template === 'isometric') {
    ctx.save();
    ctx.beginPath();
    ctx.rect(contentLeft, contentTop, contentRight - contentLeft, contentBottom - contentTop);
    ctx.clip();

    const step = Math.max(12, spacingPt * 1.4);
    const dx = step * Math.cos(Math.PI / 6);
    const dy = step * Math.sin(Math.PI / 6);
    ctx.lineWidth = 0.55;

    // Vertical lines
    ctx.beginPath();
    for (let x = contentLeft; x <= contentRight + dx; x += dx) {
      ctx.moveTo(x, contentTop);
      ctx.lineTo(x, contentBottom);
    }
    // +30 deg and -30 deg diagonals
    const span = (contentRight - contentLeft) + (contentBottom - contentTop);
    for (let offset = -span; offset <= span; offset += step) {
      ctx.moveTo(contentLeft, contentTop + offset);
      ctx.lineTo(contentRight, contentTop + offset + (contentRight - contentLeft) * Math.tan(Math.PI / 6));

      ctx.moveTo(contentLeft, contentTop + offset);
      ctx.lineTo(contentRight, contentTop + offset - (contentRight - contentLeft) * Math.tan(Math.PI / 6));
    }
    ctx.stroke();
    ctx.restore();
    void dy;
  } else if (cfg.template === 'cornell') {
    const headerH = 44;
    const summaryH = Math.min(115, (contentBottom - contentTop) * 0.19);
    const cueW = Math.min(170, (contentRight - contentLeft) * 0.28);

    ctx.lineWidth = 1.1;
    ctx.strokeRect(contentLeft, contentTop, contentRight - contentLeft, contentBottom - contentTop);

    // Header divider
    const notesTop = contentTop + headerH;
    const notesBottom = contentBottom - summaryH;
    const cueX = contentLeft + cueW;

    ctx.beginPath();
    ctx.moveTo(contentLeft, notesTop);
    ctx.lineTo(contentRight, notesTop);
    ctx.moveTo(contentLeft, notesBottom);
    ctx.lineTo(contentRight, notesBottom);
    ctx.moveTo(cueX, notesTop);
    ctx.lineTo(cueX, notesBottom);
    ctx.stroke();

    // Ruled lines inside Notes area & Summary area
    ctx.save();
    ctx.lineWidth = 0.45;
    ctx.globalAlpha = 0.65;
    ctx.beginPath();
    for (let y = notesTop + spacingPt; y < notesBottom - 4; y += spacingPt) {
      ctx.moveTo(cueX + 4, y);
      ctx.lineTo(contentRight - 4, y);
    }
    for (let y = notesBottom + spacingPt; y < contentBottom - 4; y += spacingPt) {
      ctx.moveTo(contentLeft + 4, y);
      ctx.lineTo(contentRight - 4, y);
    }
    ctx.stroke();
    ctx.restore();

    // Subtle section labels
    ctx.save();
    ctx.fillStyle = '#64748b';
    ctx.font = '600 9px sans-serif';
    ctx.fillText('TOPIC / DATE', contentLeft + 8, contentTop + 14);
    ctx.fillText('CUES & QUESTIONS', contentLeft + 8, notesTop + 14);
    ctx.fillText('NOTES', cueX + 10, notesTop + 14);
    ctx.fillText('SUMMARY', contentLeft + 8, notesBottom + 14);
    ctx.restore();
  } else if (cfg.template === 'mindmap') {
    const cx = (contentLeft + contentRight) / 2;
    const cy = (contentTop + contentBottom) / 2;
    const maxR = Math.min(contentRight - contentLeft, contentBottom - contentTop) * 0.46;

    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.globalAlpha = 0.6;
    [0.32, 0.64, 0.96].forEach((f) => {
      ctx.beginPath();
      ctx.arc(cx, cy, maxR * f, 0, Math.PI * 2);
      ctx.stroke();
    });
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * 52, cy + Math.sin(a) * 28);
      ctx.lineTo(cx + Math.cos(a) * maxR, cy + Math.sin(a) * maxR);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1.2;
    ctx.strokeRect(cx - 64, cy - 22, 128, 44);
    ctx.fillStyle = '#64748b';
    ctx.font = '500 10px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Central Concept', cx, cy);
    ctx.restore();
  }

  // Header & Footer
  ctx.fillStyle = '#475569';
  ctx.font = '500 9.5px sans-serif';
  if (cfg.headerText) {
    ctx.textAlign = 'left';
    ctx.fillText(cfg.headerText, contentLeft, Math.max(12, marginPt + 10));
  }
  if (cfg.footerText) {
    ctx.textAlign = 'left';
    ctx.fillText(cfg.footerText, contentLeft, heightPt - Math.max(10, marginPt * 0.5));
  }
  if (cfg.showPageNumber) {
    ctx.textAlign = 'right';
    ctx.fillText(`Page ${pageNumber}`, contentRight, heightPt - Math.max(10, marginPt * 0.5));
  }

  ctx.restore();
}
