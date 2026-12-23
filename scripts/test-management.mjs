// Exercises the shipped bookmarklet and extension with Pi's real settings/models UI.
// Covers: Issue #14 non-blocking chat return, hot-reload without page reload,
// URL edit preserving API key, 3-tier auto-adaptation + vision on custom proxy,
// busy guards, cross-site sync, offscreen restart & reload persistence.
import { agentBrowser } from './browser-cli.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createBookmarklet } from '../src/bookmarklet.js';
import { emptySettings, upsertModel, upsertProvider } from '../src/model-settings.js';

const chrome = process.env.PI_TAB_TEST_CHROME;
if (!chrome) throw Error('PI_TAB_TEST_CHROME is required');
const directory = await mkdtemp(join(tmpdir(), 'pi-tab-management-'));
const run = promisify(execFile);
const html = await readFile('pi-bookmarklet-chat-install.html', 'utf8');
const runtime = JSON.parse(html.match(/<script id="pi-runtime"[^>]*>(.*?)<\/script>/s)[1]);
const chat = html.match(/<script>\s*(async function openChat[\s\S]*?)\nconst PI_RUNTIME/)[1];
const pixel = (await readFile('dist/extension/icon.png')).toString('base64');

let bookmark, hold = false, requests = [];
const server = createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  if (req.url.endsWith('/models')) {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'test-model' }, { id: 'second-model' }, { id: 'gpt-4o' }] }));
    return;
  }
  if (req.url.endsWith('/chat/completions')) {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const input = JSON.parse(body);
      if (input.messages.some(m => ['system', 'developer'].includes(m.role) && JSON.stringify(m.content).includes('你是会话标题生成器'))) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: ' + JSON.stringify({ id: 'title', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '管理测试会话' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
        return;
      }
      requests.push({ url: req.url, key: req.headers.authorization, input });
      if (hold) return;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const choice of [{ delta: { role: 'assistant', content: 'Management reply #' + requests.length }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]) {
        res.write('data: ' + JSON.stringify({ id: 'test', object: 'chat.completion.chunk', choices: [{ index: 0, ...choice }] }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    });
    return;
  }
  res.setHeader('Content-Type', 'text/html;charset=utf-8');
  res.end(`<title>Model management</title><a id="launch" href="${(bookmark || '').replaceAll('&', '&amp;').replaceAll('"', '&quot;')}">Pi Tab</a>`);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

let initialSettings = emptySettings();
({ data: initialSettings } = upsertProvider(initialSettings, {
  id: 'prov-1', name: 'Fixture Provider', api: 'openai-completions', baseUrl: base + '/v1', apiKey: 'old-key', authMode: 'api_key',
}, { now: 1000 }));
({ data: initialSettings } = upsertModel(initialSettings, {
  id: 'fixture', providerId: 'prov-1', model: 'test-model',
}, { now: 1001, setDefault: true }));
bookmark = createBookmarklet(runtime, { openChat: chat, settings: initialSettings });

