import Konva from 'konva';
import { bus } from '../core/eventBus.js';
import { history } from '../core/historyManager.js';
import { projectManager } from '../core/projectManager.js';
import { isCoarsePointer } from '../core/touchGestures.js';
import { deepClone, PT_PER_MM, uid } from '../core/units.js';

export const ANNOTATION_TOOLS = [
  { id: 'select', label: 'Select', icon: 'MousePointer2' },
  { id: 'hand', label: 'Pan', icon: 'Hand' },
  { id: 'pencil', label: 'Pencil', icon: 'Pencil' },
  { id: 'pen', label: 'Pen', icon: 'PenTool' },
  { id: 'highlighter', label: 'Highlighter', icon: 'Highlighter' },
  { id: 'eraser', label: 'Eraser', icon: 'Eraser' },
  { id: 'line', label: 'Line', icon: 'Minus' },
  { id: 'arrow', label: 'Arrow', icon: 'ArrowUpRight' },
  { id: 'rect', label: 'Rectangle', icon: 'Square' },
  { id: 'circle', label: 'Circle', icon: 'Circle' },
  { id: 'ellipse', label: 'Ellipse', icon: 'CircleDashed' },
  { id: 'polygon', label: 'Polygon', icon: 'Pentagon' },
  { id: 'text', label: 'Text', icon: 'Type' },
  { id: 'textbox', label: 'Text Box', icon: 'TextCursorInput' },
  { id: 'sticky', label: 'Sticky Note', icon: 'StickyNote' },
  { id: 'callout', label: 'Callout', icon: 'MessageSquare' },
  { id: 'underline', label: 'Underline', icon: 'Underline' },
  { id: 'strikethrough', label: 'Strike', icon: 'Strikethrough' },
  { id: 'squiggly', label: 'Squiggly', icon: 'Activity' },
  { id: 'measurement', label: 'Measure', icon: 'Ruler' },
  { id: 'image', label: 'Image', icon: 'ImagePlus' },
  { id: 'signature', label: 'Signature', icon: 'Signature' },
];

class AnnotationManager {
  constructor() {
    this.activeTool = 'select';
    this.defaults = {
      strokeColor: '#2563eb',
      fillColor: 'transparent',
      bgColor: 'transparent',
      textColor: '#0f172a',
      strokeWidth: 2,
      opacity: 1,
      fontSize: 14,
      fontFamily: 'Helvetica',
      bold: false,
      italic: false,
      align: 'left',
      sides: 5,
    };

    this.stage = null;
    this.layer = null;
    this.transformer = null;
    this.hostEl = null;
    this.pageRecord = null;
    this.zoom = 1;
    this.selectedId = null;
    this.clipboard = null;
    this.passThrough = false;
    this._interactingNode = false;

    this.onRequestImage = null;
    this.onRequestSignature = null;
    this.onRequestTextEdit = null;
  }

  _syncTouchAction() {
    if (this.stage?.content) {
      const allowScroll = this.passThrough || (this.activeTool === 'select' && !this.selectedId && !this._interactingNode);
      this.stage.content.style.touchAction = allowScroll ? 'pan-x pan-y' : 'none';
    }
  }

  setPassThrough(flag) {
    this.passThrough = !!flag;
    if (this.hostEl) {
      this.hostEl.style.pointerEvents = this.passThrough ? 'none' : 'auto';
    }
    this._syncTouchAction();
  }

  setTool(toolId) {
    if (toolId === 'image') {
      this.onRequestImage?.();
      return;
    }
    if (toolId === 'signature') {
      this.onRequestSignature?.();
      return;
    }
    this.activeTool = toolId;
    if (toolId !== 'select' && this.transformer) {
      this.selectedId = null;
      this.transformer.nodes([]);
      this.layer?.batchDraw();
      bus.emit('annotation:selectionChanged', null);
    }
    this._syncTouchAction();
    bus.emit('annotation:toolChanged', toolId);
  }

  getSelectedAnnotation() {
    if (!this.pageRecord || !this.selectedId) return null;
    return (this.pageRecord.annotations || []).find((a) => a.id === this.selectedId) || null;
  }

