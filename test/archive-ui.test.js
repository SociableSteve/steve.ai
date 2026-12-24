import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.listeners = {}; this.textContent = ''; this.parentNode = null; this.className = ''; }
  append(n) { if (typeof n === 'string') { this.textContent += n; n = Object.assign(node('#text'), { textContent: n }); } n.parentNode = this; this.children.push(n); }
  prepend(n) { n.parentNode = this; this.children.unshift(n); }
  contains() { return false; }
  getAttribute(k) { return this.attributes[k]; }
  focus() {}
  replaceChildren() { this.children.forEach(c => c.parentNode = null); this.children = []; this.textContent = ''; }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(c => c !== this); }
  setAttribute(k, v) { this.attributes[k] = v; }
  removeAttribute(k) { delete this.attributes[k]; }
  addEventListener(k, f) { this.listeners[k] = f; }
  querySelector(sel) { return this.children.find(c => sel === 'button' ? c.tagName === 'button' : sel === 'form' ? c.tagName === 'form' : false) ?? null; }
  get href() { return this.attributes.href; } set href(v) { this.attributes.href = v; }
}
const node = (tag) => new Element(tag);
function boot(initial) {
  const elements = new Map(['#missions', '#error', '#request', '#archive-toggle', '#outcome'].map(s => [s, node(s.slice(1))]));
  elements.get('#request').querySelector = () => node('button');
  const calls = [];
  let list = initial;
  const context = {
    document: { createElement: node, querySelector: s => elements.get(s) },
    fetch: async url => { calls.push(url); const match = /\/api\/missions\/([^/]+)\/details/.exec(url); return { ok: true, json: async () => match ? { id: decodeURIComponent(match[1]), events: initial.find(m => m.id === decodeURIComponent(match[1]))?.events ?? [] } : list }; },
    setTimeout() {}, Date, Set, Map, console
  };
  vm.createContext(context);
  vm.runInContext(script.replace(/\n  poll\(\);\n/, '\n'), context);
  return { context, elements, calls, setList: value => list = value };
}
const mission = (id, archived = false) => ({ id, brief: { objective: id }, status: 'delivered', archived, events: [
  { at: '2026-01-01T00:00:00Z', role: 'Engineering', message: 'Model response', evidence: { usage: { prompt_tokens: 4, completion_tokens: 3 } } },
  { at: '2026-01-01T00:00:01Z', role: 'Runtime', message: 'Delivery evidence marker', evidence: { digest: 'proof-123' } }
] });
const wait = () => new Promise(resolve => setImmediate(resolve));
const tree = e => e.textContent + e.children.map(tree).join(' ');

test('view switching keeps cards separated, opens archived evidence, and does not duplicate cards', async () => {
  const active = mission('active', false), archived = mission('old mission', true);
  const ui = boot([active]);
  await ui.context.refresh();
  assert.deepEqual(ui.elements.get('#missions').children.map(a => a.children[0].children[0].textContent), ['active']);
  ui.setList([archived]);
  await ui.elements.get('#archive-toggle').listeners.click(); await wait();
  const archivedDetails = ui.elements.get('#missions').children[0].children.find(c => c.tagName === 'details');
  archivedDetails.open = true; await archivedDetails.listeners.toggle(); await wait();
  await ui.context.refresh(); await wait();
  const cards = ui.elements.get('#missions').children;
  // console.log(JSON.stringify(cards, null, 2));
  assert.equal(cards.length, 1);
  assert.equal(cards[0].children[0].children[0].textContent, 'old mission');
  assert.match(tree(cards[0]), /Archived mission/);
  const details = cards[0].children.find(c => c.tagName === 'details');
  await wait();
  assert.match(tree(details), /Model resource usage/);
  assert.ok(ui.calls.some(url => url.includes('/old%20mission/details')));
  await ui.context.refresh();
  assert.equal(ui.elements.get('#missions').children.length, 1);
  ui.setList([active]);
  await ui.elements.get('#archive-toggle').listeners.click(); await wait();
  assert.equal(ui.elements.get('#missions').children.length, 1);
  assert.equal(ui.elements.get('#missions').children[0].children[0].children[0].textContent, 'active');
});

