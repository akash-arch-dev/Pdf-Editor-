import {
  PDFDocument,
  PDFName,
  StandardFonts,
  rgb,
  degrees,
  pushGraphicsState,
  popGraphicsState,
  concatTransformationMatrix,
  moveTo,
  lineTo,
  closePath,
  clip,
  endPath,
  setGraphicsState,
} from 'pdf-lib';
import { pdfCache } from './pdfDocument.js';
import { normalizeSheetConfig } from '../sheets/templates.js';
import { PT_PER_MM } from '../core/units.js';

export function hexToRgbColor(hex, fallback = '#000000') {
  const clean = (hex || fallback).replace('#', '').trim();
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean.padEnd(6, '0').slice(0, 6);
  const num = parseInt(full, 16);
  if (Number.isNaN(num)) return rgb(0, 0, 0);
  return rgb(((num >> 16) & 255) / 255, ((num >> 8) & 255) / 255, (num & 255) / 255);
}

async function dataUrlToUint8(dataUrl) {
  const res = await fetch(dataUrl);
  const buf = await res.arrayBuffer();
  return new Uint8Array(buf);
}

const docImageCaches = new WeakMap();
const docFontCaches = new WeakMap();

async function embedImageFromDataUrl(pdfDoc, dataUrl) {
  if (!dataUrl) return null;
  let cache = docImageCaches.get(pdfDoc);
  if (!cache) {
    cache = new Map();
    docImageCaches.set(pdfDoc, cache);
  }
  if (cache.has(dataUrl)) return cache.get(dataUrl);

  let embedded = null;
  if (dataUrl.startsWith('data:image/jpeg') || dataUrl.startsWith('data:image/jpg')) {
    embedded = await pdfDoc.embedJpg(await dataUrlToUint8(dataUrl));
  } else if (!dataUrl.startsWith('data:image/png')) {
    // Convert webp/svg/etc. to PNG via canvas if needed
    const pngUrl = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth || 400;
        c.height = img.naturalHeight || 300;
        c.getContext('2d').drawImage(img, 0, 0);
        const url = c.toDataURL('image/png');
        c.width = 0;
        c.height = 0;
        resolve(url);
      };
      img.onerror = reject;
      img.src = dataUrl;
    });
    embedded = await pdfDoc.embedPng(await dataUrlToUint8(pngUrl));
  } else {
    embedded = await pdfDoc.embedPng(await dataUrlToUint8(dataUrl));
  }

  if (embedded) cache.set(dataUrl, embedded);
  return embedded;
}

async function getFont(pdfDoc, family = 'Helvetica', bold = false, italic = false) {
  let key = StandardFonts.Helvetica;
  if (family === 'Times') {
    if (bold && italic) key = StandardFonts.TimesRomanBoldItalic;
    else if (bold) key = StandardFonts.TimesRomanBold;
    else if (italic) key = StandardFonts.TimesRomanItalic;
    else key = StandardFonts.TimesRoman;
  } else if (family === 'Courier') {
    if (bold && italic) key = StandardFonts.CourierBoldOblique;
    else if (bold) key = StandardFonts.CourierBold;
    else if (italic) key = StandardFonts.CourierOblique;
    else key = StandardFonts.Courier;
  } else {
    if (bold && italic) key = StandardFonts.HelveticaBoldOblique;
    else if (bold) key = StandardFonts.HelveticaBold;
    else if (italic) key = StandardFonts.HelveticaOblique;
    else key = StandardFonts.Helvetica;
  }

  let cache = docFontCaches.get(pdfDoc);
  if (!cache) {
    cache = new Map();
    docFontCaches.set(pdfDoc, cache);
  }
  if (cache.has(key)) return cache.get(key);
  const font = await pdfDoc.embedFont(key);
  cache.set(key, font);
  return font;
}

/**
 * Draw custom sheet grid/rules directly using pdf-lib vector commands.
 */
