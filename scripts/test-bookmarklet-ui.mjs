// Exercise the actual javascript: bookmark in an isolated browser, without an extension.
import { agentBrowser } from './browser-cli.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const chrome = process.env.PI_TAB_TEST_CHROME;
if (!chrome) throw new Error('Set PI_TAB_TEST_CHROME to Chrome for Testing.');
const run = promisify(execFile);
const language = process.env.PI_TAB_TEST_LANGUAGE || 'zh-CN';
const session = `pi-tab-bookmark-${process.pid}`;
const directory = await mkdtemp(join(tmpdir(), 'pi-tab-bookmark-'));
const html = await readFile('pi-bookmarklet-chat-install.html', 'utf8');
let bookmark = '', hold = false, requests = 0;
const authorizations = [], modelInputs = [];
const handler = (request, response) => {
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Headers', request.headers['access-control-request-headers'] || 'Authorization, Content-Type');
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
  if (request.url === '/install') { response.setHeader('Content-Type', 'text/html;charset=utf-8'); response.end(html); return; }
  if (request.url.endsWith('/models')) { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ data: [{ id: 'test-model', reasoning: false }] })); return; }
  if (request.url.endsWith('/chat/completions')) {
    let body = '';
    request.on('data', chunk => body += chunk);
    request.on('end', () => {
      authorizations.push(request.headers.authorization);
      const input = JSON.parse(body); modelInputs.push(input);
      const title = input.messages.some(item => ['system', 'developer'].includes(item.role) && JSON.stringify(item.content).includes('你是会话标题生成器'));
      if (!title) { requests++; if (hold) return; }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const choice of [{ delta: { role: 'assistant', content: title ? '书签测试' : 'Bookmark test reply' }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]) {
        response.write('data: ' + JSON.stringify({ id: 'test', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, ...choice }] }) + '\n\n');
      }
      response.end('data: [DONE]\n\n');
    });
    return;
  }
  response.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' });
  response.end(`<title>Bookmark regression</title><a id="launch" href="${bookmark.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}">Pi Tab</a>`);
};
const server = createServer(handler), otherSite = createServer(handler);
await Promise.all([server, otherSite].map(s => new Promise(resolve => s.listen(0, '127.0.0.1', resolve))));
const url = `http://127.0.0.1:${server.address().port}/`;
const installer = url.replace('127.0.0.1', 'localhost') + 'install';
const otherUrl = `http://127.0.0.1:${otherSite.address().port}/`;

async function browser(...args) {
  const { stdout } = await run(agentBrowser, ['--headed', 'false', '--executable-path', chrome, '--args', '--headless=new,--no-sandbox,--no-proxy-server,--host-resolver-rules=MAP pi-tab-http.test 127.0.0.1', '--session', session, '--json', ...args], { maxBuffer: 4 * 1024 * 1024 });
  const reply = JSON.parse(stdout);
  if (!reply.success) throw new Error(JSON.stringify(reply.error));
  return reply.data;
}
const evaluate = async script => (await browser('eval', '-b', Buffer.from(script).toString('base64'))).result;
const root = "document.querySelector('[data-pi-overlay]')?.shadowRoot";
const selected = "[...window.__piQuickChatOverlay.instances.values()][0].id";

