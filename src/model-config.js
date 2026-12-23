import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';

const INTRINSIC_KEYS = ['name', 'reasoning', 'input', 'contextWindow', 'maxTokens', 'cost'];
const SAME_API_KEYS = ['thinkingLevelMap'];
const EXACT_ENDPOINT_KEYS = ['compat', 'samplingParams'];
const CANONICAL_PROVIDERS = new Set([
  'anthropic', 'openai', 'google', 'google-vertex', 'deepseek',
  'moonshotai', 'moonshotai-cn', 'kimi-coding', 'mistral', 'xai',
  'zai', 'zai-coding-cn', 'minimax', 'minimax-cn', 'qwen-token-plan',
  'qwen-token-plan-cn', 'xiaomi', 'meta',
]);

export function normalizeBaseUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('请先选择接口地址，或填写完整的 HTTP(S) 地址。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('接口地址须为 HTTP(S) 地址，不能包含账号密码、查询参数或 #。');
  }
  return url.href.replace(/\/+$/, '');
}

const sameUrl = (a, b) => Boolean(a && b && a.replace(/\/+$/, '') === b.replace(/\/+$/, ''));

function stripModelPrefix(raw) {
  if (typeof raw !== 'string') return '';
  let id = raw.trim();
  if (!id) return '';
  id = id.replace(/^publishers\/[^/]+\/models\//i, '').replace(/^models\//i, '');
  if (id.includes('/')) id = id.split('/').at(-1);
  id = id.replace(/^(?:global|us|eu|ap|apac|au|in|jp)\.(?=[a-z0-9-]+\.)/i, '');
  id = id.replace(/^(?:anthropic|openai|google|meta|mistral|deepseek|moonshotai|qwen|zai|minimax|cohere|xai)\./i, '');
  id = id.replace(/-v\d+:\d+$/i, '').replace(/:\d+$/, '');
  return id;
}

function canonicalKey(raw) {
  return stripModelPrefix(raw).toLowerCase().replace(/\./g, '-');
}

function looseKey(raw) {
  return canonicalKey(raw)
    .replace(/:(?:free|beta|extended|exacto|nitro|online|floor)$/i, '')
    .replace(/@latest$/i, '')
    .replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/, '');
}

function positiveInt(...values) {
  for (const value of values) {
    const num = typeof value === 'string' && value.trim() ? Number(value) : value;
    if (Number.isFinite(num) && num > 0) return Math.floor(num);
  }
  return undefined;
}

function parseInputModalities(row) {
  const list = Array.isArray(row.input) ? row.input
    : Array.isArray(row.architecture?.input_modalities) ? row.architecture.input_modalities
    : Array.isArray(row.input_modalities) ? row.input_modalities
    : Array.isArray(row.modalities?.input) ? row.modalities.input
    : null;
  if (list && list.every(item => typeof item === 'string')) {
    return list.some(item => /image|vision/i.test(item)) ? ['text', 'image'] : ['text'];
  }
  for (const flag of [
    row.capabilities?.image_input?.supported,
    row.capabilities?.vision?.supported,
    row.capabilities?.vision,
    row.vision,
  ]) {
    if (typeof flag === 'boolean') return flag ? ['text', 'image'] : ['text'];
  }
  return undefined;
}

function parseReasoning(row) {
  for (const flag of [
    row.capabilities?.thinking?.supported,
    row.capabilities?.reasoning?.supported,
    row.reasoning,
    row.thinking,
  ]) {
    if (typeof flag === 'boolean') return flag;
  }
  if (Array.isArray(row.supported_parameters)) {
    if (row.supported_parameters.some(param => param === 'reasoning' || param === 'include_reasoning')) return true;
  }
  return undefined;
}

