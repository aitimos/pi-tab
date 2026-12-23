import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SETTINGS_VERSION,
  deleteModel,
  deleteProvider,
  emptySettings,
  listResolvedModels,
  mergeImportedSettings,
  normalizeSettings,
  publicSettings,
  resolveModel,
  setDefaultModel,
  updatePreferences,
  upsertModel,
  upsertProvider,
} from '../src/model-settings.js';

function fixture() {
  let state = emptySettings();
  ({ data: state } = upsertProvider(state, {
    id: 'p1',
    name: 'Work',
    api: 'openai-completions',
    baseUrl: 'https://old.test/v1',
    apiKey: 'secret-old',
    authMode: 'api_key',
    headers: { 'X-Old': 'secret' },
  }, { now: 100 }));
  ({ data: state } = upsertModel(state, {
    id: 'm1',
    providerId: 'p1',
    model: 'gpt-4o',
    input: ['text', 'image'],
    contextWindow: 128000,
    maxTokens: 16384,
    compat: { old: true },
  }, { now: 101, setDefault: true }));
  ({ data: state } = upsertModel(state, {
    id: 'm2',
    providerId: 'p1',
    model: 'o3-mini',
    reasoning: true,
    thinking: 'high',
    compat: { old: true },
  }, { now: 102 }));
  ({ data: state } = updatePreferences(state, { systemPrompt: 'Keep', maxRetries: 4 }, { now: 103 }));
  return state;
}

test('provider edits preserve apiKey when omitted on URL change and clear obsolete connection metadata', () => {
  const original = fixture();
  const { data } = upsertProvider(original, {
    id: 'p1',
    baseUrl: 'https://new.test/v1/',
    name: 'New Relay',
  }, { now: 200 });

  assert.equal(data.providers.length, 1);
  assert.equal(data.providers[0].baseUrl, 'https://new.test/v1');
  assert.equal(data.providers[0].apiKey, 'secret-old');
  assert.equal(data.providers[0].headers, undefined);
  for (const resolved of listResolvedModels(data)) {
    assert.equal(resolved.baseUrl, 'https://new.test/v1');
    assert.equal(resolved.apiKey, 'secret-old');
    assert.equal(resolved.compat, undefined);
  }
  assert.equal(original.providers[0].baseUrl, 'https://old.test/v1');
  assert.equal(data.preferences.systemPrompt, 'Keep');

  // Switching authMode to none explicitly clears the key.
  const { data: keyless } = upsertProvider(data, { id: 'p1', authMode: 'none' }, { now: 210 });
  assert.equal(keyless.providers[0].apiKey, '');
  assert.equal(publicSettings(keyless).providers[0].hasApiKey, false);
});

test('publicSettings redacts apiKey/headers while exposing resolved model metadata', () => {
  const pub = publicSettings(fixture());
  assert.equal(pub.version, SETTINGS_VERSION);
  assert.equal(pub.defaultModelId, 'm1');
  assert.equal(pub.providers[0].apiKey, undefined);
  assert.equal(pub.providers[0].headers, undefined);
  assert.equal(pub.providers[0].hasApiKey, true);
  assert.equal(pub.models[0].apiKey, undefined);
  assert.equal(pub.models[0].hasApiKey, true);
  assert.equal(pub.models[0].contextWindow, 128000);
  assert.deepEqual(pub.models[0].input, ['text', 'image']);
});

test('deleting default model falls back to next available model and keeps provider', () => {
  let state = fixture();
  ({ data: state } = deleteModel(state, 'm1', { now: 300 }));
  assert.equal(state.providers.length, 1);
  assert.deepEqual(state.models.map(m => m.id), ['m2']);
  assert.equal(state.defaultModelId, 'm2');
  assert.equal(state.removed.models.m1, 300);

  ({ data: state } = deleteModel(state, 'm2', { now: 310 }));
  assert.equal(state.models.length, 0);
  assert.equal(state.providers.length, 1);
  assert.equal(state.defaultModelId, null);
});

test('deleting provider cascades linked models, records tombstones and preserves preferences', () => {
  const { data, removedModelIds } = deleteProvider(fixture(), 'p1', { now: 400 });
  assert.deepEqual(removedModelIds, ['m1', 'm2']);
  assert.deepEqual(data.providers, []);
  assert.deepEqual(data.models, []);
  assert.equal(data.defaultModelId, null);
  assert.equal(data.removed.providers.p1, 400);
  assert.equal(data.removed.models.m1, 400);
  assert.equal(data.removed.models.m2, 400);
  assert.equal(data.preferences.systemPrompt, 'Keep');
});