  attachToHost(hostEl, pageRecord, zoom) {
    this.destroyStage();
    this.hostEl = hostEl;
    this.pageRecord = pageRecord;
    this.zoom = zoom;

    const rot = ((pageRecord.rotation || 0) % 360 + 360) % 360;
    const dispW = rot === 90 || rot === 270 ? pageRecord.heightPt : pageRecord.widthPt;
    const dispH = rot === 90 || rot === 270 ? pageRecord.widthPt : pageRecord.heightPt;

    const coarse = isCoarsePointer();
    const stage = new Konva.Stage({
      container: hostEl,
      width: Math.max(1, Math.round(dispW * zoom)),
      height: Math.max(1, Math.round(dispH * zoom)),
      scaleX: zoom,
      scaleY: zoom,
    });

    const layer = new Konva.Layer();
    const transformer = new Konva.Transformer({
      rotateEnabled: true,
      keepRatio: false,
      anchorSize: coarse ? 16 : 8,
      anchorCornerRadius: coarse ? 4 : 0,
      padding: coarse ? 4 : 0,
      borderStroke: '#2563eb',
      anchorStroke: '#2563eb',
      anchorFill: '#ffffff',
      ignoreStroke: true,
    });
    layer.add(transformer);
    stage.add(layer);

    this.stage = stage;
    this.layer = layer;
    this.transformer = transformer;

    this._renderAllNodes();
    this._bindStageEvents();
    this.setPassThrough(this.passThrough);
    this._syncTouchAction();
  }

  renderStaticPreview(hostEl, pageRecord, zoom) {
    hostEl.replaceChildren();
    const rot = ((pageRecord.rotation || 0) % 360 + 360) % 360;
    const dispW = rot === 90 || rot === 270 ? pageRecord.heightPt : pageRecord.widthPt;
    const dispH = rot === 90 || rot === 270 ? pageRecord.widthPt : pageRecord.heightPt;

    const stage = new Konva.Stage({
      container: hostEl,
      width: Math.max(1, Math.round(dispW * zoom)),
      height: Math.max(1, Math.round(dispH * zoom)),
      scaleX: zoom,
      scaleY: zoom,
      listening: false,
    });
    const layer = new Konva.Layer({ listening: false });
    stage.add(layer);
    (pageRecord.annotations || []).forEach((ann) => {
      const node = this._buildNode(ann, false);
      if (node) layer.add(node);
    });
    layer.batchDraw();
  }

  destroyStage() {
    if (this.stage) {
      this.stage.destroy();
      this.stage = null;
      this.layer = null;
      this.transformer = null;
    }
  }

  _commitPagesMutation(label, mutateFn) {
    const project = projectManager.getProject();
    if (!project || !this.pageRecord) return;
    const before = deepClone(project.pages);
    mutateFn(this.pageRecord);
    history.push('document', label, before, project.pages);
    projectManager.scheduleAutoSave();
    this._renderAllNodes();
    bus.emit('annotation:selectionChanged', this.getSelectedAnnotation());
  }

  _renderAllNodes() {
    if (!this.layer || !this.pageRecord) return;
    const tr = this.transformer;
    this.layer.getChildren().forEach((child) => {
      if (child !== tr) child.destroy();
    });

    (this.pageRecord.annotations || []).forEach((ann) => {
      const node = this._buildNode(ann, true);
      if (node) {
        this.layer.add(node);
        if (ann.id === this.selectedId) {
          tr.nodes([node]);
        }
      }
    });

    if (!this.getSelectedAnnotation()) {
      tr.nodes([]);
    }
    tr.moveToTop();
    this.layer.batchDraw();
  }