async function drawCustomSheetVector(pdfDoc, page, widthPt, heightPt, rawCfg, pageNumber) {
  const cfg = normalizeSheetConfig(rawCfg);
  const bg = hexToRgbColor(cfg.bgColor, '#ffffff');
  const gridCol = hexToRgbColor(cfg.gridColor, '#cbd5e1');
  const marginPt = Math.max(0, cfg.marginMm * PT_PER_MM);
  const spacingPt = Math.max(6, cfg.gridSpacingMm * PT_PER_MM);

  page.drawRectangle({ x: 0, y: 0, width: widthPt, height: heightPt, color: bg });

  // Coordinate helper: top-down Y -> PDF bottom-up Y
  const toPdfY = (topY) => heightPt - topY;
  const contentLeft = marginPt;
  const contentRight = widthPt - marginPt;
  const contentTop = marginPt + (cfg.headerText ? 22 : 0);
  const contentBottom = heightPt - marginPt - (cfg.footerText || cfg.showPageNumber ? 18 : 0);

  if (cfg.template === 'ruled' || cfg.template === 'college-ruled') {
    const lineStep = cfg.template === 'college-ruled' ? 7.1 * PT_PER_MM : spacingPt;
    for (let y = contentTop + lineStep; y <= contentBottom; y += lineStep) {
      page.drawLine({
        start: { x: contentLeft, y: toPdfY(y) },
        end: { x: contentRight, y: toPdfY(y) },
        thickness: 0.65,
        color: gridCol,
      });
    }
    const marginRuleX = Math.min(contentRight - 40, contentLeft + 22 * PT_PER_MM);
    page.drawLine({
      start: { x: marginRuleX, y: toPdfY(contentTop) },
      end: { x: marginRuleX, y: toPdfY(contentBottom) },
      thickness: 0.85,
      color: rgb(0.93, 0.27, 0.27),
      opacity: 0.45,
    });
  } else if (cfg.template === 'graph') {
    for (let x = contentLeft; x <= contentRight + 0.5; x += spacingPt) {
      page.drawLine({
        start: { x, y: toPdfY(contentTop) },
        end: { x, y: toPdfY(contentBottom) },
        thickness: 0.6,
        color: gridCol,
      });
    }
    for (let y = contentTop; y <= contentBottom + 0.5; y += spacingPt) {
      page.drawLine({
        start: { x: contentLeft, y: toPdfY(y) },
        end: { x: contentRight, y: toPdfY(y) },
        thickness: 0.6,
        color: gridCol,
      });
    }
  } else if (cfg.template === 'engineering') {
    let ix = 0;
    for (let x = contentLeft; x <= contentRight + 0.5; x += spacingPt) {
      page.drawLine({
        start: { x, y: toPdfY(contentTop) },
        end: { x, y: toPdfY(contentBottom) },
        thickness: ix % 5 === 0 ? 0.95 : 0.4,
        color: gridCol,
        opacity: ix % 5 === 0 ? 0.95 : 0.55,
      });
      ix++;
    }
    let iy = 0;
    for (let y = contentTop; y <= contentBottom + 0.5; y += spacingPt) {
      page.drawLine({
        start: { x: contentLeft, y: toPdfY(y) },
        end: { x: contentRight, y: toPdfY(y) },
        thickness: iy % 5 === 0 ? 0.95 : 0.4,
        color: gridCol,
        opacity: iy % 5 === 0 ? 0.95 : 0.55,
      });
      iy++;
    }
    page.drawRectangle({
      x: contentLeft,
      y: toPdfY(contentBottom),
      width: contentRight - contentLeft,
      height: contentBottom - contentTop,
      borderColor: gridCol,
      borderWidth: 1.1,
    });
  } else if (cfg.template === 'dot-grid') {
    for (let x = contentLeft; x <= contentRight + 0.5; x += spacingPt) {
      for (let y = contentTop; y <= contentBottom + 0.5; y += spacingPt) {
        page.drawCircle({ x, y: toPdfY(y), size: 0.9, color: gridCol });
      }
    }
  } else if (cfg.template === 'isometric') {
    const step = Math.max(12, spacingPt * 1.4);
    const dx = step * Math.cos(Math.PI / 6);
    page.pushOperators(
      pushGraphicsState(),
      moveTo(contentLeft, toPdfY(contentTop)),
      lineTo(contentRight, toPdfY(contentTop)),
      lineTo(contentRight, toPdfY(contentBottom)),
      lineTo(contentLeft, toPdfY(contentBottom)),
      closePath(),
      clip(),
      endPath()
    );
    for (let x = contentLeft; x <= contentRight + dx; x += dx) {
      page.drawLine({
        start: { x, y: toPdfY(contentTop) },
        end: { x, y: toPdfY(contentBottom) },
        thickness: 0.55,
        color: gridCol,
      });
    }
    const span = (contentRight - contentLeft) + (contentBottom - contentTop);
    const tan30 = Math.tan(Math.PI / 6);
    for (let offset = -span; offset <= span; offset += step) {
      page.drawLine({
        start: { x: contentLeft, y: toPdfY(contentTop + offset) },
        end: { x: contentRight, y: toPdfY(contentTop + offset + (contentRight - contentLeft) * tan30) },
        thickness: 0.55,
        color: gridCol,
      });
      page.drawLine({
        start: { x: contentLeft, y: toPdfY(contentTop + offset) },
        end: { x: contentRight, y: toPdfY(contentTop + offset - (contentRight - contentLeft) * tan30) },
        thickness: 0.55,
        color: gridCol,
      });
    }
    page.pushOperators(popGraphicsState());
  } else if (cfg.template === 'cornell') {
    const headerH = 44;
    const summaryH = Math.min(115, (contentBottom - contentTop) * 0.19);
    const cueW = Math.min(170, (contentRight - contentLeft) * 0.28);
    const notesTop = contentTop + headerH;
    const notesBottom = contentBottom - summaryH;
    const cueX = contentLeft + cueW;

    page.drawRectangle({
      x: contentLeft,
      y: toPdfY(contentBottom),
      width: contentRight - contentLeft,
      height: contentBottom - contentTop,
      borderColor: gridCol,
      borderWidth: 1.1,
    });
    page.drawLine({ start: { x: contentLeft, y: toPdfY(notesTop) }, end: { x: contentRight, y: toPdfY(notesTop) }, thickness: 1.1, color: gridCol });
    page.drawLine({ start: { x: contentLeft, y: toPdfY(notesBottom) }, end: { x: contentRight, y: toPdfY(notesBottom) }, thickness: 1.1, color: gridCol });
    page.drawLine({ start: { x: cueX, y: toPdfY(notesTop) }, end: { x: cueX, y: toPdfY(notesBottom) }, thickness: 1.1, color: gridCol });

    for (let y = notesTop + spacingPt; y < notesBottom - 4; y += spacingPt) {
      page.drawLine({ start: { x: cueX + 4, y: toPdfY(y) }, end: { x: contentRight - 4, y: toPdfY(y) }, thickness: 0.45, color: gridCol, opacity: 0.65 });
    }
    for (let y = notesBottom + spacingPt; y < contentBottom - 4; y += spacingPt) {
      page.drawLine({ start: { x: contentLeft + 4, y: toPdfY(y) }, end: { x: contentRight - 4, y: toPdfY(y) }, thickness: 0.45, color: gridCol, opacity: 0.65 });
    }

    const labelFont = await getFont(pdfDoc, 'Helvetica', true, false);
    const labelCol = rgb(0.39, 0.45, 0.55);
    page.drawText('TOPIC / DATE', { x: contentLeft + 8, y: toPdfY(contentTop + 14), size: 8.5, font: labelFont, color: labelCol });
    page.drawText('CUES & QUESTIONS', { x: contentLeft + 8, y: toPdfY(notesTop + 14), size: 8.5, font: labelFont, color: labelCol });
    page.drawText('NOTES', { x: cueX + 10, y: toPdfY(notesTop + 14), size: 8.5, font: labelFont, color: labelCol });
    page.drawText('SUMMARY', { x: contentLeft + 8, y: toPdfY(notesBottom + 14), size: 8.5, font: labelFont, color: labelCol });
  } else if (cfg.template === 'mindmap') {
    const cx = (contentLeft + contentRight) / 2;
    const cy = (contentTop + contentBottom) / 2;
    const maxR = Math.min(contentRight - contentLeft, contentBottom - contentTop) * 0.46;
    [0.32, 0.64, 0.96].forEach((f) => {
      page.drawCircle({ x: cx, y: toPdfY(cy), size: maxR * f, borderColor: gridCol, borderWidth: 0.6, borderOpacity: 0.55 });
    });
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      page.drawLine({
        start: { x: cx + Math.cos(a) * 52, y: toPdfY(cy + Math.sin(a) * 28) },
        end: { x: cx + Math.cos(a) * maxR, y: toPdfY(cy + Math.sin(a) * maxR) },
        thickness: 0.6,
        color: gridCol,
        opacity: 0.55,
      });
    }
    page.drawRectangle({
      x: cx - 64,
      y: toPdfY(cy + 22),
      width: 128,
      height: 44,
      borderColor: gridCol,
      borderWidth: 1.1,
    });
    const f = await getFont(pdfDoc, 'Helvetica', false, false);
    page.drawText('Central Concept', { x: cx - 36, y: toPdfY(cy + 3), size: 9.5, font: f, color: rgb(0.39, 0.45, 0.55) });
  }

  if (cfg.headerText || cfg.footerText || cfg.showPageNumber) {
    const hfFont = await getFont(pdfDoc, 'Helvetica', false, false);
    const hfCol = rgb(0.28, 0.33, 0.41);
    if (cfg.headerText) {
      page.drawText(cfg.headerText, { x: contentLeft, y: toPdfY(Math.max(12, marginPt + 10)), size: 9.5, font: hfFont, color: hfCol });
    }
    if (cfg.footerText) {
      page.drawText(cfg.footerText, { x: contentLeft, y: Math.max(10, marginPt * 0.5), size: 9.5, font: hfFont, color: hfCol });
    }
    if (cfg.showPageNumber) {
      const txt = `Page ${pageNumber}`;
      const tw = hfFont.widthOfTextAtSize(txt, 9.5);
      page.drawText(txt, { x: contentRight - tw, y: Math.max(10, marginPt * 0.5), size: 9.5, font: hfFont, color: hfCol });
    }
  }
}