test('busy guards reject edits and deletes without mutating state', () => {
  const state = fixture();
  const before = JSON.stringify(state);
  assert.throws(() => upsertProvider(state, { id: 'p1', baseUrl: 'https://x.test/v1' }, { busyModelIds: ['m1'] }), /正在运行/);
  assert.throws(() => deleteProvider(state, 'p1', { busyModelIds: ['m2'] }), /正在运行/);
  assert.throws(() => upsertModel(state, { id: 'm1', model: 'renamed' }, { busyModelIds: ['m1'] }), /正在运行/);
  assert.throws(() => deleteModel(state, 'm1', { busyModelIds: ['m1'] }), /正在运行/);
  assert.equal(JSON.stringify(state), before);
});

test('native OAuth providers only allow display-name edits', () => {
  let state = emptySettings();
  ({ data: state } = upsertProvider(state, {
    id: 'oauth-1',
    name: 'Kimi',
    api: 'anthropic-messages',
    baseUrl: 'https://api.kimi.com/coding',
    nativeProvider: 'kimi-coding',
  }, { now: 100 }));
  const { data } = upsertProvider(state, {
    id: 'oauth-1',
    name: 'Kimi Work',
    baseUrl: 'https://evil.test/v1',
    apiKey: 'injected',
  }, { now: 200 });
  assert.equal(data.providers[0].name, 'Kimi Work');
  assert.equal(data.providers[0].baseUrl, 'https://api.kimi.com/coding');
  assert.equal(data.providers[0].apiKey, '');
});

test('mergeImportedSettings performs bidirectional timestamped LWW and respects tombstones', () => {
  // 1. Newer bookmark updates older local edits and propagates deletes.
  const localOld = fixture();
  let bookmarkNew = structuredClone(localOld);
  ({ data: bookmarkNew } = upsertProvider(bookmarkNew, { id: 'p1', baseUrl: 'https://updated-bookmark.test/v1', apiKey: 'new-key' }, { now: 500 }));
  ({ data: bookmarkNew } = deleteModel(bookmarkNew, 'm2', { now: 510 }));
  ({ data: bookmarkNew } = upsertModel(bookmarkNew, { id: 'm3', providerId: 'p1', model: 'gpt-5' }, { now: 520, setDefault: true }));
  ({ data: bookmarkNew } = updatePreferences(bookmarkNew, { systemPrompt: 'From Bookmark' }, { now: 530 }));

  const mergedForward = mergeImportedSettings(localOld, bookmarkNew);
  assert.equal(resolveModel(mergedForward, 'm1').baseUrl, 'https://updated-bookmark.test/v1');
  assert.equal(resolveModel(mergedForward, 'm1').apiKey, 'new-key');
  assert.equal(resolveModel(mergedForward, 'm2'), null);
  assert.equal(resolveModel(mergedForward, 'm3').model, 'gpt-5');
  assert.equal(mergedForward.defaultModelId, 'm3');
  assert.equal(mergedForward.preferences.systemPrompt, 'From Bookmark');

  // 2. Old bookmark must NOT clobber newer local edits or resurrect locally deleted models.
  const mergedBackward = mergeImportedSettings(mergedForward, localOld);
  assert.equal(resolveModel(mergedBackward, 'm1').baseUrl, 'https://updated-bookmark.test/v1');
  assert.equal(resolveModel(mergedBackward, 'm1').apiKey, 'new-key');
  assert.equal(resolveModel(mergedBackward, 'm2'), null);
  assert.equal(mergedBackward.defaultModelId, 'm3');
  assert.equal(mergedBackward.preferences.systemPrompt, 'From Bookmark');

  // 3. Invalid or v1 payloads are ignored cleanly.
  assert.deepEqual(normalizeSettings({ version: 1, profiles: [] }), emptySettings());
  assert.deepEqual(mergeImportedSettings(mergedForward, { version: 1, profiles: [] }), mergedForward);
});

test('setDefaultModel and updatePreferences validate inputs', () => {
  let state = fixture();
  ({ data: state } = setDefaultModel(state, 'm2', { now: 300 }));
  assert.equal(state.defaultModelId, 'm2');
  assert.throws(() => setDefaultModel(state, 'missing'), /模型配置不存在/);
  assert.throws(() => updatePreferences(state, { unknown: true }), /未知设置/);
  assert.throws(() => updatePreferences(state, { afterFailedRun: 'invalid' }), /失败后处理方式无效/);
});
