// PiConsolePlugin and openChat are bundled before this file by build.mjs.
const extensionRequest = message => new Promise((resolve, reject) => {
  chrome.runtime.sendMessage(message, response => {
    if (chrome.runtime.lastError) reject(Object.assign(new Error(chrome.runtime.lastError.message),{code:'EXTENSION_TRANSPORT_ERROR'}));
    else if (!response?.ok) reject(Object.assign(new Error(response?.error || '扩展通信失败。'),{diagnostics:response?.diagnostics,code:response?.code,notSubmitted:response?.notSubmitted}));
    else resolve(response.value);
  });
});
const engineCall = (method, args, chatId, name) => pageRequest({type:'engine-call',method,args,chatId,name},{readOnly:['initialize','listChats','getSettings','listModels','listProviders','getPreferences','mcpConfig','getMcpServer','getMcpVariables'].includes(method)});
const {conversationRef,refKey,parseRef}=PiConsolePlugin;
const listeners = new Set();
const viewId=PiConsolePlugin.createId(),leases=new Map(),states=new Map(),pickers=new Map(),stateReads=new Map();
let targetNonce=PiConsolePlugin.createId(),routeEpoch=0,lastUrl=location.href;
let documentTarget,registration=Promise.resolve();
function hello(){
  const message={type:'document-hello',nonce:targetNonce,routeEpoch,url:location.href};
  registration=registration.catch(()=>{}).then(()=>extensionRequest(message)).then(target=>{if(target.routeEpoch===routeEpoch&&target.url===location.href)documentTarget=target;return target;});
  return registration;
}
let documentReady=hello();
let routeSynchronized=Promise.resolve();
let reconnecting;
const reconnectError=notSubmitted=>Object.assign(Error('连接已重建，请先查看历史和队列，再确认是否重新发送。'),{code:'RECONNECT_REVIEW_HISTORY',notSubmitted});
async function pageRequest(message,{readOnly=false}={}){
  let sent=false,ready,target;
  try{
    ready=documentReady;await ready;
    target=documentTarget;sent=true;
    const value=await extensionRequest({...message,workerEpoch:target?.workerEpoch});
    if(target!==documentTarget)throw reconnectError(false);
    return value;
  }catch(error){
    if(!['DOCUMENT_RECONNECT_REQUIRED','EXTENSION_TRANSPORT_ERROR'].includes(error.code))throw error;
    const notSubmitted=!sent||error.code==='DOCUMENT_RECONNECT_REQUIRED';
    if(ready!==documentReady||(target&&target!==documentTarget)){await documentReady;if(reconnecting)await reconnecting;}
    else await reconnectWorker();
    // Retry only pure reads. A missing response is never proof that a write
    // wasn't accepted, and a restarted connection never restores a lease.
    if(readOnly){const current=documentTarget,value=await extensionRequest({...message,workerEpoch:current?.workerEpoch});if(current!==documentTarget)throw reconnectError(false);return value;}
    throw reconnectError(notSubmitted);
  }
}
function checkTarget(target){syncRoute();if(!target||target.nonce!==targetNonce||target.routeEpoch!==routeEpoch||target.url!==location.href||target.origin!==location.origin)throw Error('TARGET_INVALIDATED');}
const continuationCall=async(ref,operation,args=[],name,extra={})=>{
  syncRoute();const epoch=routeEpoch;
  const value=await pageRequest({type:'continuation-call',ref,operation,args,name,viewId,leaseToken:leases.get(refKey(ref)),clientRequestId:PiConsolePlugin.createId(),...extra},{readOnly:operation==='view'||(operation==='agent'&&['view','loadEarlier','history','queuedMessages','discoverModels'].includes(name))});
  syncRoute();if(epoch!==routeEpoch)throw Object.assign(Error('页面已变化，请查看历史和队列后再发送。'),{code:'TARGET_INVALIDATED'});
  return value;
};
const emitState=(id,value)=>{const state={...states.get(id),...value};states.set(id,state);for(const listener of listeners)listener({type:'binding_state',conversationId:id,state});};
const beginStateRead=id=>{const generation=(stateReads.get(id)||0)+1;stateReads.set(id,generation);return generation;};
function applyState(ref,state,generation){
  const id=refKey(ref),previous=states.get(id);
  if(generation!==stateReads.get(id)||(previous?.version.epoch===state.version.epoch&&previous.version.seq>state.version.seq))return previous||state;
  if(!state.target||(previous&&(previous.version.epoch!==state.version.epoch||previous.version.seq!==state.version.seq)))leases.delete(id);
  busy.set(id,state.busy);configs.set(id,state.config);emitState(id,state);return state;
}
const refreshState=async ref=>{const generation=beginStateRead(refKey(ref));return applyState(ref,await continuationCall(ref,'view'),generation);};
function invalidateLocal(){
  leases.clear();
  for(const id of states.keys())beginStateRead(id);
  for(const controller of toolRuns.values())controller.abort();
  for(const [id,picker]of pickers){picker.iframe.remove();pickers.delete(id);picker.resolve(null);}
  for(const [id,state]of states)if(state.target?.tabId===documentTarget?.tabId)emitState(id,{target:null});
}
function reconnectWorker(){
  if(reconnecting)return reconnecting;
  invalidateLocal();eventSequences.clear();
  documentReady=hello();
  const epoch=routeEpoch;
  reconnecting=documentReady.then(async target=>{
    const ids=[...states.keys()];
    await Promise.allSettled(ids.map(async id=>{
      const ref=parseRef(id),generation=beginStateRead(id),state=await extensionRequest({type:'continuation-call',operation:'view',ref,viewId,workerEpoch:target.workerEpoch});
      if(epoch===routeEpoch&&documentTarget?.workerEpoch===target.workerEpoch)applyState(ref,state,generation);
    }));
    if(epoch===routeEpoch)for(const id of ids)for(const listener of listeners)listener({type:'history_resync',conversationId:id});
  }).finally(()=>{reconnecting=null;});
  routeSynchronized=reconnecting;
  return reconnecting;
}
function syncRoute(){
  if(location.href===lastUrl)return;
  lastUrl=location.href;routeEpoch++;invalidateLocal();
  documentReady=hello();
  const epoch=routeEpoch;
  routeSynchronized=documentReady.then(async()=>{
    if(epoch!==routeEpoch)return;
    const ids=[...states.keys()];await Promise.allSettled(ids.map(id=>refreshState(parseRef(id))));
    if(epoch===routeEpoch)for(const id of ids)for(const listener of listeners)listener({type:'history_resync',conversationId:id});
  });
  void routeSynchronized.catch(()=>{});
}
setInterval(syncRoute,250);
window.addEventListener('popstate',syncRoute);
window.addEventListener('hashchange',syncRoute);
const configs = new Map();
const eventSequences=new Map();
const busy = new Map();
const toolRuns = new Map();
const uiPrefListeners = new Set();
let extensionStarted = false;
let extensionStarting;
let pageTools;
let remotePi;
let site;
let activeId;

