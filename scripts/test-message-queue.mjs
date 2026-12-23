// Real Pi Durable 1.11.0 + browser UI: deterministic steer/followUp buttons & shortcuts,
// demote/promote/cancel, rapid double-send without ConversationBusy, durable error cards
// surviving run_end and reload, 429 retry banner, and afterFailedRun='keep' recovery.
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
import { emptySettings, updatePreferences, upsertModel, upsertProvider } from '../src/model-settings.js';

const chrome = process.env.PI_TAB_TEST_CHROME;
if (!chrome) throw Error('PI_TAB_TEST_CHROME is required');
const directory = await mkdtemp(join(tmpdir(), 'pi-tab-queue-'));
const run = promisify(execFile);
const html = await readFile('pi-bookmarklet-chat-install.html', 'utf8');
const runtime = JSON.parse(html.match(/<script id="pi-runtime"[^>]*>(.*?)<\/script>/s)[1]);
const chat = html.match(/<script>\s*(async function openChat[\s\S]*?)\nconst PI_RUNTIME/)[1];

let bookmark;
const requests = [];
let rateLimitCount = 0;

function chunk(response, delta, finish = null) {
  response.write('data: ' + JSON.stringify({ id: 'queue', object: 'chat.completion.chunk', model: 'test-model', choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n');
}
function finish(response) {
  chunk(response, {}, 'stop');
  response.end('data: [DONE]\n\n');
}

const server = createServer((request, response) => {
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Headers', request.headers['access-control-request-headers'] || '*');
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
  if (!request.url.endsWith('/chat/completions')) {
    response.setHeader('Content-Type', 'text/html;charset=utf-8');
    response.end(`<title>Queue & Error test</title><a id="launch" href="${bookmark.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}">Pi Tab</a>`);
    return;
  }
  let body = '';
  request.on('data', data => body += data);
  request.on('end', () => {
    const input = JSON.parse(body);
    if (input.messages.some(m => ['system', 'developer'].includes(m.role) && JSON.stringify(m.content).includes('你是会话标题生成器'))) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      chunk(response, { role: 'assistant', content: 'Queue test' });
      finish(response);
      return;
    }
    const last = input.messages.at(-1);
    const content = typeof last.content === 'string' ? last.content : JSON.stringify(last.content);

    if (content === 'FAIL_401') {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Invalid fixture API key 401' } }));
      return;
    }
    if (content === 'RATE_LIMIT_ONCE') {
      if (rateLimitCount++ === 0) {
        response.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
        response.end(JSON.stringify({ error: { message: 'Rate limited once' } }));
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      chunk(response, { role: 'assistant', content: 'RECOVERED_AFTER_429' });
      finish(response);
      return;
    }
    if (content === 'FAIL_WITH_QUEUE') {
      requests.push({ input, response, failAfterHold: true });
      return;
    }

    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    requests.push({ input, response });
    if (last.role === 'user' && content === 'START') {
      chunk(response, {
        role: 'assistant',
        tool_calls: [{
          index: 0, id: 'hold', type: 'function',
          function: {
            name: 'js_eval',
            arguments: JSON.stringify({
              code: 'document.documentElement.dataset.queueTool="waiting";await new Promise(resolve=>document.addEventListener("queue-tool-release",resolve,{once:true}));delete document.documentElement.dataset.queueTool;return "TOOL_DONE"',
              timeoutMs: 60000,
            }),
          },
        }],
      });
      chunk(response, {}, 'tool_calls');
      response.end('data: [DONE]\n\n');
    } else if (content === 'RAPID_1') {
      chunk(response, { role: 'assistant', content: 'RAPID_1_REPLY' });
    } else {
      const replies = {
        FOLLOW: 'FOLLOW_REPLY',
        PROMOTED: 'PROMOTED_REPLY',
        DEMOTED: 'DEMOTED_REPLY',
        TEXT_ONLY: 'TEXT_REPLY',
        TEXT_FOLLOW: 'TEXT_FOLLOW_REPLY',
        RAPID_2: 'RAPID_2_REPLY',
        KEPT_NEXT: 'KEPT_RESUMED_REPLY',
      };
      chunk(response, { role: 'assistant', content: replies[content] || 'STEER_REPLY' });
      if (content === 'KEPT_NEXT') finish(response);
    }
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

let initialSettings = emptySettings();
({ data: initialSettings } = upsertProvider(initialSettings, {
  id: 'queue-prov', name: 'Queue Fixture', api: 'openai-completions', baseUrl: base + '/v1', apiKey: 'test-only', authMode: 'api_key',
}, { now: 100 }));
({ data: initialSettings } = upsertModel(initialSettings, {
  id: 'queue-test', providerId: 'queue-prov', model: 'test-model', reasoning: false, thinking: 'off',
}, { now: 101, setDefault: true }));
({ data: initialSettings } = updatePreferences(initialSettings, { maxRetries: 2, afterFailedRun: 'keep' }, { now: 102 }));
bookmark = createBookmarklet(runtime, { openChat: chat, settings: initialSettings });

try {
  for (const mode of (process.env.PI_TAB_TEST_MODE ? [process.env.PI_TAB_TEST_MODE] : ['bookmarklet', 'extension'])) {
    requests.length = 0;
    rateLimitCount = 0;
    const session = `pi-tab-queue-${mode}-${process.pid}`;
    const extension = join(directory, `extension-${mode}`);
    let extensionId;
    if (mode === 'extension') {
      await cp(resolve('dist/extension'), extension, { recursive: true });
      const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' });
      extensionId = createHash('sha256').update(key).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, d => String.fromCharCode(97 + parseInt(d, 16)));
      const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
      manifest.key = key.toString('base64');
      await writeFile(join(extension, 'manifest.json'), JSON.stringify(manifest));
      await writeFile(join(extension, 'test-controller.html'), '<!doctype html><title>Queue controller</title>');
    }
    const browser = async (...args) => {
      const { stdout } = await run(agentBrowser, ['--headed', 'false', '--executable-path', chrome, '--args', '--headless=new,--no-sandbox', ...(mode === 'extension' ? ['--extension', extension] : []), '--session', session, '--json', ...args], { maxBuffer: 5 * 1024 * 1024 });
      const reply = JSON.parse(stdout);
      assert.ok(reply.success, JSON.stringify(reply.error));
      return reply.data;
    };
    const evaluate = async code => (await browser('eval', '-b', Buffer.from(code).toString('base64'))).result;
    const root = "document.querySelector('[data-pi-overlay]')?.shadowRoot";
    const wait = condition => browser('wait', '--fn', condition);
    const bubbles = () => evaluate(`[...${root}.querySelectorAll('.message:not([data-queue-id]):not(.error-card) .bubble')].map(node=>node.textContent.trim())`);
    const trustedClick = async id => {
      const point = await evaluate(`(()=>{const e=${root}.getElementById(${JSON.stringify(id)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
      await browser('mouse', 'move', String(Math.round(point.x)), String(Math.round(point.y)));
      await browser('mouse', 'down', 'left');
      await browser('mouse', 'up', 'left');
    };

    async function send(text, modeKind = 'auto') {
      await evaluate(`(()=>{const r=${root},input=r.getElementById('message-input');input.value=${JSON.stringify(text)};input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      if (modeKind === 'steer') {
        assert.equal(await evaluate(`${root}.getElementById('send-steer').hidden`), false, 'explicit steer button is visible when busy');
        await trustedClick('send-steer');
      } else if (modeKind === 'followUp') {
        assert.equal(await evaluate(`${root}.getElementById('send-follow-up').hidden`), false, 'explicit follow-up button is visible when busy');
        await trustedClick('send-follow-up');
      } else {
        const targetId = await evaluate(`!${root}.getElementById('send').hidden?'send':'send-follow-up'`);
        await trustedClick(targetId);
      }
    }

    let sourcePage, controllerPage;
    try {
      sourcePage = (await browser('open', base)).targetId;
      if (mode === 'extension') {
        controllerPage = (await browser('tab', 'new', `chrome-extension://${extensionId}/test-controller.html`)).targetId;
        await evaluate(`(async()=>{await chrome.storage.local.set({'pi-tab-language':'zh-CN','pi-tab-settings':${JSON.stringify(initialSettings)}});const [tab]=await chrome.tabs.query({url:${JSON.stringify(base + '/')}});await chrome.storage.session.set({['active:'+tab.id]:true});const active=await chrome.tabs.sendMessage(tab.id,{type:'activate',openWindow:true});if(!active.ok)throw Error(active.error);})()`);
        await browser('tab', sourcePage);
      } else {
        await browser('click', '#launch');
      }
      await wait(`${root}?.getElementById('chat')?.hidden===false && ${root}.getElementById('settings').disabled===false`);
      await evaluate(`(()=>{const r=${root},i=r.getElementById('message-input');i.value='probe';i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      assert.equal(await evaluate(`${root}.getElementById('send').hidden`), false, 'send button visible when idle with text');
      assert.equal(await evaluate(`${root}.getElementById('send-steer').hidden`), true, 'steer button hidden when idle');
      assert.equal(await evaluate(`${root}.getElementById('send-follow-up').hidden`), true, 'follow-up button hidden when idle');
      await evaluate(`(()=>{const r=${root},i=r.getElementById('message-input');i.value='';i.dispatchEvent(new Event('input',{bubbles:true}));})()`);

      // 1. Steer at tool boundary + followUp after final answer using explicit side-by-side buttons.
      await send('START');
      await wait(`document.documentElement.dataset.queueTool==='waiting'`);
      assert.equal(await evaluate(`${root}.getElementById('send').hidden`), true, 'single send button hidden when busy');
      await send('FOLLOW', 'followUp');
      await wait(`${root}.querySelectorAll('[data-queue-id]').length===1`);
      await send('STEER', 'steer');
      await wait(`${root}.querySelectorAll('[data-queue-id]').length===2`);
      assert.equal(requests.length, 1, 'both messages wait while tool is executing');
      await evaluate('document.dispatchEvent(new Event("queue-tool-release"))');
      await wait(`${root}.textContent.includes('STEER_REPLY')`);
      assert.ok(JSON.stringify(requests[1].input.messages).includes('STEER'));
      assert.ok(!JSON.stringify(requests[1].input.messages).includes('FOLLOW'));
      assert.deepEqual(await evaluate(`[...${root}.querySelectorAll('[data-queue-id] .bubble')].map(node=>node.textContent)`), ['FOLLOW']);
      assert.equal((await bubbles()).filter(text => text === 'STEER').length, 1);
      finish(requests[1].response);
      await wait(`${root}.textContent.includes('FOLLOW_REPLY')`);
      assert.ok(JSON.stringify(requests[2].input.messages).includes('FOLLOW'));
      assert.equal((await bubbles()).filter(text => text === 'STEER_REPLY').length, 1);
      assert.equal((await bubbles()).filter(text => text === 'FOLLOW').length, 1);
      assert.equal(await evaluate(`${root}.querySelectorAll('[data-queue-id]').length`), 0);
      finish(requests[2].response);
      await wait(`${root}.getElementById('abort').hidden`);
      assert.equal((await bubbles()).filter(text => text === 'FOLLOW_REPLY').length, 1);
      console.log(`PASS ${mode}: explicit steer/followUp buttons, tool boundary ordering & unique replies`);

      // 2. Cancel, promote, and demote queued items.
      await send('START');
      await wait(`document.documentElement.dataset.queueTool==='waiting'`);
      await send('CANCEL', 'followUp');
      await send('PROMOTED', 'followUp');
      await send('DEMOTED', 'steer');
      await wait(`${root}.querySelectorAll('[data-queue-id]').length===3`);
      for (const [text, action] of [['CANCEL', 'cancel'], ['PROMOTED', 'promote'], ['DEMOTED', 'demote']]) {
        await evaluate(`(()=>{const row=[...${root}.querySelectorAll('[data-queue-id]')].find(row=>row.querySelector('.bubble').textContent===${JSON.stringify(text)});row.querySelector('.queue-more').click();row.querySelector('[data-queue-action="${action}"]').click();})()`);
        if (action === 'cancel') await wait(`${root}.querySelectorAll('[data-queue-id]').length===2`);
        else if (action === 'promote') await wait(`[...${root}.querySelectorAll('[data-queue-id]')].find(r=>r.querySelector('.bubble').textContent==='PROMOTED').querySelector('.queue-badge').dataset.mode==='steer'`);
        else await wait(`[...${root}.querySelectorAll('[data-queue-id]')].find(r=>r.querySelector('.bubble').textContent==='DEMOTED').querySelector('.queue-badge').dataset.mode==='followUp'`);
      }
      await evaluate('document.dispatchEvent(new Event("queue-tool-release"))');
      await wait(`${root}.textContent.includes('PROMOTED_REPLY')`);
      assert.ok(JSON.stringify(requests.at(-1).input.messages).includes('PROMOTED'));
      assert.ok(!JSON.stringify(requests.at(-1).input.messages).includes('CANCEL'));
      assert.ok(!JSON.stringify(requests.at(-1).input.messages).includes('DEMOTED'), 'demoted steer waits for followUp turn');
      finish(requests.at(-1).response);
      await wait(`${root}.textContent.includes('DEMOTED_REPLY')`);
      finish(requests.at(-1).response);
      await wait(`${root}.getElementById('abort').hidden`);
      console.log(`PASS ${mode}: cancel, promote, and demote queue actions`);

      // 3. Rapid double-send race: 2 immediate sends must never throw ConversationBusy or lose the 2nd message.
      const beforeRapid = requests.length;
      await send('RAPID_1');
      await wait(`${root}.textContent.includes('RAPID_1_REPLY')`);
      await send('RAPID_2', 'followUp');
      await wait(`${root}.querySelectorAll('[data-queue-id]').length===1`);
      assert.equal(await evaluate(`${root}.getElementById('composer-error').hidden`), true, 'no ConversationBusy error');
      finish(requests[beforeRapid].response);
      await wait(`${root}.textContent.includes('RAPID_2_REPLY')`);
      finish(requests.at(-1).response);
      await wait(`${root}.getElementById('abort').hidden`);
      console.log(`PASS ${mode}: rapid send queues cleanly without ConversationBusy`);

      // 4. Durable error card on HTTP 401 survives run_end AND full page reload!
      await send('FAIL_401');
      await wait(`${root}.querySelector('.error-card')!==null && ${root}.getElementById('abort').hidden`);
      const errText = await evaluate(`${root}.querySelector('.error-card').textContent`);
      assert.match(errText, /401|Invalid fixture API key/);
      assert.equal(await evaluate(`${root}.getElementById('shell').dataset.busy`), 'false');
      await browser('reload');
      if (mode === 'bookmarklet') {
        await browser('click', '#launch');
        await wait(`${root}?.getElementById('chat')?.hidden===false && ${root}.getElementById('settings').disabled===false`);
        await evaluate(`${root}.getElementById('chat-switch').click()`);
        await wait(`${root}.querySelectorAll('.chat-row').length>=1`);
        await evaluate(`${root}.querySelector('.chat-row .chat-select').click()`);
      } else {
        await browser('tab', controllerPage);
        await evaluate(`(async()=>{const [tab]=await chrome.tabs.query({url:${JSON.stringify(base + '/')}});const r=await chrome.tabs.sendMessage(tab.id,{type:'activate',openWindow:true});if(!r.ok)throw Error(r.error);})()`);
        await browser('tab', sourcePage);
      }
      await wait(`${root}.querySelector('.error-card')!==null`);
      assert.match(await evaluate(`${root}.querySelector('.error-card').textContent`), /401|Invalid fixture API key/);
      console.log(`PASS ${mode}: HTTP 401 renders durable error card surviving run_end and reload`);

      // 5. HTTP 429 retry recovers automatically and clears retry banner.
      await send('RATE_LIMIT_ONCE');
      await wait(`${root}.textContent.includes('RECOVERED_AFTER_429') && ${root}.getElementById('abort').hidden`);
      assert.equal(await evaluate(`${root}.getElementById('retry-banner').hidden`), true);
      console.log(`PASS ${mode}: HTTP 429 retry banner clears and recovers`);

      // 6. afterFailedRun='keep': run fails with queued item -> busy returns to false, kept-queue-bar appears, clicking resume sends it!
      const failIdx = requests.length;
      await send('FAIL_WITH_QUEUE');
      await wait(`!${root}.getElementById('abort').hidden`);
      await send('KEPT_NEXT', 'followUp');
      await wait(`${root}.querySelectorAll('[data-queue-id]').length===1`);
      const held = requests[failIdx];
      held.response.writeHead(500, { 'Content-Type': 'application/json' });
      held.response.end(JSON.stringify({ error: { message: 'Upstream 500 failure' } }));
      const failTimer = setInterval(() => {
        for (const r of requests.slice(failIdx + 1)) {
          if (r.failAfterHold && !r.response.writableEnded) {
            r.response.writeHead(500, { 'Content-Type': 'application/json' });
            r.response.end(JSON.stringify({ error: { message: 'Upstream 500 failure' } }));
          }
        }
      }, 100);
      try {
        await wait(`${root}.getElementById('abort').hidden && !${root}.getElementById('kept-queue-bar').hidden`);
      } finally {
        clearInterval(failTimer);
      }
      assert.equal(await evaluate(`${root}.getElementById('shell').dataset.busy`), 'false', 'must NOT stay stuck busy after failed run with kept queue');
      assert.match(await evaluate(`[...${root}.querySelectorAll('.error-card')].at(-1).textContent`), /500|Upstream 500 failure/);
      // Verify error card heading switches cleanly between Chinese & English (no double-t() freeze).
      await evaluate(`${root}.getElementById('settings').click()`);
      await wait(`${root}.getElementById('settings-panel').hidden===false`);
      await evaluate(`${root}.getElementById('settings-general-tab').click()`);
      await evaluate(`${root}.querySelector('[data-language="en"]').click()`);
      await evaluate(`${root}.getElementById('preferences-back').click()`);
      await wait(`${root}.getElementById('chat').hidden===false`);
      assert.equal(await evaluate(`[...${root}.querySelectorAll('.error-card .error-card-title')].at(-1).textContent`), 'Request failed');
      await evaluate(`${root}.getElementById('settings').click()`);
      await wait(`${root}.getElementById('settings-panel').hidden===false`);
      await evaluate(`${root}.getElementById('settings-general-tab').click()`);
      await evaluate(`${root}.querySelector('[data-language="zh-CN"]').click()`);
      await evaluate(`${root}.getElementById('preferences-back').click()`);
      await wait(`${root}.getElementById('chat').hidden===false`);
      assert.equal(await evaluate(`[...${root}.querySelectorAll('.error-card .error-card-title')].at(-1).textContent`), '请求失败');
      await trustedClick('kept-queue-resume');
      await wait(`${root}.textContent.includes('KEPT_RESUMED_REPLY') && ${root}.getElementById('abort').hidden`);
      assert.equal(await evaluate(`${root}.getElementById('kept-queue-bar').hidden`), true);
      console.log(`PASS ${mode}: afterFailedRun='keep' exits busy cleanly and resumes kept queue via button`);
    } finally {
      await browser('close').catch(() => {});
    }
  }
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
