import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalSettingsStore, createRemoteSettingsStore } from '../src/settings-store.js';
import { emptySettings, upsertProvider } from '../src/model-settings.js';

function memoryStorage() {
  const data = new Map();
  return {
    getItem: key => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key),
  };
}

test('createLocalSettingsStore persists updates and reacts to cross-tab storage events', async () => {
  const storage = memoryStorage();
  const listeners = new Set();
  const target = {
    addEventListener: (type, fn) => { if (type === 'storage') listeners.add(fn); },
    removeEventListener: (type, fn) => { if (type === 'storage') listeners.delete(fn); },
  };
  const store = createLocalSettingsStore(storage, 'pi-tab-settings', target);
  const seen = [];
  const off = store.subscribe(next => seen.push(next.providers.map(p => p.id)));

  await store.update(cur => upsertProvider(cur, { id: 'p1', api: 'openai-completions', baseUrl: 'https://a.test/v1', apiKey: 'k1' }, { now: 10 }));
  assert.deepEqual(seen, [['p1']]);

  // Simulate another tab writing a newer provider to localStorage.
  const other = upsertProvider(store.read(), { id: 'p2', api: 'anthropic-messages', baseUrl: 'https://b.test/v1', apiKey: 'k2' }, { now: 20 }).data;
  storage.setItem('pi-tab-settings', JSON.stringify(other));
  for (const fn of listeners) fn({ storageArea: storage, key: 'unrelated' });
  assert.deepEqual(seen, [['p1']]);
  for (const fn of listeners) fn({ storageArea: storage, key: 'pi-tab-settings' });
  assert.deepEqual(seen, [['p1'], ['p1', 'p2']]);

  off();
  store.dispose();
  assert.equal(listeners.size, 0);
});

test('createRemoteSettingsStore serializes concurrent updates, recovers from errors and handles external pushes', async () => {
  const commits = [];
  let failNext = false;
  const store = createRemoteSettingsStore({
    initial: emptySettings(),
    commit: async settings => {
      await new Promise(resolve => setTimeout(resolve, 10));
      if (failNext) { failNext = false; throw new Error('commit failed'); }
      commits.push(settings.providers.map(p => p.id));
      return settings;
    },
  });

  const seen = [];
  store.subscribe(next => seen.push(next.providers.map(p => p.id)));

  // Concurrent updates must execute sequentially without losing the first provider.
  await Promise.all([
    store.update(cur => upsertProvider(cur, { id: 'p1', api: 'openai-completions', baseUrl: 'https://a.test/v1', apiKey: 'k1' }, { now: 10 })),
    store.update(cur => upsertProvider(cur, { id: 'p2', api: 'openai-completions', baseUrl: 'https://b.test/v1', apiKey: 'k2' }, { now: 20 })),
  ]);
  assert.deepEqual(commits, [['p1'], ['p1', 'p2']]);
  assert.deepEqual(store.read().providers.map(p => p.id), ['p1', 'p2']);

  // A failed commit must not poison subsequent updates.
  failNext = true;
  await assert.rejects(() => store.update(cur => upsertProvider(cur, { id: 'p3', api: 'openai-completions', baseUrl: 'https://c.test/v1', apiKey: 'k3' }, { now: 30 })), /commit failed/);
  assert.deepEqual(store.read().providers.map(p => p.id), ['p1', 'p2']);

  await store.update(cur => upsertProvider(cur, { id: 'p4', api: 'openai-completions', baseUrl: 'https://d.test/v1', apiKey: 'k4' }, { now: 40 }));
  assert.deepEqual(store.read().providers.map(p => p.id), ['p1', 'p2', 'p4']);

  // External push replaces snapshot and notifies listeners.
  const external = upsertProvider(emptySettings(), { id: 'ext', api: 'openai-completions', baseUrl: 'https://ext.test/v1', apiKey: 'ke' }, { now: 50 }).data;
  store.applyExternal(external);
  assert.deepEqual(store.read().providers.map(p => p.id), ['ext']);
  assert.deepEqual(seen.at(-1), ['ext']);
});
