import Konva from 'konva';
import rough from 'roughjs';
import { PDFDocument } from 'pdf-lib';
import { bus, icon } from '../core/eventBus.js';
import { history } from '../core/historyManager.js';
import { projectManager } from '../core/projectManager.js';
import { attachKonvaPinchZoom, isCoarsePointer } from '../core/touchGestures.js';
import { deepClone, getPresetDimensions, uid } from '../core/units.js';
import { pageManager } from '../pdf/pageManager.js';
import { triggerPdfDownload } from '../pdf/pdfExporter.js';

export const DRAWING_TOOLS = [
  { id: 'select', label: 'Select', icon: 'MousePointer2' },
  { id: 'hand', label: 'Pan', icon: 'Hand' },
  { id: 'pencil', label: 'Pencil', icon: 'Pencil' },
  { id: 'rect', label: 'Rectangle', icon: 'Square' },
  { id: 'diamond', label: 'Diamond', icon: 'Diamond' },
  { id: 'circle', label: 'Circle', icon: 'Circle' },
  { id: 'ellipse', label: 'Ellipse', icon: 'CircleDashed' },
  { id: 'polygon', label: 'Polygon', icon: 'Pentagon' },
  { id: 'arrow', label: 'Arrow', icon: 'ArrowUpRight' },
  { id: 'line', label: 'Line', icon: 'Minus' },
  { id: 'polyline', label: 'Multi-line', icon: 'Spline' },
  { id: 'text', label: 'Text', icon: 'Type' },
  { id: 'image', label: 'Image', icon: 'ImagePlus' },
  { id: 'eraser', label: 'Eraser', icon: 'Eraser' },
];

const roughGen = rough.generator();

function drawRoughDrawableOnCtx(ctx, drawable) {
  for (const drawing of drawable.sets) {
    if (drawing.type === 'path') {
      ctx.beginPath();
      for (const op of drawing.ops) {
        if (op.op === 'move') ctx.moveTo(op.data[0], op.data[1]);
        else if (op.op === 'bcurveTo') ctx.bezierCurveTo(op.data[0], op.data[1], op.data[2], op.data[3], op.data[4], op.data[5]);
        else if (op.op === 'lineTo') ctx.lineTo(op.data[0], op.data[1]);
      }
      ctx.stroke();
    } else if (drawing.type === 'fillSketch' || drawing.type === 'fillPath') {
      ctx.save();
      ctx.fillStyle = drawable.options.fill;
      ctx.strokeStyle = drawable.options.fill;
      ctx.lineWidth = drawable.options.fillWeight || 1;
      ctx.beginPath();
      for (const op of drawing.ops) {
        if (op.op === 'move') ctx.moveTo(op.data[0], op.data[1]);
        else if (op.op === 'bcurveTo') ctx.bezierCurveTo(op.data[0], op.data[1], op.data[2], op.data[3], op.data[4], op.data[5]);
        else if (op.op === 'lineTo') ctx.lineTo(op.data[0], op.data[1]);
      }
      if (drawing.type === 'fillPath') ctx.fill();
      else ctx.stroke();
      ctx.restore();
    }
  }
}

class DrawingWorkspace {
  constructor() {
    this.container = null;
    this.stage = null;
    this.gridLayer = null;
    this.objLayer = null;
    this.uiLayer = null;
    this.transformer = null;
    this.activeTool = 'select';
    this.selectedIds = [];
    this.clipboard = [];
    this.polylineDraft = null;
    this.spacePressed = false;

    this.defaults = {
      strokeColor: '#0f172a',
      fillColor: 'transparent',
      strokeWidth: 2,
      opacity: 1,
      dashed: false,
      fontSize: 18,
      fontFamily: 'DM Sans',
      sides: 6,
    };

    this.onRequestImage = null;
    this.onRequestTextEdit = null;
  }