function wrapTextLines(text, font, size, maxWidth) {
  const paragraphs = String(text || '').split('\n');
  const out = [];
  for (const para of paragraphs) {
    if (!para) {
      out.push('');
      continue;
    }
    const words = para.split(' ');
    let line = '';
    for (const word of words) {
      const test = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(test, size) <= maxWidth || !line) {
        line = test;
      } else {
        out.push(line);
        line = word;
      }
    }
    if (line) out.push(line);
  }
  return out;
}

/**
 * Render all PageAnnotations onto a pdf-lib PDFPage.
 * Annotation coordinates are stored in displayed-page top-left PDF points (0..dispW, 0..dispH).
 */
async function drawAnnotationsToPdfPage(pdfDoc, page, annotations, dispW, dispH) {
  if (!annotations || !annotations.length) return;

  const toPdfY = (topY) => dispH - topY;

  for (const ann of annotations) {
    const opacity = ann.opacity ?? 1;
    const strokeCol = hexToRgbColor(ann.strokeColor || '#2563eb');
    const fillCol = ann.fillColor && ann.fillColor !== 'transparent' ? hexToRgbColor(ann.fillColor) : null;
    const strokeW = ann.strokeWidth ?? 2;

    if (ann.type === 'pencil' || ann.type === 'pen' || ann.type === 'highlighter' || ann.type === 'squiggly') {
      const pts = ann.points || [];
      if (pts.length < 4) continue;
      const effOpacity = ann.type === 'highlighter' ? Math.min(opacity, 0.35) : opacity;
      for (let i = 0; i < pts.length - 2; i += 2) {
        page.drawLine({
          start: { x: (ann.x || 0) + pts[i], y: toPdfY((ann.y || 0) + pts[i + 1]) },
          end: { x: (ann.x || 0) + pts[i + 2], y: toPdfY((ann.y || 0) + pts[i + 3]) },
          thickness: strokeW,
          color: strokeCol,
          opacity: effOpacity,
        });
      }
    } else if (ann.type === 'line' || ann.type === 'underline' || ann.type === 'strikethrough' || ann.type === 'arrow' || ann.type === 'measurement') {
      const pts = ann.points || [0, 0, 80, 0];
      const x1 = (ann.x || 0) + pts[0];
      const y1 = (ann.y || 0) + pts[1];
      const x2 = (ann.x || 0) + pts[2];
      const y2 = (ann.y || 0) + pts[3];

      page.drawLine({
        start: { x: x1, y: toPdfY(y1) },
        end: { x: x2, y: toPdfY(y2) },
        thickness: strokeW,
        color: strokeCol,
        opacity,
      });

      if (ann.type === 'arrow' || ann.type === 'measurement') {
        const angle = Math.atan2(y2 - y1, x2 - x1);
        const headLen = Math.max(8, strokeW * 3.5);
        const a1 = angle - Math.PI / 6;
        const a2 = angle + Math.PI / 6;
        page.drawLine({
          start: { x: x2, y: toPdfY(y2) },
          end: { x: x2 - headLen * Math.cos(a1), y: toPdfY(y2 - headLen * Math.sin(a1)) },
          thickness: strokeW,
          color: strokeCol,
          opacity,
        });
        page.drawLine({
          start: { x: x2, y: toPdfY(y2) },
          end: { x: x2 - headLen * Math.cos(a2), y: toPdfY(y2 - headLen * Math.sin(a2)) },
          thickness: strokeW,
          color: strokeCol,
          opacity,
        });
      }

      if (ann.type === 'measurement') {
        const lenPt = Math.hypot(x2 - x1, y2 - y1);
        const label = `${(lenPt / PT_PER_MM).toFixed(1)} mm`;
        const font = await getFont(pdfDoc, 'Helvetica', true, false);
        const mx = (x1 + x2) / 2;
        const my = (y1 + y2) / 2 - 6;
        page.drawText(label, { x: mx - 14, y: toPdfY(my), size: 8.5, font, color: strokeCol, opacity });
      }
    } else if (ann.type === 'rect' || ann.type === 'sticky' || ann.type === 'callout') {
      const w = ann.width || 100;
      const h = ann.height || 60;
      const x = ann.x || 0;
      const y = ann.y || 0;
      page.drawRectangle({
        x,
        y: toPdfY(y + h),
        width: w,
        height: h,
        color: fillCol || (ann.type === 'sticky' ? rgb(1, 0.96, 0.65) : undefined),
        opacity: fillCol || ann.type === 'sticky' ? opacity : 0,
        borderColor: strokeCol,
        borderWidth: strokeW,
        borderOpacity: opacity,
      });

      if ((ann.type === 'sticky' || ann.type === 'callout') && ann.text) {
        const font = await getFont(pdfDoc, ann.fontFamily || 'Helvetica', !!ann.bold, !!ann.italic);
        const fontSize = ann.fontSize || 11;
        const lines = wrapTextLines(ann.text, font, fontSize, Math.max(20, w - 12));
        lines.forEach((line, idx) => {
          const ly = y + 14 + idx * (fontSize * 1.25);
          if (ly < y + h - 4) {
            page.drawText(line, {
              x: x + 6,
              y: toPdfY(ly),
              size: fontSize,
              font,
              color: hexToRgbColor(ann.textColor || '#0f172a'),
              opacity,
            });
          }
        });
      }
    } else if (ann.type === 'circle' || ann.type === 'ellipse') {
      const w = ann.width || 80;
      const h = ann.type === 'circle' ? w : ann.height || 60;
      const cx = (ann.x || 0) + w / 2;
      const cy = (ann.y || 0) + h / 2;
      page.drawEllipse({
        x: cx,
        y: toPdfY(cy),
        xScale: w / 2,
        yScale: h / 2,
        color: fillCol || undefined,
        opacity: fillCol ? opacity : 0,
        borderColor: strokeCol,
        borderWidth: strokeW,
        borderOpacity: opacity,
      });
    } else if (ann.type === 'polygon') {
      const w = ann.width || 80;
      const h = ann.height || 80;
      const cx = (ann.x || 0) + w / 2;
      const cy = (ann.y || 0) + h / 2;
      const sides = ann.sides || 5;
      const rx = w / 2;
      const ry = h / 2;
      const verts = [];
      for (let i = 0; i < sides; i++) {
        const a = -Math.PI / 2 + (i * 2 * Math.PI) / sides;
        verts.push({ x: cx + Math.cos(a) * rx, y: toPdfY(cy + Math.sin(a) * ry) });
      }
      for (let i = 0; i < verts.length; i++) {
        const p1 = verts[i];
        const p2 = verts[(i + 1) % verts.length];
        page.drawLine({ start: p1, end: p2, thickness: strokeW, color: strokeCol, opacity });
      }
    } else if (ann.type === 'text' || ann.type === 'textbox') {
      const w = ann.width || 160;
      const h = ann.height || 40;
      const x = ann.x || 0;
      const y = ann.y || 0;
      if (ann.bgColor && ann.bgColor !== 'transparent') {
        page.drawRectangle({
          x,
          y: toPdfY(y + h),
          width: w,
          height: h,
          color: hexToRgbColor(ann.bgColor),
          opacity,
          borderColor: ann.type === 'textbox' ? strokeCol : undefined,
          borderWidth: ann.type === 'textbox' ? strokeW : 0,
        });
      } else if (ann.type === 'textbox' && strokeW > 0) {
        page.drawRectangle({
          x,
          y: toPdfY(y + h),
          width: w,
          height: h,
          borderColor: strokeCol,
          borderWidth: strokeW,
          borderOpacity: opacity,
        });
      }

      const font = await getFont(pdfDoc, ann.fontFamily || 'Helvetica', !!ann.bold, !!ann.italic);
      const fontSize = ann.fontSize || 14;
      const lines = wrapTextLines(ann.text || '', font, fontSize, Math.max(20, w - 8));
      const textColor = hexToRgbColor(ann.textColor || ann.strokeColor || '#0f172a');
      lines.forEach((line, idx) => {
        const lineW = font.widthOfTextAtSize(line, fontSize);
        let tx = x + 4;
        if (ann.align === 'center') tx = x + Math.max(4, (w - lineW) / 2);
        else if (ann.align === 'right') tx = x + Math.max(4, w - lineW - 4);
        const ty = y + fontSize + 2 + idx * (fontSize * 1.25);
        page.drawText(line, { x: tx, y: toPdfY(ty), size: fontSize, font, color: textColor, opacity });
      });
    } else if (ann.type === 'image' || ann.type === 'signature') {
      const embeddedImg = await embedImageFromDataUrl(pdfDoc, ann.dataUrl);
      if (embeddedImg) {
        const w = ann.width || 140;
        const h = ann.height || 80;
        page.drawImage(embeddedImg, {
          x: ann.x || 0,
          y: toPdfY((ann.y || 0) + h),
          width: w,
          height: h,
          opacity,
        });
      }
    }
  }
}

