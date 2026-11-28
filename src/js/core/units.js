export const PT_PER_INCH = 72;
export const MM_PER_INCH = 25.4;
export const PT_PER_MM = PT_PER_INCH / MM_PER_INCH; // ~2.8346456693

export const PAPER_PRESETS = {
  A4: { label: 'A4 (210 × 297 mm)', widthPt: 595.28, heightPt: 841.89 },
  A3: { label: 'A3 (297 × 420 mm)', widthPt: 841.89, heightPt: 1190.55 },
  A5: { label: 'A5 (148 × 210 mm)', widthPt: 419.53, heightPt: 595.28 },
  Letter: { label: 'Letter (8.5 × 11 in)', widthPt: 612, heightPt: 792 },
  Legal: { label: 'Legal (8.5 × 14 in)', widthPt: 612, heightPt: 1008 },
};

export function ptToMm(pt) {
  return pt / PT_PER_MM;
}

export function mmToPt(mm) {
  return mm * PT_PER_MM;
}

export function ptToIn(pt) {
  return pt / PT_PER_INCH;
}

export function inToPt(inches) {
  return inches * PT_PER_INCH;
}

export function ptToUnit(pt, unit = 'mm') {
  if (unit === 'in') return ptToIn(pt);
  if (unit === 'pt') return pt;
  return ptToMm(pt);
}

export function unitToPt(val, unit = 'mm') {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  if (unit === 'in') return inToPt(num);
  if (unit === 'pt') return num;
  return mmToPt(num);
}

export function formatDim(pt, unit = 'mm', decimals = null) {
  const v = ptToUnit(pt, unit);
  const d = decimals !== null ? decimals : unit === 'in' ? 2 : unit === 'pt' ? 0 : 1;
  return `${v.toFixed(d)} ${unit}`;
}

export function getPresetDimensions(preset, orientation = 'portrait') {
  const base = PAPER_PRESETS[preset] || PAPER_PRESETS.A4;
  if (orientation === 'landscape') {
    return {
      widthPt: Math.max(base.widthPt, base.heightPt),
      heightPt: Math.min(base.widthPt, base.heightPt),
    };
  }
  return {
    widthPt: Math.min(base.widthPt, base.heightPt),
    heightPt: Math.max(base.widthPt, base.heightPt),
  };
}

export function uid(prefix = 'id') {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function deepClone(obj) {
  if (typeof structuredClone === 'function') {
    return structuredClone(obj);
  }
  return JSON.parse(JSON.stringify(obj));
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, i);
  return `${value.toFixed(i === 0 ? 0 : i === 1 ? 1 : 2)} ${units[i]}`;
}
