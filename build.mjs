import {createHash} from 'node:crypto';
import { build, transform } from 'esbuild';
import { minify } from 'terser';
import { mkdir, readFile, rm, writeFile, cp, readdir } from 'node:fs/promises';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { makeBookmarklet } from './make-bookmarklet.mjs';
import { deflateSync, gzipSync } from 'node:zlib';
import { createBookmarklet } from './src/bookmarklet.js';
import {authenticationForApi,browserOAuthProviders} from './src/browser-auth.js';
import * as radixColors from '@radix-ui/colors';

const providers = builtinProviders();
const catalog = providers.flatMap(provider => provider.getModels());
const apis = [...new Set(catalog.map(model => model.api))].map(id => ({
  id,
  name: id,
  authMethods: authenticationForApi(providers,id),
  endpoints: [...new Map(catalog.filter(model => model.api === id).map(model => [model.baseUrl, {
    name: providers.find(provider => provider.id === model.provider)?.name || model.provider,
    url: model.baseUrl,
  }])).values()],
}));

await mkdir('dist', { recursive: true });
const browserTransports={
      // Bedrock's browser path uses the AWS SDK's fetch transport. Its static
      // Node-only proxy and credential imports must not pull net/tls/fs into the standalone bundle.
      name: 'browser-only-transports',
      setup(builder) {
        builder.onResolve({ filter: /^(@smithy\/node-http-handler|http-proxy-agent|https-proxy-agent)$/ }, args => ({ path: args.path, namespace: 'node-transport' }));
        builder.onLoad({ filter: /.*/, namespace: 'node-transport' }, () => ({
          contents: `class NodeTransport { constructor() { throw new Error('Node.js proxy transports are not available in this browser.'); } }
            export { NodeTransport as NodeHttpHandler, NodeTransport as HttpProxyAgent, NodeTransport as HttpsProxyAgent };`,
          loader: 'js',
        }));
        builder.onResolve({ filter: /^@aws-sdk\/credential-provider-node$/ }, args => ({ path: args.path, namespace: 'node-aws-cred' }));
        builder.onLoad({ filter: /.*/, namespace: 'node-aws-cred' }, () => ({
          contents: `export function defaultProvider() { return async () => { throw new Error('AWS ambient Node credentials are not available in this browser.'); }; }`,
          loader: 'js',
        }));
      },
    };
// pi-ai 1.11 pulls newer openai/anthropic SDKs whose top-level client classes instantiate
// dozens of unrelated endpoints (audio, realtime, batches, containers, skills, etc.).
// Stub unused SDK resource modules so the standalone bookmarklet stays well below Chrome's 2 MB URL cap.
const pruneUnusedSdkResources = {
      name: 'prune-unused-sdk-resources',
      setup(builder) {
        builder.onLoad({ filter: /node_modules\/openai\/resources\/.+\.mjs$/ }, async args => {
          const rel = args.path.split('node_modules/openai/resources/')[1];
          if (rel === 'index.mjs' || rel === 'shared.mjs' || rel.startsWith('chat/') || rel.startsWith('responses/')) return;
          const src = await readFile(args.path, 'utf8');
          const exports = [...src.matchAll(/export (?:class|function|const) (\w+)/g)].map(m => m[1]);
          if (!exports.length) return;
          return { contents: exports.map(name => `export class ${name} {}`).join('\n'), loader: 'js' };
        });
        builder.onLoad({ filter: /node_modules\/@anthropic-ai\/sdk\/resources\/.+\.mjs$/ }, async args => {
          const rel = args.path.split('node_modules/@anthropic-ai/sdk/resources/')[1];
          if (rel === 'index.mjs' || rel === 'shared.mjs' || rel === 'messages.mjs' || rel.startsWith('messages/') || rel === 'beta/beta.mjs' || rel === 'beta/index.mjs' || rel.startsWith('beta/messages')) return;
          const src = await readFile(args.path, 'utf8');
          const exports = [...src.matchAll(/export (?:class|function|const) (\w+)/g)].map(m => m[1]);
          if (!exports.length) return;
          return { contents: exports.map(name => `export class ${name} {}`).join('\n'), loader: 'js' };
        });
      },
    };