  _buildNode(ann, interactive) {
    const common = {
      id: ann.id,
      x: ann.x || 0,
      y: ann.y || 0,
      rotation: ann.rotation || 0,
      opacity: ann.type === 'highlighter' ? Math.min(ann.opacity ?? 0.35, 0.38) : ann.opacity ?? 1,
      draggable: interactive && this.activeTool === 'select',
    };

    let node = null;

    if (ann.type === 'pencil' || ann.type === 'pen' || ann.type === 'highlighter' || ann.type === 'squiggly') {
      node = new Konva.Line({
        ...common,
        points: ann.points || [],
        stroke: ann.strokeColor || '#2563eb',
        strokeWidth: ann.strokeWidth || 2,
        lineCap: 'round',
        lineJoin: 'round',
        tension: ann.type === 'pen' ? 0.35 : 0.1,
        hitStrokeWidth: 12,
      });
    } else if (ann.type === 'line' || ann.type === 'underline' || ann.type === 'strikethrough') {
      node = new Konva.Line({
        ...common,
        points: ann.points || [0, 0, 80, 0],
        stroke: ann.strokeColor || '#2563eb',
        strokeWidth: ann.strokeWidth || 2,
        lineCap: 'round',
        hitStrokeWidth: 12,
      });
    } else if (ann.type === 'arrow') {
      node = new Konva.Arrow({
        ...common,
        points: ann.points || [0, 0, 80, 0],
        stroke: ann.strokeColor || '#2563eb',
        fill: ann.strokeColor || '#2563eb',
        strokeWidth: ann.strokeWidth || 2,
        pointerLength: Math.max(8, (ann.strokeWidth || 2) * 3.5),
        pointerWidth: Math.max(7, (ann.strokeWidth || 2) * 3),
        hitStrokeWidth: 12,
      });
    } else if (ann.type === 'measurement') {
      const grp = new Konva.Group(common);
      const pts = ann.points || [0, 0, 80, 0];
      const lenPt = Math.hypot(pts[2] - pts[0], pts[3] - pts[1]);
      const arrow = new Konva.Arrow({
        points: pts,
        stroke: ann.strokeColor || '#dc2626',
        fill: ann.strokeColor || '#dc2626',
        strokeWidth: ann.strokeWidth || 1.5,
        pointerLength: 7,
        pointerWidth: 6,
        pointerAtBeginning: true,
        hitStrokeWidth: 12,
      });
      const label = new Konva.Text({
        x: (pts[0] + pts[2]) / 2 - 24,
        y: (pts[1] + pts[3]) / 2 - 14,
        text: `${(lenPt / PT_PER_MM).toFixed(1)} mm`,
        fontSize: 10,
        fontStyle: 'bold',
        fill: ann.strokeColor || '#dc2626',
      });
      grp.add(arrow, label);
      node = grp;
    } else if (ann.type === 'rect') {
      node = new Konva.Rect({
        ...common,
        width: ann.width || 90,
        height: ann.height || 60,
        stroke: ann.strokeColor || '#2563eb',
        strokeWidth: ann.strokeWidth || 2,
        fill: ann.fillColor && ann.fillColor !== 'transparent' ? ann.fillColor : undefined,
      });
    } else if (ann.type === 'circle' || ann.type === 'ellipse') {
      const w = ann.width || 80;
      const h = ann.type === 'circle' ? w : ann.height || 60;
      node = new Konva.Ellipse({
        ...common,
        x: (ann.x || 0) + w / 2,
        y: (ann.y || 0) + h / 2,
        radiusX: Math.max(2, w / 2),
        radiusY: Math.max(2, h / 2),
        stroke: ann.strokeColor || '#2563eb',
        strokeWidth: ann.strokeWidth || 2,
        fill: ann.fillColor && ann.fillColor !== 'transparent' ? ann.fillColor : undefined,
        offsetX: 0,
        offsetY: 0,
      });
    } else if (ann.type === 'polygon') {
      const w = ann.width || 80;
      const h = ann.height || 80;
      node = new Konva.RegularPolygon({
        ...common,
        x: (ann.x || 0) + w / 2,
        y: (ann.y || 0) + h / 2,
        sides: ann.sides || 5,
        radius: Math.max(4, Math.min(w, h) / 2),
        stroke: ann.strokeColor || '#2563eb',
        strokeWidth: ann.strokeWidth || 2,
        fill: ann.fillColor && ann.fillColor !== 'transparent' ? ann.fillColor : undefined,
      });
    } else if (ann.type === 'sticky' || ann.type === 'callout' || ann.type === 'text' || ann.type === 'textbox') {
      const grp = new Konva.Group({
        ...common,
        width: ann.width || 160,
        height: ann.height || (ann.type === 'sticky' ? 110 : 48),
      });
      const w = ann.width || 160;
      const h = ann.height || (ann.type === 'sticky' ? 110 : 48);

      const bgFill =
        ann.type === 'sticky'
          ? ann.bgColor && ann.bgColor !== 'transparent'
            ? ann.bgColor
            : '#fef08a'
          : ann.bgColor && ann.bgColor !== 'transparent'
            ? ann.bgColor
            : ann.type === 'callout'
              ? '#eff6ff'
              : undefined;

      const box = new Konva.Rect({
        width: w,
        height: h,
        fill: bgFill,
        stroke: ann.type === 'text' ? undefined : ann.strokeColor || '#eab308',
        strokeWidth: ann.type === 'text' ? 0 : ann.strokeWidth ?? 1.2,
        cornerRadius: ann.type === 'callout' ? 6 : 2,
      });
      const fontStyle = [ann.bold ? 'bold' : '', ann.italic ? 'italic' : ''].filter(Boolean).join(' ') || 'normal';
      const txt = new Konva.Text({
        x: 6,
        y: 6,
        width: Math.max(16, w - 12),
        height: Math.max(16, h - 12),
        text: ann.text || '',
        fontSize: ann.fontSize || 13,
        fontFamily: ann.fontFamily === 'Times' ? 'Georgia, serif' : ann.fontFamily === 'Courier' ? 'monospace' : 'sans-serif',
        fontStyle,
        align: ann.align || 'left',
        fill: ann.textColor || '#0f172a',
      });
      grp.add(box, txt);
      node = grp;
    } else if ((ann.type === 'image' || ann.type === 'signature') && ann.dataUrl) {
      const kImg = new Konva.Image({
        ...common,
        width: ann.width || 140,
        height: ann.height || 80,
      });
      const htmlImg = new Image();
      htmlImg.onload = () => {
        kImg.image(htmlImg);
        this.layer?.batchDraw();
      };
      htmlImg.src = ann.dataUrl;
      node = kImg;
    }

    if (!node || !interactive) return node;

    node.on('click tap', (e) => {
      if (this.activeTool === 'eraser') {
        e.cancelBubble = true;
        this.deleteAnnotationById(ann.id);
        return;
      }
      if (this.activeTool === 'select') {
        e.cancelBubble = true;
        this.selectAnnotation(ann.id);
      }
    });

    node.on('dblclick dbltap', () => {
      if (ann.type === 'text' || ann.type === 'textbox' || ann.type === 'sticky' || ann.type === 'callout') {
        this.onRequestTextEdit?.(ann);
      }
    });

    node.on('dragstart transformstart', () => {
      this._interactingNode = true;
      this._syncTouchAction();
    });

    node.on('dragend', () => {
      this._interactingNode = false;
      this._syncTouchAction();
      const pos = this._extractNodeBounds(node, ann);
      this._commitPagesMutation('Move annotation', (pg) => {
        const target = pg.annotations.find((a) => a.id === ann.id);
        if (target) Object.assign(target, pos);
      });
    });

    node.on('transformend', () => {
      this._interactingNode = false;
      this._syncTouchAction();
      const updates = this._extractTransformUpdates(node, ann);
      node.scaleX(1);
      node.scaleY(1);
      this._commitPagesMutation('Transform annotation', (pg) => {
        const target = pg.annotations.find((a) => a.id === ann.id);
        if (target) Object.assign(target, updates);
      });
    });

    return node;
  }

