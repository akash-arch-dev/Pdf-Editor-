import * as lucideIcons from 'lucide';

class EventBus {
  constructor() {
    this.listeners = new Map();
  }

  on(event, handler) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event).add(handler);
    return () => this.off(event, handler);
  }

  off(event, handler) {
    const set = this.listeners.get(event);
    if (set) {
      set.delete(handler);
    }
  }

  emit(event, payload) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const handler of set) {
      try {
        handler(payload);
      } catch (err) {
        console.error(`[EventBus] Error in listener for "${event}":`, err);
      }
    }
  }
}

export const bus = new EventBus();

/**
 * Create an inline SVG element from a Lucide icon name.
 * @param {string} name PascalCase Lucide icon name
 * @param {string} [extraClass]
 * @returns {SVGElement}
 */
export function icon(name, extraClass = '') {
  const iconDef = lucideIcons[name];
  if (!iconDef) {
    const fallback = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    fallback.setAttribute('viewBox', '0 0 24 24');
    fallback.setAttribute('class', `icon-svg ${extraClass}`.trim());
    return fallback;
  }
  const el = lucideIcons.createElement(iconDef);
  el.setAttribute('class', `icon-svg ${extraClass}`.trim());
  el.setAttribute('aria-hidden', 'true');
  return el;
}

export function setBtnIcon(button, iconName, label = '') {
  button.replaceChildren(icon(iconName));
  if (label) {
    const span = document.createElement('span');
    span.textContent = label;
    button.appendChild(span);
  }
}
