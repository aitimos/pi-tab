import test from 'node:test';
import assert from 'node:assert/strict';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { createModelConfig, normalizeBaseUrl } from '../src/model-config.js';

const models = builtinProviders().flatMap(p => p.getModels());
const apis = [...new Set(models.map(m => m.api))].map(id => ({ id }));
const service = createModelConfig({ models, apis });
const json = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });

test('thinking choices exactly follow the installed Pi catalog', () => {
  for (const model of models) {
    assert.deepEqual(
      service.describe({ api: model.api, baseUrl: model.baseUrl, model: model.id, modelInfo: model }).thinkingLevels,
      getSupportedThinkingLevels(model),
    );
  }
  assert.deepEqual(service.describe({ api: 'openai-completions', model: 'unknown-model' }).thinkingLevels, ['off']);
});

test('discovered image capability can be saved and restored for custom models', async () => {
  const result = await service.discover({ api: 'openai-completions', baseUrl: 'https://custom.invalid/v1' }, {
    fetch: async () => json({ data: [{ id: 'vision', input: ['text', 'image'] }] }),
  });
  const model = result.models[0];
  assert.deepEqual(model.input, ['text', 'image']);
  assert.deepEqual(service.describe({ api: model.api, baseUrl: model.baseUrl, model: model.id, input: model.input }).input, ['text', 'image']);
  assert.deepEqual(service.describe({ api: model.api, baseUrl: model.baseUrl, model: 'plain' }).input, ['text']);
});

test('3-tier catalog matching inherits intrinsic capabilities across proxies and APIs without leaking compat', () => {
  const anthropicModel = models.find(m => m.api === 'anthropic-messages' && m.reasoning && m.input?.includes('image') && m.contextWindow > 100000);
  assert.ok(anthropicModel);

  // Tier 1: exact api + baseUrl + id preserves everything including catalog specSource.
  const exact = service.describe({ api: anthropicModel.api, baseUrl: anthropicModel.baseUrl, model: anthropicModel.id });
  assert.equal(exact.specSource, 'catalog');
  assert.equal(exact.contextWindow, anthropicModel.contextWindow);
  assert.equal(exact.maxTokens, anthropicModel.maxTokens);
  assert.equal(exact.reasoning, true);
  assert.deepEqual(exact.input, ['text', 'image']);

  // Tier 2: same api on custom proxy baseUrl inherits intrinsic capabilities & thinkingLevelMap, never endpoint compat.
  const sameApiProxy = service.describe({ api: anthropicModel.api, baseUrl: 'https://relay.example.com/v1', model: anthropicModel.id });
  assert.equal(sameApiProxy.specSource, 'catalog');
  assert.equal(sameApiProxy.contextWindow, anthropicModel.contextWindow);
  assert.equal(sameApiProxy.maxTokens, anthropicModel.maxTokens);
  assert.equal(sameApiProxy.reasoning, true);
  assert.deepEqual(sameApiProxy.input, ['text', 'image']);
  assert.equal(sameApiProxy.compat, undefined);

  // Tier 3: cross-API gateway (e.g. OpenAI-compatible relay with prefixed model id) inherits intrinsic capabilities only.
  const crossApi = service.describe({
    api: 'openai-completions',
    baseUrl: 'https://gateway.example.com/v1',
    model: `anthropic/${anthropicModel.id}`,
  });
  assert.equal(crossApi.specSource, 'catalog');
  assert.equal(crossApi.contextWindow, anthropicModel.contextWindow);
  assert.equal(crossApi.maxTokens, anthropicModel.maxTokens);
  assert.equal(crossApi.reasoning, true);
  assert.deepEqual(crossApi.input, ['text', 'image']);
  assert.equal(crossApi.compat, undefined);
  assert.equal(crossApi.thinkingLevelMap, undefined);
});

test('discover parses OpenRouter, LiteLLM, OneAPI and vLLM capability fields', async () => {
  const result = await service.discover({ api: 'openai-completions', baseUrl: 'https://proxy.example.com/v1', apiKey: 'k' }, {
    fetch: async () => json({
      data: [
        {
          id: 'custom/openrouter-vision',
          name: 'OpenRouter Vision',
          architecture: { input_modalities: ['text', 'image'] },
          top_provider: { context_length: 256000, max_completion_tokens: 32768 },
          supported_parameters: ['reasoning'],
        },
        {
          id: 'custom/vllm-text',
          max_model_len: 131072,
          max_output_tokens: 16384,
          capabilities: { vision: true },
        },
      ],
    }),
  });
  const [first, second] = result.models;
  assert.equal(first.contextWindow, 256000);
  assert.equal(first.maxTokens, 32768);
  assert.deepEqual(first.input, ['text', 'image']);
  assert.equal(first.reasoning, true);
  assert.equal(first.specSource, 'service');
  assert.equal(second.contextWindow, 131072);
  assert.equal(second.maxTokens, 16384);
  assert.deepEqual(second.input, ['text', 'image']);
  assert.equal(second.reasoning, false);
});

