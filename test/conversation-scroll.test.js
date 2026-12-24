import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../src/conversation-ui.js', import.meta.url), 'utf8');

class Element {
  constructor(tag = 'div') {
    this.tagName = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.listeners = {};
    this.textContent = ''; this.hidden = false; this.scrollTop = 0; this.scrollHeight = 1000;
    this.clientHeight = 400; this.value = ''; this.parentNode = null;
  }
  append(child) { if (typeof child === 'string') child = new Element('#text'); child.parentNode = this; this.children.push(child); }
  replaceChildren() { this.children = []; }
  setAttribute(key, value) { this.attributes[key] = value; }
  removeAttribute(key) { delete this.attributes[key]; }
  getAttribute(key) { return this.attributes[key]; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  querySelector() { return new Element('button'); }
  contains() { return false; }
  focus() {}
}
const element = tag => new Element(tag);

test('production conversation rendering follows incoming messages at bottom and preserves reader position near the threshold', async () => {
  const ids = [...source.matchAll(/byId\('([^']+)'\)/g)].map(match => match[1]);
  const elements = new Map(ids.map(id => [id, element(id.includes('form') ? 'form' : 'div')]));
  elements.get('conversation-workspace').hidden = false;
  elements.get('conversation-rename').hidden = true;
  elements.get('conversation-search').value = '';
  const content = elements.get('thread-content');
  content.scrollHeight = 1000; content.clientHeight = 400;
  const thread = { id: 'conversation', title: 'A thread', status: 'idle', messages: [
    { role: 'Human', text: 'Initial message' }
  ], missions: [] };
  const context = {
    document: { getElementById: id => elements.get(id), createElement: element, activeElement: element('body') },
    window: { addEventListener() {} }, location: { hash: '#conversation/conversation' },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} }, crypto: { randomUUID: () => 'uuid' },
    URL, URLSearchParams, Map, Set, Promise, JSON, Boolean, encodeURIComponent, AbortController,
    fetch: async url => ({ ok: true, json: async () => url === '/api/conversations' ? [thread] : thread }),
    setTimeout() { return 1; }, clearTimeout() {}, console,
    add: (parent, tag, text) => { const child = element(tag); if (text !== undefined) child.textContent = text; parent.append(child); return child; },
    requestSignal: () => undefined, setMissionLink() {}, renderMissionList() {}, refresh: async () => {},
    missionRefreshStatus: element('p'), setRefreshStatus() {}, pollVisibleWorkspace() {}, globalThis: null
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(source.replace('  void route();', '  globalThis.testRender = renderConversation;'), context);
  await new Promise(resolve => setImmediate(resolve));
  const render = context.testRender;
  const renderIncoming = (text) => {
    thread.messages.push({ role: 'Product Owner', text });
    render({ ...thread, messages: [...thread.messages] });
  };

  content.scrollHeight = 1000; content.clientHeight = 400; content.scrollTop = 600;
  renderIncoming('At bottom');
  assert.equal(content.scrollTop, 1000);
  assert.equal(elements.get('transcript').children.length, 2);

  for (const { distance, shouldFollow } of [
    { distance: 0, shouldFollow: true },
    { distance: 1, shouldFollow: true },
    { distance: 119, shouldFollow: false },
    { distance: 120, shouldFollow: false },
    { distance: 121, shouldFollow: false }
  ]) {
    content.scrollHeight = 2000; content.clientHeight = 400;
    content.scrollTop = 2000 - 400 - distance;
    const before = content.scrollTop;
    renderIncoming(`Distance ${distance}`);
    assert.equal(content.scrollTop, shouldFollow ? 2000 : before, `distance ${distance}`);
  }
});