export function createModelConfig({ models: catalog = [], apis = [] } = {}) {
  // Build lookup indexes once for fast O(1) tiered matching across 1700+ models.
  const exactByKey = new Map();
  const looseByKey = new Map();
  for (const item of catalog) {
    const cKey = canonicalKey(item.id);
    if (cKey) {
      if (!exactByKey.has(cKey)) exactByKey.set(cKey, []);
      exactByKey.get(cKey).push(item);
    }
    const lKey = looseKey(item.id);
    if (lKey) {
      if (!looseByKey.has(lKey)) looseByKey.set(lKey, []);
      looseByKey.get(lKey).push(item);
    }
  }

  function rankCandidate(item, api, baseUrl, stripped) {
    let score = 0;
    if (item.api === api) score += 100;
    if (baseUrl && sameUrl(item.baseUrl, baseUrl)) score += 200;
    if (item.id === stripped || stripModelPrefix(item.id) === stripped) score += 40;
    if (CANONICAL_PROVIDERS.has(item.provider)) score += 20;
    // Prefer larger documented context when canonical ties exist.
    score += Math.min(10, (item.contextWindow || 0) / 1_000_000);
    return score;
  }

  function matchCatalog(api, baseUrl, model) {
    if (typeof model !== 'string' || !model.trim()) return null;
    const trimmed = model.trim();
    const stripped = stripModelPrefix(trimmed);
    const cKey = canonicalKey(trimmed);
    const lKey = looseKey(trimmed);

    // Tier 1: exact API + exact baseUrl + exact or stripped ID.
    if (baseUrl) {
      const exactEndpoint = catalog.find(item =>
        item.api === api &&
        sameUrl(item.baseUrl, baseUrl) &&
        (item.id === trimmed || item.id === stripped || stripModelPrefix(item.id) === stripped)
      );
      if (exactEndpoint) return { ref: exactEndpoint, tier: 1 };
    }

    const candidates = exactByKey.get(cKey) || looseByKey.get(lKey) || [];
    if (!candidates.length) return null;

    // Tier 2: same API, any baseUrl (e.g. custom relay/proxy).
    const sameApi = candidates.filter(item => item.api === api);
    if (sameApi.length) {
      sameApi.sort((a, b) => rankCandidate(b, api, baseUrl, stripped) - rankCandidate(a, api, baseUrl, stripped));
      return { ref: sameApi[0], tier: 2 };
    }

    // Tier 3: cross-API canonical model ID match (intrinsic capabilities only, never compat).
    const sorted = [...candidates].sort((a, b) => rankCandidate(b, api, baseUrl, stripped) - rankCandidate(a, api, baseUrl, stripped));
    return { ref: sorted[0], tier: 3 };
  }

  function describe({ api, baseUrl, model, modelInfo = {}, reasoning, input, contextWindow, maxTokens, thinking = 'off' }) {
    const matched = matchCatalog(api, baseUrl, model);
    const info = {
      id: model,
      name: model,
      api,
      baseUrl,
      reasoning: false,
      input: ['text'],
      contextWindow: 128000,
      maxTokens: 16384,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };

    if (matched) {
      const { ref, tier } = matched;
      const keys = tier === 1
        ? [...INTRINSIC_KEYS, ...SAME_API_KEYS, ...EXACT_ENDPOINT_KEYS]
        : tier === 2
          ? [...INTRINSIC_KEYS, ...SAME_API_KEYS]
          : INTRINSIC_KEYS;
      for (const key of keys) {
        if (ref[key] !== undefined) info[key] = ref[key];
      }
    }

    // Overlay live service metadata or same-endpoint native model info.
    const sameEndpointInfo = modelInfo && (!modelInfo.api || (modelInfo.api === api && (!baseUrl || !modelInfo.baseUrl || sameUrl(modelInfo.baseUrl, baseUrl))));
    const serviceInfo = modelInfo?.source === 'service' && (!modelInfo.api || modelInfo.api === api);
    let hasServiceSpec = false;
    if (modelInfo && (sameEndpointInfo || serviceInfo)) {
      const keys = sameEndpointInfo
        ? [...INTRINSIC_KEYS, ...SAME_API_KEYS, ...EXACT_ENDPOINT_KEYS]
        : INTRINSIC_KEYS;
      for (const key of keys) {
        if (modelInfo[key] !== undefined) {
          info[key] = modelInfo[key];
          if (modelInfo.source === 'service' && ['reasoning', 'input', 'contextWindow', 'maxTokens'].includes(key)) {
            hasServiceSpec = true;
          }
        }
      }
    }

    if (reasoning !== undefined) info.reasoning = Boolean(reasoning);
    if (input !== undefined) info.input = Array.isArray(input) && input.length ? input : ['text'];
    if (Number.isFinite(contextWindow) && contextWindow > 0) info.contextWindow = Math.floor(contextWindow);
    if (Number.isFinite(maxTokens) && maxTokens > 0) info.maxTokens = Math.floor(maxTokens);
    info.thinkingLevels = getSupportedThinkingLevels(info);
    info.thinking = clampThinkingLevel(info, thinking);
    info.specSource = hasServiceSpec ? 'service' : matched ? 'catalog' : 'default';
    return info;
  }

  function fallback(api, baseUrl) {
    return catalog.filter(item => item.api === api && sameUrl(item.baseUrl, baseUrl));
  }

  async function discover(config, { fetch: request = globalThis.fetch, signal } = {}) {
    const { api, apiKey = '' } = config;
    if (!apis.some(item => item.id === api)) throw new Error('未知接口类型。');
    const baseUrl = normalizeBaseUrl(config.baseUrl);
    const headers = { Accept: 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    let endpoint = `${baseUrl}/models`, kind = 'openai';
    if (new URL(baseUrl).port === '11434') {
      endpoint = `${baseUrl.replace(/\/v1$/, '')}/api/tags`;
      kind = 'ollama';
    } else if (api === 'anthropic-messages') {
      endpoint = `${baseUrl.replace(/\/v1$/, '')}/v1/models?limit=1000`;
      kind = 'anthropic';
      delete headers.Authorization;
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
      headers['anthropic-dangerous-direct-browser-access'] = 'true';
    } else if (api === 'google-generative-ai') {
      endpoint = `${/\/v1(beta)?$/.test(baseUrl) ? baseUrl : baseUrl + '/v1beta'}/models?pageSize=1000`;
      kind = 'google';
      delete headers.Authorization;
      headers['x-goog-api-key'] = apiKey;
    } else if (api === 'google-vertex') {
      endpoint = `${baseUrl.replace(/\/v1$/, '')}/v1/publishers/google/models`;
      kind = 'google';
      delete headers.Authorization;
      headers['x-goog-api-key'] = apiKey;
    } else if (api === 'azure-openai-responses') {
      endpoint += '?api-version=v1';
      delete headers.Authorization;
      headers['api-key'] = apiKey;
    } else if (api === 'openai-codex-responses') {
      endpoint = `${baseUrl.replace(/\/responses$/, '').replace(/\/codex$/, '')}/codex/models?client_version=0.144.1`;
      kind = 'codex';
      try {
        const claims = JSON.parse(atob(apiKey.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
        const id = claims['https://api.openai.com/auth']?.chatgpt_account_id;
        if (id) headers['ChatGPT-Account-Id'] = id;
      } catch {}
    }

    const timeout = AbortSignal.timeout(15000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const found = new Map();
    try {
      if (api === 'bedrock-converse-stream') throw new Error('Bedrock 模型使用内置目录，请按账号权限选择。');
      for (let page = 0; page < 20; page++) {
        const response = await request(endpoint, { headers, signal: combined, redirect: 'error' });
        if (!response.ok) {
          throw new Error(response.status === 401 || response.status === 403 ? '认证失败，请检查密钥或令牌。' : `模型列表请求失败（HTTP ${response.status}）。`);
        }
        const payload = await response.json();
        const rows = payload.data ?? payload.models ?? payload.publisherModels;
        if (!Array.isArray(rows)) throw new Error('服务返回的模型列表格式无法识别。');
        for (const row of rows) {
          if (!row || typeof row !== 'object') continue;
          if (kind === 'google' && row.supportedGenerationMethods && !row.supportedGenerationMethods.includes('generateContent')) continue;
          const rawId = kind === 'google' ? row.name?.split('/').at(-1) : row.id || row.slug || row.model || row.name;
          if (typeof rawId !== 'string' || !rawId.trim()) continue;
          const id = rawId.trim();
          const native = { source: 'service' };
          const reasoning = parseReasoning(row);
          if (reasoning !== undefined) native.reasoning = reasoning;
          const input = parseInputModalities(row);
          if (input !== undefined) native.input = input;
          if (row.display_name || row.displayName || (row.name && kind !== 'google')) {
            native.name = row.display_name || row.displayName || row.name;
          }
          const context = positiveInt(
            row.max_input_tokens, row.inputTokenLimit, row.context_window,
            row.context_length, row.top_provider?.context_length, row.max_model_len, row.contextWindow
          );
          const output = positiveInt(
            row.max_output_tokens, row.max_tokens, row.outputTokenLimit,
            row.max_completion_tokens, row.top_provider?.max_completion_tokens, row.maxTokens
          );
          if (context) native.contextWindow = context;
          if (output) native.maxTokens = output;
          found.set(id, { ...describe({ api, baseUrl, model: id, modelInfo: native }), source: 'service' });
        }
        const next = new URL(endpoint);
        if (kind === 'anthropic' && payload.has_more && payload.last_id) next.searchParams.set('after_id', payload.last_id);
        else if (kind === 'google' && payload.nextPageToken) next.searchParams.set('pageToken', payload.nextPageToken);
        else break;
        if (next.href === endpoint) break;
        endpoint = next.href;
        if (page === 19) throw new Error('模型列表分页过多，请手动填写模型名称。');
      }
      if (!found.size) throw new Error('服务未返回可用模型，可以手动填写。');
      return { models: [...found.values()], source: 'service', warning: '' };
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const models = fallback(api, baseUrl).map(item => ({ ...describe({ api, baseUrl, model: item.id, modelInfo: item }), source: 'catalog' }));
      const warning = timeout.aborted ? '获取模型超时，可以重试或手动填写。' : error instanceof TypeError ? '无法获取模型列表，请检查地址、网络及服务的跨域设置。' : error.message;
      if (models.length) return { models, source: 'catalog', warning };
      throw new Error(warning);
    }
  }

  return { describe, discover, apis };
}
