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
  const source = `const resourceFields = [['Input tokens','prompt_tokens'], ['Cached input tokens','cached_tokens'], ['Output tokens','completion_tokens'], ['Total tokens','total_tokens']];\n${rows}`;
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
  assert.ok(text.includes('Cached input tokens'));
  assert.ok(text.includes('Request 1'));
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


test('model requests group by agent execution and cached/input/output/total sums reconcile', async () => {
  const { document, add } = fakeDom();
  const renderer = vm.runInNewContext(`${await usageRenderer()}; renderResources`, { document, add });
  const section = document.createElement('section');
  renderer(section, [
    { role: 'Engineering', executionId: 'exec-a', message: 'Model response', evidence: { usage: { prompt_tokens: 10, cached_tokens: 4, completion_tokens: 3, total_tokens: 13 } } },
    { role: 'Engineering', executionId: 'exec-a', message: 'Model response', evidence: { usage: { prompt_tokens: 5, cached_tokens: 2, completion_tokens: 2, total_tokens: 7 } } },
    { role: 'Engineering', executionId: 'exec-b', message: 'Model response', evidence: { usage: { prompt_tokens: 1, cached_tokens: 0, completion_tokens: 4, total_tokens: 5 } } }
  ]);
  const text = JSON.stringify(section);
  assert.match(text, /2 executions/);
  assert.match(text, /Execution 1/);
  assert.match(text, /Request 2/);
  assert.match(text, /16/); // total input
  assert.match(text, /9/); // total output
  assert.match(text, /25/); // consistent total
});

test('inconsistent provider totals are derived from input plus output and missing cache is zero', async () => {
  const { document, add } = fakeDom();
  const renderer = vm.runInNewContext(`${await usageRenderer()}; renderResources`, { document, add });
  const section = document.createElement('section');
  renderer(section, [
    { role: 'Engineering', executionId: 'exec-a', message: 'Model response', evidence: { usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 99 } } },
    { role: 'Engineering', executionId: 'exec-a', message: 'Model response', evidence: { usage: { prompt_tokens: 5, cached_tokens: 2, completion_tokens: 2, total_tokens: 1 } } }
  ]);
  const table = section.children.find(child => child.tagName === 'table');
  const rows = table.children[1].children;
  const values = row => row.children.slice(2).map(cell => cell.textContent);
  assert.deepEqual(values(rows[0]), ['15', '2', '5', '20']);
  assert.deepEqual(values(rows[2]), ['15', '2', '5', '20']);
  assert.deepEqual(values(rows[3]), ['10', '0', '3', '13']);
  assert.deepEqual(values(rows[4]), ['5', '2', '2', '7']);
});

test('partial token data derives a consistent total when input and output are available', async () => {
  const { document, add } = fakeDom();
  const renderer = vm.runInNewContext(`${await usageRenderer()}; renderResources`, { document, add });
  const section = document.createElement('section');
  renderer(section, [{ role: 'QA', executionId: 'qa-1', message: 'Model response', evidence: { usage: {
    prompt_tokens: 6, completion_tokens: 2, cached_tokens: 1
  } } }]);
  const text = JSON.stringify(section);
  assert.match(text, /8/);
  assert.match(text, /8/); // total is derived from input plus output
  assert.match(text, /Cached input tokens/);
  assert.match(text, /1/);
});

test('failed attempts count once alongside recovery usage in the same execution', async () => {
  const { document, add } = fakeDom();
  const renderer = vm.runInNewContext(`${await usageRenderer()}; renderResources`, { document, add });
  const section = document.createElement('section');
  const execution = { role: 'Engineering', executionId: 'exec-recovered' };
  renderer(section, [
    { ...execution, message: 'Model transport failed', evidence: {} },
    { ...execution, message: 'Model response', evidence: { usage: { prompt_tokens: 4, completion_tokens: 3 } } },
    { ...execution, message: 'Model output rejected', evidence: { kind: 'structured-response' } },
    { ...execution, message: 'Model response', evidence: { usage: { prompt_tokens: 8, completion_tokens: 2 } } }
  ]);
  const rows = section.children.find(child => child.tagName === 'table').children[1].children;
  const cells = row => row.children.map(cell => cell.textContent);
  assert.deepEqual(cells(rows[0]), ['Mission total', '3', ...Array(4).fill('Unavailable')]);
  assert.deepEqual(cells(rows[2]), ['↳ Execution 1', '3', ...Array(4).fill('Unavailable')]);
  assert.deepEqual(cells(rows[4]), ['↳ Request 2', '1', '4', '0', '3', '7']);
  assert.deepEqual(cells(rows[5]), ['↳ Request 3', '1', '8', '0', '2', '10']);
});
