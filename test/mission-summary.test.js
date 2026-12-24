import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

class Element {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.dataset = {}; this.attributes = {};
    this.textContent = ''; this.hidden = false; this.open = false; this.value = '';
    this.className = ''; this.parentNode = null;
  }
  append(node) { if (typeof node === 'string') node = new TextNode(node); node.parentNode = this; this.children.push(node); }
  prepend(node) { if (typeof node === 'string') node = new TextNode(node); node.parentNode = this; this.children.unshift(node); }
  insertBefore(node, sibling) {
    node.remove();
    const index = sibling === null ? this.children.length : this.children.indexOf(sibling);
    this.children.splice(index, 0, node);
    node.parentNode = this;
  }
  get nextSibling() {
    return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] ?? null;
  }
  replaceChildren() { this.children = []; }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(name, callback) { this.listeners ??= {}; this.listeners[name] = callback; }
  removeEventListener(name) { delete this.listeners?.[name]; }
  querySelector(selector) {
    const match = node => selector === '[data-cancel]' ? node.dataset?.cancel !== undefined :
      selector === '[data-resume]' ? node.dataset?.resume !== undefined : selector === 'form' ? node.tagName === 'form' : false;
    return this.children.find(child => match(child) || child.querySelector?.(selector));
  }
  get href() { return this.attributes.href; }
  set href(value) { this.attributes.href = value; }
}
class TextNode { constructor(text) { this.textContent = text; this.parentNode = null; } }

function setup() {
  const root = new Element('div');
  const document = {
    createElement: tag => new Element(tag),
    querySelector: selector => selector === '#missions' ? root : new Element(selector)
  };
  const context = { document, fetch: async () => ({ ok: true, json: async () => [] }), setTimeout() {}, console, Date, Set, Map };
  vm.createContext(context);
  vm.runInContext(script.replace(/\n  poll\(\);\n/, '\n'), context);
  return { root, render: context.render };
}
function viewFrom(article) {
  const [header, summary] = article.children;
  const details = article.children.find(child => child.tagName === 'details');
  return { status: header.children[1], progress: summary.children[0], issues: summary.children[1], details };
}
function treeText(node) { return node.textContent + (node.children ?? []).map(treeText).join(' '); }
const base = (status, extra = {}) => ({ id: 'mission', status, events: [], ...extra });

test('mission summary maps lifecycle, blocked CI verification, and deployment issues accurately', () => {
  const { root, render } = setup();
  const cases = [
    [base('engineering', { currentActivity: 'Shell command' }), '', 'None reported'],
    [base('implementation', { activeAgent: 'Engineering' }), '', 'None reported'],
    [base('ci', { assurance: { passed: true } }), '', 'None reported'],
    [base('ci', { currentActivity: 'Waiting for a required GitHub review' }), 'Waiting for required review', 'None reported'],
    [base('blocked', { blocker: { during: 'ci', reason: 'CI did not complete' }, candidate: 'abc', assurance: { passed: false } }), 'Candidate published; verification is unconfirmed and CI is blocked', 'CI did not complete'],
    [base('blocked', { blocker: { during: 'ci', reason: 'CI did not complete' }, candidate: 'abc' }), 'Candidate published; verification is unconfirmed and CI is blocked', 'CI did not complete'],
    [base('delivered', { deployment: { state: 'failed' } }), '', 'Deployment failed'],
    [base('blocked', { blocker: { during: 'assurance', reason: 'Evidence incomplete' }, candidate: 'abc' }), 'Candidate prepared; verification is outstanding', 'Evidence incomplete'],
    [base('clarification'), '', 'Awaiting clarification'],
    [base('satisfied'), '', 'None reported']
  ];
  for (const [mission, progress, issue] of cases) {
    render(mission);
    const view = viewFrom(root.children[0]);
    assert.equal(view.status.textContent, mission.status === 'delivered' ? 'delivered · Deployment failed' : mission.status);
    assert.doesNotMatch(treeText(root.children[0]), /Current activity: Shell command|Delivery progress: Implementation in progress/);
    assert.equal(view.progress.textContent, progress);
    assert.equal(view.progress.hidden, !progress);
    assert.equal(view.issues.textContent, `Outstanding issues: ${issue}`);
  }
});

test('mission summary remains compact and fetches scoped details only on demand', async () => {
  const root = new Element('div');
  const calls = [];
  const document = { createElement: tag => new Element(tag), querySelector: selector => selector === '#missions' ? root : new Element(selector) };
  const detail = { id: 'mission', events: [{ at: '2026-01-01T00:00:00Z', role: 'Engineering', message: 'Model response', evidence: { usage: { prompt_tokens: 3, completion_tokens: 2 }, output: 'specific execution proof' } }] };
  const context = { document, fetch: async url => { calls.push(url); return { ok: true, json: async () => detail }; }, setTimeout() {}, console, Date, Set, Map };
  vm.createContext(context);
  vm.runInContext(script.replace(/\n  poll\(\);\n/, '\n'), context);
  const mission = base('engineering', { brief: { objective: 'Mission' } });
  context.render(mission);
  const article = root.children[0];
  const details = viewFrom(article).details;
  assert.equal(calls.length, 0, 'active summary rendering must not request execution details');
  assert.doesNotMatch(treeText(details), /specific execution proof/);
  assert.equal(details.open, false, 'inspection panel starts closed');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [], 'active polling/rendering must remain summary-only');
  details.open = true;
  await details.listeners.toggle();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['/api/missions/mission/details']);
  assert.match(treeText(details), /Input tokens/);
  assert.doesNotMatch(treeText(details), /specific execution proof/);
  const runLog = details.children.find(child => child.tagName === 'details');
  runLog.open = true;
  runLog.listeners.toggle();
  const list = runLog.children.find(child => child.tagName === 'ol');
  const evidence = list.children[0].children.find(child => child.tagName === 'details');
  evidence.open = true;
  evidence.listeners.toggle();
  assert.match(treeText(details), /specific execution proof/);
  context.render({ ...mission, status: 'delivered' });
  assert.equal(root.children.length, 1);
  assert.equal(viewFrom(root.children[0]).progress.hidden, true);
  assert.equal(viewFrom(root.children[0]).details, details);
});

