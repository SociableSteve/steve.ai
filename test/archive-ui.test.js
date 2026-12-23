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
  const elements = new Map(['#missions', '#active-pods', '#error', '#request', '#archive-toggle', '#outcome'].map(s => [s, node(s.slice(1))]));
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