  mount(container) {
    this.container = container;
    this._renderShell();
    bus.on('project:loaded', () => this.refreshFromProject());
    bus.on('drawing:historyApplied', () => this.refreshFromProject());

    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && this.isVisible() && !this._isTyping(e.target)) {
        this.spacePressed = true;
        this._updateCursor();
      }
    });
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') {
        this.spacePressed = false;
        this._updateCursor();
      }
    });
  }

  isVisible() {
    return this.container && this.container.classList.contains('is-active');
  }

  _isTyping(el) {
    if (!el) return false;
    return ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable;
  }

  onShow() {
    this._initStageIfNeeded();
    this._resizeStage();
    this.refreshFromProject();
  }

  _renderShell() {
    this.container.replaceChildren();
    const wrap = document.createElement('div');
    wrap.className = 'canvas-workspace-container';

    const host = document.createElement('div');
    host.className = 'konva-host';
    host.id = 'drawing-konva-host';

    const hudTop = document.createElement('div');
    hudTop.className = 'canvas-hud-top-left';
    hudTop.id = 'drawing-hud-top';

    const hudBottom = document.createElement('div');
    hudBottom.className = 'canvas-hud-bottom-right';
    hudBottom.id = 'drawing-hud-bottom';

    wrap.append(host, hudTop, hudBottom);
    this.container.appendChild(wrap);

    window.addEventListener('resize', () => {
      if (this.isVisible()) this._resizeStage();
    });
  }

  _initStageIfNeeded() {
    if (this.stage) return;
    const host = document.getElementById('drawing-konva-host');
    if (!host) return;

    const w = Math.max(240, host.clientWidth || 900);
    const h = Math.max(220, host.clientHeight || 620);
    const coarse = isCoarsePointer();

    this.stage = new Konva.Stage({ container: host, width: w, height: h });
    this.gridLayer = new Konva.Layer({ listening: false });
    this.objLayer = new Konva.Layer();
    this.uiLayer = new Konva.Layer();

    this.transformer = new Konva.Transformer({
      rotateEnabled: true,
      anchorSize: coarse ? 16 : 8,
      anchorCornerRadius: coarse ? 4 : 0,
      padding: coarse ? 4 : 0,
      borderStroke: '#2563eb',
      anchorStroke: '#2563eb',
      anchorFill: '#ffffff',
      ignoreStroke: true,
    });
    this.objLayer.add(this.transformer);
    this.stage.add(this.gridLayer, this.objLayer, this.uiLayer);

    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObs = new ResizeObserver(() => {
        if (this.isVisible()) this._resizeStage();
      });
      this._resizeObs.observe(host);
    }

    this._bindStageInteractions();
  }

  _resizeStage() {
    const host = document.getElementById('drawing-konva-host');
    if (!this.stage || !host) return;
    const w = Math.max(240, host.clientWidth);
    const h = Math.max(200, host.clientHeight);
    this.stage.width(w);
    this.stage.height(h);
    this._drawGrid();
  }

  setTool(toolId) {
    if (toolId === 'image') {
      this.onRequestImage?.();
      return;
    }
    this._finalizePolylineIfActive();
    this.activeTool = toolId;
    if (toolId !== 'select') {
      this.selectedIds = [];
      this._syncSelectionVisuals();
    }
    this._updateCursor();
    bus.emit('drawing:toolChanged', toolId);
  }

  _updateCursor() {
    if (!this.stage) return;
    const el = this.stage.container();
    if (this.activeTool === 'hand' || this.spacePressed) el.style.cursor = 'grab';
    else if (this.activeTool === 'select') el.style.cursor = 'default';
    else el.style.cursor = 'crosshair';
  }

  getBoard() {
    return projectManager.getActiveDrawing();
  }

  getSelectedObjects() {
    const board = this.getBoard();
    if (!board) return [];
    const set = new Set(this.selectedIds);
    return board.objects.filter((o) => set.has(o.id));
  }

  _commit(label, mutateFn) {
    const board = this.getBoard();
    if (!board) return;
    const before = deepClone(board.objects);
    mutateFn(board);
    history.push('drawing', label, before, board.objects);
    projectManager.scheduleAutoSave();
    this.refreshFromProject();
    bus.emit('drawing:selectionChanged', this.getSelectedObjects());
  }

  applyHistorySnapshot(objectsSnapshot) {
    const board = this.getBoard();
    if (!board) return;
    board.objects = deepClone(objectsSnapshot);
    this.selectedIds = [];
    projectManager.scheduleAutoSave();
    this.refreshFromProject();
    bus.emit('drawing:selectionChanged', []);
  }

  refreshFromProject() {
    const board = this.getBoard();
    if (!board || !this.stage) return;
    const vp = board.viewport || { x: 0, y: 0, scale: 1 };
    this.stage.position({ x: vp.x, y: vp.y });
    this.stage.scale({ x: vp.scale, y: vp.scale });
    this._drawGrid();
    this._renderObjects();
    this._renderHud();
  }

  _drawGrid() {
    if (!this.gridLayer || !this.stage) return;
    const board = this.getBoard();
    this.gridLayer.destroyChildren();
    if (!board || !board.gridEnabled) {
      this.gridLayer.batchDraw();
      return;
    }

    const scale = this.stage.scaleX() || 1;
    const step = board.gridSize || 20;
    const pos = this.stage.position();
    const w = this.stage.width() / scale;
    const h = this.stage.height() / scale;
    const startX = Math.floor(-pos.x / scale / step) * step - step;
    const endX = startX + w + step * 3;
    const startY = Math.floor(-pos.y / scale / step) * step - step;
    const endY = startY + h + step * 3;

    const isDark = document.documentElement.classList.contains('dark');
    const lineCol = isDark ? 'rgba(148,163,184,0.12)' : 'rgba(100,116,139,0.14)';

    for (let x = startX; x <= endX; x += step) {
      this.gridLayer.add(
        new Konva.Line({
          points: [x, startY, x, endY],
          stroke: lineCol,
          strokeWidth: 1 / scale,
        })
      );
    }
    for (let y = startY; y <= endY; y += step) {
      this.gridLayer.add(
        new Konva.Line({
          points: [startX, y, endX, y],
          stroke: lineCol,
          strokeWidth: 1 / scale,
        })
      );
    }
    this.gridLayer.batchDraw();
  }

  _snap(val) {
    const board = this.getBoard();
    if (!board || !board.snapToGrid) return val;
    const g = board.gridSize || 20;
    return Math.round(val / g) * g;
  }

  _renderObjects() {
    const board = this.getBoard();
    if (!board || !this.objLayer) return;

    const tr = this.transformer;
    this.objLayer.getChildren().forEach((c) => {
      if (c !== tr) c.destroy();
    });

    const sketchMode = board.sketchMode !== false;

    board.objects.forEach((obj) => {
      const node = this._createKonvaNode(obj, sketchMode);
      if (node) this.objLayer.add(node);
    });

    this._syncSelectionVisuals();
    tr.moveToTop();
    this.objLayer.batchDraw();
  }

  _syncSelectionVisuals() {
    if (!this.transformer || !this.objLayer) return;
    const nodes = this.selectedIds
      .map((id) => this.objLayer.findOne(`#${id}`))
      .filter(Boolean);
    this.transformer.nodes(nodes);
    this.objLayer.batchDraw();
  }

  _createKonvaNode(obj, sketchMode) {
    const common = {
      id: obj.id,
      x: obj.x || 0,
      y: obj.y || 0,
      rotation: obj.rotation || 0,
      opacity: obj.opacity ?? 1,
      draggable: this.activeTool === 'select',
    };

    const seed = obj.seed || 1;
    const stroke = obj.strokeColor || '#0f172a';
    const fill = obj.fillColor && obj.fillColor !== 'transparent' ? obj.fillColor : undefined;
    const sw = obj.strokeWidth || 2;
    const dash = obj.dashed ? [8, 6] : undefined;
    const roughOpts = {
      seed,
      stroke,
      strokeWidth: sw,
      fill,
      fillStyle: 'hachure',
      roughness: 1.5,
      bowing: 1.1,
      strokeLineDash: dash,
    };

    let node = null;

    if (obj.type === 'pencil' || obj.type === 'polyline') {
      node = new Konva.Line({
        ...common,
        points: obj.points || [],
        stroke,
        strokeWidth: sw,
        dash,
        lineCap: 'round',
        lineJoin: 'round',
        tension: obj.type === 'pencil' ? 0.3 : 0,
        hitStrokeWidth: 14,
      });
    } else if (obj.type === 'line') {
      const pts = obj.points || [0, 0, 120, 0];
      if (sketchMode) {
        const drawable = roughGen.line(pts[0], pts[1], pts[2], pts[3], roughOpts);
        node = new Konva.Shape({
          ...common,
          sceneFunc: (ctx, shape) => {
            ctx.strokeStyle = stroke;
            ctx.lineWidth = sw;
            if (dash) ctx.setLineDash(dash);
            drawRoughDrawableOnCtx(ctx, drawable);
            ctx.fillStrokeShape(shape);
          },
          hitFunc: (ctx, shape) => {
            ctx.beginPath();
            ctx.moveTo(pts[0], pts[1]);
            ctx.lineTo(pts[2], pts[3]);
            ctx.lineWidth = 14;
            ctx.strokeShape(shape);
          },
        });
      } else {
        node = new Konva.Line({ ...common, points: pts, stroke, strokeWidth: sw, dash, hitStrokeWidth: 14 });
      }
    } else if (obj.type === 'arrow') {
      const pts = obj.points || [0, 0, 120, 0];
      node = new Konva.Arrow({
        ...common,
        points: pts,
        stroke,
        fill: stroke,
        strokeWidth: sw,
        dash,
        pointerLength: Math.max(9, sw * 4),
        pointerWidth: Math.max(8, sw * 3.5),
        hitStrokeWidth: 14,
      });
    } else if (obj.type === 'rect') {
      const w = obj.width || 120;
      const h = obj.height || 80;
      if (sketchMode) {
        const drawable = roughGen.rectangle(0, 0, w, h, roughOpts);
        node = new Konva.Shape({
          ...common,
          width: w,
          height: h,
          sceneFunc: (ctx) => {
            ctx.strokeStyle = stroke;
            ctx.lineWidth = sw;
            if (dash) ctx.setLineDash(dash);
            drawRoughDrawableOnCtx(ctx, drawable);
          },
          hitFunc: (ctx, shape) => {
            ctx.beginPath();
            ctx.rect(0, 0, w, h);
            ctx.closePath();
            ctx.fillStrokeShape(shape);
          },
        });
      } else {
        node = new Konva.Rect({ ...common, width: w, height: h, stroke, fill, strokeWidth: sw, dash, cornerRadius: 4 });
      }
    } else if (obj.type === 'diamond') {
      const w = obj.width || 110;
      const h = obj.height || 90;
      const polyPts = [
        [w / 2, 0],
        [w, h / 2],
        [w / 2, h],
        [0, h / 2],
      ];
      if (sketchMode) {
        const drawable = roughGen.polygon(polyPts, roughOpts);
        node = new Konva.Shape({
          ...common,
          width: w,
          height: h,
          sceneFunc: (ctx) => {
            ctx.strokeStyle = stroke;
            ctx.lineWidth = sw;
            if (dash) ctx.setLineDash(dash);
            drawRoughDrawableOnCtx(ctx, drawable);
          },
          hitFunc: (ctx, shape) => {
            ctx.beginPath();
            ctx.moveTo(w / 2, 0);
            ctx.lineTo(w, h / 2);
            ctx.lineTo(w / 2, h);
            ctx.lineTo(0, h / 2);
            ctx.closePath();
            ctx.fillStrokeShape(shape);
          },
        });
      } else {
        node = new Konva.Line({
          ...common,
          width: w,
          height: h,
          points: polyPts.flat(),
          closed: true,
          stroke,
          fill,
          strokeWidth: sw,
          dash,
        });
      }
    } else if (obj.type === 'circle' || obj.type === 'ellipse') {
      const w = obj.width || 100;
      const h = obj.type === 'circle' ? w : obj.height || 75;
      if (sketchMode) {
        const drawable = roughGen.ellipse(w / 2, h / 2, w, h, roughOpts);
        node = new Konva.Shape({
          ...common,
          width: w,
          height: h,
          sceneFunc: (ctx) => {
            ctx.strokeStyle = stroke;
            ctx.lineWidth = sw;
            if (dash) ctx.setLineDash(dash);
            drawRoughDrawableOnCtx(ctx, drawable);
          },
          hitFunc: (ctx, shape) => {
            ctx.beginPath();
            ctx.ellipse(w / 2, h / 2, Math.max(2, w / 2), Math.max(2, h / 2), 0, 0, Math.PI * 2);
            ctx.fillStrokeShape(shape);
          },
        });
      } else {
        node = new Konva.Ellipse({
          ...common,
          x: (obj.x || 0) + w / 2,
          y: (obj.y || 0) + h / 2,
          radiusX: Math.max(2, w / 2),
          radiusY: Math.max(2, h / 2),
          stroke,
          fill,
          strokeWidth: sw,
          dash,
        });
      }
    } else if (obj.type === 'polygon') {
      const w = obj.width || 100;
      const h = obj.height || 100;
      const sides = obj.sides || 6;
      const cx = w / 2;
      const cy = h / 2;
      const pts = [];
      for (let i = 0; i < sides; i++) {
        const a = -Math.PI / 2 + (i * 2 * Math.PI) / sides;
        pts.push([cx + Math.cos(a) * cx, cy + Math.sin(a) * cy]);
      }
      if (sketchMode) {
        const drawable = roughGen.polygon(pts, roughOpts);
        node = new Konva.Shape({
          ...common,
          width: w,
          height: h,
          sceneFunc: (ctx) => {
            ctx.strokeStyle = stroke;
            ctx.lineWidth = sw;
            if (dash) ctx.setLineDash(dash);
            drawRoughDrawableOnCtx(ctx, drawable);
          },
          hitFunc: (ctx, shape) => {
            ctx.beginPath();
            pts.forEach(([px, py], i) => (i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py)));
            ctx.closePath();
            ctx.fillStrokeShape(shape);
          },
        });
      } else {
        node = new Konva.Line({
          ...common,
          width: w,
          height: h,
          points: pts.flat(),
          closed: true,
          stroke,
          fill,
          strokeWidth: sw,
          dash,
        });
      }
    } else if (obj.type === 'text') {
      node = new Konva.Text({
        ...common,
        width: obj.width || 200,
        text: obj.text || 'Label',
        fontSize: obj.fontSize || 18,
        fontFamily: obj.fontFamily || 'DM Sans, sans-serif',
        fontStyle: [obj.bold ? 'bold' : '', obj.italic ? 'italic' : ''].filter(Boolean).join(' ') || 'normal',
        fill: stroke,
      });
    } else if (obj.type === 'image' && obj.dataUrl) {
      const kImg = new Konva.Image({
        ...common,
        width: obj.width || 180,
        height: obj.height || 120,
      });
      const img = new Image();
      img.onload = () => {
        kImg.image(img);
        this.objLayer?.batchDraw();
      };
      img.src = obj.dataUrl;
      node = kImg;
    }

    if (!node) return null;

    node.on('click tap', (e) => {
      if (this.activeTool === 'eraser') {
        e.cancelBubble = true;
        this._commit('Erase object', (b) => {
          b.objects = b.objects.filter((o) => o.id !== obj.id);
        });
        return;
      }
      if (this.activeTool === 'select') {
        e.cancelBubble = true;
        const board = this.getBoard();
        const groupMembers = obj.groupId
          ? board.objects.filter((o) => o.groupId === obj.groupId).map((o) => o.id)
          : [obj.id];

        if (e.evt.shiftKey) {
          const set = new Set(this.selectedIds);
          if (set.has(obj.id)) groupMembers.forEach((id) => set.delete(id));
          else groupMembers.forEach((id) => set.add(id));
          this.selectedIds = [...set];
        } else {
          this.selectedIds = groupMembers;
        }
        this._syncSelectionVisuals();
        bus.emit('drawing:selectionChanged', this.getSelectedObjects());
      }
    });

    node.on('dblclick dbltap', () => {
      if (obj.type === 'text') this.onRequestTextEdit?.(obj);
    });

    node.on('dragend', () => {
      const nx = this._snap(node.x());
      const ny = this._snap(node.y());
      const board = this.getBoard();
      const dx = nx - (obj.x || 0);
      const dy = ny - (obj.y || 0);
      const isEllipsePrecise = !board.sketchMode && (obj.type === 'circle' || obj.type === 'ellipse');
      const finalDx = isEllipsePrecise ? nx - ((obj.x || 0) + (obj.width || 100) / 2) : dx;
      const finalDy = isEllipsePrecise ? ny - ((obj.y || 0) + (obj.height || 75) / 2) : dy;

      this._commit('Move drawing object', (b) => {
        const idsToMove = this.selectedIds.includes(obj.id) ? new Set(this.selectedIds) : new Set([obj.id]);
        b.objects.forEach((item) => {
          if (idsToMove.has(item.id)) {
            item.x = (item.x || 0) + finalDx;
            item.y = (item.y || 0) + finalDy;
          }
        });
      });
    });

    node.on('transformend', () => {
      const sx = node.scaleX();
      const sy = node.scaleY();
      const rot = node.rotation();
      const board = this.getBoard();
      const isEllipsePrecise = !board.sketchMode && (obj.type === 'circle' || obj.type === 'ellipse');
      node.scaleX(1);
      node.scaleY(1);

      this._commit('Resize drawing object', (b) => {
        const target = b.objects.find((o) => o.id === obj.id);
        if (!target) return;
        target.rotation = rot;
        if (target.points) {
          target.x = node.x();
          target.y = node.y();
          target.points = target.points.map((v, i) => (i % 2 === 0 ? v * sx : v * sy));
        } else if (isEllipsePrecise) {
          const nw = Math.max(10, (target.width || 100) * sx);
          const nh = target.type === 'circle' ? nw : Math.max(10, (target.height || 75) * sy);
          target.width = nw;
          target.height = nh;
          target.x = node.x() - nw / 2;
          target.y = node.y() - nh / 2;
        } else {
          target.x = node.x();
          target.y = node.y();
          target.width = Math.max(12, (target.width || 100) * sx);
          if (target.type !== 'text') {
            target.height = Math.max(12, (target.height || 80) * sy);
          }
        }
      });
    });

    return node;
  }

  _bindStageInteractions() {
    const stage = this.stage;
    let mode = null; // 'pan' | 'marquee' | 'draw'
    let panStart = null;
    let startStagePos = null;
    let startWorld = null;
    let draftShape = null;
    let marqueeRect = null;
    let freePts = [];

    const getWorldPtr = () => {
      const p = stage.getPointerPosition();
      if (!p) return null;
      const scale = stage.scaleX() || 1;
      const pos = stage.position();
      return { x: (p.x - pos.x) / scale, y: (p.y - pos.y) / scale };
    };

    stage.on('wheel', (e) => {
      e.evt.preventDefault();
      const board = this.getBoard();
      if (!board) return;
      const oldScale = stage.scaleX() || 1;
      const ptr = stage.getPointerPosition();
      if (!ptr) return;
      const mousePointTo = {
        x: (ptr.x - stage.x()) / oldScale,
        y: (ptr.y - stage.y()) / oldScale,
      };
      const factor = e.evt.deltaY < 0 ? 1.09 : 0.91;
      const newScale = Math.max(0.2, Math.min(4, oldScale * factor));
      const newPos = {
        x: ptr.x - mousePointTo.x * newScale,
        y: ptr.y - mousePointTo.y * newScale,
      };
      board.viewport = { x: newPos.x, y: newPos.y, scale: newScale };
      stage.scale({ x: newScale, y: newScale });
      stage.position(newPos);
      this._drawGrid();
      this._renderHud();
      projectManager.scheduleAutoSave();
    });

    let isPinching = false;

    const cancelActiveDraft = () => {
      mode = null;
      panStart = null;
      startStagePos = null;
      startWorld = null;
      freePts = [];
      if (draftShape) {
        draftShape.destroy();
        draftShape = null;
      }
      if (marqueeRect) {
        marqueeRect.destroy();
        marqueeRect = null;
      }
      this.uiLayer.batchDraw();
    };

    attachKonvaPinchZoom({
      stage,
      getViewport: () => ({
        x: stage.x(),
        y: stage.y(),
        scale: stage.scaleX() || 1,
      }),
      setViewport: (vp) => {
        const board = this.getBoard();
        if (board) board.viewport = { x: vp.x, y: vp.y, scale: vp.scale };
        stage.position({ x: vp.x, y: vp.y });
        stage.scale({ x: vp.scale, y: vp.scale });
        this._drawGrid();
        this._renderHud();
      },
      minScale: 0.2,
      maxScale: 4,
      onPinchStart: () => {
        isPinching = true;
        cancelActiveDraft();
      },
      onPinchEnd: () => {
        isPinching = false;
        projectManager.scheduleAutoSave();
      },
    });

    stage.on('mousedown touchstart', (e) => {
      if (isPinching || (e.evt?.touches && e.evt.touches.length > 1)) return;
      if (this.activeTool === 'hand' || this.spacePressed || e.evt.button === 1) {
        mode = 'pan';
        panStart = stage.getPointerPosition();
        startStagePos = { ...stage.position() };
        return;
      }

      const wp = getWorldPtr();
      if (!wp) return;

      if (this.activeTool === 'polyline') {
        if (!this.polylineDraft) {
          this.polylineDraft = {
            origin: { x: this._snap(wp.x), y: this._snap(wp.y) },
            points: [0, 0],
            node: new Konva.Line({
              x: this._snap(wp.x),
              y: this._snap(wp.y),
              points: [0, 0],
              stroke: this.defaults.strokeColor,
              strokeWidth: this.defaults.strokeWidth,
              dash: this.defaults.dashed ? [8, 6] : undefined,
            }),
          };
          this.uiLayer.add(this.polylineDraft.node);
          this._renderHud();
        } else {
          this.polylineDraft.points.push(
            this._snap(wp.x) - this.polylineDraft.origin.x,
            this._snap(wp.y) - this.polylineDraft.origin.y
          );
          this.polylineDraft.node.points(this.polylineDraft.points);
        }
        this.uiLayer.batchDraw();
        return;
      }

      if (this.activeTool === 'select') {
        if (e.target === stage) {
          mode = 'marquee';
          startWorld = wp;
          marqueeRect = new Konva.Rect({
            x: wp.x,
            y: wp.y,
            width: 0,
            height: 0,
            fill: 'rgba(37,99,235,0.1)',
            stroke: '#2563eb',
            strokeWidth: 1 / (stage.scaleX() || 1),
          });
          this.uiLayer.add(marqueeRect);
          if (!e.evt.shiftKey) {
            this.selectedIds = [];
            this._syncSelectionVisuals();
            bus.emit('drawing:selectionChanged', []);
          }
        }
        return;
      }

      if (this.activeTool === 'text') {
        const obj = {
          id: uid('drw'),
          type: 'text',
          x: this._snap(wp.x),
          y: this._snap(wp.y),
          width: 220,
          text: 'Concept Label',
          fontSize: this.defaults.fontSize,
          fontFamily: this.defaults.fontFamily,
          strokeColor: this.defaults.strokeColor,
          opacity: this.defaults.opacity,
          rotation: 0,
          seed: Math.floor(Math.random() * 10000),
        };
        this._commit('Add text', (b) => b.objects.push(obj));
        this.setTool('select');
        this.selectedIds = [obj.id];
        this._syncSelectionVisuals();
        this.onRequestTextEdit?.(obj);
        return;
      }

      if (this.activeTool === 'eraser') {
        mode = 'erase';
        return;
      }

      mode = 'draw';
      startWorld = this.activeTool === 'pencil' ? wp : { x: this._snap(wp.x), y: this._snap(wp.y) };
      freePts = [0, 0];

      if (this.activeTool === 'pencil') {
        draftShape = new Konva.Line({
          x: startWorld.x,
          y: startWorld.y,
          points: freePts,
          stroke: this.defaults.strokeColor,
          strokeWidth: this.defaults.strokeWidth,
          lineCap: 'round',
          lineJoin: 'round',
        });
      } else if (this.activeTool === 'line' || this.activeTool === 'arrow') {
        const Cls = this.activeTool === 'arrow' ? Konva.Arrow : Konva.Line;
        draftShape = new Cls({
          x: startWorld.x,
          y: startWorld.y,
          points: [0, 0, 1, 0],
          stroke: this.defaults.strokeColor,
          fill: this.defaults.strokeColor,
          strokeWidth: this.defaults.strokeWidth,
        });
      } else {
        draftShape = new Konva.Rect({
          x: startWorld.x,
          y: startWorld.y,
          width: 1,
          height: 1,
          stroke: this.defaults.strokeColor,
          strokeWidth: this.defaults.strokeWidth,
          dash: [4, 4],
        });
      }
      this.uiLayer.add(draftShape);
    });

    stage.on('dblclick dbltap', () => {
      if (this.activeTool === 'polyline' && this.polylineDraft) {
        this._finalizePolylineIfActive();
      }
    });

    stage.on('mousemove touchmove', () => {
      if (isPinching) return;
      if (mode === 'pan' && panStart && startStagePos) {
        const p = stage.getPointerPosition();
        if (!p) return;
        const board = this.getBoard();
        const nx = startStagePos.x + (p.x - panStart.x);
        const ny = startStagePos.y + (p.y - panStart.y);
        stage.position({ x: nx, y: ny });
        if (board) board.viewport = { x: nx, y: ny, scale: stage.scaleX() };
        this._drawGrid();
        return;
      }

      const wp = getWorldPtr();
      if (!wp) return;

      if (mode === 'erase') {
        const hit = this.objLayer.getIntersection(stage.getPointerPosition());
        if (hit && hit.id()) {
          this._commit('Erase object', (b) => {
            b.objects = b.objects.filter((o) => o.id !== hit.id());
          });
        }
        return;
      }

      if (mode === 'marquee' && marqueeRect && startWorld) {
        marqueeRect.x(Math.min(startWorld.x, wp.x));
        marqueeRect.y(Math.min(startWorld.y, wp.y));
        marqueeRect.width(Math.abs(wp.x - startWorld.x));
        marqueeRect.height(Math.abs(wp.y - startWorld.y));
        this.uiLayer.batchDraw();
        return;
      }

      if (mode === 'draw' && draftShape && startWorld) {
        const cur = this.activeTool === 'pencil' ? wp : { x: this._snap(wp.x), y: this._snap(wp.y) };
        const dx = cur.x - startWorld.x;
        const dy = cur.y - startWorld.y;

        if (this.activeTool === 'pencil') {
          freePts.push(dx, dy);
          draftShape.points(freePts);
        } else if (this.activeTool === 'line' || this.activeTool === 'arrow') {
          draftShape.points([0, 0, dx, dy]);
        } else {
          draftShape.x(Math.min(startWorld.x, cur.x));
          draftShape.y(Math.min(startWorld.y, cur.y));
          draftShape.width(Math.max(4, Math.abs(dx)));
          draftShape.height(Math.max(4, Math.abs(dy)));
        }
        this.uiLayer.batchDraw();
      }
    });

    stage.on('mouseup touchend', () => {
      if (mode === 'pan') {
        mode = null;
        projectManager.scheduleAutoSave();
        return;
      }
      if (mode === 'marquee' && marqueeRect) {
        const box = marqueeRect.getClientRect();
        marqueeRect.destroy();
        marqueeRect = null;
        this.uiLayer.batchDraw();

        const board = this.getBoard();
        if (board && box.width > 5 && box.height > 5) {
          const hits = [];
          this.objLayer.getChildren().forEach((n) => {
            if (n === this.transformer || !n.id()) return;
            const r = n.getClientRect();
            const intersects =
              r.x <= box.x + box.width &&
              r.x + r.width >= box.x &&
              r.y <= box.y + box.height &&
              r.y + r.height >= box.y;
            if (intersects) hits.push(n.id());
          });
          this.selectedIds = hits;
          this._syncSelectionVisuals();
          bus.emit('drawing:selectionChanged', this.getSelectedObjects());
        }
        mode = null;
        return;
      }
      if (mode === 'draw' && draftShape && startWorld) {
        const tool = this.activeTool;
        let created = null;
        const seed = Math.floor(Math.random() * 100000);

        if (tool === 'pencil' && freePts.length >= 4) {
          created = {
            id: uid('drw'),
            type: 'pencil',
            x: startWorld.x,
            y: startWorld.y,
            points: freePts,
            strokeColor: this.defaults.strokeColor,
            strokeWidth: this.defaults.strokeWidth,
            opacity: this.defaults.opacity,
            dashed: this.defaults.dashed,
            rotation: 0,
            seed,
          };
        } else if (tool === 'line' || tool === 'arrow') {
          const pts = draftShape.points();
          if (Math.hypot(pts[2], pts[3]) >= 6) {
            created = {
              id: uid('drw'),
              type: tool,
              x: startWorld.x,
              y: startWorld.y,
              points: pts,
              strokeColor: this.defaults.strokeColor,
              strokeWidth: this.defaults.strokeWidth,
              opacity: this.defaults.opacity,
              dashed: this.defaults.dashed,
              rotation: 0,
              seed,
            };
          }
        } else if (draftShape.width() >= 8 && draftShape.height() >= 8) {
          const w = draftShape.width();
          const h = tool === 'circle' || tool === 'polygon' ? Math.max(w, draftShape.height()) : draftShape.height();
          created = {
            id: uid('drw'),
            type: tool,
            x: draftShape.x(),
            y: draftShape.y(),
            width: w,
            height: h,
            sides: this.defaults.sides,
            strokeColor: this.defaults.strokeColor,
            fillColor: this.defaults.fillColor,
            strokeWidth: this.defaults.strokeWidth,
            opacity: this.defaults.opacity,
            dashed: this.defaults.dashed,
            rotation: 0,
            seed,
          };
        }

        draftShape.destroy();
        draftShape = null;
        this.uiLayer.batchDraw();

        if (created) {
          this._commit(`Draw ${tool}`, (b) => b.objects.push(created));
          if (tool !== 'pencil') {
            this.selectedIds = [created.id];
            this._syncSelectionVisuals();
            bus.emit('drawing:selectionChanged', this.getSelectedObjects());
          }
        }
      }
      mode = null;
    });
  }

  _finalizePolylineIfActive() {
    if (!this.polylineDraft) return;
    const { origin, points, node } = this.polylineDraft;
    node.destroy();
    this.uiLayer?.batchDraw();
    this.polylineDraft = null;
    if (points.length >= 6) {
      const created = {
        id: uid('drw'),
        type: 'polyline',
        x: origin.x,
        y: origin.y,
        points,
        strokeColor: this.defaults.strokeColor,
        strokeWidth: this.defaults.strokeWidth,
        opacity: this.defaults.opacity,
        dashed: this.defaults.dashed,
        rotation: 0,
        seed: Math.floor(Math.random() * 100000),
      };
      this._commit('Draw multi-point line', (b) => b.objects.push(created));
    }
    this._renderHud();
  }

  toggleSketchMode() {
    const board = this.getBoard();
    if (!board) return;
    board.sketchMode = !board.sketchMode;
    projectManager.scheduleAutoSave();
    this.refreshFromProject();
  }

  toggleGrid() {
    const board = this.getBoard();
    if (!board) return;
    board.gridEnabled = !board.gridEnabled;
    projectManager.scheduleAutoSave();
    this.refreshFromProject();
  }

  toggleSnap() {
    const board = this.getBoard();
    if (!board) return;
    board.snapToGrid = !board.snapToGrid;
    projectManager.scheduleAutoSave();
    this._renderHud();
  }

  updateSelected(patch) {
    if (!this.selectedIds.length) return;
    const set = new Set(this.selectedIds);
    this._commit('Update style', (b) => {
      b.objects.forEach((o) => {
        if (set.has(o.id)) Object.assign(o, patch);
      });
    });
  }

  groupSelected() {
    if (this.selectedIds.length < 2) return;
    const gid = uid('grp');
    const set = new Set(this.selectedIds);
    this._commit('Group objects', (b) => {
      b.objects.forEach((o) => {
        if (set.has(o.id)) o.groupId = gid;
      });
    });
  }

  ungroupSelected() {
    if (!this.selectedIds.length) return;
    const set = new Set(this.selectedIds);
    this._commit('Ungroup objects', (b) => {
      b.objects.forEach((o) => {
        if (set.has(o.id)) delete o.groupId;
      });
    });
  }

  deleteSelected() {
    if (!this.selectedIds.length) return;
    const set = new Set(this.selectedIds);
    this.selectedIds = [];
    this._commit('Delete objects', (b) => {
      b.objects = b.objects.filter((o) => !set.has(o.id));
    });
  }

  duplicateSelected() {
    const sel = this.getSelectedObjects();
    if (!sel.length) return;
    const newIds = [];
    this._commit('Duplicate objects', (b) => {
      sel.forEach((o) => {
        const copy = deepClone(o);
        copy.id = uid('drw');
        copy.x = (copy.x || 0) + 20;
        copy.y = (copy.y || 0) + 20;
        if (copy.groupId) copy.groupId = `${copy.groupId}_copy`;
        b.objects.push(copy);
        newIds.push(copy.id);
      });
    });
    this.selectedIds = newIds;
    this._syncSelectionVisuals();
  }

  copySelected() {
    this.clipboard = deepClone(this.getSelectedObjects());
  }

  pasteClipboard() {
    if (!this.clipboard.length) return;
    const newIds = [];
    this._commit('Paste objects', (b) => {
      this.clipboard.forEach((o) => {
        const copy = deepClone(o);
        copy.id = uid('drw');
        copy.x = (copy.x || 0) + 24;
        copy.y = (copy.y || 0) + 24;
        b.objects.push(copy);
        newIds.push(copy.id);
      });
    });
    this.selectedIds = newIds;
    this._syncSelectionVisuals();
  }

  selectAll() {
    const board = this.getBoard();
    if (!board) return;
    this.selectedIds = board.objects.map((o) => o.id);
    this._syncSelectionVisuals();
    bus.emit('drawing:selectionChanged', this.getSelectedObjects());
  }

  reorderSelected(dir) {
    if (!this.selectedIds.length) return;
    const set = new Set(this.selectedIds);
    this._commit(`Reorder ${dir}`, (b) => {
      if (dir === 'forward') {
        const rest = b.objects.filter((o) => !set.has(o.id));
        const picked = b.objects.filter((o) => set.has(o.id));
        b.objects = [...rest, ...picked];
      } else {
        const rest = b.objects.filter((o) => !set.has(o.id));
        const picked = b.objects.filter((o) => set.has(o.id));
        b.objects = [...picked, ...rest];
      }
    });
  }

  alignSelected(mode) {
    const sel = this.getSelectedObjects();
    if (sel.length < 2) return;
    const bounds = sel.map((o) => ({
      o,
      x: o.x || 0,
      y: o.y || 0,
      w: o.width || 80,
      h: o.height || 40,
    }));
    const minX = Math.min(...bounds.map((b) => b.x));
    const maxX = Math.max(...bounds.map((b) => b.x + b.w));
    const minY = Math.min(...bounds.map((b) => b.y));
    const maxY = Math.max(...bounds.map((b) => b.y + b.h));
    const midX = (minX + maxX) / 2;
    const midY = (minY + maxY) / 2;

    this._commit(`Align ${mode}`, (board) => {
      bounds.forEach(({ o, w, h }) => {
        const target = board.objects.find((item) => item.id === o.id);
        if (!target) return;
        if (mode === 'left') target.x = minX;
        else if (mode === 'center') target.x = midX - w / 2;
        else if (mode === 'right') target.x = maxX - w;
        else if (mode === 'top') target.y = minY;
        else if (mode === 'middle') target.y = midY - h / 2;
        else if (mode === 'bottom') target.y = maxY - h;
      });
    });
  }

  distributeSelected(axis) {
    const sel = this.getSelectedObjects();
    if (sel.length < 3) return;
    this._commit(`Distribute ${axis}`, (board) => {
      const items = sel
        .map((o) => board.objects.find((item) => item.id === o.id))
        .filter(Boolean);
      if (axis === 'horizontal') {
        items.sort((a, b) => (a.x || 0) - (b.x || 0));
        const first = items[0].x || 0;
        const last = items[items.length - 1].x || 0;
        const step = (last - first) / (items.length - 1);
        items.forEach((it, idx) => (it.x = first + idx * step));
      } else {
        items.sort((a, b) => (a.y || 0) - (b.y || 0));
        const first = items[0].y || 0;
        const last = items[items.length - 1].y || 0;
        const step = (last - first) / (items.length - 1);
        items.forEach((it, idx) => (it.y = first + idx * step));
      }
    });
  }

  insertImageObject(dataUrl, natW = 240, natH = 160) {
    const maxW = 320;
    const s = Math.min(1, maxW / Math.max(1, natW));
    const obj = {
      id: uid('drw'),
      type: 'image',
      x: 80,
      y: 80,
      width: natW * s,
      height: natH * s,
      dataUrl,
      opacity: 1,
      rotation: 0,
      seed: 1,
    };
    this._commit('Insert image', (b) => b.objects.push(obj));
    this.setTool('select');
    this.selectedIds = [obj.id];
    this._syncSelectionVisuals();
  }

  /**
   * Export clean cropped PNG DataURL of the drawing content.
   */
  exportToPngDataUrl({ pixelRatio = 2 } = {}) {
    if (!this.objLayer) return null;
    this.transformer.nodes([]);
    const rect = this.objLayer.getClientRect({ skipTransform: false });
    const dataUrl =
      rect.width > 4 && rect.height > 4
        ? this.objLayer.toDataURL({
            x: rect.x - 16,
            y: rect.y - 16,
            width: rect.width + 32,
            height: rect.height + 32,
            pixelRatio,
          })
        : this.objLayer.toDataURL({ pixelRatio });
    this._syncSelectionVisuals();
    return dataUrl;
  }

  /**
   * Export true vector SVG string using Rough.js SVG generator or standard SVG primitives.
   */
  exportToSvgString() {
    const board = this.getBoard();
    if (!board) return '';
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    const rSvg = rough.svg(svg);

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    const expand = (x, y) => {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    };

    const sketchMode = board.sketchMode !== false;

    board.objects.forEach((obj) => {
      const x = obj.x || 0;
      const y = obj.y || 0;
      const w = obj.width || 100;
      const h = obj.height || 80;
      const stroke = obj.strokeColor || '#0f172a';
      const fill = obj.fillColor && obj.fillColor !== 'transparent' ? obj.fillColor : 'none';
      const sw = obj.strokeWidth || 2;
      const opts = { seed: obj.seed || 1, stroke, fill: fill === 'none' ? undefined : fill, strokeWidth: sw };

      if (obj.type === 'rect') {
        expand(x, y);
        expand(x + w, y + h);
        if (sketchMode) {
          svg.appendChild(rSvg.rectangle(x, y, w, h, opts));
        } else {
          const el = document.createElementNS(svgNs, 'rect');
          el.setAttribute('x', x);
          el.setAttribute('y', y);
          el.setAttribute('width', w);
          el.setAttribute('height', h);
          el.setAttribute('stroke', stroke);
          el.setAttribute('fill', fill);
          el.setAttribute('stroke-width', sw);
          svg.appendChild(el);
        }
      } else if (obj.type === 'circle' || obj.type === 'ellipse') {
        const hh = obj.type === 'circle' ? w : h;
        expand(x, y);
        expand(x + w, y + hh);
        if (sketchMode) {
          svg.appendChild(rSvg.ellipse(x + w / 2, y + hh / 2, w, hh, opts));
        } else {
          const el = document.createElementNS(svgNs, 'ellipse');
          el.setAttribute('cx', x + w / 2);
          el.setAttribute('cy', y + hh / 2);
          el.setAttribute('rx', w / 2);
          el.setAttribute('ry', hh / 2);
          el.setAttribute('stroke', stroke);
          el.setAttribute('fill', fill);
          el.setAttribute('stroke-width', sw);
          svg.appendChild(el);
        }
      } else if (obj.type === 'diamond') {
        expand(x, y);
        expand(x + w, y + h);
        const pts = [
          [x + w / 2, y],
          [x + w, y + h / 2],
          [x + w / 2, y + h],
          [x, y + h / 2],
        ];
        svg.appendChild(rSvg.polygon(pts, opts));
      } else if (obj.type === 'pencil' || obj.type === 'polyline' || obj.type === 'line' || obj.type === 'arrow') {
        const pts = obj.points || [0, 0, 100, 0];
        let d = '';
        for (let i = 0; i < pts.length; i += 2) {
          const px = x + pts[i];
          const py = y + pts[i + 1];
          expand(px, py);
          d += `${i === 0 ? 'M' : 'L'} ${px} ${py} `;
        }
        const path = document.createElementNS(svgNs, 'path');
        path.setAttribute('d', d.trim());
        path.setAttribute('stroke', stroke);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke-width', sw);
        path.setAttribute('stroke-linecap', 'round');
        svg.appendChild(path);
      } else if (obj.type === 'text') {
        expand(x, y);
        expand(x + w, y + 30);
        const t = document.createElementNS(svgNs, 'text');
        t.setAttribute('x', x);
        t.setAttribute('y', y + (obj.fontSize || 18));
        t.setAttribute('font-size', obj.fontSize || 18);
        t.setAttribute('fill', stroke);
        t.textContent = obj.text || '';
        svg.appendChild(t);
      }
    });

    if (!Number.isFinite(minX)) {
      minX = 0;
      minY = 0;
      maxX = 800;
      maxY = 600;
    }
    const pad = 24;
    svg.setAttribute('xmlns', svgNs);
    svg.setAttribute('viewBox', `${minX - pad} ${minY - pad} ${maxX - minX + pad * 2} ${maxY - minY + pad * 2}`);
    return new XMLSerializer().serializeToString(svg);
  }

  downloadPng() {
    const url = this.exportToPngDataUrl({ pixelRatio: 2 });
    if (!url) return;
    const a = document.createElement('a');
    a.href = url;
    a.download = `${this.getBoard()?.name || 'diagram'}.png`;
    a.click();
  }

  downloadSvg() {
    const svgText = this.exportToSvgString();
    const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${this.getBoard()?.name || 'diagram'}.svg`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  async downloadPdf() {
    const dataUrl = this.exportToPngDataUrl({ pixelRatio: 2.5 });
    if (!dataUrl) return;
    const pdfDoc = await PDFDocument.create();
    const a4 = getPresetDimensions('A4', 'landscape');
    const page = pdfDoc.addPage([a4.widthPt, a4.heightPt]);
    const res = await fetch(dataUrl);
    const png = await pdfDoc.embedPng(new Uint8Array(await res.arrayBuffer()));
    const scale = Math.min((a4.widthPt - 48) / png.width, (a4.heightPt - 48) / png.height);
    const w = png.width * scale;
    const h = png.height * scale;
    page.drawImage(png, { x: (a4.widthPt - w) / 2, y: (a4.heightPt - h) / 2, width: w, height: h });
    const bytes = await pdfDoc.save();
    triggerPdfDownload(bytes, `${this.getBoard()?.name || 'diagram'}.pdf`);
  }

  insertIntoCurrentPdfPage(annotationMgr) {
    const activePage = projectManager.getActivePage();
    if (!activePage) return false;
    const dataUrl = this.exportToPngDataUrl({ pixelRatio: 2 });
    if (!dataUrl) return false;
    const img = new Image();
    img.onload = () => {
      annotationMgr.pageRecord = activePage;
      annotationMgr.insertImageAnnotation(dataUrl, img.naturalWidth / 2, img.naturalHeight / 2);
    };
    img.src = dataUrl;
    return true;
  }

  convertToNewPdfPage() {
    const dataUrl = this.exportToPngDataUrl({ pixelRatio: 2.5 });
    if (!dataUrl) return false;
    const a4 = getPresetDimensions('A4', 'landscape');
    pageManager.insertDrawingAsPage(dataUrl, a4.widthPt, a4.heightPt);
    return true;
  }

  _stepZoom(factor) {
    const board = this.getBoard();
    if (!board || !this.stage) return;
    const oldScale = this.stage.scaleX() || 1;
    const newScale = Math.max(0.2, Math.min(4, oldScale * factor));
    const cx = this.stage.width() / 2;
    const cy = this.stage.height() / 2;
    const worldPt = { x: (cx - this.stage.x()) / oldScale, y: (cy - this.stage.y()) / oldScale };
    const newPos = { x: cx - worldPt.x * newScale, y: cy - worldPt.y * newScale };
    board.viewport = { x: newPos.x, y: newPos.y, scale: newScale };
    this.stage.scale({ x: newScale, y: newScale });
    this.stage.position(newPos);
    this._drawGrid();
    this._renderHud();
    projectManager.scheduleAutoSave();
  }

  _renderHud() {
    const board = this.getBoard();
    const topHud = document.getElementById('drawing-hud-top');
    const botHud = document.getElementById('drawing-hud-bottom');
    if (!board || !topHud || !botHud) return;

    const compact = window.innerWidth <= 640;

    topHud.replaceChildren();
    const modeBtn = document.createElement('button');
    modeBtn.type = 'button';
    modeBtn.className = `btn btn-sm ${board.sketchMode ? 'btn-primary' : 'btn-secondary'}`;
    modeBtn.textContent = compact
      ? board.sketchMode
        ? 'Sketch'
        : 'Precise'
      : board.sketchMode
        ? 'Style: Sketch Mode'
        : 'Style: Precise Mode';
    modeBtn.addEventListener('click', () => this.toggleSketchMode());

    const gridBtn = document.createElement('button');
    gridBtn.type = 'button';
    gridBtn.className = `btn btn-sm ${board.gridEnabled ? 'btn-secondary' : 'btn-ghost'}`;
    gridBtn.textContent = compact ? (board.gridEnabled ? 'Grid' : 'No Grid') : board.gridEnabled ? 'Grid: On' : 'Grid: Off';
    gridBtn.addEventListener('click', () => this.toggleGrid());

    const snapBtn = document.createElement('button');
    snapBtn.type = 'button';
    snapBtn.className = `btn btn-sm ${board.snapToGrid ? 'btn-secondary' : 'btn-ghost'}`;
    snapBtn.textContent = compact ? (board.snapToGrid ? 'Snap' : 'Free') : board.snapToGrid ? 'Snap: On' : 'Snap: Off';
    snapBtn.addEventListener('click', () => this.toggleSnap());

    topHud.append(modeBtn, gridBtn, snapBtn);

    if (this.polylineDraft) {
      const finishBtn = document.createElement('button');
      finishBtn.type = 'button';
      finishBtn.className = 'btn btn-primary btn-sm';
      finishBtn.textContent = 'Finish Line';
      finishBtn.addEventListener('click', () => this._finalizePolylineIfActive());
      topHud.appendChild(finishBtn);
    }

    botHud.replaceChildren();
    const zOut = document.createElement('button');
    zOut.type = 'button';
    zOut.className = 'icon-btn';
    zOut.title = 'Zoom Out';
    zOut.appendChild(icon('ZoomOut'));
    zOut.addEventListener('click', () => this._stepZoom(0.84));

    const scalePct = Math.round((board.viewport?.scale || 1) * 100);
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'btn btn-ghost btn-sm';
    resetBtn.appendChild(icon('RotateCcw'));
    resetBtn.appendChild(document.createTextNode(compact ? `${scalePct}%` : `Reset View (${scalePct}%)`));
    resetBtn.addEventListener('click', () => {
      board.viewport = { x: 0, y: 0, scale: 1 };
      this.refreshFromProject();
    });

    const zIn = document.createElement('button');
    zIn.type = 'button';
    zIn.className = 'icon-btn';
    zIn.title = 'Zoom In';
    zIn.appendChild(icon('ZoomIn'));
    zIn.addEventListener('click', () => this._stepZoom(1.18));

    botHud.append(zOut, resetBtn, zIn);
  }
}

export const drawingWorkspace = new DrawingWorkspace();