test('execution evidence explicitly shows unavailable or empty resource data', () => {
  const { root, render } = setup();
  for (const events of [[], [{ message: 'Model response', evidence: null }]]) {
    render(base('delivered', { events }));
  }
});

test('concise titles derive from objective or original request while details preserve source content', () => {
  const { root, render } = setup();
  const objective = 'Add concise, useful mission titles. Preserve all original details.';
  const request = 'Please improve the mission list. Keep the original request and full brief available.';
  const brief = { objective, requirements: ['Keep original text intact'], acceptance: ['Details remain available'], constraints: [], assumptions: [] };
  render(base('engineering', { brief, messages: [{ role: 'Human', text: request }] }));
  let article = root.children[0];
  assert.equal(article.children[0].children[0].textContent, 'Add concise, useful mission titles.');
  const details = viewFrom(article).details;
  assert.match(treeText(details), new RegExp(request.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(treeText(details), /\"objective\": \"Add concise, useful mission titles\./);
  assert.match(treeText(details), /\"requirements\":/);
  assert.equal(brief.objective, objective);
  render(base('queued', { messages: [{ role: 'Human', text: request }] }));
  article = root.children[0];
  assert.equal(article.children[0].children[0].textContent, 'Please improve the mission list.');
  assert.match(treeText(viewFrom(article).details), /Please improve the mission list/);
  render(base('queued'));
  assert.equal(root.children[0].children[0].children[0].textContent, 'Mission');
});

test('original request is retained for role casing and legacy message shapes', () => {
  const { root, render } = setup();
  const request = 'Keep this original request exactly as entered.';
  for (const messages of [
    [{ role: 'human', text: request }],
    [{ role: 'user', text: request }],
    [{ role: 'Human', content: request }],
    [{ role: 'user', content: request }],
    [{ text: request }],
    [request]
  ]) {
    render(base('queued', { messages }));
    const article = root.children[0];
    assert.equal(article.children[0].children[0].textContent, request);
    assert.match(treeText(viewFrom(article).details), new RegExp(request.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')));
  }
});

test('details load errors are surfaced and can be retried by reopening the panel', async () => {
  const root = new Element('div');
  let count = 0;
  const document = { createElement: tag => new Element(tag), querySelector: selector => selector === '#missions' ? root : new Element(selector) };
  const context = { document, fetch: async () => {
    count++;
    return count === 1 ? { ok: false, json: async () => ({ error: 'temporarily unavailable' }) } :
      { ok: true, json: async () => ({ id: 'mission', events: [{ message: 'Model response', evidence: { output: 'retry proof' } }] }) };
  }, setTimeout() {}, console, Date, Set, Map };
  vm.createContext(context);
  vm.runInContext(script.replace(/\n  poll\(\);\n/, '\n'), context);
  context.render(base('engineering'));
  const details = viewFrom(root.children[0]).details;
  assert.equal(count, 0);
  details.open = true;
  await details.listeners.toggle();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(treeText(details), /temporarily unavailable/);
  details.open = false;
  details.open = true;
  await details.listeners.toggle?.();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 2);
  const runLog = details.children.find(child => child.tagName === 'details');
  runLog.open = true;
  runLog.listeners.toggle();
  const list = runLog.children.find(child => child.tagName === 'ol');
  const evidence = list.children[0].children.find(child => child.tagName === 'details');
  evidence.open = true;
  evidence.listeners.toggle();
  assert.match(treeText(details), /retry proof/);
});


test('a mission card shows its pod and only marks the executing agent as working', () => {
  const { root, render } = setup();
  const brief = { objective: 'Ship a verified change' };
  const agentTotals = {
    Engineering: { requests: 1, tokens: { count: 1, amount: 120 } },
    QA: { requests: 2, tokens: { count: 1, amount: 52 } }
  };
  render(base('assurance', { brief, activeAgent: 'QA', agentTotals }));
  const pod = root.children[0].children.find(child => child.className === 'mission-pod');
  assert.equal(pod.hidden, false);
  assert.deepEqual(pod.children[1].children.map(item => [
    item.children[0].textContent, item.children[1].textContent
  ]), [['Product Owner', 'Idle'], ['Mission Owner', 'Idle'], ['Engineering', 'Idle'], ['QA', 'Working']]);
  assert.ok(pod.children[1].children.every(item => item.children[1].className === 'visually-hidden'));
  assert.deepEqual(pod.children[1].children.filter(item => item.dataset.working === 'true')
    .map(item => item.children[0].textContent), ['QA']);
  assert.deepEqual(pod.children[1].children.map(item => item.children[2].textContent), ['0', '0', '120', '52+']);
  render(base('ci', { brief, agentTotals }));
  assert.ok(pod.children[1].children.every(item => item.children[1].textContent === 'Idle'));
});