try {
  for (const mode of (process.env.PI_TAB_TEST_MODE ? [process.env.PI_TAB_TEST_MODE] : ['bookmarklet', 'extension'])) {
    for (const language of (process.env.PI_TAB_TEST_LANGUAGE ? [process.env.PI_TAB_TEST_LANGUAGE] : ['zh-CN', 'en'])) {
      hold = false;
      requests = [];
      const session = `pi-tab-management-${mode}-${language}-${process.pid}`;
      const extension = join(directory, `extension-${language}`);
      let extensionId, tabId;
      if (mode === 'extension') {
        await cp(resolve('dist/extension'), extension, { recursive: true });
        const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' });
        extensionId = createHash('sha256').update(key).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, d => String.fromCharCode(97 + parseInt(d, 16)));
        const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
        manifest.key = key.toString('base64');
        await writeFile(join(extension, 'manifest.json'), JSON.stringify(manifest));
        await writeFile(join(extension, 'test-controller.html'), '<!doctype html><title>Management controller</title>');
      }
      const browser = async (...args) => {
        const { stdout } = await run(agentBrowser, ['--headed', 'false', '--executable-path', chrome, '--args', '--headless=new,--no-sandbox', ...(mode === 'extension' ? ['--extension', extension] : []), '--session', session, '--json', ...args], { maxBuffer: 5 * 1024 * 1024 });
        const result = JSON.parse(stdout);
        assert.ok(result.success, JSON.stringify(result.error));
        return result.data;
      };
      const evaluate = async code => (await browser('eval', '-b', Buffer.from(code).toString('base64'))).result;
      const root = "document.querySelector('[data-pi-overlay]')?.shadowRoot";
      const wait = async expression => browser('wait', '--fn', expression);
      const click = async selector => {
        const point = await evaluate(`(()=>{const e=${root}.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
        await browser('mouse', 'move', String(Math.round(point.x)), String(Math.round(point.y)));
        await browser('mouse', 'down', 'left');
        await browser('mouse', 'up', 'left');
      };
      const fill = async (id, value) => evaluate(`(()=>{const e=${root}.getElementById(${JSON.stringify(id)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      let sourcePage, controllerPage;
      const call = async (method, args = []) => {
        if (mode === 'bookmarklet') return evaluate(`window.pi[${JSON.stringify(method)}](...${JSON.stringify(args)})`);
        await browser('tab', controllerPage);
        const result = await evaluate(`chrome.runtime.sendMessage(${JSON.stringify({ target: 'engine', site: '127.0.0.1', tabId, method, args })})`);
        await browser('tab', sourcePage);
        assert.ok(result.ok, result.error);
        return result.value;
      };
      const otherSite = async method => {
        await browser('tab', controllerPage);
        const result = await evaluate(`chrome.runtime.sendMessage({target:'engine',site:'localhost',tabId:${tabId},method:${JSON.stringify(method)},args:[]})`);
        await browser('tab', sourcePage);
        assert.ok(result.ok, result.error);
        return result.value;
      };
      try {
        sourcePage = (await browser('open', base + '/' + mode + language)).targetId;
        await browser('set', 'viewport', '1280', '1000');
        await evaluate(`localStorage.setItem('pi-tab-language',${JSON.stringify(language)})`);
        if (mode === 'bookmarklet') await browser('click', '#launch');
        else {
          controllerPage = (await browser('tab', 'new', `chrome-extension://${extensionId}/test-controller.html`)).targetId;
          await evaluate(`chrome.storage.local.set({'pi-tab-language':${JSON.stringify(language)},'pi-tab-settings':${JSON.stringify(initialSettings)}})`);
          tabId = await evaluate(`(async()=>{const [tab]=await chrome.tabs.query({url:${JSON.stringify(base + '/' + mode + language)}});await chrome.storage.session.set({['active:'+tab.id]:true});const r=await chrome.tabs.sendMessage(tab.id,{type:'activate',openWindow:true});if(!r.ok)throw Error(r.error);return tab.id})()`);
          await browser('tab', sourcePage);
        }
        await wait(`${root}?.getElementById('chat')?.hidden===false && ${root}.getElementById('settings').disabled===false`);
        if (mode === 'extension') await otherSite('initialize');

        // 1. Single-pass sync & atomic configure check.
        if (mode === 'bookmarklet') {
          const audit = await evaluate(`(async()=>{
            let events = 0;
            const off = pi.onEvent(e => { if (e.type === 'settings_changed') events++; });
            const providersBefore = (await pi.listProviders()).length;
            let failed = false;
            try { await pi.configure({ api:'openai-completions', baseUrl:'https://orphan.invalid/v1', apiKey:'x', model:'bad', jsEngine:'bogus' }); }
            catch { failed = true; }
            const providersAfter = (await pi.listProviders()).length;
            await pi.setPreferences({ maxRetries: 2 });
            off();
            return { failed, providersBefore, providersAfter, events };
          })()`);
          assert.equal(audit.failed, true, 'invalid configure rejects');
          assert.equal(audit.providersAfter, audit.providersBefore, 'failed configure leaves no orphan provider');
          assert.equal(audit.events, 1, 'setPreferences emits settings_changed exactly once (no double sync)');
        }

        // 2. Edit provider URL WITHOUT re-entering API key -> preserves old-key & hot-reloads immediately.
        const openModels = async () => {
          await click('#model-settings');
          await click('#model-manage');
          await wait(`${root}.getElementById('models-list-view').hidden===false && ${root}.querySelector('.manager-head .manager-actions button')!==null`);
        };
        await openModels();
        assert.equal(await evaluate(`${root}.getElementById('settings-models-tab').getAttribute('aria-selected')`), 'true');
        await click('.manager-head .manager-actions button:nth-child(2)');
        await wait(`${root}.getElementById('provider-form').hidden===false`);
        await fill('provider-name', 'Updated provider');
        await fill('provider-url', base + '/v2');
        await click('#provider-submit');
        await wait(`${root}.getElementById('models-list-view').hidden===false`);
        await click('#preferences-back');
        await wait(`${root}.getElementById('chat').hidden===false`);
        await click('#message-input');
        await browser('keyboard', 'inserttext', 'Keep key on URL edit');
        await browser('press', 'Enter');
        await wait(`${root}.getElementById('chat-messages').textContent.includes('Management reply #1')`);
        assert.equal(requests.at(-1).url, '/v2/chat/completions');
        assert.equal(requests.at(-1).key, 'Bearer old-key', 'editing Base URL without typing a new key preserves existing key');

        // 3. Edit provider key + model ID -> hot-reloads without page reload and syncs across sites.
        await openModels();
        await click('.manager-head .manager-actions button:nth-child(2)');
        await wait(`${root}.getElementById('provider-form').hidden===false`);
        await fill('provider-key', 'new-key');
        await click('#provider-submit');
        await wait(`${root}.getElementById('models-list-view').hidden===false`);
        await click('[data-model-id="fixture"] .manager-actions button:first-child');
        await wait(`${root}.getElementById('manual-model-form').hidden===false`);
        await fill('manual-model-id', 'second-model');
        await click('#manual-model-submit');
        await wait(`${root}.getElementById('models-list-view').hidden===false`);
        assert.equal((await call('listModels'))[0].model, 'second-model');
        assert.equal((await call('listModels'))[0].baseUrl, base + '/v2');
        if (mode === 'extension') {
          const shared = await otherSite('listModels');
          assert.equal(shared[0].model, 'second-model');
          assert.equal(shared[0].baseUrl, base + '/v2');
        }
        await click('#preferences-back');
        await wait(`${root}.getElementById('chat-model').textContent==='second-model'`);
        await click('#message-input');
        await browser('keyboard', 'inserttext', 'Test updated credentials');
        await browser('press', 'Enter');
        await wait(`${root}.getElementById('chat-messages').textContent.includes('Management reply #2')`);
        assert.ok(requests.some(r => r.url === '/v2/chat/completions' && r.key === 'Bearer new-key' && r.input.model === 'second-model'));

        // 4. Auto-adaptation on custom proxy URL: adding "gpt-4o" auto-detects contextWindow, maxTokens, and vision WITHOUT checking any checkbox!
        await openModels();
        await click('#models-add-model');
        await wait(`${root}.getElementById('manual-model-form').hidden===false`);
        await fill('manual-model-id', 'gpt-4o');
        await wait(`${root}.getElementById('manual-spec-summary').hidden===false && ${root}.getElementById('manual-model-vision').checked`);
        const adaptedWindow = await evaluate(`Number(${root}.getElementById('manual-context-window').value)`);
        assert.ok(adaptedWindow >= 128000, `expected auto-adapted contextWindow >= 128000, got ${adaptedWindow}`);
        await click('#manual-model-submit');
        await wait(`${root}.getElementById('models-list-view').hidden===false`);
        await click('#preferences-back');
        await wait(`${root}.getElementById('chat').hidden===false && ${root}.getElementById('chat-model').textContent==='gpt-4o'`);
        await evaluate(`(()=>{const r=${root},files=new DataTransfer();files.items.add(new File([Uint8Array.from(atob('${pixel}'),c=>c.charCodeAt(0))],'auto.png',{type:'image/png'}));r.getElementById('attachment-input').files=files.files;r.getElementById('attachment-input').dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await wait(`${root}.getElementById('attachments').children.length===1`);
        await click('#message-input');
        await browser('keyboard', 'inserttext', 'Check auto vision');
        await browser('press', 'Enter');
        await wait(`${root}.getElementById('chat-messages').textContent.includes('Management reply #3')`);
        const visionMsg = requests.at(-1).input.messages.findLast(m => m.role === 'user');
        assert.ok(visionMsg.content.some(part => part.type === 'image_url'), 'auto-adapted vision model sends image_url');

        // 5. Reload (and offscreen restart for extension) persists updated provider & models.
        if (mode === 'extension') {
          await browser('tab', controllerPage);
          await evaluate('chrome.offscreen.closeDocument()');
          await browser('tab', sourcePage);
        }
        await browser('reload');
        if (mode === 'bookmarklet') await browser('click', '#launch');
        else {
          await browser('tab', controllerPage);
          await evaluate(`(async()=>{const [tab]=await chrome.tabs.query({url:${JSON.stringify(base + '/' + mode + language)}});const r=await chrome.tabs.sendMessage(tab.id,{type:'activate',openWindow:true});if(!r.ok)throw Error(r.error);})()`);
          await browser('tab', sourcePage);
        }
        await wait(`${root}?.getElementById('chat')?.hidden===false && ${root}.getElementById('settings').disabled===false`);
        const afterReload = await call('listModels');
        assert.equal(afterReload.length, 2);
        assert.ok(afterReload.every(m => m.baseUrl === base + '/v2'));
        assert.ok(afterReload.some(m => m.model === 'gpt-4o' && m.input.includes('image') && m.contextWindow >= 128000));

        // 6. Busy guard rejects deleting an active model without mutating state.
        hold = true;
        await click('#message-input');
        await browser('keyboard', 'inserttext', 'Hold request');
        await browser('press', 'Enter');
        await wait(`!${root}.getElementById('abort').hidden`);
        const gpt4oId = (await call('listModels')).find(m => m.model === 'gpt-4o').id;
        const err = mode === 'bookmarklet'
          ? await evaluate(`(async()=>{try{await pi.deleteModel(${JSON.stringify(gpt4oId)});return '';}catch(e){return e.message;}})()`)
          : await (async () => { try { await call('deleteModel', [gpt4oId]); return ''; } catch (e) { return e.message; } })();
        assert.match(err, /正在运行/);
        await click('#abort');
        hold = false;
        await wait(`${root}.getElementById('abort').hidden`);

        // 7. Issue #14: delete ALL models & providers -> MUST still be able to return to chat & view history!
        await click('#chat-switch');
        const historyChatAttr = await evaluate(`[...${root}.querySelectorAll('.chat-row')][0]?.dataset.chatId`);
        await click(`[data-chat-id="${historyChatAttr}"] .chat-select`);
        await wait(`${root}.getElementById('chat-messages').textContent.includes('Management reply #1')`);

        await openModels();
        await click('[data-model-id="fixture"] .manager-actions button:last-child');
        await click('.manager-confirm button');
        assert.equal((await call('listModels')).length, 2, 'cancel keeps model');
        await click('.manager-head .manager-actions button:last-child');
        await click('.manager-confirm button:last-child');
        await wait(`!${root}.querySelector('.manager-group')`);
        assert.equal((await call('listModels')).length, 0);
        assert.equal((await call('listProviders')).length, 0);

        // Return to chat MUST succeed even with 0 configured models (Issue #14 fix!).
        await click('#preferences-back');
        await wait(`${root}.getElementById('chat').hidden===false`);
        assert.ok(await evaluate(`${root}.getElementById('chat-messages').textContent.includes('Management reply #1')`), 'Issue #14: existing conversation history remains readable with 0 models');
        await click('#message-input');
        await browser('keyboard', 'inserttext', 'Need a model');
        await browser('press', 'Enter');
        await wait(`!${root}.getElementById('composer-error').hidden`);
        assert.ok(await evaluate(`!${root}.getElementById('chat').hidden`), 'stays in chat view on no_model error');

        // 8. Reload / re-triggering bookmarklet does NOT resurrect deleted models and STILL allows returning to chat.
        await browser('reload');
        if (mode === 'bookmarklet') await browser('click', '#launch');
        else {
          await browser('tab', controllerPage);
          await evaluate(`(async()=>{const [tab]=await chrome.tabs.query({url:${JSON.stringify(base + '/' + mode + language)}});const r=await chrome.tabs.sendMessage(tab.id,{type:'activate',openWindow:true});if(!r.ok)throw Error(r.error);})()`);
          await browser('tab', sourcePage);
        }
        await wait(`${root}?.getElementById('settings')?.disabled===false`);
        assert.equal((await call('listModels')).length, 0, 'deleted defaults do not return on reload');
        assert.equal((await call('listProviders')).length, 0);
        if (await evaluate(`!${root}.getElementById('settings-panel').hidden`)) {
          assert.equal(await evaluate(`${root}.getElementById('preferences-back').hidden`), false);
          await click('#preferences-back');
          await wait(`!${root}.getElementById('chat').hidden`);
        }
        if (mode === 'extension') {
          assert.deepEqual(await otherSite('listModels'), []);
        }
        console.log(`PASS ${mode} ${language}: URL key preservation, hot-reload, auto-adaptation+vision, busy guard, Issue #14 non-blocking chat, reload/cross-site persistence`);
      } finally {
        await browser('close').catch(() => {});
      }
    }
  }
} finally {
  server.closeAllConnections();
  server.close();
  await rm(directory, { recursive: true, force: true });
}