// Non-rendering page entries that can pull in cross-page link targets, bead rings, thumbnails, or structural bloat
const NON_RENDERING_PAGE_KEYS = [
  'Annots',
  'B',
  'Thumb',
  'StructParents',
  'PieceInfo',
  'Metadata',
  'AA',
  'Trans',
  'Dur',
  'VP',
].map((k) => PDFName.of(k));

async function getLoadedSourcePdf(sourceFileId, sourcePdfCache) {
  if (sourcePdfCache.has(sourceFileId)) return sourcePdfCache.get(sourceFileId);
  const rec = pdfCache.getFileRecord(sourceFileId);
  if (!rec) return null;
  const doc = await PDFDocument.load(rec.bytes, { ignoreEncryption: true });
  sourcePdfCache.set(sourceFileId, doc);
  return doc;
}

/**
 * Batch-embed all referenced source PDF pages per sourceFileId in a single embedPages() call.
 * Using one PDFObjectCopier per source document ensures shared fonts, images, and Form XObjects
 * are copied only ONCE instead of once per page (preventing multi-GB output bloat on large PDFs).
 */
export async function batchEmbedSourcePages(targetDoc, pageRecords, sourcePdfCache = new Map()) {
  const embeddedMap = new Map(); // `${sourceFileId}:${sourcePageIndex}` -> PDFEmbeddedPage
  const indicesByFile = new Map(); // sourceFileId -> Set<number>

  for (const rec of pageRecords) {
    if (!rec || rec.type !== 'pdf' || rec.sourceFileId == null || rec.sourcePageIndex == null) continue;
    let set = indicesByFile.get(rec.sourceFileId);
    if (!set) {
      set = new Set();
      indicesByFile.set(rec.sourceFileId, set);
    }
    set.add(rec.sourcePageIndex);
  }

  for (const [sourceFileId, indexSet] of indicesByFile.entries()) {
    const srcDoc = await getLoadedSourcePdf(sourceFileId, sourcePdfCache);
    if (!srcDoc) continue;
    const totalSrcPages = srcDoc.getPageCount();
    const sortedIndices = [...indexSet].filter((idx) => idx >= 0 && idx < totalSrcPages).sort((a, b) => a - b);
    if (!sortedIndices.length) continue;

    const srcPages = [];
    for (const idx of sortedIndices) {
      const sp = srcDoc.getPage(idx);
      for (const k of NON_RENDERING_PAGE_KEYS) {
        sp.node.delete(k);
      }
      if (!sp.node.Contents()) {
        const emptyRef = srcDoc.context.register(srcDoc.context.flateStream(new Uint8Array(0)));
        sp.node.set(PDFName.of('Contents'), emptyRef);
      }
      srcPages.push(sp);
    }

    const embeddedPages = await targetDoc.embedPages(srcPages);
    sortedIndices.forEach((idx, pos) => {
      embeddedMap.set(`${sourceFileId}:${idx}`, embeddedPages[pos]);
    });
  }

  return embeddedMap;
}

