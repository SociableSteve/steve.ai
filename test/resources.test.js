import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

async function usageRenderer() {
  const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  return script.slice(script.indexOf('  const resourceFields ='), script.indexOf('  async function refresh()'));
}

function fakeDom() {
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.textContent = ''; this.className = ''; }
    append(node) { this.children.push(node); }
    replaceChildren() { this.children = []; }
  }
  const document = { createElement: tag => new Element(tag) };
  const add = (parent, tag, text) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; parent.append(node); return node; };
  return { document, Element, add };
}

function render(rows) {
  const { document } = fakeDom();
  const section = document.createElement('section');
  const source = `const resourceFields = [['Prompt tokens','prompt_tokens'], ['Completion tokens','completion_tokens'], ['Total tokens','total_tokens']];\n${rows}`;
  return vm.runInNewContext(`${source}; renderResources`, { document })(section, rows === undefined ? [] : rows);
}

// Execute the actual UI aggregation function in a minimal DOM.
test('resource aggregation is consistent across mission, role, and execution rows', async () => {
  const { document, add } = fakeDom();
  const renderer = vm.runInNewContext(`${await usageRenderer()}; renderResources`, { document, add });
  const section = document.createElement('section');
  renderer(section, [
    { role: 'Engineering', message: 'Model response', evidence: { usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } } },
    { role: 'Engineering', message: 'Model response', evidence: { usage: { prompt_tokens: 7, completion_tokens: 1, total_tokens: 8 } } },
    { role: 'QA', message: 'Model response', evidence: { usage: { prompt_tokens: 1, completion_tokens: 4, total_tokens: 5 } } }
  ]);
  const text = JSON.stringify(section);
  assert.ok(text.includes('Mission total'));
  assert.ok(text.includes('Engineering'));
  assert.ok(text.includes('QA'));
  assert.ok(text.includes('10'));
  assert.ok(text.includes('8'));
});

test('missing and partial usage are explicitly unavailable, including after data arrives', async () => {
  const { document, add } = fakeDom();
  const renderer = vm.runInNewContext(`${await usageRenderer()}; renderResources`, { document, add });
  const section = document.createElement('section');
  renderer(section, [{ role: 'Runtime', message: 'Model response', evidence: { usage: null } }]);
  assert.match(JSON.stringify(section, (key, value) => key === 'parentNode' ? undefined : value), /No model usage data/);
  renderer(section, [{ role: 'Engineering', message: 'Model response', evidence: { usage: { prompt_tokens: 2 } } }]);
  const content = JSON.stringify(section);
  assert.match(content, /Unavailable/);
  assert.match(content, /Engineering/);
});
