export function isCoarsePointer() {
  if (typeof window === 'undefined') return false;
  if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return true;
  return 'ontouchstart' in window && window.innerWidth <= 1024;
}

/**
 * Attach native two-finger pinch-to-zoom and two-finger pan onto a Konva.Stage.
 * Keeps single-finger drawing/dragging untouched and cancels active draft strokes if a second finger lands.
 */
export function attachKonvaPinchZoom({
  stage,
  getViewport,
  setViewport,
  minScale = 0.2,
  maxScale = 4.0,
  onPinchStart = null,
  onPinchEnd = null,
}) {
  if (!stage) return () => {};
  const el = stage.content;
  if (!el) return () => {};

  let lastCenter = null;
  let lastDist = 0;
  let isPinching = false;

  const getTouchInfo = (t1, t2) => {
    const rect = el.getBoundingClientRect();
    const p1 = { x: t1.clientX - rect.left, y: t1.clientY - rect.top };
    const p2 = { x: t2.clientX - rect.left, y: t2.clientY - rect.top };
    return {
      center: { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 },
      dist: Math.hypot(p2.x - p1.x, p2.y - p1.y),
    };
  };

  const onTouchStart = (e) => {
    if (e.touches.length === 2) {
      e.preventDefault();
      isPinching = true;
      stage.stopDrag();
      const info = getTouchInfo(e.touches[0], e.touches[1]);
      lastCenter = info.center;
      lastDist = Math.max(1, info.dist);
      onPinchStart?.();
    }
  };

  const onTouchMove = (e) => {
    if (e.touches.length !== 2) return;
    e.preventDefault();
    const info = getTouchInfo(e.touches[0], e.touches[1]);
    if (!lastCenter || !lastDist) {
      lastCenter = info.center;
      lastDist = Math.max(1, info.dist);
      isPinching = true;
      onPinchStart?.();
      return;
    }

    const vp = getViewport();
    const oldScale = vp.scale || 1;
    const worldPt = {
      x: (lastCenter.x - vp.x) / oldScale,
      y: (lastCenter.y - vp.y) / oldScale,
    };

    const ratio = info.dist / Math.max(1, lastDist);
    const newScale = Math.max(minScale, Math.min(maxScale, oldScale * ratio));
    const dx = info.center.x - lastCenter.x;
    const dy = info.center.y - lastCenter.y;

    setViewport({
      x: info.center.x - worldPt.x * newScale + dx * 0.25,
      y: info.center.y - worldPt.y * newScale + dy * 0.25,
      scale: newScale,
    });

    lastCenter = info.center;
    lastDist = Math.max(1, info.dist);
  };

  const onTouchEnd = (e) => {
    if (e.touches.length < 2 && isPinching) {
      isPinching = false;
      lastCenter = null;
      lastDist = 0;
      onPinchEnd?.();
    }
  };

  el.addEventListener('touchstart', onTouchStart, { passive: false });
  el.addEventListener('touchmove', onTouchMove, { passive: false });
  el.addEventListener('touchend', onTouchEnd);
  el.addEventListener('touchcancel', onTouchEnd);

  return () => {
    el.removeEventListener('touchstart', onTouchStart);
    el.removeEventListener('touchmove', onTouchMove);
    el.removeEventListener('touchend', onTouchEnd);
    el.removeEventListener('touchcancel', onTouchEnd);
  };
}

/**
 * Attach two-finger pinch-to-zoom onto a scrollable DOM element (e.g. PDF Editor / Custom Sheet).
 */
export function attachElementPinchZoom({
  element,
  getZoom,
  setZoom,
  minZoom = 0.25,
  maxZoom = 4.0,
}) {
  if (!element) return () => {};
  let startDist = 0;
  let startZoom = 1;
  let active = false;

  const onTouchStart = (e) => {
    if (e.touches.length === 2) {
      active = true;
      startDist = Math.max(1, Math.hypot(e.touches[1].clientX - e.touches[0].clientX, e.touches[1].clientY - e.touches[0].clientY));
      startZoom = getZoom() || 1;
    }
  };

  const onTouchMove = (e) => {
    if (!active || e.touches.length !== 2) return;
    e.preventDefault();
    const curDist = Math.max(1, Math.hypot(e.touches[1].clientX - e.touches[0].clientX, e.touches[1].clientY - e.touches[0].clientY));
    const nextZoom = Math.max(minZoom, Math.min(maxZoom, startZoom * (curDist / startDist)));
    setZoom(nextZoom);
  };

  const onTouchEnd = (e) => {
    if (e.touches.length < 2) {
      active = false;
      startDist = 0;
    }
  };

  element.addEventListener('touchstart', onTouchStart, { passive: true });
  element.addEventListener('touchmove', onTouchMove, { passive: false });
  element.addEventListener('touchend', onTouchEnd);
  element.addEventListener('touchcancel', onTouchEnd);

  return () => {
    element.removeEventListener('touchstart', onTouchStart);
    element.removeEventListener('touchmove', onTouchMove);
    element.removeEventListener('touchend', onTouchEnd);
    element.removeEventListener('touchcancel', onTouchEnd);
  };
}
