const DB_NAME = 'StudyPrintStudioDB';
const DB_VERSION = 1;

class StorageManager {
  constructor() {
    this.db = null;
    this.initPromise = null;
    this.memoryMode = false;
    this.memProjects = new Map();
    this.memFiles = new Map();
    this.memSettings = new Map();
  }

  async init() {
    if (this.memoryMode) return null;
    if (this.db) return this.db;
    if (this.initPromise) return this.initPromise;

    this.initPromise = new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') {
        this.memoryMode = true;
        resolve(null);
        return;
      }

      const timeout = setTimeout(() => {
        this.memoryMode = true;
        resolve(null);
      }, 1500);

      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);

        req.onupgradeneeded = (event) => {
          const db = event.target.result;
          if (!db.objectStoreNames.contains('projects')) {
            const store = db.createObjectStore('projects', { keyPath: 'id' });
            store.createIndex('updatedAt', 'updatedAt', { unique: false });
          }
          if (!db.objectStoreNames.contains('files')) {
            db.createObjectStore('files', { keyPath: 'fileId' });
          }
          if (!db.objectStoreNames.contains('settings')) {
            db.createObjectStore('settings', { keyPath: 'key' });
          }
        };

        req.onsuccess = (event) => {
          clearTimeout(timeout);
          this.db = event.target.result;
          resolve(this.db);
        };

        req.onerror = () => {
          clearTimeout(timeout);
          this.memoryMode = true;
          resolve(null);
        };

        req.onblocked = () => {
          clearTimeout(timeout);
          this.memoryMode = true;
          resolve(null);
        };
      } catch {
        clearTimeout(timeout);
        this.memoryMode = true;
        resolve(null);
      }
    });

    return this.initPromise;
  }

  async _tx(storeName, mode, fn) {
    const db = await this.init();
    if (!db || this.memoryMode) return null;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const request = fn(store);
      tx.oncomplete = () => resolve(request?.result);
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    });
  }

  async saveProject(project) {
    this.memProjects.set(project.id, project);
    try {
      return await this._tx('projects', 'readwrite', (store) => store.put(project));
    } catch (err) {
      console.warn('[Storage] saveProject fallback to memory:', err);
      return null;
    }
  }

  async getProject(id) {
    try {
      const res = await this._tx('projects', 'readonly', (store) => store.get(id));
      if (res) return res;
    } catch {
      // fallback below
    }
    return this.memProjects.get(id) || null;
  }

  async listProjects() {
    const db = await this.init();
    if (!db || this.memoryMode) {
      return [...this.memProjects.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('projects', 'readonly');
        const store = tx.objectStore('projects');
        const req = store.getAll();
        req.onsuccess = () => {
          const list = (req.result || []).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
          resolve(list);
        };
        req.onerror = () => reject(req.error);
      });
    } catch {
      return [...this.memProjects.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }
  }

  async deleteProject(id) {
    this.memProjects.delete(id);
    try {
      return await this._tx('projects', 'readwrite', (store) => store.delete(id));
    } catch {
      return null;
    }
  }

  async saveFile(fileRecord) {
    this.memFiles.set(fileRecord.fileId, fileRecord);
    try {
      return await this._tx('files', 'readwrite', (store) => store.put(fileRecord));
    } catch (err) {
      console.warn('[Storage] saveFile kept in memory:', err);
      return null;
    }
  }

  async getFile(fileId) {
    try {
      const res = await this._tx('files', 'readonly', (store) => store.get(fileId));
      if (res) return res;
    } catch {
      // fallback below
    }
    return this.memFiles.get(fileId) || null;
  }

  async deleteFile(fileId) {
    this.memFiles.delete(fileId);
    try {
      return await this._tx('files', 'readwrite', (store) => store.delete(fileId));
    } catch {
      return null;
    }
  }

  async getSetting(key, fallback = null) {
    try {
      const row = await this._tx('settings', 'readonly', (store) => store.get(key));
      if (row) return row.value;
    } catch {
      // fallback below
    }
    return this.memSettings.has(key) ? this.memSettings.get(key) : fallback;
  }

  async setSetting(key, value) {
    this.memSettings.set(key, value);
    try {
      return await this._tx('settings', 'readwrite', (store) => store.put({ key, value }));
    } catch {
      return null;
    }
  }
}

export const storage = new StorageManager();