function drawEmbeddedPdfIntoPageBounds(outPage, embedded, pageRecord, dispW, dispH) {
  const rot = ((pageRecord.rotation || 0) % 360 + 360) % 360;
  const srcW = embedded.width;
  const srcH = embedded.height;

  const targetW = pageRecord.widthPt;
  const targetH = pageRecord.heightPt;
  const mode = pageRecord.resizeMode || 'fit';

  let s = 1;
  let ox = 0;
  let oy = 0;
  if (mode === 'fit') {
    s = Math.min(targetW / srcW, targetH / srcH);
    ox = (targetW - srcW * s) / 2;
    oy = (targetH - srcH * s) / 2;
  } else if (mode === 'margin') {
    const pad = 28;
    s = Math.min(Math.max(20, targetW - pad * 2) / srcW, Math.max(20, targetH - pad * 2) / srcH);
    ox = (targetW - srcW * s) / 2;
    oy = (targetH - srcH * s) / 2;
  } else if (mode === 'center') {
    s = 1;
    ox = (targetW - srcW) / 2;
    oy = (targetH - srcH) / 2;
  } else {
    s = 1;
    ox = 0;
    oy = 0;
  }

  if (rot === 0) {
    outPage.drawPage(embedded, { x: ox, y: oy, width: srcW * s, height: srcH * s });
  } else if (rot === 90) {
    outPage.drawPage(embedded, {
      x: oy,
      y: dispH - ox,
      width: srcW * s,
      height: srcH * s,
      rotate: degrees(-90),
    });
  } else if (rot === 180) {
    outPage.drawPage(embedded, {
      x: dispW - ox,
      y: dispH - oy,
      width: srcW * s,
      height: srcH * s,
      rotate: degrees(180),
    });
  } else if (rot === 270) {
    outPage.drawPage(embedded, {
      x: dispW - oy,
      y: ox,
      width: srcW * s,
      height: srcH * s,
      rotate: degrees(90),
    });
  }
}