  _extractNodeBounds(node, ann) {
    if (ann.type === 'circle' || ann.type === 'ellipse') {
      const w = ann.width || 80;
      const h = ann.type === 'circle' ? w : ann.height || 60;
      return { x: node.x() - w / 2, y: node.y() - h / 2 };
    }
    if (ann.type === 'polygon') {
      const w = ann.width || 80;
      const h = ann.height || 80;
      return { x: node.x() - w / 2, y: node.y() - h / 2 };
    }
    return { x: node.x(), y: node.y() };
  }

  _extractTransformUpdates(node, ann) {
    const sx = node.scaleX();
    const sy = node.scaleY();
    const rot = node.rotation();

    if (ann.type === 'circle' || ann.type === 'ellipse') {
      const newW = Math.max(8, (ann.width || 80) * sx);
      const newH = ann.type === 'circle' ? newW : Math.max(8, (ann.height || 60) * sy);
      return {
        x: node.x() - newW / 2,
        y: node.y() - newH / 2,
        width: newW,
        height: newH,
        rotation: rot,
      };
    }
    if (ann.type === 'polygon') {
      const newW = Math.max(12, (ann.width || 80) * sx);
      const newH = Math.max(12, (ann.height || 80) * sy);
      return {
        x: node.x() - newW / 2,
        y: node.y() - newH / 2,
        width: newW,
        height: newH,
        rotation: rot,
      };
    }
    if (ann.points) {
      const scaledPts = ann.points.map((v, idx) => (idx % 2 === 0 ? v * sx : v * sy));
      return { x: node.x(), y: node.y(), points: scaledPts, rotation: rot };
    }
    return {
      x: node.x(),
      y: node.y(),
      width: Math.max(16, (ann.width || 100) * sx),
      height: Math.max(16, (ann.height || 40) * sy),
      rotation: rot,
    };
  }