test('conversation archive actions switch list views and clear stale selection while preserving thread history', async () => {
  const source = await readFile(new URL('../src/conversation-ui.js', import.meta.url), 'utf8');
  const ids = [...source.matchAll(/byId\('([^']+)'\)/g)].map(match => match[1]);
  const elements = new Map(ids.map(id => [id, new Element(id === 'conversation-rename' || id === 'conversation-form' ? 'form' : 'div')]));
  elements.get('conversation-workspace').hidden = false; elements.get('mission-workspace').hidden = true;
  elements.get('conversation-search').value = ''; elements.get('conversation-rename').hidden = true;
  elements.get('conversation-form').querySelector = () => node('button');
  elements.get('conversation-rename').querySelector = () => node('button');
  const listState = { active: [{ id: 'one', title: 'One', messages: [{ role: 'Human', text: 'Keep history' }], status: 'idle' }], archived: [] };
  const requests = [];
  const winListeners = {};
  const document = { getElementById: id => elements.get(id), createElement: node, activeElement: node('body'), hidden: true, addEventListener() {} };
  const context = {
    document, window: { addEventListener: (type, fn) => winListeners[type] = fn },
    location: { hash: '#conversation/one' }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    crypto: { randomUUID: () => 'uuid' }, URL, URLSearchParams, Map, Set, Promise, JSON, Boolean, encodeURIComponent,
    missionRefreshStatus: node('p'), missionRefreshUnavailable: '',
    fetch: async (url, options = {}) => {
      requests.push([url, options]);
      if (url.endsWith('/archive')) {
        listState.archived = listState.active.map(thread => ({ ...thread, archived: true })); listState.active = [];
        return { ok: true, json: async () => ({}) };
      }
      if (url.endsWith('/unarchive')) {
        listState.active = listState.archived.map(thread => ({ ...thread, archived: false })); listState.archived = [];
        return { ok: true, json: async () => ({}) };
      }
      if (url.startsWith('/api/conversations') && !url.includes('/one')) return { ok: true, json: async () => url.includes('archived=true') ? listState.archived : listState.active };
      if (url.includes('/api/conversations/one')) return { ok: true, json: async () => [...listState.active, ...listState.archived].find(thread => thread.id === 'one') };
      return { ok: true, json: async () => ({}) };
    },
    setTimeout: () => 0, clearTimeout() {}, console, URL, AbortController, globalThis: null
  };
  vm.createContext(context);
  context.document = document; context.add = (parent, tag, text) => { const child = node(tag); if (text !== undefined) child.textContent = text; parent.append(child); return child; }; context.requestSignal = () => undefined; context.missionRefreshStatus = node('p'); context.setMissionLink = () => {}; context.renderMissionList = () => {}; context.refresh = async () => {}; context.setRefreshStatus = () => {}; context.requestSignal = () => undefined; context.pollVisibleWorkspace = () => {}; context.globalThis = context;
  vm.runInContext(source, context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements.get('thread-title').textContent, 'One');
  await elements.get('archive-conversation').listeners.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements.get('conversation-list').children.length, 0);
  assert.equal(elements.get('thread-title').textContent, 'Product Owner');
  assert.equal(elements.get('archive-conversation').hidden, true);
  assert.equal(elements.get('transcript').children.length, 0);
  await elements.get('conversation-archive-toggle').listeners.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements.get('conversation-list').children.length, 1);
  assert.match(elements.get('conversation-list').children[0].textContent, /One/);
  assert.equal(elements.get('thread-title').textContent, 'Product Owner');
  // Select archived conversation, then unarchive it. Both views must clear the selected thread.
  context.location.hash = '#conversation/one';
  winListeners.hashchange();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements.get('archive-conversation').textContent, 'Unarchive conversation');
  await elements.get('archive-conversation').listeners.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements.get('conversation-list').children.length, 0);
  assert.equal(elements.get('thread-title').textContent, 'Product Owner');
  assert.equal(elements.get('archive-conversation').hidden, true);
  assert.ok(listState.active[0].messages.some(message => message.text === 'Keep history'));
  assert.ok(requests.some(([url]) => url.endsWith('/archive')));
  assert.ok(requests.some(([url]) => url.endsWith('/unarchive')));
});
