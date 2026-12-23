import { emptySettings, normalizeSettings } from './model-settings.js';

// Single canonical settings store interface shared by bookmarklet (localStorage)
// and Chrome extension (chrome.storage.local via worker).
export function createLocalSettingsStore(storage, key = 'pi-tab-settings', target = globalThis) {
  const listeners = new Set();
  const read = () => {
    try { return normalizeSettings(JSON.parse(storage.getItem(key) || 'null')); }
    catch { return emptySettings(); }
  };
  const write = next => {
    const normalized = normalizeSettings(next);
    storage.setItem(key, JSON.stringify(normalized));
    return normalized;
  };
  const onStorage = event => {
    if (event.storageArea !== storage || (event.key !== key && event.key !== null)) return;
    const current = read();
    for (const listener of listeners) listener(current);
  };
  target?.addEventListener?.('storage', onStorage);
  return {
    read,
    async update(mutator) {
      const current = read();
      const result = await mutator(current);
      const next = write(result?.data ?? result);
      for (const listener of listeners) listener(next);
      return result?.data ? { ...result, data: next } : next;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      target?.removeEventListener?.('storage', onStorage);
      listeners.clear();
    },
  };
}

export function createRemoteSettingsStore({ initial, commit }) {
  let snapshot = normalizeSettings(initial);
  let queue = Promise.resolve();
  const listeners = new Set();
  const notify = () => {
    for (const listener of listeners) listener(snapshot);
  };
  return {
    read: () => snapshot,
    applyExternal(next) {
      snapshot = normalizeSettings(next);
      notify();
      return snapshot;
    },
    update(mutator) {
      const task = queue.then(async () => {
        const result = await mutator(snapshot);
        const candidate = normalizeSettings(result?.data ?? result);
        const persisted = await commit(candidate);
        snapshot = normalizeSettings(persisted ?? candidate);
        notify();
        return result?.data ? { ...result, data: snapshot } : snapshot;
      });
      queue = task.catch(() => {});
      return task;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      listeners.clear();
    },
  };
}
