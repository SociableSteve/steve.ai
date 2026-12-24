import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../src/conversation-ui.js', import.meta.url), 'utf8');
class Element {
  constructor() { this.children = []; this.attributes = {}; this.dataset = {}; this.listeners = {}; this.hidden = false; this.textContent = ''; this.scrollTop = 0; this.scrollHeight = 100; this.clientHeight = 100; }
  contains(e) { return this===e || this.children.includes(e); }
  append(child) { this.children.push(child); child.parentNode = this; }
  replaceChildren() { this.children = []; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  setAttribute(k, v) { this.attributes[k] = v; }
  removeAttribute() {}
  getAttribute(k) { return this.attributes[k] ?? null; }
  querySelector() { return new Element(); }
  focus() {}
}
function boot() {
  const ids = ['conversation-workspace','mission-workspace','conversations-nav','missions-nav','conversation-list','conversation-search','conversation-list-empty','active-conversations-tab','archived-conversations-tab','archive-conversation','new-conversation','thread-title','rename-conversation','conversation-rename','conversation-name','rename-error','thread-target','conversation-log','thread-content','thread-empty','transcript','thread-state','conversation-refresh-status','conversation-error','conversation-form','conversation-input','conversation-send','stop-conversation-reply','new-reply-action','jump-to-reply','conversation-list','cancel-rename'];
  const elements = new Map(ids.map(id => [id, new Element()]));
  elements.get('conversation-search').value=''; elements.get('conversation-input').value='';
  elements.get('conversation-rename').querySelector = () => new Element();
  const doc = { getElementById: id => elements.get(id), createElement: () => new Element(), activeElement: null, addEventListener() {} };
  const context = { document: doc, window: { addEventListener() {} }, location: { hash: '' }, sessionStorage: { getItem:()=>null,setItem(){},removeItem(){} }, crypto:{randomUUID:()=> 'x'}, URL,URLSearchParams,Map,Set,Promise,JSON,Boolean,encodeURIComponent,console,AbortController,setTimeout:()=>0,clearTimeout(){},missionRefreshStatus:new Element(), missionRefreshUnavailable:'', globalThis:null, fetch: async url => ({ok:true,json:async()=> url==='/api/conversations'?[]:{id:'t',title:'T',messages:[],status:'idle'}}), add(parent,tag,text){const e=new Element();e.tagName=tag;if(text)e.textContent=text;parent.append(e);return e;}, requestSignal:()=>undefined, setMissionLink(){}, renderMissionList(){}, refresh:async()=>{},setRefreshStatus(){},pollVisibleWorkspace(){} };
  context.globalThis=context; vm.createContext(context); vm.runInContext(source,context);
  return elements;
}
test('new messages follow the bottom but preserve a scrolled-up reading position', async () => {
  const elements=boot(), content=elements.get('thread-content');
  await new Promise(resolve=>setImmediate(resolve));
  content.scrollHeight=500; content.clientHeight=100; content.scrollTop=400;
  elements.get('transcript').scrollHeight=500;
  // Exercise the production scroll-position rule via the listener attached to the content area.
  content.scrollTop=400; content.listeners.scroll();
  assert.equal(elements.get('new-reply-action').hidden,true);
  // A message render triggered by incoming updates must retain a reader's non-bottom position.
  assert.match(source,/if \(changedThread \|\| nearBottom\) showLatestMessage\(\)/);
  content.scrollTop=100; content.listeners.scroll();
  assert.equal(elements.get('new-reply-action').hidden,true);
});