  _bindStageEvents() {
    const stage = this.stage;
    if (!stage) return;

    let drawing = false;
    let draftNode = null;
    let startPt = null;
    let freePts = [];

    const getPdfPointer = () => {
      const ptr = stage.getPointerPosition();
      if (!ptr) return null;
      return { x: ptr.x / this.zoom, y: ptr.y / this.zoom };
    };

    stage.on('mousedown touchstart', (e) => {
      if (this.passThrough || (e.evt?.touches && e.evt.touches.length > 1)) {
        if (drawing && draftNode) {
          draftNode.destroy();
          draftNode = null;
          drawing = false;
        }
        return;
      }
      if (this.activeTool === 'select') {
        if (e.target === stage) {
          this.selectAnnotation(null);
        }
        return;
      }
      if (this.activeTool === 'eraser') {
        drawing = true;
        return;
      }

      const pt = getPdfPointer();
      if (!pt) return;

      if (this.activeTool === 'text' || this.activeTool === 'textbox' || this.activeTool === 'sticky' || this.activeTool === 'callout') {
        const defaultText =
          this.activeTool === 'sticky'
            ? 'Study note...'
            : this.activeTool === 'callout'
              ? 'Key concept'
              : 'Text annotation';
        const newAnn = {
          id: uid('ann'),
          type: this.activeTool,
          x: pt.x,
          y: pt.y,
          width: this.activeTool === 'sticky' ? 150 : 170,
          height: this.activeTool === 'sticky' ? 105 : 44,
          text: defaultText,
          fontSize: this.defaults.fontSize,
          fontFamily: this.defaults.fontFamily,
          bold: this.defaults.bold,
          italic: this.defaults.italic,
          align: this.defaults.align,
          textColor: this.defaults.textColor,
          bgColor: this.activeTool === 'sticky' ? '#fef08a' : this.defaults.bgColor,
          strokeColor: this.defaults.strokeColor,
          strokeWidth: this.activeTool === 'text' ? 0 : 1.5,
          opacity: this.defaults.opacity,
          rotation: 0,
        };
        this._commitPagesMutation(`Add ${this.activeTool}`, (pg) => {
          pg.annotations.push(newAnn);
        });
        this.activeTool = 'select';
        bus.emit('annotation:toolChanged', 'select');
        this.selectAnnotation(newAnn.id);
        this.onRequestTextEdit?.(newAnn);
        return;
      }

      drawing = true;
      startPt = pt;
      freePts = [0, 0];

      if (this.activeTool === 'pencil' || this.activeTool === 'pen' || this.activeTool === 'highlighter' || this.activeTool === 'squiggly') {
        const strokeW =
          this.activeTool === 'highlighter'
            ? Math.max(12, this.defaults.strokeWidth * 4)
            : this.activeTool === 'pen'
              ? Math.max(2.5, this.defaults.strokeWidth)
              : this.defaults.strokeWidth;
        draftNode = new Konva.Line({
          x: pt.x,
          y: pt.y,
          points: freePts,
          stroke: this.activeTool === 'highlighter' && this.defaults.strokeColor === '#2563eb' ? '#facc15' : this.defaults.strokeColor,
          strokeWidth: strokeW,
          opacity: this.activeTool === 'highlighter' ? 0.35 : this.defaults.opacity,
          lineCap: 'round',
          lineJoin: 'round',
          tension: this.activeTool === 'pen' ? 0.35 : 0.1,
        });
        this.layer.add(draftNode);
      } else if (this.activeTool === 'line' || this.activeTool === 'arrow' || this.activeTool === 'underline' || this.activeTool === 'strikethrough' || this.activeTool === 'measurement') {
        const Cls = this.activeTool === 'arrow' || this.activeTool === 'measurement' ? Konva.Arrow : Konva.Line;
        draftNode = new Cls({
          x: pt.x,
          y: pt.y,
          points: [0, 0, 1, 0],
          stroke: this.defaults.strokeColor,
          fill: this.defaults.strokeColor,
          strokeWidth: this.defaults.strokeWidth,
          opacity: this.defaults.opacity,
        });
        this.layer.add(draftNode);
      } else if (this.activeTool === 'rect') {
        draftNode = new Konva.Rect({
          x: pt.x,
          y: pt.y,
          width: 1,
          height: 1,
          stroke: this.defaults.strokeColor,
          strokeWidth: this.defaults.strokeWidth,
          fill: this.defaults.fillColor !== 'transparent' ? this.defaults.fillColor : undefined,
          opacity: this.defaults.opacity,
        });
        this.layer.add(draftNode);
      } else if (this.activeTool === 'circle' || this.activeTool === 'ellipse' || this.activeTool === 'polygon') {
        draftNode = new Konva.Ellipse({
          x: pt.x,
          y: pt.y,
          radiusX: 1,
          radiusY: 1,
          stroke: this.defaults.strokeColor,
          strokeWidth: this.defaults.strokeWidth,
          fill: this.defaults.fillColor !== 'transparent' ? this.defaults.fillColor : undefined,
          opacity: this.defaults.opacity,
        });
        this.layer.add(draftNode);
      }
    });

    stage.on('mousemove touchmove', () => {
      if (!drawing) return;
      const pt = getPdfPointer();
      if (!pt) return;

      if (this.activeTool === 'eraser') {
        const shape = stage.getIntersection(stage.getPointerPosition());
        if (shape) {
          const targetNode = shape.getParent()?.id() ? shape.getParent() : shape;
          const id = targetNode.id();
          if (id) this.deleteAnnotationById(id);
        }
        return;
      }
      if (!draftNode || !startPt) return;

      const dx = pt.x - startPt.x;
      const dy = pt.y - startPt.y;

      if (this.activeTool === 'pencil' || this.activeTool === 'pen' || this.activeTool === 'highlighter') {
        freePts.push(dx, dy);
        draftNode.points(freePts);
      } else if (this.activeTool === 'squiggly') {
        // Generate squiggly wave along horizontal or path drag
        const dist = Math.hypot(dx, dy);
        const steps = Math.max(4, Math.floor(dist / 5));
        const wavePts = [];
        const angle = Math.atan2(dy, dx);
        const nx = -Math.sin(angle);
        const ny = Math.cos(angle);
        for (let i = 0; i <= steps; i++) {
          const t = i / steps;
          const amp = (i % 2 === 0 ? 1 : -1) * 2.5;
          wavePts.push(dx * t + nx * amp, dy * t + ny * amp);
        }
        freePts = wavePts;
        draftNode.points(wavePts);
      } else if (this.activeTool === 'line' || this.activeTool === 'arrow' || this.activeTool === 'underline' || this.activeTool === 'strikethrough' || this.activeTool === 'measurement') {
        const endY = this.activeTool === 'underline' || this.activeTool === 'strikethrough' ? 0 : dy;
        draftNode.points([0, 0, dx, endY]);
      } else if (this.activeTool === 'rect') {
        draftNode.x(Math.min(startPt.x, pt.x));
        draftNode.y(Math.min(startPt.y, pt.y));
        draftNode.width(Math.max(4, Math.abs(dx)));
        draftNode.height(Math.max(4, Math.abs(dy)));
      } else if (this.activeTool === 'circle' || this.activeTool === 'ellipse' || this.activeTool === 'polygon') {
        const w = this.activeTool === 'circle' || this.activeTool === 'polygon' ? Math.max(Math.abs(dx), Math.abs(dy)) : Math.abs(dx);
        const h = this.activeTool === 'circle' || this.activeTool === 'polygon' ? w : Math.abs(dy);
        const bx = dx < 0 ? startPt.x - w : startPt.x;
        const by = dy < 0 ? startPt.y - h : startPt.y;
        draftNode.x(bx + w / 2);
        draftNode.y(by + h / 2);
        draftNode.radiusX(Math.max(2, w / 2));
        draftNode.radiusY(Math.max(2, h / 2));
      }
      this.layer.batchDraw();
    });

    const finishDraw = () => {
      if (!drawing) return;
      drawing = false;
      if (!draftNode || !startPt) return;

      const tool = this.activeTool;
      let created = null;

      if (tool === 'pencil' || tool === 'pen' || tool === 'highlighter' || tool === 'squiggly') {
        if (freePts.length >= 4) {
          created = {
            id: uid('ann'),
            type: tool,
            x: startPt.x,
            y: startPt.y,
            points: freePts,
            strokeColor: draftNode.stroke(),
            strokeWidth: draftNode.strokeWidth(),
            opacity: tool === 'highlighter' ? 0.35 : this.defaults.opacity,
            rotation: 0,
          };
        }
      } else if (tool === 'line' || tool === 'arrow' || tool === 'underline' || tool === 'strikethrough' || tool === 'measurement') {
        const pts = draftNode.points();
        if (Math.hypot(pts[2], pts[3]) >= 4) {
          created = {
            id: uid('ann'),
            type: tool,
            x: startPt.x,
            y: startPt.y,
            points: pts,
            strokeColor: this.defaults.strokeColor,
            strokeWidth: this.defaults.strokeWidth,
            opacity: this.defaults.opacity,
            rotation: 0,
          };
        }
      } else if (tool === 'rect') {
        if (draftNode.width() >= 5 && draftNode.height() >= 5) {
          created = {
            id: uid('ann'),
            type: 'rect',
            x: draftNode.x(),
            y: draftNode.y(),
            width: draftNode.width(),
            height: draftNode.height(),
            strokeColor: this.defaults.strokeColor,
            fillColor: this.defaults.fillColor,
            strokeWidth: this.defaults.strokeWidth,
            opacity: this.defaults.opacity,
            rotation: 0,
          };
        }
      } else if (tool === 'circle' || tool === 'ellipse' || tool === 'polygon') {
        const w = draftNode.radiusX() * 2;
        const h = draftNode.radiusY() * 2;
        if (w >= 6 && h >= 6) {
          created = {
            id: uid('ann'),
            type: tool,
            x: draftNode.x() - w / 2,
            y: draftNode.y() - h / 2,
            width: w,
            height: h,
            sides: this.defaults.sides,
            strokeColor: this.defaults.strokeColor,
            fillColor: this.defaults.fillColor,
            strokeWidth: this.defaults.strokeWidth,
            opacity: this.defaults.opacity,
            rotation: 0,
          };
        }
      }

      draftNode.destroy();
      draftNode = null;
      startPt = null;
      freePts = [];

      if (created) {
        this._commitPagesMutation(`Draw ${tool}`, (pg) => {
          pg.annotations.push(created);
        });
        if (tool !== 'pencil' && tool !== 'pen' && tool !== 'highlighter') {
          this.selectAnnotation(created.id);
        }
      }
    };

    stage.on('mouseup touchend', finishDraw);
  }