async function initializeExtension() {
  const identity = await pageRequest({type:'identity'},{readOnly:true});
  if (!identity.active) return;
  site = identity.site;
  const locale = PiConsolePlugin.getI18n();
  const languageKey = 'pi-tab-language';
  const themeKey = 'pi-tab-theme';
  const sizeKey = 'pi-tab-size';
  const storedUi = await chrome.storage.local.get([languageKey, themeKey, sizeKey]);
  let currentTheme = storedUi[themeKey] === 'light' || storedUi[themeKey] === 'dark' ? storedUi[themeKey] : 'auto';
  let currentSize = storedUi[sizeKey] && typeof storedUi[sizeKey] === 'object' ? storedUi[sizeKey] : null;
  locale.setMode(storedUi[languageKey] || 'auto', false);
  locale.onChange(() => {
    void chrome.storage.local.get(languageKey).then(saved => {
      if (saved[languageKey] !== locale.mode) return chrome.storage.local.set({[languageKey]:locale.mode});
    });
  });
  chrome.storage.onChanged.addListener((changes,area) => {
    if (area !== 'local') return;
    if (changes[languageKey] && changes[languageKey].newValue !== locale.mode) {
      locale.setMode(changes[languageKey].newValue || 'auto', false);
    }
    if (changes[themeKey]) {
      const next = changes[themeKey].newValue;
      currentTheme = next === 'light' || next === 'dark' ? next : 'auto';
      for (const listener of uiPrefListeners) listener('theme', currentTheme);
    }
    if (changes[sizeKey]) {
      currentSize = changes[sizeKey].newValue && typeof changes[sizeKey].newValue === 'object' ? changes[sizeKey].newValue : null;
    }
  });
  pageTools = PiConsolePlugin.install({globalName:'__piPageTools',toolOnly:true,log:false});
  const modelConfig = PiConsolePlugin.createModelConfig(await PiConsolePlugin.loadModelCatalog());
  const initial = await engineCall('initialize');
  activeId = refKey(conversationRef(site,initial.activeId));
  for (const chat of initial.chats) { configs.set(refKey(conversationRef(site,chat.id)),chat.config); busy.set(refKey(conversationRef(site,chat.id)),chat.busy); }
  remotePi = {
    __piConsolePlugin:true, extension:true,
    parseConversationRef:parseRef,
    uiPrefs: {
      getTheme: () => currentTheme,
      setTheme: value => {
        currentTheme = value === 'light' || value === 'dark' ? value : 'auto';
        void chrome.storage.local.set({ [themeKey]: currentTheme });
        for (const listener of uiPrefListeners) listener('theme', currentTheme);
      },
      getSize: () => currentSize,
      setSize: size => {
        currentSize = size;
        void chrome.storage.local.set({ [sizeKey]: size });
      },
      onChange: listener => { uiPrefListeners.add(listener); return () => uiPrefListeners.delete(listener); },
    },
    async chooseHistory(){
      syncRoute();
      if(pickers.has(viewId)){await pageRequest({type:'document-status'},{readOnly:true});if(pickers.has(viewId)){pickers.get(viewId).iframe.focus();return null;}}
      const grant=await pageRequest({type:'picker-open',viewId},{readOnly:true});
      const iframe=document.createElement('iframe');iframe.src=grant.url;iframe.title=locale.t('历史对话');
      iframe.style.cssText='position:fixed;inset:10vh auto auto 50%;transform:translateX(-50%);width:min(580px,90vw);height:75vh;border:1px solid #777;border-radius:12px;z-index:2147483647;background:#fff;color-scheme:light dark';
      document.documentElement.append(iframe);
      return new Promise((resolve,reject)=>pickers.set(viewId,{iframe,resolve,reject}));
    },
    i18n:locale,
    ready:Promise.resolve(),
    defaultPrompt:initial.defaultPrompt,
    oauthUI:async()=>PiTabOAuthUI.createOAuthUI,
    getSettings:()=>engineCall('getSettings'),
    listModels:()=>engineCall('listModels'),
    listProviders:()=>engineCall('listProviders'),
    saveProvider:input=>engineCall('saveProvider',[input]),
    deleteProvider:id=>engineCall('deleteProvider',[id]),
    saveModel:(input,opts)=>engineCall('saveModel',[input,opts]),
    deleteModel:id=>engineCall('deleteModel',[id]),
    auth:(action,input)=>engineCall('auth',[action,input]),
    get conversation(){return {id:activeId};},
    get config(){return configs.get(activeId);},
    get busy(){return busy.get(activeId)===true;},
    apis:()=>structuredClone(modelConfig.apis),
    describeModel:config=>modelConfig.describe(config),
    onEvent(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    async listChats(){
      const chats=await engineCall('listChats');
      return chats.map(chat=>{const id=refKey(conversationRef(site,chat.id));configs.set(id,chat.config);busy.set(id,chat.busy);return {...chat,id};});
    },
    deleteChat:async id=>{const value=await continuationCall(parseRef(id),'delete');return {replacementId:refKey(value.replacementRef)};},
    async createChat({inheritFrom=activeId}={}){
      const ref=await continuationCall(parseRef(inheritFrom),'create');
      activeId=refKey(ref);if(ref.directoryError)for(const listener of listeners)listener({type:'directory_error',conversationId:activeId});const state=await refreshState(ref);configs.set(activeId,state.config);busy.set(activeId,state.busy);return activeId;
    },
    agent(initialId){
      let chatId=initialId,selectionGeneration=0,preparing=false;
      const invoke=async(name,...args)=>{const id=chatId,lease=leases.get(id);try{return await continuationCall(parseRef(id),name==='abort'?'stop':'agent',args,name);}catch(error){if(['CONTINUE_HERE_REQUIRED','TARGET_INVALIDATED','RECONNECT_REVIEW_HISTORY'].includes(error.code)){if(leases.get(id)===lease)leases.delete(id);void refreshState(parseRef(id)).catch(()=>{});}throw error;}};
      const bound=refreshState(parseRef(chatId)).then(state=>{configs.set(chatId,state.config);busy.set(chatId,state.busy);});
      return {
        get id(){return chatId;},get config(){return configs.get(chatId);},get busy(){return busy.get(chatId)===true;},get ready(){return bound;},
        get bindingState(){return states.get(chatId);},get authorized(){return leases.has(chatId);},
        async refreshBinding(){return refreshState(parseRef(chatId));},
        async prepareSubmission(event){
          const rejected=()=>Object.assign(Error('页面状态已变化，本次未发送，请重试。'),{code:'SUBMISSION_INTENT_CHANGED',notSubmitted:true});
          if(!event?.isTrusted||!['click','keydown'].includes(event.type)||preparing)throw rejected();
          // Capture before any await. Read retries must never move this user's
          // intent to a new document, selection, route, or worker connection.
          syncRoute();
          const intent={id:chatId,generation:selectionGeneration,target:documentTarget,ready:documentReady,epoch:routeEpoch,url:location.href};
          const check=()=>{
            syncRoute();
            if(!intent.target||intent.id!==chatId||intent.generation!==selectionGeneration||intent.target!==documentTarget||intent.ready!==documentReady||intent.epoch!==routeEpoch||intent.url!==location.href)throw rejected();
          };
          preparing=true;
          try{
            check();await pageRequest({type:'document-status'},{readOnly:true});check();
            await routeSynchronized;check();
            const ref=parseRef(intent.id);
            if(!leases.has(intent.id)){
              const state=await continuationCall(ref,'view');check();
              const value=await continuationCall(ref,'continue',[],undefined,{expectedVersion:state.version});check();
              const current=states.get(intent.id)?.version;
              if(current&&(current.epoch!==value.version.epoch||current.seq>value.version.seq))throw rejected();
              beginStateRead(intent.id);
              leases.set(intent.id,value.leaseToken);emitState(intent.id,value);
            }
            const lease=leases.get(intent.id);
            let used=false;
            return (name,...args)=>{
              check();
              if(used||!['submit','flushQueue','clearQueue','prompt','followUp','steer'].includes(name)||leases.get(intent.id)!==lease)throw rejected();
              used=true;
              return invoke(name,...args);
            };
          }catch(error){error.notSubmitted=true;throw error;}
          finally{preparing=false;}
        },
        async recoverSource(version){return continuationCall(parseRef(chatId),'recover',[version]);},
        async returnToTarget(){syncRoute();return pageRequest({type:'focus-target',ref:parseRef(chatId),viewId});},
        apis:remotePi.apis,describeModel:remotePi.describeModel,
        onEvent(listener){return remotePi.onEvent(event=>{if(event.conversationId===chatId)listener(event);});},
        async configure(config){const result=await invoke('configure',config);configs.set(chatId,result);return result;},
        async selectModel(id){const result=await invoke('selectModel',id);configs.set(chatId,result);return result;},
        async saveModel(input,opts){const result=await invoke('saveModel',input,opts);if(opts?.useInChat)configs.set(chatId,result);return result;},
        submit:(content,opts)=>invoke('submit',content,opts),
        flushQueue:()=>invoke('flushQueue'),
        clearQueue:()=>invoke('clearQueue'),
        view:()=>invoke('view'),
        loadEarlier:()=>invoke('loadEarlier'),
        runTool:(...args)=>invoke('runTool',...args),reset:()=>invoke('reset'),prompt:text=>invoke('prompt',text),steer:text=>invoke('steer',text),followUp:text=>invoke('followUp',text),
        history:()=>invoke('history'),queuedMessages:()=>invoke('queuedMessages'),changeQueuedMessage:(...args)=>invoke('changeQueuedMessage',...args),abort:()=>invoke('abort'),
        getSettings:()=>remotePi.getSettings(),
        listModels:()=>remotePi.listModels(),listProviders:()=>remotePi.listProviders(),
        saveProvider:input=>remotePi.saveProvider(input),deleteProvider:id=>remotePi.deleteProvider(id),deleteModel:id=>remotePi.deleteModel(id),
        discoverModels:config=>invoke('discoverModels',config),sendToAgent:(...args)=>invoke('sendToAgent',...args),
        async listChats(){
          const ref=parseRef(chatId),chats=ref.ownerSite===site?await remotePi.listChats():[{id:chatId,title:ref.ownerSite,busy:busy.get(chatId)}];
          return chats.map(chat=>({...chat,active:chat.id===chatId}));
        },
        async selectChat(id){
          const generation=++selectionGeneration;
          const state=await refreshState(parseRef(id));if(generation!==selectionGeneration)return this.listChats();chatId=id;activeId=id;configs.set(id,state.config);busy.set(id,state.busy);return this.listChats();
        },
        async newChat(){const generation=++selectionGeneration,id=await remotePi.createChat({inheritFrom:chatId});if(generation===selectionGeneration)chatId=id;return this.listChats();},
      };
    },
    getPreferences:()=>engineCall('getPreferences'),
    setPreferences:settings=>engineCall('setPreferences',[settings]),
    mcpConfig:()=>engineCall('mcpConfig'),
    getMcpServer:name=>engineCall('getMcpServer',[name]),
    getMcpVariables:()=>engineCall('getMcpVariables'),
    previewMcpImport:(input,choices)=>engineCall('previewMcpImport',[input,choices]),
    changeMcpConfig:request=>engineCall('changeMcpConfig',[request]),
    setMcpConfig:input=>engineCall('setMcpConfig',[input]),
    refreshMcp:()=>engineCall('refreshMcp'),
  };
  window.pi=remotePi;
  window.__piTabAgent=remotePi;
  const savedOpenIds=sessionStorage.getItem('pi-tab-open-chats-v2');
  let openIds;
  try {openIds=savedOpenIds===null?JSON.parse(sessionStorage.getItem('pi-tab-open-chats')||'null')?.map(id=>conversationRef(site,id)):JSON.parse(savedOpenIds);}catch{openIds=null;}
  for(const ref of openIds||[parseRef(activeId)])try {await refreshState(ref);await openChat({forceNew:true,chatId:refKey(ref)});}catch(error){console.error('[Pi Tab]',error.message);}
  extensionStarted=true;
}

function startExtension(){
  if(extensionStarted)return;
  if(extensionStarting)return extensionStarting;
  extensionStarting=initializeExtension().finally(()=>{extensionStarting=null;});
  return extensionStarting;
}

chrome.runtime.onMessage.addListener((message,_sender,respond)=>{
  if(message.type==='worker-connected'){
    if(_sender.id!==chrome.runtime.id)return false;
    if(documentTarget?.workerEpoch===message.workerEpoch){respond({ok:true});return false;}
    reconnectWorker().then(()=>respond({ok:true}),error=>respond({ok:false,error:error.message}));return true;
  }
  if(message.type==='verify-target'){try{checkTarget(message.target);respond({ok:true});}catch(error){respond({ok:false,error:error.message});}return false;}
  if(message.type==='history-selected'||message.type==='history-picker-closed'){const picker=pickers.get(message.viewId);if(picker){picker.iframe.remove();pickers.delete(message.viewId);picker.resolve(message.ref?refKey(message.ref):null);}return false;}
  if(message.type==='cancel-tool'){
    toolRuns.get(message.requestId)?.abort();
    respond({ok:true});
    return false;
  }
  if(message.type==='engine-event'){
    if(message.workerEpoch!==documentTarget?.workerEpoch)return false;
    if(site) {
      if(message.ref){
        const key=refKey(message.ref),previous=eventSequences.get(key);
        if(message.sequence){
          if(previous?.epoch===message.epoch&&message.sequence<=previous.sequence)return false;
          if(previous&&(previous.epoch!==message.epoch||message.sequence!==previous.sequence+1)){for(const listener of listeners)listener({type:'history_resync',conversationId:key});void refreshState(message.ref).catch(()=>{});}
          eventSequences.set(key,{epoch:message.epoch,sequence:message.sequence});
        }
        message.event={...message.event,conversationId:key,...(message.event.replacementId?{replacementId:refKey(conversationRef(message.ref.ownerSite,message.event.replacementId))}:{}),...(message.event.agentId?{agentId:refKey(conversationRef(message.ref.ownerSite,message.event.agentId))}: {})};
        const prevBusy=busy.get(key)===true;
        if(message.event.type==='conversation_view')busy.set(key,message.event.view?.busy===true);
        if(message.event.type==='conversation_live'||message.event.type==='conversation_append')busy.set(key,message.event.busy===true);
        const nowBusy=busy.get(key)===true;
        if(['target_invalidated','binding_changed','binding_ready','recovery_complete'].includes(message.event.type)||(prevBusy&&!nowBusy)){
          if(message.event.type==='target_invalidated'||(message.event.type==='binding_changed'&&message.event.holderViewId!==viewId))leases.delete(key);
          void refreshState(message.ref).catch(()=>{});
        }
      }
      if(message.event.type==='settings_changed'&&message.event.chatConfigs){
        const eventSite=message.event.site||site;
        for(const [id,cfg] of Object.entries(message.event.chatConfigs))configs.set(refKey(conversationRef(eventSite,Number(id))),cfg);
      }
      if(message.event.type==='chat_deleted'){
        configs.delete(message.event.conversationId);busy.delete(message.event.conversationId);
        if(activeId===message.event.conversationId)activeId=message.event.replacementId;
      }
      for(const listener of listeners)listener(message.event);
    }
    return false;
  }
  if(message.type!=='activate'&&message.type!=='execute-tool')return false;
  (async()=>{
    if(message.type==='activate'){
      await startExtension();
      await pageRequest({type:'document-status'},{readOnly:true});
      // Activation may arrive while the initial inactive identity check finishes.
      if(!extensionStarted)await startExtension();
      if(message.openWindow){
        const windows=window.__piQuickChatOverlay?.instances;
        // Hidden windows retain their agents. Toolbar activation is a single
        // window entry point, not a request to restore every retained instance.
        const instances=[...(windows?.values()||[])];
        const instance=instances.find(instance=>instance.visible)||instances.find(instance=>instance.id===activeId)||instances[0];
        if(instance)instance.open();
        else await openChat({forceNew:true,chatId:activeId});
      }
      return {active:true};
    }
    checkTarget(message.target);
    if(!extensionStarted||!pageTools)throw new Error('Pi Tab 尚未在此网页启动。');
    const controller=new AbortController();
    toolRuns.set(message.requestId,controller);
    try { return await pageTools.runTool(message.name,message.args,{signal:controller.signal}); }
    finally { toolRuns.delete(message.requestId); }
  })().then(value=>respond({ok:true,value}),error=>respond({ok:false,error:error.message||String(error)}));
  return true;
});
void startExtension().catch(error=>console.error('[Pi Tab]',error));