const oauthPlugin={
      name:'browser-oauth',
      setup(builder) {
        const root=new URL('./node_modules/@earendil-works/pi-ai/dist/',import.meta.url).pathname;
        const names=browserOAuthProviders;
        builder.onResolve({filter:/^#native-catalog$/},()=>({path:'catalog',namespace:'native-models'}));
        builder.onLoad({filter:/^catalog$/,namespace:'native-models'},()=>({contents:`export const nativeCatalog=Object.fromEntries(${JSON.stringify(names)}.map(id=>[id,{}]));`}));
        builder.onLoad({filter:/\.models\.js$/},async args=>{
          const name=args.path.split('/').at(-1).replace('.models.js','');
          if(!names.includes(name))return;
          const source=await readFile(args.path,'utf8');
          const exported=[...source.matchAll(/export const (\w+)/g)].map(m=>m[1]);
          if(!exported.length)return;
          const primary=exported[0];
          const extras=exported.slice(1).map(sym=>`export const ${sym}={};`).join('');
          return {contents:`import {nativeCatalog} from '#native-catalog';export const ${primary}=nativeCatalog[${JSON.stringify(name)}];${extras}`,resolveDir:root};
        });
        builder.onLoad({filter:/auth\/oauth\/load\.js$/},()=>({contents:names.map(name=>`export const load${{'anthropic':'Anthropic','openai-codex':'OpenAICodex','github-copilot':'GitHubCopilot','kimi-coding':'KimiCoding','meta':'Meta','xai':'Xai'}[name]}OAuth=async()=> (await import('./${name}.js')).${{'anthropic':'anthropic','openai-codex':'openaiCodex','github-copilot':'githubCopilot','kimi-coding':'kimiCoding','meta':'meta','xai':'xai'}[name]}OAuth;`).join('\n'),resolveDir:root+'auth/oauth'}));
        // Pi's Codex browser login uses Node only to generate the OAuth state.
        // Adapt that primitive; keep its PKCE, parsing, exchange and refresh code.
        builder.onLoad({filter:/auth\/oauth\/openai-codex\.js$/},async args=>{
          const source=await readFile(args.path,'utf8');
          const start=source.indexOf('let _randomBytes = null;'),end=source.indexOf('import { getProviderEnvValue }');
          const stateStart=source.indexOf('function createState() {'),stateEnd=source.indexOf('function parseAuthorizationInput');
          if(start<0||end<start||stateStart<end||stateEnd<stateStart)throw Error('Pi Codex browser adapter needs review');
          return {contents:source.slice(0,start)+source.slice(end,stateStart)+`function createState(){return Array.from(crypto.getRandomValues(new Uint8Array(16)),byte=>byte.toString(16).padStart(2,'0')).join('');}\n`+source.slice(stateEnd),resolveDir:root+'auth/oauth'};
        });
        // No local callback server: Pi falls back to its manual URL prompt.
        builder.onResolve({filter:/^node:http$/},args=>({path:args.path,namespace:'browser-node'}));
        builder.onLoad({filter:/.*/,namespace:'browser-node'},()=>({contents:`export function createServer(){throw new Error('This login method requires a loopback server');}`}));
      },
    };
await build({entryPoints:['src/oauth.js'],bundle:true,platform:'browser',format:'iife',globalName:'PiTabOAuth',target:'chrome110',minify:true,outfile:'dist/oauth.js',plugins:[oauthPlugin,browserTransports]});
const oauthSource=await readFile('dist/oauth.js','utf8');
const oauthHash=createHash('sha256').update(oauthSource).digest('hex').slice(0,16);
await mkdir('oauth',{recursive:true});
await writeFile(`oauth/${oauthHash}.js`,oauthSource);
await build({
  entryPoints: ['src/plugin.js'],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  globalName: 'PiConsolePlugin',
  target: ['chrome110', 'firefox115', 'safari17'],
  minify: true,
  legalComments: 'eof',
  outfile: 'dist/pi-console.js',
  logLevel: 'info',
  plugins: [
    browserTransports,
    pruneUnusedSdkResources,
    {name:'oauth-url',setup(builder){builder.onResolve({filter:/^#oauth-url$/},()=>({path:'url',namespace:'oauth-url'}));builder.onLoad({filter:/.*/,namespace:'oauth-url'},()=>({contents:`export default 'https://aitimos.github.io/pi-tab/oauth/${oauthHash}.js';`}));}},
    {
      name: 'pi-catalog',
      setup(builder) {
        builder.onResolve({ filter: /^#model-catalog$/ }, () => ({ path: 'catalog', namespace: 'pi-catalog' }));
        builder.onLoad({ filter: /.*/, namespace: 'pi-catalog' }, () => ({
          contents: `export default async function loadCatalog() {
            const bytes = Uint8Array.from(atob(${JSON.stringify(gzipSync(JSON.stringify({models:catalog,apis}), {level:9}).toString('base64'))}), char => char.charCodeAt(0));
            return JSON.parse(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text());
          }`,
          loader:'js',
        }));
      },
    },
  ],
});
// Keep the complete runtime below Chromium's bookmark URL limit.
const optimized = await minify(await readFile('dist/pi-console.js','utf8'), {compress:{passes:3,pure_getters:true},mangle:true,format:{comments:'some',ascii_only:true}});
const markdownLicense = await readFile('node_modules/marked/LICENSE','utf8');
await writeFile('dist/pi-console.js',optimized.code + '\n/*! Marked license\n' + markdownLicense.replace(/\*\//g,'* /') + '\n*/');
await makeBookmarklet();

const installer = 'pi-bookmarklet-chat-install.html';
const mcpUi=(await readFile('src/mcp-ui.js','utf8')).replace(/^export /gm,'');
const html = (await readFile('src/install-template.html','utf8')).replace('/* MCP_MANAGEMENT */',()=>`${mcpUi}\nconst mcpUI=mountMcpSettings({root,runtimePi,i18n});\nconst loadMcpSettings=()=>mcpUI.load(),renderMcpStatus=value=>mcpUI.render(value),closeMcpEditor=focus=>mcpUI.close(focus),mcpSave=()=>mcpUI.save();`);
const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] + html.match(/const chatStyles = `([\s\S]*?)`;/)?.[1];
const radixValues = new Set(Object.values(radixColors).flatMap(scale => Object.values(scale)).filter(value => typeof value === 'string' && value.startsWith('#')));
for (const color of css.match(/#[\da-fA-F]{3,8}\b/g) || []) {
  if (!radixValues.has(color)) throw new Error(`界面颜色 ${color} 不在 Radix Colors 中`);
}
const source = await readFile('dist/pi-console.js', 'utf8');
const runtime = JSON.stringify(source).replace(/</g, '\\u003c');
const codec = (await readFile('src/bookmarklet.js', 'utf8')).replace(/^export /gm, '');
const originalChat = html.match(/<script>\s*(async function openChat[\s\S]*?)\nconst PI_RUNTIME/)[1];
const chatCss = originalChat.match(/const chatStyles = `([\s\S]*?)`;/)[1];
const packedCss = gzipSync((await transform(chatCss,{loader:'css',minify:true})).code,{level:9}).toString('base64');
const packedChat = originalChat.replace(/const chatStyles = `[\s\S]*?`;/, () => `const chatStyles = await new Response(new Blob([Uint8Array.from(atob('${packedCss}'), c => c.charCodeAt(0))]).stream().pipeThrough(new DecompressionStream('gzip'))).text();`);
const chatSource = (await minify(packedChat,{compress:{passes:2},mangle:true,format:{comments:false,ascii_only:true}})).code;
// Check the actual chat bookmark too, with room for saved v2 settings & credentials.
const chatBookmark = createBookmarklet(source, { openChat:chatSource, settings:{ version:2, providers:[{ id:'p1', api:'openai-completions', baseUrl:'https://api.example.com/v1', apiKey:'k'.repeat(16384), updatedAt:1 }], models:[], defaultModelId:null, preferences:{}, removed:{ providers:{}, models:{} } } });
console.log(`聊天书签长度：${chatBookmark.length} 个字符（含 16 KB 配置预留）`);
const landingLocale = await readFile('src/locales/landing.en.json', 'utf8');
const builtHtml = html
  .replace(/(<script id="pi-landing-locale"[^>]*>)[\s\S]*?(<\/script>)/, (_match, open, close) => open + landingLocale.replace(/</g,'\\u003c') + close)
  .replace(originalChat, () => chatSource)
  .replace(/(<script id="pi-runtime"[^>]*>)[\s\S]*?(<\/script>)/, (_match, open, close) => open + runtime + close)
  .replace(/(<script id="pi-bookmark-codec">)[\s\S]*?(<\/script>)/, (_match, open, close) => open + '\n' + codec + close);
await writeFile(installer, builtHtml);
await writeFile('dist/pi-bookmarklet-install.html', builtHtml);

await rm('dist/extension', { recursive: true, force: true });
await mkdir('dist/extension', { recursive: true });
await writeFile('dist/extension/LICENSE', await readFile('LICENSE'));
await writeFile('dist/extension/NOTICE', await readFile('NOTICE'));
await writeFile('dist/extension/manifest.json', await readFile('extension/manifest.json'));
await cp('src/history-picker.html','dist/extension/history-picker.html');
await build({entryPoints:['src/history-picker.js'],bundle:true,format:'esm',platform:'browser',target:'chrome110',minify:true,outfile:'dist/extension/history-picker.js'});
await cp('extension/_locales','dist/extension/_locales',{recursive:true});
await build({entryPoints:['src/extension-worker.js'],bundle:true,format:'esm',platform:'browser',target:'chrome110',minify:true,outfile:'dist/extension/worker.js'});
const oauthUIBuild=await build({entryPoints:['src/oauth-ui.js'],bundle:true,format:'iife',globalName:'PiTabOAuthUI',platform:'browser',minify:true,write:false});
const oauthUISource=oauthUIBuild.outputFiles[0].text;
const extensionBootstrap = await readFile('src/extension-content.js', 'utf8');
await writeFile('dist/extension/content.js', `if (!globalThis.__piTabExtensionLoaded) {\nglobalThis.__piTabExtensionLoaded = true;\n(() => {\nglobalThis.__piTabDeferredInstall = true;\n${source}\n${oauthUISource}\n${chatSource}\n${extensionBootstrap}\n})();\n}`);
const linuxResources=JSON.parse(await readFile('linux/resources.json','utf8'));
for(const [file,checksum] of Object.entries(linuxResources.sha256)) {
  if(createHash('sha256').update(await readFile(`linux/${file}`)).digest('hex')!==checksum)throw new Error(`Linux 资源校验失败：${file}；请运行 npm run build:linux。`);
}
await cp('linux/assets','dist/extension/linux',{recursive:true});
await cp('linux/vendor/linux-worker.js','dist/extension/linux/linux-worker.js');
await cp('linux/resources.json','dist/extension/linux/resources.json');
await cp('linux/README.md','dist/extension/linux/README.md');
await cp('linux/vendor/LICENSE','dist/extension/linux/LINUX-WASM-LICENSE');
await mkdir('dist/extension/docs',{recursive:true});
await cp('docs/linux-command-mounts.md','dist/extension/docs/linux-command-mounts.md');
const engineBuild=await build({entryPoints:['src/extension-engine.js'],bundle:true,format:'iife',platform:'browser',target:'chrome110',minify:true,write:false});
const engineBootstrap=engineBuild.outputFiles[0].text;
await writeFile('dist/extension/oauth.js',oauthSource);
await writeFile('dist/extension/engine.js', `globalThis.__piTabDeferredInstall = true;\n${source}\n${engineBootstrap}`);
await writeFile('dist/extension/engine.html', '<!doctype html><html><head><meta charset="utf-8"></head><body><script src="oauth.js"></script><script src="engine.js"></script></body></html>');

const iconColors = [
  ['#e48a7a', '#e48a7a', '#e48a7a', null],
  ['#4f8eb3', null, '#e48a7a', null],
  ['#4f8eb3', '#4f8eb3', null, '#eab65d'],
  ['#4f8eb3', null, null, '#eab65d'],
];
const pixel = color => color ? [...Buffer.from(color.slice(1), 'hex'), 255] : [0, 0, 0, 0];
const crc32 = bytes => {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
};
const pngChunk = (name, data) => {
  const type = Buffer.from(name);
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4); checksum.writeUInt32BE(crc32(Buffer.concat([type, data])));
  return Buffer.concat([length, type, data, checksum]);
};
const size = 128;
const rows = Buffer.alloc(size * (size * 4 + 1));
for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
  const rgba = pixel(iconColors[Math.floor(y / 32)][Math.floor(x / 32)]);
  Buffer.from(rgba).copy(rows, y * (size * 4 + 1) + 1 + x * 4);
}
const header = Buffer.alloc(13); header.writeUInt32BE(size); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 6;
await writeFile('dist/extension/icon.png', Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0)),
]));

const extensionFiles=(await readdir('dist/extension',{recursive:true,withFileTypes:true})).filter(entry=>entry.isFile()).map(entry=>`${entry.parentPath}/${entry.name}`.slice('dist/extension/'.length)).sort();
const localParts = [], centralParts = [];
let offset = 0;
for (const filename of extensionFiles) {
  const name = Buffer.from(`pi-tab-extension/${filename}`);
  const data = await readFile(`dist/extension/${filename}`);
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  localParts.push(local, name, data);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
  centralParts.push(central, name);
  offset += local.length + name.length + data.length;
}
const directory = Buffer.concat(centralParts);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50);
end.writeUInt16LE(extensionFiles.length, 8); end.writeUInt16LE(extensionFiles.length, 10);
end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
await writeFile('dist/pi-tab-extension.zip', Buffer.concat([...localParts, directory, end]));