  selectAnnotation(id) {
    this.selectedId = id;
    if (this.layer && this.transformer) {
      const node = id ? this.layer.findOne(`#${id}`) : null;
      this.transformer.nodes(node ? [node] : []);
      this.layer.batchDraw();
    }
    this._syncTouchAction();
    bus.emit('annotation:selectionChanged', this.getSelectedAnnotation());
  }

  updateSelectedAnnotation(patch) {
    if (!this.selectedId || !this.pageRecord) return;
    this._commitPagesMutation('Edit annotation properties', (pg) => {
      const target = pg.annotations.find((a) => a.id === this.selectedId);
      if (target) Object.assign(target, patch);
    });
  }

  insertImageAnnotation(dataUrl, natW = 180, natH = 120) {
    if (!this.pageRecord) return;
    const maxW = Math.min(240, this.pageRecord.widthPt * 0.55);
    const scale = Math.min(1, maxW / Math.max(1, natW));
    const w = natW * scale;
    const h = natH * scale;
    const ann = {
      id: uid('ann'),
      type: 'image',
      x: Math.max(20, (this.pageRecord.widthPt - w) / 2),
      y: Math.max(20, (this.pageRecord.heightPt - h) / 2),
      width: w,
      height: h,
      dataUrl,
      opacity: 1,
      rotation: 0,
    };
    this._commitPagesMutation('Insert image annotation', (pg) => {
      pg.annotations.push(ann);
    });
    this.setTool('select');
    this.selectAnnotation(ann.id);
  }