test('URLs are validated before a credential-bearing request', async () => {
  for (const value of ['javascript:alert(1)', 'https://user:pass@host/v1', 'https://host/v1?q=1', 'https://host/v1#secret']) {
    assert.throws(() => normalizeBaseUrl(value));
  }
  let called = false;
  await assert.rejects(service.discover({ api: 'openai-completions', baseUrl: 'https://host/?key=secret' }, { fetch: () => { called = true; } }));
  assert.equal(called, false);
});

for (const api of apis.filter(x => !['bedrock-converse-stream', 'anthropic-messages', 'google-generative-ai', 'google-vertex'].includes(x.id)).map(x => x.id)) {
  test(`${api}: native model endpoint and credential headers`, async () => {
    let seen;
    const result = await service.discover({ api, baseUrl: 'https://test.invalid/v1', apiKey: 'test-key' }, {
      fetch: async (url, options) => {
        seen = { url, options };
        return json(api === 'openai-codex-responses' ? { models: [{ slug: 'model-a', display_name: 'Model A' }] } : { data: [{ id: 'model-a' }, { id: 'model-a' }, { id: '' }, { id: 123 }] });
      },
    });
    assert.deepEqual(result.models.map(x => x.id), ['model-a']);
    assert.equal(result.source, 'service');
    assert.equal(seen.options.headers[api === 'azure-openai-responses' ? 'api-key' : 'Authorization'], api === 'azure-openai-responses' ? 'test-key' : 'Bearer test-key');
    assert.equal(seen.options.redirect, 'error');
    assert.match(seen.url, /models/);
  });
}

test('Anthropic pagination, native capabilities and request headers', async () => {
  let count = 0;
  const result = await service.discover({ api: 'anthropic-messages', baseUrl: 'https://test.invalid/v1', apiKey: 'key' }, {
    fetch: async (url, { headers }) => {
      assert.equal(headers['x-api-key'], 'key');
      assert.equal(headers['anthropic-version'], '2023-06-01');
      assert.equal(headers.Authorization, undefined);
      if (count++ === 0) {
        return json({ data: [{ id: 'model-a', capabilities: { thinking: { supported: true }, effort: { supported: true, high: { supported: true }, max: { supported: true } } } }], has_more: true, last_id: 'model-a' });
      }
      assert.match(url, /after_id=model-a/);
      return json({ data: [{ id: 'model-b' }], has_more: false });
    },
  });
  assert.equal(result.models.length, 2);
  assert.deepEqual(result.models[0].thinkingLevels, getSupportedThinkingLevels({ reasoning: true }));
});

for (const api of ['google-generative-ai', 'google-vertex']) {
  test(`${api}: model name normalization and paging`, async () => {
    let count = 0;
    const result = await service.discover({ api, baseUrl: 'https://test.invalid', apiKey: 'key' }, {
      fetch: async (url, { headers }) => {
        assert.equal(headers['x-goog-api-key'], 'key');
        if (count++ === 0) {
          return json({ models: [{ name: 'models/model-a', thinking: true, supportedGenerationMethods: ['generateContent'] }, { name: 'models/embed', supportedGenerationMethods: ['embedContent'] }], nextPageToken: 'page2' });
        }
        assert.match(url, /pageToken=page2/);
        return json({ models: [{ name: 'publishers/google/models/model-b' }] });
      },
    });
    assert.deepEqual(result.models.map(x => x.id), ['model-a', 'model-b']);
  });
}

test('Ollama tags through the OpenAI-compatible API', async () => {
  const result = await service.discover({ api: 'openai-completions', baseUrl: 'http://localhost:11434/v1' }, {
    fetch: async url => {
      assert.equal(url, 'http://localhost:11434/api/tags');
      return json({ models: [{ name: 'local-model' }] });
    },
  });
  assert.equal(result.models[0].id, 'local-model');
});

test('unverified catalog fallback stays distinguishable from discovery', async () => {
  const result = await service.discover({ api: 'bedrock-converse-stream', baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com' });
  assert.equal(result.source, 'catalog');
  assert.ok(result.models.length);
  assert.ok(result.warning);
  await assert.rejects(service.discover({ api: 'openai-completions', baseUrl: 'https://unrecognized.invalid' }, { fetch: async () => new Response('', { status: 401 }) }), /认证失败/);
});

test('cancellation does not turn into catalog success', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(service.discover({ api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' }, {
    signal: controller.signal,
    fetch: async (_, options) => { options.signal.throwIfAborted(); },
  }), { name: 'AbortError' });
});