async function launch() {
  await browser('click', '#launch');
  if (await evaluate('!navigator.locks')) {
    await browser('wait', '[role=alert]');
    await evaluate(`[...document.querySelectorAll('[role=alert] button')].find(button=>/独立|independent/.test(button.textContent)).click()`);
  }
  await browser('wait', '--fn', `${root}?.getElementById('message-input')?.offsetHeight>0 && ${root}.getElementById('settings').disabled===false`);
}
async function click(selector) {
  const point = await evaluate(`(()=>{const element=${root}.querySelector(${JSON.stringify(selector)});element.scrollIntoView({block:'nearest',inline:'nearest'});const r=element.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
  await browser('mouse', 'move', String(Math.round(point.x)), String(Math.round(point.y)));
  await browser('mouse', 'down', 'left');
  await browser('mouse', 'up', 'left');
}
async function send(text) {
  const replies = await evaluate(`${root}.querySelectorAll('.message.ai:not(.streaming)').length`);
  await click('#message-input');
  await browser('keyboard', 'inserttext', text);
  await browser('press', 'Enter');
  if (!hold) await browser('wait', '--fn', `${root}.querySelectorAll('.message.ai:not(.streaming)').length>${replies} && ${root}.getElementById('shell').dataset.busy==='false'`);
}

try {
  const primaryPage = (await browser('open', installer)).targetId;
  await browser('set', 'viewport', '1440', '1000');
  await browser('wait', '--fn', `${root}?.getElementById('api')?.options.length>0 && ${root}.getElementById('settings').disabled===false && document.getElementById('pi-bookmarklet').hasAttribute('href')`);
  await evaluate(`(()=>{const r=${root};r.getElementById('base-url').value=${JSON.stringify(url + 'v1')};r.getElementById('api-key').value='test-only';r.getElementById('discover-models').click()})()`);
  await browser('wait', '--fn', `${root}.getElementById('setup-model-select').value==='test-model'`);
  await click('#start');
  await browser('wait', '--fn', `${root}.getElementById('chat').hidden===false`);
  await browser('wait', '--fn', "document.getElementById('pi-bookmarklet').hasAttribute('href')");
  const firstBookmark = await evaluate("document.getElementById('pi-bookmarklet').getAttribute('href')");
  await browser('reload');
  await browser('wait', '--fn', `${root}?.getElementById('chat')?.hidden===false && ${root}.getElementById('settings').disabled===false && document.getElementById('pi-bookmarklet').hasAttribute('href')`);
  bookmark = await evaluate("document.getElementById('pi-bookmarklet').getAttribute('href')");
  console.log('PASS installer restores configured chat and generates bookmark after reload');

  await browser('open', otherUrl);
  await launch();
  await send('Use restored installer credentials on another site');
  await browser('wait', '--fn', `${root}.getElementById('chat-messages').textContent.includes('Bookmark test reply') && !pi.busy`);
  assert.equal(await evaluate('pi.config.model'), 'test-model');
  assert.equal(authorizations.at(-1), 'Bearer test-only');
  console.log('PASS generated bookmark sends an authenticated request on a separate origin');

  await browser('open', installer);
  await browser('wait', '--fn', `${root}?.getElementById('chat')?.hidden===false && ${root}.getElementById('settings').disabled===false`);
  await click('#model-settings'); await click('#model-menu-add');
  await browser('wait', '--fn', `${root}.querySelectorAll('#manual-model-results button').length===1`);
  await evaluate(`(()=>{const input=${root}.getElementById('manual-model-id');input.value='other-model';input.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  await click('#manual-model-submit');
  await browser('wait', '--fn', `${root}.getElementById('chat-model').textContent==='other-model'`);
  await browser('wait', '--fn', "document.getElementById('pi-bookmarklet').hasAttribute('href')");
  const otherBookmark = await evaluate("document.getElementById('pi-bookmarklet').getAttribute('href')");
  assert.ok(firstBookmark !== otherBookmark, 'saving a different model updates the generated bookmark');
  await click('#model-settings');
  await browser('wait', '--fn', `${root}.querySelectorAll('#model-menu-list button[data-model-id]').length===2`);
  await click('#model-menu-list button:nth-child(2)');
  await browser('wait', '--fn', `${root}.getElementById('chat-model').textContent==='test-model'`);
  await browser('wait', '--fn', "document.getElementById('pi-bookmarklet').hasAttribute('href')");
  bookmark = await evaluate("document.getElementById('pi-bookmarklet').getAttribute('href')");
  assert.ok(bookmark !== otherBookmark, 'selecting a saved model updates the generated bookmark');
  console.log('PASS selecting a saved model updates the bookmark');

  await click('#model-settings'); await click('#model-menu-add');
  await click('#manual-add-provider');
  await evaluate(`(()=>{const r=${root};r.getElementById('provider-name').value='Second provider';r.getElementById('provider-url').value=${JSON.stringify(url + 'second-v1')};r.getElementById('provider-key').value='test-secondary'})()`);
  await click('#provider-submit');
  await browser('wait', '--fn', `${root}.getElementById('provider-form').hidden && ${root}.querySelectorAll('#manual-model-results button').length===1`);
  await evaluate(`(()=>{const input=${root}.getElementById('manual-model-id');input.value='provider-model';input.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  await click('#manual-model-submit');
  await browser('wait', '--fn', `${root}.getElementById('chat-model').textContent==='provider-model'`);
  await click('#model-settings');
  await browser('wait', '--fn', `${root}.querySelectorAll('#model-menu-list button[data-model-id]').length===3`);
  const defaultIndex = await evaluate(`[...${root}.querySelectorAll('#model-menu-list button')].findIndex(button=>button.querySelector('span').textContent==='test-model')+1`);
  await click(`#model-menu-list button:nth-child(${defaultIndex})`);
  await browser('wait', '--fn', `${root}.getElementById('chat-model').textContent==='test-model'`);
  await click('#model-settings'); await click('#model-menu-add'); await click('#manual-add-provider');
  await evaluate(`(()=>{const r=${root};r.getElementById('provider-name').value='Unused provider';r.getElementById('provider-url').value=${JSON.stringify(url + 'unused-v1')};r.getElementById('provider-key').value='test-unused'})()`);
  await click('#provider-submit');
  await browser('wait', '--fn', `${root}.getElementById('provider-form').hidden && document.getElementById('pi-bookmarklet').hasAttribute('href')`);
  bookmark = await evaluate("document.getElementById('pi-bookmarklet').getAttribute('href')");
  await browser('reload');
  await browser('wait', '--fn', `${root}?.getElementById('chat')?.hidden===false && ${root}.getElementById('settings').disabled===false && document.getElementById('pi-bookmarklet').hasAttribute('href')`);
  assert.equal(await evaluate(`pi.agent(${selected}).config.model`), 'test-model');
  bookmark = await evaluate("document.getElementById('pi-bookmarklet').getAttribute('href')");
  assert.deepEqual((await evaluate('pi.listModels()')).map(item => item.model).sort(), ['other-model', 'provider-model', 'test-model'], 'installer saved models');
  console.log('PASS installer exports three saved models and providers, including an unused provider');

  await browser('open', url);
  await evaluate(`localStorage.setItem('pi-tab-language',${JSON.stringify(language)})`);
  await launch();
  assert.equal(await evaluate(`${root}.getElementById('message-input').placeholder`), language === 'en' ? 'Message' : '输入消息');
  const first = await evaluate(selected);
  assert.equal((await evaluate('pi.listChats()')).length, 1);
  await send('Completed conversation');
  await browser('wait', '--fn', `${root}.getElementById('chat-messages').textContent.includes('Bookmark test reply') && !pi.busyFor(${first})`);
  assert.deepEqual((await evaluate('pi.listModels()')).map(item => item.model).sort(), ['other-model', 'provider-model', 'test-model'], 'models imported by the bookmark');
  assert.equal((await evaluate('pi.listProviders()')).length, 3);
  assert.ok(await evaluate("pi.exportSettings().then(s=>s.providers.some(item=>item.name==='Unused provider'&&item.apiKey==='test-unused'))"));
  console.log('PASS first launch includes all models and providers and sends with the selected default');
  await click('#settings');
  await click('#settings-general-tab');
  for (const locale of ['en', 'zh-CN', language]) {
    await click(`[data-language="${locale}"]`);
    assert.equal(await evaluate('pi.i18n.language'), locale);
    assert.equal(await evaluate(`${root}.getElementById('message-input').placeholder`), locale === 'en' ? 'Message' : '输入消息');
    assert.ok(await evaluate(`${root}.getElementById('chat-messages').textContent.includes('Completed conversation')`));
  }
  await click('#preferences-back');
  console.log('PASS bookmark switches both languages without changing messages');

  await browser('reload');
  await launch();
  assert.equal(await evaluate('pi.i18n.language'), language);
  const second = await evaluate(selected);
  assert.notEqual(second, first);
  assert.equal(await evaluate(`${root}.getElementById('chat-messages').textContent.includes('Completed conversation')`), false);
  assert.equal(await evaluate(`pi.agent(${second}).config.model`), 'test-model');
  assert.ok((await evaluate(`pi.agent(${first}).history()`)).entries.length > 0);
  assert.equal((await evaluate('pi.listChats()')).length, 2);
  await browser('screenshot', join(directory, 'fresh-after-reload.png'));
  console.log('PASS completed history stays saved; reload opens a blank conversation with inherited model');

  await click('#chat-switch');
  await click(`[data-chat-id="${first}"] .chat-select`);
  await browser('wait', '--fn', `${root}.getElementById('chat-messages').textContent.includes('Completed conversation')`);
  assert.equal(await evaluate(selected), first);
  console.log('PASS previous conversation is selectable');

  hold = true;
  await send('Continue after reload');
  await browser('wait', '--fn', `pi.busyFor(${first})`);
  const countBefore = await evaluate('pi.listChats().then(chats=>chats.length)');
  await browser('reload');
  await launch();
  assert.equal(await evaluate(selected), first);
  assert.equal(await evaluate('pi.listChats().then(chats=>chats.length)'), countBefore);
  await browser('wait', '--fn', `${root}.getElementById('shell').dataset.busy==='true'`);
  console.log('PASS unfinished task resumes in its original conversation');

  hold = false;
  await browser('reload');
  await launch();
  await browser('wait', '--fn', `!pi.busyFor(${first})`);
  assert.equal((await evaluate(`pi.agent(${first}).history()`)).entries.filter(entry => entry.kind === 'pi.assistant' && JSON.stringify(entry).includes('Bookmark test reply')).length, 2);
  assert.ok(requests >= 3, 'model request is retried after document reload');
  console.log('PASS recovered task completes');

  hold = true;
  await send('Stop before reload');
  await browser('wait', '--fn', `pi.busyFor(${first})`);
  await click('#abort');
  await browser('wait', '--fn', `!pi.busyFor(${first})`);
  const stoppedRequests = requests;
  await browser('reload'); await launch();
  assert.equal(await evaluate(`pi.busyFor(${first})`), false);
  assert.notEqual(await evaluate(selected), first);
  assert.equal(requests, stoppedRequests, 'cancelled task must not restart after reload');
  hold = false;
  console.log('PASS stopped bookmark task does not resume after reload');

  await browser('reload');
  await launch();
  const empty = await evaluate(selected);
  const count = await evaluate('pi.listChats().then(chats=>chats.length)');
  await browser('reload');
  await launch();
  assert.equal(await evaluate(selected), empty);
  assert.equal(await evaluate('pi.listChats().then(chats=>chats.length)'), count);
  console.log('PASS empty conversation reused without accumulating empty history');
  assert.ok(authorizations.length > 0 && authorizations.every(value => value === 'Bearer test-only'), 'all model requests use the saved credential');
  await click('#model-settings');
  await browser('wait', '--fn', `${root}.querySelectorAll('#model-menu-list button[data-model-id]').length===3`);
  const providerIndex = await evaluate(`[...${root}.querySelectorAll('#model-menu-list button')].findIndex(button=>button.querySelector('span').textContent==='provider-model')+1`);
  await click(`#model-menu-list button:nth-child(${providerIndex})`);
  await browser('wait', '--fn', `${root}.getElementById('chat-model').textContent==='provider-model'`);
  await send('Use the second provider without entering its key');
  await browser('wait', '--fn', `${root}.getElementById('chat-messages').textContent.includes('Bookmark test reply') && !pi.busyFor(${selected})`);
  assert.equal(authorizations.at(-1), 'Bearer test-secondary');
  await browser('reload'); await launch();
  assert.equal(await evaluate(`pi.agent(${selected}).config.model`), 'provider-model');
  assert.equal((await evaluate('pi.listModels()')).length, 3);
  console.log('PASS another provider works without reconfiguration and its selection survives reload');

  // A site's explicit settings take priority over the bookmark's default.
  await click('#model-settings'); await click('#model-menu-add');
  await browser('wait', '--fn', `${root}.querySelectorAll('#manual-model-results button').length===1`);
  await click('#manual-add-provider');
  await evaluate(`(()=>{const r=${root};r.getElementById('provider-name').value='Site override';r.getElementById('provider-url').value=${JSON.stringify(url + 'site-v1')};r.getElementById('provider-key').value='site-only'})()`);
  await click('#provider-submit');
  await browser('wait', '--fn', `${root}.getElementById('provider-form').hidden && ${root}.querySelectorAll('#manual-model-results button').length===1`);
  await evaluate(`(()=>{const input=${root}.getElementById('manual-model-id');input.value='site-model';input.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  await click('#manual-model-submit');
  await browser('wait', '--fn', `${root}.getElementById('chat-model').textContent==='site-model'`);
  await browser('reload'); await launch();
  assert.equal(await evaluate(`pi.agent(${selected}).config.model`), 'site-model');
  await send('Keep this site override');
  await browser('wait', '--fn', `${root}.getElementById('chat-messages').textContent.includes('Bookmark test reply') && !pi.busyFor(${selected})`);
  assert.equal(authorizations.at(-1), 'Bearer site-only');
  console.log('PASS site-specific model and key survive reopening the default bookmark');

  // Keep the original runtime open: the next tab must use a separate conversation
  // database while sharing the origin's model, provider and instruction settings.
  const originalStorage = await evaluate("sessionStorage.getItem('pi-tab-storage-name')");
  const peerPage = (await browser('tab', 'new', url + 'another-path?source=second-tab')).targetId; await launch();
  assert.notEqual(await evaluate("sessionStorage.getItem('pi-tab-storage-name')"), originalStorage);
  assert.equal(await evaluate(`pi.agent(${selected}).config.model`), 'site-model');
  assert.equal((await evaluate('pi.listModels()')).length, 4);
  assert.ok(await evaluate("pi.listProviders().then(items=>items.some(item=>item.name==='Unused provider'))"));
  const peerProfile = await evaluate(`pi.agent(${selected}).config.id`);
  for (const locale of ['zh-CN', 'en']) {
    await click('#settings');
    await click('#settings-general-tab');
    await click(`[data-language="${locale}"]`);
    await evaluate(`(()=>{const r=${root};r.getElementById('setting-retries').value='2';r.getElementById('setting-compact').checked=false;})()`);
    await click('#settings-instructions-tab');
    await evaluate(`(()=>{const r=${root};r.getElementById('setting-prompt').value='Site instructions ${locale}';r.getElementById('preferences').requestSubmit()})()`);
    await browser('wait', '--fn', `pi.getPreferences().then(p=>p.systemPrompt==='Site instructions ${locale}' && p.maxRetries===2 && p.autoCompact===false)`);
    await browser('tab', primaryPage);
    await browser('wait', '--fn', `pi.getPreferences().then(p=>p.systemPrompt==='Site instructions ${locale}')`);
    await send('Check shared instructions ' + locale);
    assert.ok(modelInputs.some(input => input.messages.some(message => JSON.stringify(message.content).includes('Site instructions ' + locale))));
    await browser('tab', peerPage);
  }
  await evaluate(`pi.agent(${selected}).configure({apiKey:'shared-site-key'})`);
  await browser('tab', primaryPage);
  await browser('wait', '--fn', `pi.exportSettings().then(s=>s.providers.some(p=>p.apiKey==='shared-site-key'))`);
  await send('Use updated site key');
  assert.equal(authorizations.at(-1), 'Bearer shared-site-key');
  assert.equal(await evaluate(`pi.agent(${selected}).config.id`), peerProfile);
  await browser('tab', peerPage); await browser('reload'); await launch();
  assert.equal((await evaluate('pi.getPreferences()')).systemPrompt, 'Site instructions en');
  assert.equal(await evaluate(`(async()=>{const s=await pi.exportSettings();const m=s.models.find(x=>x.id===pi.agent(${selected}).config.id);return s.providers.find(p=>p.id===m.providerId)?.apiKey;})()`), 'shared-site-key');
  await browser('tab', 'close'); await browser('tab', primaryPage);
  console.log('PASS independent same-origin tabs share settings, models, credentials and providers; live prompt updates and reload persist in both languages');

  await browser('open', otherUrl); await launch();
  assert.equal((await evaluate('pi.getPreferences()')).systemPrompt, undefined);
  assert.equal(await evaluate(`pi.agent(${selected}).config.model`), 'test-model');
  await send('Other site still uses the default');
  assert.equal(authorizations.at(-1), 'Bearer test-only');
  await browser('open', installer);
  await browser('wait', '--fn', `${root}?.getElementById('chat')?.hidden===false && ${root}.getElementById('settings').disabled===false`);
  assert.equal(await evaluate(`pi.agent(${selected}).config.model`), 'test-model');
  assert.equal(await evaluate(`(async()=>{const s=await pi.exportSettings();const m=s.models.find(x=>x.id===pi.agent(${selected}).config.id);return s.providers.find(p=>p.id===m.providerId)?.apiKey;})()`), 'test-only');
  assert.equal((await evaluate('pi.getPreferences()')).systemPrompt, undefined);
  console.log('PASS site override does not change another site or installer defaults');

  // Bidirectional LWW bookmark sync: updating settings in installer generates a newer bookmark
  // that hot-updates an already-visited site, while re-clicking an older bookmark never clobbers it.
  await click('#model-settings'); await click('#model-manage');
  await browser('wait', '--fn', `${root}.getElementById('models-list-view').hidden===false`);
  await click('.manager-head .manager-actions button:nth-child(2)');
  await evaluate(`(()=>{const r=${root};r.getElementById('provider-key').value='installer-newer-key';r.getElementById('provider-key').dispatchEvent(new Event('input',{bubbles:true}))})()`);
  await click('#provider-submit');
  await browser('wait', '--fn', `${root}.getElementById('models-list-view').hidden===false && document.getElementById('pi-bookmarklet').hasAttribute('href')`);
  const newerBookmark = await evaluate("document.getElementById('pi-bookmarklet').getAttribute('href')");
  bookmark = newerBookmark;
  await browser('open', otherUrl); await launch();
  await send('Check newer bookmark hot-updates visited site');
  assert.equal(authorizations.at(-1), 'Bearer installer-newer-key', 'newer bookmark updates existing site provider key via LWW');
  bookmark = firstBookmark;
  await browser('reload'); await launch();
  await send('Check older bookmark never reverts newer edits');
  assert.equal(authorizations.at(-1), 'Bearer installer-newer-key', 'older bookmark never clobbers newer local settings');
  bookmark = newerBookmark;
  console.log('PASS LWW bookmark sync updates visited sites forward without letting old bookmarks revert edits');

  await browser('open', url + 'reopened'); await launch();
  assert.equal((await evaluate('pi.getPreferences()')).systemPrompt, 'Site instructions en');
  assert.equal(await evaluate(`pi.agent(${selected}).config.model`), 'site-model');
  assert.equal(await evaluate(`(async()=>{const s=await pi.exportSettings();const m=s.models.find(x=>x.id===pi.agent(${selected}).config.id);return s.providers.find(p=>p.id===m.providerId)?.apiKey;})()`), 'shared-site-key');
  console.log('PASS settings survive closing all site tabs and reopening the bookmark');

  const insecureUrl = url.replace('127.0.0.1', 'pi-tab-http.test');
  await browser('open', insecureUrl);
  assert.equal(await evaluate('isSecureContext'), false);
  assert.equal(await evaluate('typeof crypto.randomUUID'), 'undefined');
  assert.equal(await evaluate('typeof navigator.locks'), 'undefined');
  await launch();
  const insecureId = await evaluate(selected);
  await evaluate(`pi.agent(${selected}).configure({api:'openai-completions',baseUrl:${JSON.stringify(insecureUrl + 'v1')},apiKey:'http-test-key',model:'http-model'})`);
  await send('Send from an insecure HTTP page');
  assert.equal(authorizations.at(-1), 'Bearer http-test-key');
  assert.deepEqual(await evaluate("pi.runTool('js_eval',{code:'return 1+1'})"), { output: [{ type: 'text', text: '2' }], diagnostics: [] });
  await browser('reload'); await launch();
  assert.equal(await evaluate(`(async()=>{const s=await pi.exportSettings();const m=s.models.find(x=>x.id===pi.agent(${selected}).config.id);return s.providers.find(p=>p.id===m.providerId)?.apiKey;})()`), 'http-test-key');
  assert.ok((await evaluate('pi.listChats()')).some(chat => chat.id === insecureId));
  console.log('PASS non-secure HTTP bookmark starts, configures, sends, executes tools and reloads');
  console.log(`Screenshots: ${directory}`);
} catch (error) {
  await browser('screenshot', join(directory, 'failure.png')).catch(() => {});
  console.log(await browser('errors'));
  console.log('Setup error:', await evaluate(`${root}?.getElementById('setup-error')?.textContent`));
  throw error;
} finally {
  await browser('close').catch(() => {});
  for (const site of [server, otherSite]) site.closeAllConnections();
  await Promise.all([server, otherSite].map(site => new Promise(resolve => site.close(resolve))));
  await rm(directory, { recursive: true, force: true });
}
