import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
const source = await readFile(new URL('../src/conversation-ui.js', import.meta.url), 'utf8');

class Element {
  constructor(tag = 'div') {
    this.tagName = tag; this.children = []; this.attributes = {}; this.dataset = {};
    this.listeners = {}; this.hidden = false; this.value = ''; this.textContent = '';
    this.parentNode = null;
  }
  append(child) { child.parentNode = this; this.children.push(child); }
  replaceChildren() { this.children.forEach(child => child.parentNode = null); this.children = []; }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  contains(element) { return this === element || this.children.some(child => child.contains(element)); }
  focus() { document.activeElement = this; }
  querySelector(selector) { return selector === 'button[type="submit"]' ? this.children.find(child => child.tagName === 'button') : null; }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); }
}

function boot() {
  const markup = new Map([...html.matchAll(/<([a-z][\w-]*)\b([^>]*\bid="([^"]+)"[^>]*)>/gi)].map(([, tag, attrs, id]) => {
    const element = new Element(tag.toLowerCase());
    for (const [, name, value] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
      if (name === 'hidden') element.hidden = true;
      else if (value !== undefined) element.setAttribute(name, value);
    }
    return [id, element];
  }));
  for (const [id, element] of markup) {
    if (id === 'conversation-rename' || id === 'conversation-form') element.querySelector = () => new Element('button');
    if (id === 'conversation-archive-toggle') element.textContent = 'Show archived conversations';
    if (id === 'archive-conversation') element.textContent = 'Archive conversation';
    if (id === 'conversation-workspace') element.hidden = false;
    if (id === 'mission-workspace') element.hidden = true;
  }
  let archived = false;
  const thread = { id: 'thread-1', title: 'Quarterly plan', messages: [{ role: 'Human', text: 'Keep this message' }], status: 'idle' };
  const requests = [];
  const document = {
    getElementById: id => markup.get(id), createElement: tag => new Element(tag), activeElement: null,
    addEventListener() {}
  };
  const location = { hash: '#conversation/thread-1' };
  const windowListeners = {};
  const context = {
    document, window: { addEventListener(type, listener) { windowListeners[type] = listener; } }, location,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    crypto: { randomUUID: () => 'uuid' }, URL, URLSearchParams, Map, Set, Promise, JSON,
    Boolean, encodeURIComponent, console, AbortController, setTimeout: () => 0, clearTimeout() {},
    missionRefreshStatus: new Element('p'), missionRefreshUnavailable: '',
    fetch: async (url, options = {}) => {
      requests.push([url, options]);
      if (url.endsWith('/archive')) archived = true;
      if (url.endsWith('/unarchive')) archived = false;
      let result = {};
      if (url === '/api/conversations' || url.startsWith('/api/conversations?'))
        result = (url.includes('archived=true') === archived ? [{ ...thread, archived: url.includes('archived=true') }] : []);
      else if (url.startsWith('/api/conversations/')) result = { ...thread, archived: url.includes('/thread-1') && archived };
      return { ok: true, json: async () => result };
    }
  };
  context.add = (parent, tag, text) => { const child = new Element(tag); if (text !== undefined) child.textContent = text; parent.append(child); return child; };
  context.requestSignal = () => undefined; context.setMissionLink = () => {}; context.renderMissionList = () => {};
  context.refresh = async () => {}; context.setRefreshStatus = () => {}; context.pollVisibleWorkspace = () => {};
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(source, context);
  return { elements: markup, context, requests, windowListeners, set archived(value) { archived = value; } };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('archive controls expose names and pressed state; archiving and restoring keep actions discoverable', async () => {
  const ui = boot();
  await tick();
  const toggle = ui.elements.get('conversation-archive-toggle');
  const action = ui.elements.get('archive-conversation');
  assert.equal(toggle.textContent, 'Show archived conversations');
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(action.textContent, 'Archive conversation');
  assert.equal(action.hidden, false);

  await toggle.listeners.click(); await tick();
  ui.archived = true;
  ui.context.location.hash = '#conversation/thread-1';
  await ui.windowListeners.hashchange(); await tick();
  assert.equal(toggle.textContent, 'Show active conversations');
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(action.hidden, false);
  assert.ok(ui.requests.some(([url]) => url === '/api/conversations?archived=true'));
  assert.equal(ui.elements.get('conversation-list-empty').getAttribute('role'), 'status');
});