export async function appendPageRecordToPdf(
  targetDoc,
  pageRecord,
  pageNumber,
  sourcePdfCache = new Map(),
  preEmbeddedMap = null
) {
  const rot = ((pageRecord.rotation || 0) % 360 + 360) % 360;
  const dispW = rot === 90 || rot === 270 ? pageRecord.heightPt : pageRecord.widthPt;
  const dispH = rot === 90 || rot === 270 ? pageRecord.widthPt : pageRecord.heightPt;

  const outPage = targetDoc.addPage([dispW, dispH]);

  if (pageRecord.type === 'blank') {
    outPage.drawRectangle({ x: 0, y: 0, width: dispW, height: dispH, color: rgb(1, 1, 1) });
  } else if (pageRecord.type === 'custom-sheet') {
    await drawCustomSheetVector(targetDoc, outPage, dispW, dispH, pageRecord.sheetConfig || {}, pageNumber);
  } else if (pageRecord.type === 'drawing-page' && pageRecord.drawingDataUrl) {
    outPage.drawRectangle({ x: 0, y: 0, width: dispW, height: dispH, color: rgb(1, 1, 1) });
    const img = await embedImageFromDataUrl(targetDoc, pageRecord.drawingDataUrl);
    if (img) {
      outPage.drawImage(img, { x: 0, y: 0, width: dispW, height: dispH });
    }
  } else if (pageRecord.type === 'pdf' && pageRecord.sourceFileId) {
    const cacheKey = `${pageRecord.sourceFileId}:${pageRecord.sourcePageIndex}`;
    let embedded = preEmbeddedMap?.get(cacheKey) || null;
    if (!embedded) {
      const batch = await batchEmbedSourcePages(targetDoc, [pageRecord], sourcePdfCache);
      embedded = batch.get(cacheKey) || null;
    }
    if (embedded) {
      drawEmbeddedPdfIntoPageBounds(outPage, embedded, pageRecord, dispW, dispH);
    }
  }

  await drawAnnotationsToPdfPage(targetDoc, outPage, pageRecord.annotations || [], dispW, dispH);
  return outPage;
}

/**
 * Draw any PageRecord (PDF, blank, custom-sheet, drawing-page + annotations) into a target
 * bottom-left PDF rectangle { x, y, width, height } on outPage while sharing pre-embedded pages.
 */
export async function drawPageRecordIntoBox(
  targetDoc,
  outPage,
  pageRecord,
  pageNumber,
  { x, y, width, height },
  sourcePdfCache = new Map(),
  preEmbeddedMap = null
) {
  const rot = ((pageRecord.rotation || 0) % 360 + 360) % 360;
  const dispW = rot === 90 || rot === 270 ? pageRecord.heightPt : pageRecord.widthPt;
  const dispH = rot === 90 || rot === 270 ? pageRecord.widthPt : pageRecord.heightPt;
  const baseEmbedded =
    pageRecord.type === 'pdf' && pageRecord.sourceFileId != null
      ? preEmbeddedMap?.get(`${pageRecord.sourceFileId}:${pageRecord.sourcePageIndex}`) || null
      : null;

  const isDirectPdf =
    baseEmbedded &&
    rot === 0 &&
    (pageRecord.resizeMode || 'fit') === 'fit' &&
    (!pageRecord.annotations || pageRecord.annotations.length === 0) &&
    Math.abs(baseEmbedded.width - pageRecord.widthPt) < 0.5 &&
    Math.abs(baseEmbedded.height - pageRecord.heightPt) < 0.5;

  if (isDirectPdf) {
    outPage.drawPage(baseEmbedded, { x, y, width, height });
    return;
  }

  const sx = width / Math.max(1, dispW);
  const sy = height / Math.max(1, dispH);
  outPage.pushOperators(pushGraphicsState(), concatTransformationMatrix(sx, 0, 0, sy, x, y));

  if (pageRecord.type === 'blank') {
    outPage.drawRectangle({ x: 0, y: 0, width: dispW, height: dispH, color: rgb(1, 1, 1) });
  } else if (pageRecord.type === 'custom-sheet') {
    await drawCustomSheetVector(targetDoc, outPage, dispW, dispH, pageRecord.sheetConfig || {}, pageNumber);
  } else if (pageRecord.type === 'drawing-page' && pageRecord.drawingDataUrl) {
    outPage.drawRectangle({ x: 0, y: 0, width: dispW, height: dispH, color: rgb(1, 1, 1) });
    const img = await embedImageFromDataUrl(targetDoc, pageRecord.drawingDataUrl);
    if (img) {
      outPage.drawImage(img, { x: 0, y: 0, width: dispW, height: dispH });
    }
  } else if (baseEmbedded) {
    drawEmbeddedPdfIntoPageBounds(outPage, baseEmbedded, pageRecord, dispW, dispH);
  } else if (pageRecord.type === 'pdf' && pageRecord.sourceFileId != null) {
    const batch = await batchEmbedSourcePages(targetDoc, [pageRecord], sourcePdfCache);
    const emb = batch.get(`${pageRecord.sourceFileId}:${pageRecord.sourcePageIndex}`);
    if (emb) drawEmbeddedPdfIntoPageBounds(outPage, emb, pageRecord, dispW, dispH);
  }

  await drawAnnotationsToPdfPage(targetDoc, outPage, pageRecord.annotations || [], dispW, dispH);
  outPage.pushOperators(popGraphicsState());
}

