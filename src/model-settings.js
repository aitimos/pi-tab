import { createId } from './id.js';
import { normalizeBaseUrl } from './model-config.js';

export const SETTINGS_VERSION = 2;

const ALLOWED_PREFERENCES = ['systemPrompt', 'autoCompact', 'maxRetries', 'toolExecution', 'steeringMode', 'followUpMode', 'afterFailedRun'];

export function emptySettings() {
  return {
    version: SETTINGS_VERSION,
    providers: [],
    models: [],
    defaultModelId: null,
    defaultModelUpdatedAt: 0,
    preferences: {},
    removed: { providers: {}, models: {} },
  };
}

export function normalizeSettings(raw) {
  if (!raw || typeof raw !== 'object' || raw.version !== SETTINGS_VERSION) return emptySettings();
  const data = structuredClone(raw);
  data.providers = Array.isArray(data.providers) ? data.providers.filter(p => p && typeof p.id === 'string') : [];
  const providerIds = new Set(data.providers.map(p => p.id));
  data.models = Array.isArray(data.models) ? data.models.filter(m => m && typeof m.id === 'string' && providerIds.has(m.providerId)) : [];
  data.defaultModelId = typeof data.defaultModelId === 'string' && data.models.some(m => m.id === data.defaultModelId) ? data.defaultModelId : (data.models[0]?.id ?? null);
  data.defaultModelUpdatedAt = Number.isFinite(data.defaultModelUpdatedAt) ? data.defaultModelUpdatedAt : 0;
  data.preferences = data.preferences && typeof data.preferences === 'object' ? data.preferences : {};
  data.removed = {
    providers: data.removed?.providers && typeof data.removed.providers === 'object' ? data.removed.providers : {},
    models: data.removed?.models && typeof data.removed.models === 'object' ? data.removed.models : {},
  };
  return data;
}

