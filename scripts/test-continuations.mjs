import {extensionTestRpc} from './extension-test-rpc.mjs';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {createServer} from 'node:http';
import {mkdtemp,cp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createBookmarklet} from '../src/bookmarklet.js';
import {join,resolve} from 'node:path';
const output=process.env.PI_TAB_EVIDENCE?resolve(process.env.PI_TAB_EVIDENCE):await mkdtemp(join(tmpdir(),'pi-tab-continuations-evidence-'));console.log('Evidence:',output);
await (await import('node:fs/promises')).mkdir(output,{recursive:true});
const directory=await mkdtemp(join(tmpdir(),'pi-tab-continuations-')),requests=[];let heldRequests=0;const requestWaiters=new Set();
function observeRequest(predicate){const found=requests.find(predicate);if(found)return Promise.resolve(found);return new Promise((resolve,reject)=>{const timeout=setTimeout(()=>{requestWaiters.delete(listener);reject(Error('Expected model context was not observed'));},15000);const listener=input=>{if(predicate(input)){clearTimeout(timeout);requestWaiters.delete(listener);resolve(input);}};requestWaiters.add(listener);});}
let bookmark;
const server=createServer((request,response)=>{
  if(!request.url.endsWith('/chat/completions')){response.setHeader('Content-Type','text/html;charset=utf-8');response.end('<title>Continuation fixture</title><h1>'+request.url+'</h1><p id="target">untouched</p>'+`
    <button id="spa-push" onclick="history.pushState({},'', '/spa-push');showRoute()">Push route</button>
    <button id="spa-replace" onclick="history.replaceState({},'', '/spa-replace');showRoute()">Replace route</button>
    <button id="spa-hash" onclick="location.hash='details'">Hash route</button>
    <button id="spa-back" onclick="history.back()">Back route</button>
    <button id="spa-forward" onclick="history.forward()">Forward route</button>
    <script>function showRoute(){document.querySelector('h1').textContent=location.pathname+location.hash;document.querySelector('#target').textContent='untouched'}addEventListener('popstate',showRoute);addEventListener('hashchange',showRoute);</script>
  `+(bookmark?'<a id="bookmark" href="'+bookmark.replaceAll('&','&amp;').replaceAll('\"','&quot;')+'">Pi Tab</a>':''));return;}
  let body='';request.on('data',chunk=>body+=chunk);request.on('end',()=>{
    const input=JSON.parse(body),title=input.messages.some(m=>['system','developer'].includes(m.role)&&JSON.stringify(m.content).includes('你是会话标题生成器'));
    if(!title){requests.push(input);for(const listener of requestWaiters)listener(input);}
    const last=input.messages.at(-1),content=typeof last.content==='string'?last.content:JSON.stringify(last.content);
    if(!title&&last.role==='user'&&content.includes('HOLD_RECOVERY')){heldRequests++;return;}
    const command=content.includes('PI_TAB_TOOL ')?JSON.parse(content.slice(content.indexOf('PI_TAB_TOOL ')+12)):null;
    const delta=title?{role:'assistant',content:'Continuation fixture'}:last.role==='tool'?{role:'assistant',content}:command?{role:'assistant',tool_calls:[{index:0,id:'tab_'+requests.length,type:'function',function:{name:command.name,arguments:JSON.stringify(command.args)}}]}:content.includes('TOOL_PAGE')?{role:'assistant',tool_calls:[{index:0,id:'tool_'+requests.length,type:'function',function:{name:'js_eval',arguments:JSON.stringify({code:'return {url:location.href,h1:document.querySelector("h1").textContent}'})}}]}:{role:'assistant',content:'REMEMBERED_ORIGINAL_CONTEXT'};
    response.writeHead(200,{'Content-Type':'text/event-stream'});response.end('data: '+JSON.stringify({id:'test',object:'chat.completion.chunk',model:'fixture',choices:[{index:0,delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n');
  });
});
await new Promise(r=>server.listen(0,'0.0.0.0',r));const port=server.address().port,base=`http://127.0.0.1:${port}`;
const extension=join(directory,'extension');await cp(resolve('dist/extension'),extension,{recursive:true});
const browser=await chromium.launchPersistentContext(join(directory,'profile'),{headless:true,executablePath:process.env.PI_TAB_TEST_CHROME||chromium.executablePath(),viewport:{width:1280,height:1000},locale:'zh-CN',args:['--no-sandbox','--no-proxy-server',`--disable-extensions-except=${extension}`,`--load-extension=${extension}`]});
const worker=browser.serviceWorkers()[0]||await browser.waitForEvent('serviceworker');
const view=page=>page.locator('[data-pi-overlay]').last();
worker.on('console',message=>console.log('WORKER',message.text()));
const errors=[];
async function engineDiagnostics(page){
  const cdp=await browser.newCDPSession(page);
  try{
    const {targetInfos}=await cdp.send('Target.getTargets');
    const target=targetInfos.find(item=>item.url.endsWith('/engine.html'));
    if(!target)return {targets:targetInfos.map(item=>({type:item.type,url:item.url}))};
    const {sessionId}=await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:false});
    const response=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Engine diagnostics timed out')),5000);cdp.on('Target.receivedMessageFromTarget',event=>{if(event.sessionId!==sessionId)return;const message=JSON.parse(event.message);if(message.id===1){clearTimeout(timer);resolve(message);}});});
    await cdp.send('Target.sendMessageToTarget',{sessionId,message:JSON.stringify({id:1,method:'Runtime.evaluate',params:{awaitPromise:true,returnByValue:true,expression:`(async()=>({locks:await navigator.locks.query(),runtimes:await Promise.all(Object.keys(window).filter(key=>key.startsWith('__pi_site_')).map(async key=>{const pi=window[key];return {key,harness:Boolean(pi.harness),conversation:pi.conversation?.id,ready:await Promise.race([pi.ready.then(()=>true,error=>error.message),new Promise(resolve=>setTimeout(()=>resolve('pending'),1000))]),inspection:pi.harness?await Promise.race([PiConsolePlugin.inspectRuntime(pi),new Promise(resolve=>setTimeout(()=>resolve('pending'),1000))]):null};}))}))()`}})});
    return await response;
  }finally{await cdp.detach();}
}
browser.on('page',page=>{page.on('pageerror',e=>{errors.push(e.message);console.log('PAGEERROR',e.message);});page.on('console',message=>{if(message.type()==='error')console.log('CONSOLE',message.text());});});
async function activate(page,url){
  await page.goto(url);await page.waitForTimeout(300);
  const result=await worker.evaluate(async url=>{const [tab]=await chrome.tabs.query({url});await chrome.storage.session.set({['active:'+tab.id]:true});return chrome.tabs.sendMessage(tab.id,{type:'activate',openWindow:true});},url);
  assert.equal(result.ok,true,result.error);await view(page).locator('#settings:enabled').waitFor();
}
async function menu(page){await view(page).locator('#chat-switch').click();}
async function history(page){await menu(page);await view(page).locator('#choose-history').click();}
async function selected(page){await page.locator('iframe[title="历史对话"]').waitFor({state:'detached'});await view(page).locator('#chat-messages').filter({hasText:'ORIGINAL_TASK_CONTEXT'}).waitFor();}
async function send(page,text){await view(page).locator('#message-input').fill(text);await view(page).locator('#send').click();await view(page).locator('#abort').waitFor({state:'hidden'});}
try{
  await worker.evaluate(async base=>{const now=Date.now();await chrome.storage.local.set({'pi-tab-settings':{version:2,providers:[{id:'p1',name:'Fixture',api:'openai-completions',baseUrl:base+'/v1',authMode:'api_key',apiKey:'test-only',updatedAt:now}],models:[{id:'fixture',providerId:'p1',model:'fixture',thinking:'off',reasoning:false,input:['text'],updatedAt:now}],defaultModelId:'fixture',defaultModelUpdatedAt:now,preferences:{},removed:{providers:{},models:{}}}});},base);
  const a=await browser.newPage();await activate(a,base+'/source');await send(a,'ORIGINAL_TASK_CONTEXT');
  await a.waitForFunction(()=>document.querySelector('[data-pi-overlay]')?.shadowRoot?.getElementById('chat-messages').textContent.includes('REMEMBERED_ORIGINAL_CONTEXT'));
  await a.screenshot({path:join(output,'source.png')});
  const sourceTab=await worker.evaluate(async url=>(await chrome.tabs.query({url}))[0].id,base+'/source');
  const call=async(name,args={})=>{const response=await worker.evaluate(extensionTestRpc,{site:'127.0.0.1',tabId:sourceTab,method:'agent',chatId:1,name:'prompt',args:['PI_TAB_TOOL '+JSON.stringify({name,args})]});assert.ok(response.ok,response.error);try{return JSON.parse(response.value);}catch{throw Error(response.value);}};
  const independent=await call('tab_open',{url:`http://localhost:${port}/independent`});
  await call('tab_list');
  const sent=await call('tab_send',{tabId:independent.tabId,chatId:independent.chatId,message:'TOOL_PAGE'});assert.equal(sent.to,independent.chatId);
  await call('tab_read',{tabId:independent.tabId,chatId:independent.chatId});
  const sameSite=await call('tab_open',{url:base+'/independent-same'});
  const sameSent=await call('tab_send',{tabId:sameSite.tabId,chatId:sameSite.chatId,message:'TOOL_PAGE'});assert.equal(sameSent.to,sameSite.chatId);
  await call('tab_read',{tabId:sameSite.tabId,chatId:sameSite.chatId});
  console.log('PASS cross-site and same-site tab_open independent agents, legacy tab_send and tab_read');
  for(const host of ['127.0.0.1','sub.localhost','localhost']){
    const url=`http://${host}:${port}/target-${host}`,b=await browser.newPage();await activate(b,url);
    await history(b);const picker=b.frameLocator('iframe[title="历史对话"]');
    const choice=picker.locator('button[data-ref="'+encodeURIComponent(JSON.stringify(['127.0.0.1',1]))+'"]');
    // Wait for this row's OOPIF surface, rather than capturing the parent
    // before the asynchronous history list has rendered.
    await choice.focus();
    await choice.screenshot({path:join(output,`picker-${host}.png`)});
    await choice.click();
    await selected(b);
    const before=requests.length;assert.equal(await view(b).locator('#continuation-panel').count(),0);
    await view(b).locator('#message-input').fill('TOOL_PAGE');
    await view(b).locator('#send').evaluate(button=>button.click());assert.equal(requests.length,before,'synthetic send must not submit');
    await view(b).locator('#message-input').press('Enter');
    await b.waitForFunction(url=>document.querySelector('[data-pi-overlay]')?.shadowRoot?.getElementById('chat-messages').textContent.includes(url),url);
    const observed=await observeRequest(input=>JSON.stringify(input.messages).includes('ORIGINAL_TASK_CONTEXT')&&input.messages.some(message=>message.role==='tool'&&JSON.stringify(message.content).includes(url)));
    assert.ok(observed.messages.some(message=>message.role==='tool'&&JSON.stringify(message.content).includes(url)));
    await b.screenshot({path:join(output,`continue-${host}.png`)});
    if(host==='localhost'){
      const targetWindow=await worker.evaluate(async url=>{const tab=(await chrome.tabs.query({url}))[0];const moved=await chrome.windows.create({tabId:tab.id,focused:false});return {windowId:moved.id,tabId:tab.id};},url);
      const count=requests.length;await menu(a);await view(a).locator('#target-return').waitFor();await a.screenshot({path:join(output,'conversation-menu.png')});
      await view(a).locator('#target-return').click();await view(a).locator('#chat-list').waitFor({state:'hidden'});
      const focused=await worker.evaluate(async ({windowId,tabId})=>({window:(await chrome.windows.get(windowId)).focused,tab:(await chrome.tabs.get(tabId)).active}),targetWindow);
      assert.deepEqual(focused,{window:true,tab:true});assert.equal(requests.length,count,'return only focuses existing tab and window');
      console.log('PASS return to executor in a second real browser window without bind or send');
    }
    if(host==='localhost'){await worker.evaluate(()=>chrome.storage.local.set({'pi-tab-language':'en'}));await b.locator('[data-pi-overlay][lang="en"]').waitFor();await b.setViewportSize({width:600,height:900});await b.screenshot({path:join(output,'continuation-en-narrow.png')});await b.setViewportSize({width:1280,height:1000});await worker.evaluate(()=>chrome.storage.local.set({'pi-tab-language':'zh-CN'}));}
    // Same-URL reload must revoke the old authorization, while history remains readable.
    const count=requests.length;await b.reload();await view(b).locator('#settings:enabled').waitFor();assert.equal(requests.length,count,'reload must not replay');
    await send(b,'TOOL_PAGE');await observeRequest(input=>input.messages.some(m=>m.role==='tool'&&JSON.stringify(m.content).includes(url)));
    await b.screenshot({path:join(output,`reload-${host}.png`)});
    await b.close();console.log('PASS continuation',host);
  }
  // Same-document navigation must revoke locally and allow explicit recovery,
  // including Chrome's immutable MessageSender.url after pushState.
  const spa=await browser.newPage();await activate(spa,base+'/spa-fixture');
  await history(spa);
  const spaChoice=spa.frameLocator('iframe[title="历史对话"]').locator('button[data-ref="'+encodeURIComponent(JSON.stringify(['127.0.0.1',1]))+'"]');
  await spaChoice.focus();
  await spaChoice.screenshot({path:join(output,'spa-picker.png')});
  await spaChoice.click();
  await selected(spa);
  await send(spa,'ORIGINAL_SPA_CONTEXT');
  let routeCase=0;
  for(const [button,path]of [['push','/spa-push'],['replace','/spa-replace'],['hash','/spa-replace#details'],['back','/spa-replace'],['back','/spa-fixture'],['forward','/spa-replace'],['forward','/spa-replace#details']]){
    const url=base+path;await spa.locator('#spa-'+button).click();await spa.waitForURL(url);
    // No send/refresh action may be needed to reveal the invalidation.
    await menu(spa);await view(spa).locator('#target-return').waitFor({state:'hidden'});await view(spa).locator('#chat-switch').click();
    if(routeCase===0)await spa.screenshot({path:join(output,'spa-invalidated.png')});
    assert.equal(await spa.locator('#target').innerText(),'untouched','navigation alone cannot replay old work');
    await send(spa,'PI_TAB_TOOL '+JSON.stringify({name:'js_eval',args:{code:'document.querySelector("#target").textContent=location.href;return {url:location.href,h1:document.querySelector("h1").textContent}'}}));
    await spa.locator('#target').filter({hasText:url}).waitFor();
    await observeRequest(input=>JSON.stringify(input.messages).includes('ORIGINAL_SPA_CONTEXT')&&input.messages.some(message=>message.role==='tool'&&JSON.stringify(message.content).includes(url)));
    console.log('PASS SPA explicit recovery',button,path);routeCase++;
  }
  const spoof=await worker.evaluate(async url=>{
    const tab=(await chrome.tabs.query({})).find(tab=>tab.url===url);
    const [response]=await chrome.scripting.executeScript({target:{tabId:tab.id},world:'ISOLATED',func:()=>chrome.runtime.sendMessage({type:'document-hello',url:location.href,nonce:'wrong-document-nonce',routeEpoch:999})});
    return response.result;
  },spa.url());
  assert.equal(spoof.ok,false,'a live URL alone must not register an unverified document');
  const pendingCode='document.documentElement.dataset.waitingTool="INFLIGHT_SPA";await new Promise(()=>{});';
  await view(spa).locator('#message-input').fill('PI_TAB_TOOL '+JSON.stringify({name:'js_eval',args:{code:pendingCode,timeoutMs:60000}}));await view(spa).locator('#send').click();
  await spa.waitForFunction(()=>document.documentElement.dataset.waitingTool==='INFLIGHT_SPA');
  await spa.locator('#spa-push').click();
  await menu(spa);await view(spa).locator('#target-return').waitFor({state:'hidden'});await view(spa).locator('#chat-switch').click();
  await view(spa).locator('#abort').waitFor({state:'hidden'});
  await observeRequest(input=>JSON.stringify(input.messages).includes('INFLIGHT_SPA')&&input.messages.some(message=>message.role==='tool'&&/取消|abort|TARGET_INVALIDATED/i.test(JSON.stringify(message.content))));
  assert.equal(await spa.locator('#target').innerText(),'untouched');
  await send(spa,'TOOL_PAGE');
  await view(spa).locator('#chat-messages').filter({hasText:base+'/spa-push'}).waitFor();
  console.log('PASS SPA cancels an in-flight tool and rejects an unverified document nonce');
  await spa.screenshot({path:join(output,'spa-rebound.png')});await spa.close();
  // Rebuild history without a source tab or a live Harness.
  await a.close();
  for(let round=0;round<3;round++){
  await worker.evaluate(()=>chrome.offscreen.closeDocument());
  const cold=await browser.newPage();await activate(cold,`http://localhost:${port}/cold`);
  const coldTab=await worker.evaluate(async url=>(await chrome.tabs.query({url}))[0].id,cold.url());
  await worker.evaluate(async tabId=>{await chrome.scripting.executeScript({target:{tabId},world:'ISOLATED',func:()=>{
    const send=chrome.runtime.sendMessage.bind(chrome.runtime);let delayed=false;
    chrome.runtime.sendMessage=(message,callback)=>{
      if(!delayed&&message.type==='continuation-call'&&message.operation==='view'&&message.ref.ownerSite==='localhost'){
        delayed=true;return send(message,response=>{window.__releaseNativeView=()=>{chrome.runtime.sendMessage=send;callback({...response,value:{...response.value,title:'STALE_NATIVE_TITLE'}});};});
      }
      return send(message,callback);
    };
    const locale=window.__piTabAgent.i18n;locale.setMode(locale.mode,false);
  }});},coldTab);
  await worker.evaluate(async tabId=>{for(let i=0;i<100;i++){const [result]=await chrome.scripting.executeScript({target:{tabId},world:'ISOLATED',func:()=>Boolean(window.__releaseNativeView)});if(result.result)return;await new Promise(resolve=>setTimeout(resolve,20));}throw Error('Delayed view fixture did not start');},coldTab);
  const beforeCold=requests.length;await history(cold);
  await cold.evaluate(()=>{window.__pickerTrace=[];for(const type of ['pointerdown','pointerup','click'])document.addEventListener(type,event=>window.__pickerTrace.push({type,x:event.clientX,y:event.clientY,target:event.target.tagName}),true);});
  const picker=cold.frameLocator('iframe[title="历史对话"]');
  await picker.locator('button[data-ref="'+encodeURIComponent(JSON.stringify(['127.0.0.1',1]))+'"]').evaluate(()=>{
    const send=chrome.runtime.sendMessage.bind(chrome.runtime);window.__pickerTrace=[];
    for(const type of ['pointerdown','pointerup','click'])document.addEventListener(type,event=>window.__pickerTrace.push({type,x:event.clientX,y:event.clientY,target:event.target.tagName,click:event.target.closest('button')?.dataset.ref,trusted:event.isTrusted}),true);
    chrome.runtime.sendMessage=(...args)=>{if(args[0].type!=='picker-select')return send(...args);window.__pickerTrace.push({sent:args[0].type});return send(...args).then(response=>{window.__pickerTrace.push({response});return response;});};
  });
  // Present the OOPIF surface before input. On Linux a DOM-ready frame can
  // still route the first pointer event to the parent iframe element.
  await picker.locator('button[data-ref="'+encodeURIComponent(JSON.stringify(['127.0.0.1',1]))+'"]').focus();
  await picker.locator('button[data-ref="'+encodeURIComponent(JSON.stringify(['127.0.0.1',1]))+'"]').screenshot({path:join(output,`cold-picker-${round}.png`)});
  await picker.locator('button[data-ref="'+encodeURIComponent(JSON.stringify(['127.0.0.1',1]))+'"]').click();
  await Promise.race([selected(cold),picker.locator('#error').filter({hasText:/\S/}).waitFor().then(async()=>{throw Error('Cold picker: '+await picker.locator('#error').innerText());}),view(cold).locator('#chat-menu-error').filter({hasText:/\S/}).waitFor().then(async()=>{throw Error('Cold view: '+await view(cold).locator('#chat-menu-error').innerText());})]);
  await worker.evaluate(async tabId=>chrome.scripting.executeScript({target:{tabId},world:'ISOLATED',func:async()=>{window.__releaseNativeView();delete window.__releaseNativeView;await new Promise(requestAnimationFrame);}}),coldTab);
  assert.ok((await view(cold).locator('#chat-messages').innerText()).includes('ORIGINAL_TASK_CONTEXT'),'late native view must not replace the selected conversation');
  assert.equal(requests.length,beforeCold);await send(cold,'TOOL_PAGE');
  await cold.waitForFunction(()=>document.querySelector('[data-pi-overlay]')?.shadowRoot?.getElementById('chat-messages').textContent.includes('/cold'));
  await cold.screenshot({path:join(output,'cold-history.png')});console.log('PASS cold history with source tab closed');
  await cold.close();
  }
  // Persist two real running conversations, recreate the background, and prove
  // reading/clearing cannot replay either interrupted model request.
  const interrupted=await browser.newPage();await activate(interrupted,base+'/recovery');
  let recoveryView=view(interrupted);
  await recoveryView.locator('#message-input').fill('HOLD_RECOVERY_1');await recoveryView.locator('#send').click();
  while(heldRequests<1)await interrupted.waitForTimeout(25);
  await recoveryView.locator('#new-agent').click();await interrupted.locator('[data-pi-overlay]').nth(1).waitFor();
  recoveryView=interrupted.locator('[data-pi-overlay]').nth(1);await recoveryView.locator('#message-input').fill('HOLD_RECOVERY_2');await recoveryView.locator('#send').click();
  while(heldRequests<2)await interrupted.waitForTimeout(25);
  await worker.evaluate(()=>chrome.offscreen.closeDocument());const recoveryCount=requests.length;
  await interrupted.reload();await view(interrupted).locator('#settings:enabled').waitFor();await menu(interrupted);await view(interrupted).locator('#recover-source').waitFor();
  assert.equal(requests.length,recoveryCount,'cold reading resumed a model');
  await interrupted.screenshot({path:join(output,'recovery-required.png')});
  interrupted.once('dialog',dialog=>dialog.dismiss());await view(interrupted).locator('#recover-source').click();assert.equal(requests.length,recoveryCount);await menu(interrupted);await view(interrupted).locator('#recover-source').waitFor();
  await worker.evaluate(async url=>{const tab=(await chrome.tabs.query({url}))[0];await chrome.scripting.executeScript({target:{tabId:tab.id},world:'ISOLATED',func:()=>{
    const send=chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage=(message,callback)=>{if(message.operation==='recover'){chrome.runtime.sendMessage=send;callback({ok:false,code:'RECOVERY_NOT_DRAINED',error:'来源任务尚未清理完成，请重试恢复操作。'});return;}return send(message,callback);};
  }});},interrupted.url());
  interrupted.once('dialog',dialog=>dialog.accept());await view(interrupted).locator('#recover-source').click();
  await view(interrupted).locator('#chat-menu-error').filter({hasText:'尚未清理'}).waitFor();assert.equal(requests.length,recoveryCount);await interrupted.screenshot({path:join(output,'recovery-failure.png')});
  interrupted.once('dialog',dialog=>dialog.accept());await view(interrupted).locator('#recover-source').click();
  await view(interrupted).locator('#recover-source').waitFor({state:'hidden'});assert.equal(requests.length,recoveryCount,'recovery replayed a model');
  await send(interrupted,'TOOL_PAGE');
  await view(interrupted).locator('#chat-messages').filter({hasText:'/recovery'}).waitFor();
  await interrupted.screenshot({path:join(output,'recovery-cleared.png')});await interrupted.close();console.log('PASS two interrupted conversations remain paused and clear without model replay');

  const installer=await readFile('pi-bookmarklet-chat-install.html','utf8');
  const runtime=JSON.parse(installer.match(/<script id="pi-runtime"[^>]*>(.*?)<\/script>/s)[1]);
  const profile={id:'bookmark',api:'openai-completions',baseUrl:base+'/v1',apiKey:'test-only',model:'fixture',thinking:'off',reasoning:false};
  bookmark=createBookmarklet(runtime);
  const parent=await browser.newPage();await parent.goto(base+'/bookmark-parent');await parent.locator('#bookmark').click();
  await parent.waitForFunction(()=>window.pi?.__piConsolePlugin);await parent.evaluate(async profile=>{await pi.ready;await pi.configure(profile);await pi.prompt('BOOKMARK_ORIGINAL_CONTEXT');},profile);
  const storageName=await parent.evaluate(()=>sessionStorage.getItem('pi-tab-storage-name'));
  const childPromise=browser.waitForEvent('page');await parent.evaluate(url=>window.open(url),base+'/bookmark-child');const child=await childPromise;await child.waitForLoadState();
  const started=Date.now();await child.locator('#bookmark').click();await child.getByRole('alert').waitFor();assert.ok(Date.now()-started<5000);
  assert.ok((await child.getByRole('alert').innerText()).includes('另一标签页'));assert.equal(await child.evaluate(()=>sessionStorage.getItem('pi-tab-storage-name')),storageName);
  assert.deepEqual(await child.evaluate(async()=> (await navigator.locks.query()).pending),[]);
  await child.screenshot({path:join(output,'bookmark-occupied.png')});
  await parent.evaluate(()=>pi.dispose());await child.getByRole('button',{name:'重试',exact:true}).click();
  await child.waitForFunction(()=>window.pi?.__piConsolePlugin);assert.ok(JSON.stringify(await child.evaluate(async()=>{await pi.ready;return pi.history();})).includes('BOOKMARK_ORIGINAL_CONTEXT'));
  await child.reload();await child.locator('#bookmark').click();await child.waitForFunction(()=>window.pi?.__piConsolePlugin);assert.ok(JSON.stringify(await child.evaluate(async()=>{await pi.ready;return pi.history();})).includes('BOOKMARK_ORIGINAL_CONTEXT'));
  await child.screenshot({path:join(output,'bookmark-reloaded.png')});console.log('PASS bookmark opener bounded lock, release retry and actual reload history');
  await child.close();await parent.close();
  const unsupported=await browser.newPage();await unsupported.goto(base+'/no-locks');await unsupported.evaluate(()=>Object.defineProperty(navigator,'locks',{value:undefined}));await unsupported.locator('#bookmark').click();
  await unsupported.getByRole('alert').waitFor();assert.ok((await unsupported.getByRole('alert').innerText()).includes('独占锁'));
  await unsupported.getByRole('button',{name:'新建独立对话'}).click();await unsupported.waitForFunction(()=>window.pi?.__piConsolePlugin);await unsupported.evaluate(()=>pi.ready);await unsupported.close();console.log('PASS no-Web-Locks explicit independent storage');
  assert.deepEqual(errors,[]);await writeFile(join(output,'continuations.json'),JSON.stringify({browser:browser.browser()?.version(),requests,errors},null,2));
}catch(error){console.log('ENGINE',JSON.stringify(await engineDiagnostics(browser.pages().at(-1)).catch(error=>({error:error.message}))));for(const [i,page]of browser.pages().entries()){await page.screenshot({path:join(output,'failure-'+i+'.png')}).catch(()=>{});console.log(JSON.stringify({url:page.url(),views:await page.locator('[data-pi-overlay]').evaluateAll(hosts=>hosts.map(host=>Object.fromEntries(['chat-messages','chat-menu-error','status','setup-error'].map(id=>[id,host.shadowRoot?.getElementById(id)?.textContent])))).catch(()=>[]),frames:await Promise.all(page.frames().map(async frame=>({url:frame.url(),trace:await frame.evaluate(()=>window.__pickerTrace||null).catch(()=>null),error:await frame.locator('#error').innerText({timeout:250}).catch(()=>null)})))}));}throw error;}finally{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(directory,{recursive:true,force:true});}