/**
 * Export full project document (or specific page subset) as a real vector PDF.
 */
export async function exportDocumentPdf(pages, { stripMetadata = false, onProgress = null } = {}) {
  const outDoc = await PDFDocument.create();
  const sourcePdfCache = new Map();
  const preEmbeddedMap = await batchEmbedSourcePages(outDoc, pages, sourcePdfCache);

  for (let i = 0; i < pages.length; i++) {
    await appendPageRecordToPdf(outDoc, pages[i], i + 1, sourcePdfCache, preEmbeddedMap);
    if (i > 0 && i % 25 === 0) {
      onProgress?.(i, pages.length);
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  if (stripMetadata) {
    outDoc.setTitle('');
    outDoc.setAuthor('');
    outDoc.setSubject('');
    outDoc.setKeywords([]);
    outDoc.setProducer('StudyPrint Studio');
    outDoc.setCreator('StudyPrint Studio');
  }

  return outDoc.save({ useObjectStreams: true });
}

/**
 * Export Smart Print Layout (Imposition) sheets as an exact vector-composed PDF.
 * Batch-embeds source pages per source file so fonts, images, and XObjects are shared across
 * all sheets instead of duplicated per item, and transforms annotations inline via PDF CTM.
 */
export async function exportImpositionPdf(impositionState, pagesById, { onProgress = null } = {}) {
  const outDoc = await PDFDocument.create();
  const sourcePdfCache = new Map();
  const font = await getFont(outDoc, 'Helvetica', false, false);

  const referencedPages = [];
  const seenPageIds = new Set();
  for (const sheet of impositionState.sheets || []) {
    for (const item of sheet.items || []) {
      if (!seenPageIds.has(item.sourcePageId)) {
        seenPageIds.add(item.sourcePageId);
        const pg = pagesById.get(item.sourcePageId);
        if (pg) referencedPages.push(pg);
      }
    }
  }

  const preEmbeddedMap = await batchEmbedSourcePages(outDoc, referencedPages, sourcePdfCache);

  // Page index map for custom-sheet page numbering
  const pageNumberById = new Map();
  let pNum = 1;
  for (const pg of pagesById.values()) {
    pageNumberById.set(pg.id, pNum++);
  }

  const destW = impositionState.widthPt;
  const destH = impositionState.heightPt;
  const totalSheets = impositionState.sheets.length;

  for (let sIdx = 0; sIdx < totalSheets; sIdx++) {
    const sheet = impositionState.sheets[sIdx];
    const outPage = outDoc.addPage([destW, destH]);

    // Destination sheet background
    outPage.drawRectangle({
      x: 0,
      y: 0,
      width: destW,
      height: destH,
      color: hexToRgbColor(sheet.backgroundColor || '#ffffff'),
    });

    const items = [...(sheet.items || [])].sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));

    for (const item of items) {
      const pageRec = pagesById.get(item.sourcePageId);
      if (!pageRec) continue;

      const pageRot = ((pageRec.rotation || 0) % 360 + 360) % 360;
      const dispW = pageRot === 90 || pageRot === 270 ? pageRec.heightPt : pageRec.widthPt;
      const dispH = pageRot === 90 || pageRot === 270 ? pageRec.widthPt : pageRec.heightPt;
      const baseEmbedded =
        pageRec.type === 'pdf' && pageRec.sourceFileId != null
          ? preEmbeddedMap.get(`${pageRec.sourceFileId}:${pageRecordIndex(pageRec)}`) || null
          : null;

      const crop = item.crop || { top: 0, right: 0, bottom: 0, left: 0 };
      const visibleFracW = Math.max(0.02, 1 - (crop.left || 0) - (crop.right || 0));
      const visibleFracH = Math.max(0.02, 1 - (crop.top || 0) - (crop.bottom || 0));

      // Placed rectangle in top-left sheet coordinates
      const destX = item.xPt;
      const destTopY = item.yPt;
      const destBoxW = item.widthPt;
      const destBoxH = item.heightPt;
      const destBottomY = destH - (destTopY + destBoxH);

      const cropAspect = (dispW * visibleFracW) / Math.max(0.01, dispH * visibleFracH);
      const boxAspect = destBoxW / Math.max(0.01, destBoxH);

      // Compute full embedded page scale so cropped region matches scaling mode inside destBoxW x destBoxH
      let drawFullW = destBoxW / visibleFracW;
      let drawFullH = destBoxH / visibleFracH;

      if (item.scalingMode === 'crop-fill') {
        if (cropAspect > boxAspect) {
          drawFullH = destBoxH / visibleFracH;
          drawFullW = drawFullH * (dispW / dispH);
        } else {
          drawFullW = destBoxW / visibleFracW;
          drawFullH = drawFullW * (dispH / dispW);
        }
      } else if (item.scalingMode !== 'stretch') {
        // 'preserve' or 'content-aware': preserve cropped region's true aspect ratio inside dest box
        if (cropAspect > boxAspect) {
          const croppedW = destBoxW;
          const croppedH = destBoxW / cropAspect;
          drawFullW = croppedW / visibleFracW;
          drawFullH = croppedH / visibleFracH;
        } else {
          const croppedH = destBoxH;
          const croppedW = destBoxH * cropAspect;
          drawFullW = croppedW / visibleFracW;
          drawFullH = croppedH / visibleFracH;
        }
      }

      // Compute draw origin so cropped region lands inside [destX, destBottomY, destBoxW, destBoxH]
      const croppedDrawW = drawFullW * visibleFracW;
      const croppedDrawH = drawFullH * visibleFracH;
      const centerShiftX = (destBoxW - croppedDrawW) / 2;
      const centerShiftY = (destBoxH - croppedDrawH) / 2;

      const fullDrawX = destX + centerShiftX - (crop.left || 0) * drawFullW;
      const fullDrawBottomY = destBottomY + centerShiftY - (crop.bottom || 0) * drawFullH;

      const clipX = Math.max(destX, destX + centerShiftX);
      const clipRight = Math.min(destX + destBoxW, destX + centerShiftX + croppedDrawW);
      const clipBottom = Math.max(destBottomY, destBottomY + centerShiftY);
      const clipTop = Math.min(destBottomY + destBoxH, destBottomY + centerShiftY + croppedDrawH);

      const rotDeg = item.rotation || 0;
      const cx = destX + destBoxW / 2;
      const cy = destBottomY + destBoxH / 2;

      const rad = (-rotDeg * Math.PI) / 180; // PDF CCW vs UI CW
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const rotatePt = (px, py) => ({
        x: cx + (px - cx) * cos - (py - cy) * sin,
        y: cy + (px - cx) * sin + (py - cy) * cos,
      });

      const cl1 = rotatePt(clipX, clipBottom);
      const cl2 = rotatePt(clipRight, clipBottom);
      const cl3 = rotatePt(clipRight, clipTop);
      const cl4 = rotatePt(clipX, clipTop);

      const c1 = rotatePt(destX, destBottomY);
      const c2 = rotatePt(destX + destBoxW, destBottomY);
      const c3 = rotatePt(destX + destBoxW, destBottomY + destBoxH);
      const c4 = rotatePt(destX, destBottomY + destBoxH);

      outPage.pushOperators(
        pushGraphicsState(),
        moveTo(cl1.x, cl1.y),
        lineTo(cl2.x, cl2.y),
        lineTo(cl3.x, cl3.y),
        lineTo(cl4.x, cl4.y),
        closePath(),
        clip(),
        endPath()
      );

      const isDirectPdf =
        baseEmbedded &&
        pageRot === 0 &&
        (pageRec.resizeMode || 'fit') === 'fit' &&
        (!pageRec.annotations || pageRec.annotations.length === 0) &&
        Math.abs(baseEmbedded.width - pageRec.widthPt) < 0.5 &&
        Math.abs(baseEmbedded.height - pageRec.heightPt) < 0.5;

      if (isDirectPdf) {
        const originRot = rotatePt(fullDrawX, fullDrawBottomY);
        outPage.drawPage(baseEmbedded, {
          x: originRot.x,
          y: originRot.y,
          width: drawFullW,
          height: drawFullH,
          rotate: degrees(-rotDeg),
        });
      } else {
        // Map (0..dispW, 0..dispH) directly into placed/rotated rectangle via PDF CTM
        const sx = drawFullW / Math.max(1, dispW);
        const sy = drawFullH / Math.max(1, dispH);
        const e = cx + (fullDrawX - cx) * cos - (fullDrawBottomY - cy) * sin;
        const f = cy + (fullDrawX - cx) * sin + (fullDrawBottomY - cy) * cos;
        outPage.pushOperators(concatTransformationMatrix(sx * cos, sx * sin, -sy * sin, sy * cos, e, f));

        if (pageRec.type === 'blank') {
          outPage.drawRectangle({ x: 0, y: 0, width: dispW, height: dispH, color: rgb(1, 1, 1) });
        } else if (pageRec.type === 'custom-sheet') {
          await drawCustomSheetVector(
            outDoc,
            outPage,
            dispW,
            dispH,
            pageRec.sheetConfig || {},
            pageNumberById.get(pageRec.id) || 1
          );
        } else if (pageRec.type === 'drawing-page' && pageRec.drawingDataUrl) {
          outPage.drawRectangle({ x: 0, y: 0, width: dispW, height: dispH, color: rgb(1, 1, 1) });
          const img = await embedImageFromDataUrl(outDoc, pageRec.drawingDataUrl);
          if (img) {
            outPage.drawImage(img, { x: 0, y: 0, width: dispW, height: dispH });
          }
        } else if (baseEmbedded) {
          drawEmbeddedPdfIntoPageBounds(outPage, baseEmbedded, pageRec, dispW, dispH);
        }

        await drawAnnotationsToPdfPage(outDoc, outPage, pageRec.annotations || [], dispW, dispH);
      }

      outPage.pushOperators(popGraphicsState());

      if (sheet.showBorders) {
        const bCol = hexToRgbColor(sheet.borderColor || '#cbd5e1');
        outPage.drawLine({ start: c1, end: c2, thickness: 0.75, color: bCol });
        outPage.drawLine({ start: c2, end: c3, thickness: 0.75, color: bCol });
        outPage.drawLine({ start: c3, end: c4, thickness: 0.75, color: bCol });
        outPage.drawLine({ start: c4, end: c1, thickness: 0.75, color: bCol });
      }
    }

    if (sheet.showPageNumbers) {
      const label = `Sheet ${sIdx + 1} / ${totalSheets}`;
      const tw = font.widthOfTextAtSize(label, 9);
      outPage.drawText(label, {
        x: (destW - tw) / 2,
        y: 12,
        size: 9,
        font,
        color: rgb(0.39, 0.45, 0.55),
      });
    }

    if (sIdx > 0 && sIdx % 15 === 0) {
      onProgress?.(sIdx, totalSheets);
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  return outDoc.save({ useObjectStreams: true });
}

function pageRecordIndex(pageRec) {
  return pageRec.sourcePageIndex;
}

export function triggerPdfDownload(bytes, filename = 'studyprint-export.pdf') {
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.pdf') ? filename : `${filename}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

void setGraphicsState;