export function resolveModel(settings, modelId) {
  if (!settings || !modelId) return null;
  const model = settings.models?.find(item => item.id === modelId);
  if (!model) return null;
  const provider = settings.providers?.find(item => item.id === model.providerId);
  if (!provider) return null;
  return {
    id: model.id,
    providerId: provider.id,
    providerName: provider.name || '',
    api: provider.api,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey || '',
    authMode: provider.authMode || (provider.nativeProvider ? 'oauth' : provider.apiKey ? 'api_key' : 'none'),
    ...(provider.nativeProvider ? { nativeProvider: provider.nativeProvider } : {}),
    ...(provider.headers ? { headers: provider.headers } : {}),
    ...(provider.proxyUrl ? { proxyUrl: provider.proxyUrl } : {}),
    ...(provider.proxyToken ? { proxyToken: provider.proxyToken } : {}),
    model: model.model,
    reasoning: Boolean(model.reasoning),
    input: Array.isArray(model.input) && model.input.length ? model.input : ['text'],
    thinking: model.thinking || 'off',
    ...(Number.isFinite(model.contextWindow) && model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
    ...(Number.isFinite(model.maxTokens) && model.maxTokens > 0 ? { maxTokens: model.maxTokens } : {}),
    ...(model.compat ? { compat: model.compat } : {}),
    ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
    ...(model.samplingParams ? { samplingParams: model.samplingParams } : {}),
    ...(model.jsEngine ? { jsEngine: model.jsEngine } : {}),
    updatedAt: Math.max(model.updatedAt || 0, provider.updatedAt || 0),
  };
}

export function publicModel(resolved) {
  if (!resolved) return null;
  const { apiKey: _k, headers: _h, fetch: _f, proxyToken: _t, ...rest } = resolved;
  return { ...rest, hasApiKey: Boolean(resolved.apiKey) };
}

export function publicProvider(provider) {
  if (!provider) return null;
  const { apiKey: _k, headers: _h, proxyToken: _t, ...rest } = provider;
  return { ...rest, hasApiKey: Boolean(provider.apiKey) };
}

export function publicSettings(settings) {
  const data = normalizeSettings(settings);
  return {
    version: SETTINGS_VERSION,
    providers: data.providers.map(publicProvider),
    models: data.models.map(m => publicModel(resolveModel(data, m.id))).filter(Boolean),
    defaultModelId: data.defaultModelId,
    preferences: structuredClone(data.preferences),
  };
}

export function listResolvedModels(settings) {
  const data = normalizeSettings(settings);
  return data.models.map(m => resolveModel(data, m.id)).filter(Boolean);
}

export function upsertProvider(current, input, { busyModelIds = [], now = Date.now(), idGenerator = createId, allowedApis = null } = {}) {
  const data = normalizeSettings(current);
  const existing = input.id ? data.providers.find(p => p.id === input.id) : null;
  if (input.id && !existing && input.requireExisting) throw new Error('配置不存在。');

  if (existing) {
    const linked = data.models.filter(m => m.providerId === existing.id);
    if (linked.some(m => busyModelIds.includes(m.id))) throw new Error('此配置正在运行，请停止任务后再修改。');

    if (existing.nativeProvider) {
      const next = {
        ...existing,
        name: input.name?.trim() || existing.name,
        updatedAt: now,
      };
      data.providers = data.providers.map(p => p.id === existing.id ? next : p);
      return { data, provider: next };
    }

    const api = input.api ?? existing.api;
    if (allowedApis && !allowedApis.includes(api)) throw new Error('请选择接口类型。');
    const baseUrl = normalizeBaseUrl(input.baseUrl ?? existing.baseUrl);
    const authMode = input.authMode ?? existing.authMode ?? ((input.apiKey ?? existing.apiKey) ? 'api_key' : 'none');
    const apiKey = authMode === 'none' ? '' : (input.apiKey !== undefined ? input.apiKey : (existing.apiKey || ''));
    const connectionChanged = api !== existing.api || baseUrl !== existing.baseUrl;
    const next = {
      ...existing,
      name: input.name !== undefined ? (input.name.trim() || new URL(baseUrl).hostname) : existing.name,
      api,
      baseUrl,
      authMode,
      apiKey,
      updatedAt: now,
    };
    if (connectionChanged) {
      delete next.headers;
      delete next.proxyUrl;
      delete next.proxyToken;
    }
    if (input.headers !== undefined) next.headers = input.headers;
    if (input.proxyUrl !== undefined) next.proxyUrl = input.proxyUrl;
    if (input.proxyToken !== undefined) next.proxyToken = input.proxyToken;

    data.providers = data.providers.map(p => p.id === existing.id ? next : p);
    if (connectionChanged) {
      data.models = data.models.map(m => {
        if (m.providerId !== existing.id) return m;
        const cleaned = { ...m, updatedAt: now };
        delete cleaned.compat;
        delete cleaned.thinkingLevelMap;
        delete cleaned.samplingParams;
        return cleaned;
      });
    }
    delete data.removed.providers[existing.id];
    return { data, provider: next };
  }

  // Create new provider (or reuse existing native OAuth provider for the same API).
  const nativeProvider = input.nativeProvider || undefined;
  const api = input.api;
  if (!api || (allowedApis && !allowedApis.includes(api))) throw new Error('请选择接口类型。');
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const authMode = nativeProvider ? 'oauth' : (input.authMode || (input.apiKey ? 'api_key' : 'none'));
  const existingNative = !input.id && nativeProvider
    ? data.providers.find(p => p.nativeProvider === nativeProvider && p.api === api)
    : null;
  const id = input.id || existingNative?.id || idGenerator();
  const provider = {
    id,
    name: input.name?.trim() || (nativeProvider || new URL(baseUrl).hostname),
    api,
    baseUrl,
    authMode,
    apiKey: authMode === 'api_key' ? (input.apiKey || '') : '',
    ...(nativeProvider ? { nativeProvider } : {}),
    ...(input.headers ? { headers: input.headers } : {}),
    ...(input.proxyUrl ? { proxyUrl: input.proxyUrl } : {}),
    ...(input.proxyToken ? { proxyToken: input.proxyToken } : {}),
    updatedAt: now,
  };
  data.providers = [...data.providers.filter(p => p.id !== id), provider];
  delete data.removed.providers[id];
  return { data, provider };
}

export function deleteProvider(current, id, { busyModelIds = [], now = Date.now() } = {}) {
  const data = normalizeSettings(current);
  const existing = data.providers.find(p => p.id === id);
  if (!existing) throw new Error('配置不存在。');
  const linked = data.models.filter(m => m.providerId === id);
  if (linked.some(m => busyModelIds.includes(m.id))) throw new Error('此配置正在运行，请停止任务后再修改。');

  const removedModelIds = linked.map(m => m.id);
  data.providers = data.providers.filter(p => p.id !== id);
  data.models = data.models.filter(m => m.providerId !== id);
  data.removed.providers[id] = now;
  for (const modelId of removedModelIds) data.removed.models[modelId] = now;
  if (removedModelIds.includes(data.defaultModelId)) {
    data.defaultModelId = data.models[0]?.id ?? null;
    data.defaultModelUpdatedAt = now;
  }
  return { data, removedModelIds };
}

export function upsertModel(current, input, { busyModelIds = [], now = Date.now(), idGenerator = createId, setDefault = false } = {}) {
  const data = normalizeSettings(current);
  const existing = input.id ? data.models.find(m => m.id === input.id) : null;
  if (input.id && !existing && input.requireExisting) throw new Error('配置不存在。');
  if (existing && busyModelIds.includes(existing.id)) throw new Error('此配置正在运行，请停止任务后再修改。');

  const providerId = input.providerId ?? existing?.providerId;
  const provider = data.providers.find(p => p.id === providerId);
  if (!provider) throw new Error('请先添加提供商。');

  const modelName = (input.model ?? existing?.model ?? '').trim();
  if (!modelName) throw new Error('请填写模型名称。');
  if (input.jsEngine && !['auto', 'native', 'interpreter'].includes(input.jsEngine)) {
    throw new Error('jsEngine 必须是 auto、native 或 interpreter。');
  }

  const id = existing?.id || input.id || idGenerator();
  const next = {
    id,
    providerId: provider.id,
    model: modelName,
    reasoning: input.reasoning !== undefined ? Boolean(input.reasoning) : Boolean(existing?.reasoning),
    input: Array.isArray(input.input) && input.input.length ? input.input : (existing?.input || ['text']),
    thinking: input.thinking ?? existing?.thinking ?? 'off',
    ...(Number.isFinite(input.contextWindow) && input.contextWindow > 0 ? { contextWindow: Math.floor(input.contextWindow) } : existing?.contextWindow ? { contextWindow: existing.contextWindow } : {}),
    ...(Number.isFinite(input.maxTokens) && input.maxTokens > 0 ? { maxTokens: Math.floor(input.maxTokens) } : existing?.maxTokens ? { maxTokens: existing.maxTokens } : {}),
    ...(input.compat !== undefined ? (input.compat ? { compat: input.compat } : {}) : existing?.compat ? { compat: existing.compat } : {}),
    ...(input.thinkingLevelMap !== undefined ? (input.thinkingLevelMap ? { thinkingLevelMap: input.thinkingLevelMap } : {}) : existing?.thinkingLevelMap ? { thinkingLevelMap: existing.thinkingLevelMap } : {}),
    ...(input.samplingParams !== undefined ? (input.samplingParams ? { samplingParams: input.samplingParams } : {}) : existing?.samplingParams ? { samplingParams: existing.samplingParams } : {}),
    ...(input.jsEngine !== undefined ? { jsEngine: input.jsEngine } : existing?.jsEngine ? { jsEngine: existing.jsEngine } : {}),
    updatedAt: now,
  };

  data.models = existing
    ? data.models.map(m => m.id === id ? next : m)
    : [...data.models, next];
  delete data.removed.models[id];
  if (setDefault || !data.defaultModelId) {
    data.defaultModelId = id;
    data.defaultModelUpdatedAt = now;
  }
  return { data, model: next };
}

export function deleteModel(current, id, { busyModelIds = [], now = Date.now() } = {}) {
  const data = normalizeSettings(current);
  const existing = data.models.find(m => m.id === id);
  if (!existing) throw new Error('配置不存在。');
  if (busyModelIds.includes(id)) throw new Error('此配置正在运行，请停止任务后再修改。');

  data.models = data.models.filter(m => m.id !== id);
  data.removed.models[id] = now;
  if (data.defaultModelId === id) {
    data.defaultModelId = data.models[0]?.id ?? null;
    data.defaultModelUpdatedAt = now;
  }
  return { data };
}

export function setDefaultModel(current, modelId, { now = Date.now() } = {}) {
  const data = normalizeSettings(current);
  if (modelId !== null && !data.models.some(m => m.id === modelId)) throw new Error('模型配置不存在。');
  data.defaultModelId = modelId;
  data.defaultModelUpdatedAt = now;
  return { data };
}

export function updatePreferences(current, patch, { now = Date.now() } = {}) {
  const data = normalizeSettings(current);
  if (Object.keys(patch).some(key => !ALLOWED_PREFERENCES.includes(key))) throw new Error('未知设置。');
  if (patch.systemPrompt !== undefined && (typeof patch.systemPrompt !== 'string' || patch.systemPrompt.length > 12000)) throw new Error('指令最多 12000 字。');
  if (patch.autoCompact !== undefined && typeof patch.autoCompact !== 'boolean') throw new Error('自动压缩设置无效。');
  if (patch.maxRetries !== undefined && (!Number.isInteger(patch.maxRetries) || patch.maxRetries < 0 || patch.maxRetries > 10)) throw new Error('重试次数应在 0 到 10 之间。');
  if (patch.toolExecution !== undefined && !['sequential', 'parallel'].includes(patch.toolExecution)) throw new Error('工具执行方式无效。');
  if (patch.steeringMode !== undefined && !['all', 'one-at-a-time'].includes(patch.steeringMode)) throw new Error('优先发送方式无效。');
  if (patch.followUpMode !== undefined && !['all', 'one-at-a-time'].includes(patch.followUpMode)) throw new Error('排队发送方式无效。');
  if (patch.afterFailedRun !== undefined && !['keep', 'continue', 'withdraw'].includes(patch.afterFailedRun)) throw new Error('失败后处理方式无效。');
  data.preferences = { ...data.preferences, ...patch, updatedAt: now };
  return { data };
}

function mergeRecords(localList, localRemoved, incomingList, incomingRemoved) {
  const byId = new Map(localList.map(item => [item.id, item]));
  const removed = { ...localRemoved };

  for (const [id, delTs] of Object.entries(incomingRemoved || {})) {
    const localItem = byId.get(id);
    const localTs = localItem?.updatedAt || 0;
    const prevDel = removed[id] || 0;
    if (delTs > localTs && delTs >= prevDel) {
      byId.delete(id);
      removed[id] = delTs;
    }
  }

  for (const item of incomingList || []) {
    const incTs = item.updatedAt || 1;
    const delTs = removed[item.id] || 0;
    if (delTs >= incTs) continue;
    const existing = byId.get(item.id);
    if (existing && (existing.updatedAt || 0) >= incTs) continue;
    byId.set(item.id, structuredClone(item));
    delete removed[item.id];
  }

  return { items: [...byId.values()], removed };
}

export function mergeImportedSettings(localRaw, incomingRaw) {
  const local = normalizeSettings(localRaw);
  if (!incomingRaw || typeof incomingRaw !== 'object' || incomingRaw.version !== SETTINGS_VERSION) return local;
  const incoming = normalizeSettings(incomingRaw);

  const providers = mergeRecords(local.providers, local.removed.providers, incoming.providers, incoming.removed.providers);
  const providerIds = new Set(providers.items.map(p => p.id));
  const models = mergeRecords(local.models, local.removed.models, incoming.models, incoming.removed.models);
  const validModels = models.items.filter(m => providerIds.has(m.providerId));

  const preferences = (incoming.preferences?.updatedAt || 0) > (local.preferences?.updatedAt || 0)
    ? structuredClone(incoming.preferences)
    : structuredClone(local.preferences);

  let defaultModelId = local.defaultModelId;
  let defaultModelUpdatedAt = local.defaultModelUpdatedAt || 0;
  const incomingDefaultValid = incoming.defaultModelId && validModels.some(m => m.id === incoming.defaultModelId);
  const localDefaultValid = defaultModelId && validModels.some(m => m.id === defaultModelId);
  if (incomingDefaultValid && (!localDefaultValid || (incoming.defaultModelUpdatedAt || 0) > defaultModelUpdatedAt)) {
    defaultModelId = incoming.defaultModelId;
    defaultModelUpdatedAt = incoming.defaultModelUpdatedAt || 0;
  } else if (!localDefaultValid) {
    defaultModelId = validModels[0]?.id ?? null;
  }

  return {
    version: SETTINGS_VERSION,
    providers: providers.items,
    models: validModels,
    defaultModelId,
    defaultModelUpdatedAt,
    preferences,
    removed: {
      providers: providers.removed,
      models: models.removed,
    },
  };
}
