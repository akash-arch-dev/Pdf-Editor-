import { bus } from './eventBus.js';
import { deepClone } from './units.js';

/**
 * Multi-scope Undo/Redo manager using immutable snapshots.
 */
class HistoryManager {
  constructor(maxEntries = 60) {
    this.maxEntries = maxEntries;
    this.scopes = new Map();
  }

  _ensure(scope) {
    if (!this.scopes.has(scope)) {
      this.scopes.set(scope, { undo: [], redo: [] });
    }
    return this.scopes.get(scope);
  }

  clear(scope) {
    if (scope) {
      this.scopes.delete(scope);
    } else {
      this.scopes.clear();
    }
    bus.emit('history:changed', { scope });
  }

  /**
   * Record a state transition before applying a mutation.
   * @param {string} scope 'document' | 'drawing' | 'imposition'
   * @param {string} label Human-readable action name
   * @param {any} beforeState Snapshot before mutation
   * @param {any} afterState Snapshot after mutation
   */
  push(scope, label, beforeState, afterState) {
    const stack = this._ensure(scope);
    stack.undo.push({
      label,
      before: deepClone(beforeState),
      after: deepClone(afterState),
      timestamp: Date.now(),
    });
    if (stack.undo.length > this.maxEntries) {
      stack.undo.shift();
    }
    stack.redo = [];
    bus.emit('history:changed', { scope });
  }

  canUndo(scope) {
    return (this._ensure(scope).undo.length || 0) > 0;
  }

  canRedo(scope) {
    return (this._ensure(scope).redo.length || 0) > 0;
  }

  undo(scope) {
    const stack = this._ensure(scope);
    const entry = stack.undo.pop();
    if (!entry) return null;
    stack.redo.push(entry);
    bus.emit('history:changed', { scope });
    return deepClone(entry.before);
  }

  redo(scope) {
    const stack = this._ensure(scope);
    const entry = stack.redo.pop();
    if (!entry) return null;
    stack.undo.push(entry);
    bus.emit('history:changed', { scope });
    return deepClone(entry.after);
  }

  getUndoLabel(scope) {
    const stack = this._ensure(scope);
    return stack.undo.length ? stack.undo[stack.undo.length - 1].label : '';
  }

  getRedoLabel(scope) {
    const stack = this._ensure(scope);
    return stack.redo.length ? stack.redo[stack.redo.length - 1].label : '';
  }
}

export const history = new HistoryManager();