  insertSignatureAnnotation(dataUrl) {
    if (!this.pageRecord) return;
    const ann = {
      id: uid('ann'),
      type: 'signature',
      x: Math.max(24, this.pageRecord.widthPt - 200),
      y: Math.max(24, this.pageRecord.heightPt - 110),
      width: 150,
      height: 64,
      dataUrl,
      opacity: 1,
      rotation: 0,
    };
    this._commitPagesMutation('Insert signature', (pg) => {
      pg.annotations.push(ann);
    });
    this.setTool('select');
    this.selectAnnotation(ann.id);
  }

  deleteAnnotationById(id) {
    if (!this.pageRecord) return;
    const exists = (this.pageRecord.annotations || []).some((a) => a.id === id);
    if (!exists) return;
    if (this.selectedId === id) {
      this.selectedId = null;
      this._syncTouchAction();
    }
    this._commitPagesMutation('Delete annotation', (pg) => {
      pg.annotations = pg.annotations.filter((a) => a.id !== id);
    });
  }

  deleteSelected() {
    if (this.selectedId) {
      this.deleteAnnotationById(this.selectedId);
    }
  }

  duplicateSelected() {
    const sel = this.getSelectedAnnotation();
    if (!sel) return;
    const copy = deepClone(sel);
    copy.id = uid('ann');
    copy.x = (copy.x || 0) + 14;
    copy.y = (copy.y || 0) + 14;
    this._commitPagesMutation('Duplicate annotation', (pg) => {
      pg.annotations.push(copy);
    });
    this.selectAnnotation(copy.id);
  }

  copySelected() {
    const sel = this.getSelectedAnnotation();
    if (sel) this.clipboard = deepClone(sel);
  }

  pasteClipboard() {
    if (!this.clipboard || !this.pageRecord) return;
    const copy = deepClone(this.clipboard);
    copy.id = uid('ann');
    copy.x = (copy.x || 0) + 16;
    copy.y = (copy.y || 0) + 16;
    this._commitPagesMutation('Paste annotation', (pg) => {
      pg.annotations.push(copy);
    });
    this.selectAnnotation(copy.id);
  }

  reorderSelected(dir) {
    if (!this.selectedId || !this.pageRecord) return;
    const arr = this.pageRecord.annotations || [];
    const idx = arr.findIndex((a) => a.id === this.selectedId);
    if (idx < 0) return;
    const nextIdx = dir === 'forward' ? Math.min(arr.length - 1, idx + 1) : Math.max(0, idx - 1);
    if (nextIdx === idx) return;
    this._commitPagesMutation(`Send annotation ${dir}`, (pg) => {
      const [item] = pg.annotations.splice(idx, 1);
      pg.annotations.splice(nextIdx, 0, item);
    });
  }
}

export const annotationManager = new AnnotationManager();
