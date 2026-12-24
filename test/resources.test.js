import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function render(events, mission) {
  const node = tag => ({
    tag, children: [], textContent: '', className: '',
    replaceChildren() { this.children = []; },
    setAttribute() {}
  });
  const add = (parent, tag, text) => {
    const child = node(tag);
    if (text !== undefined) child.textContent = text;
    parent.children.push(child);
    return child;
  };
  const code = script.slice(script.indexOf('  const currency ='), script.indexOf('  async function refresh()'));
  const { renderResources, savedResourceTotals } = vm.runInNewContext(`${code}; ({ renderResources, savedResourceTotals })`, { add });
  const section = node('section');
  renderResources(section, events, !mission, mission && savedResourceTotals(mission));
  return section;
}

const response = (role, executionId, usage, cost) => ({ message: 'Model response', role, executionId, evidence: { usage, cost } });
const totals = section => section.children.find(node => node.tag === 'dl').children.map(item => item.children[1].textContent);
const rows = section => section.children.find(node => node.className === 'usage-table')
  .children[0].children[1].children.map(row => row.children.map(cell => cell.textContent));

test('token usage shows mission totals and one row per agent role', () => {
  const section = render([
    response('Engineering', 'eng-1', { prompt_tokens: 10, cached_tokens: 4, completion_tokens: 3, total_tokens: 99 }),
    response('Engineering', 'eng-1', { prompt_tokens: 5, cached_tokens: 2, completion_tokens: 2 }),
    response('Engineering', 'eng-2', { prompt_tokens: 1, completion_tokens: 4 }),
    response('QA', 'qa-1', { prompt_tokens: 8, completion_tokens: 3 })
  ]);
  assert.deepEqual(totals(section), ['24', '6', '12', '36', 'Unavailable']);
  assert.deepEqual(rows(section), [
    ['Engineering', '2', '16', '6', '9', '25', 'Unavailable'],
    ['QA', '1', '8', '0', '3', '11', 'Unavailable']
  ]);
  const content = JSON.stringify(section);
  assert.match(content, /4 model requests/);
  assert.doesNotMatch(content, /Execution 1|Request 1/);
});

test('the role breakdown uses complete persisted usage when history is unavailable', () => {
  const usage = {
    requests: 2, input: { count: 2, amount: 7 }, cached: { count: 2, amount: 2 },
    output: { count: 2, amount: 5 }, tokens: { count: 2, amount: 12 }, usd: { count: 1, amount: 0.01 }
  };
  const mission = { modelTotals: usage, agentTotals: { QA: { ...usage, executions: 1 } } };
  assert.deepEqual(rows(render([], mission)), [['QA', '1', '7', '2', '5', '12', '$0.01+']]);
});

test('usage distinguishes a known subtotal from unavailable metrics', () => {
  const section = render([
    { message: 'Model transport failed', role: 'Engineering', executionId: 'eng', evidence: {} },
    response('Engineering', 'eng', { prompt_tokens: 4, completion_tokens: 3 }),
    { message: 'Model output rejected', role: 'Engineering', executionId: 'eng', evidence: {} },
    response('QA', 'qa', { completion_tokens: 2 })
  ]);
  assert.deepEqual(totals(section), ['4+', '0+', '5+', '7+', 'Unavailable']);
  assert.deepEqual(rows(section), [
    ['Engineering', '1', '4+', '0+', '3+', '7+', 'Unavailable'],
    ['QA', '1', 'Unavailable', 'Unavailable', '2', 'Unavailable', 'Unavailable']
  ]);
  assert.match(JSON.stringify(section), /known subtotal/);
  assert.match(JSON.stringify(section), /3 model requests/);
});

test('missions with no model requests have an explicit empty state', () => {
  const section = render([]);
  assert.match(JSON.stringify(section), /No model usage data/);
  assert.ok(!section.children.some(node => node.tag === 'dl'));
});


test('a reported total remains usable when legacy records omit component counts', () => {
  const section = render([response('QA', 'qa', { total_tokens: 20 })]);
  assert.deepEqual(totals(section), ['Unavailable', 'Unavailable', 'Unavailable', '20', 'Unavailable']);
  assert.deepEqual(rows(section), [['QA', '1', 'Unavailable', 'Unavailable', 'Unavailable', '20', 'Unavailable']]);
});


test('estimated cost sums priced calls by mission and agent while marking unpriced calls', () => {
  const usage = { prompt_tokens: 20, completion_tokens: 2 };
  const section = render([
    response('Engineering', 'eng-1', usage, { amountUsd: 0.014 }),
    response('Engineering', 'eng-1', usage, { amountUsd: 0.016 }),
    response('QA', 'qa-1', usage, { amountUsd: 0.0025 }),
    response('QA', 'qa-1', usage)
  ]);
  assert.equal(totals(section).at(-1), '$0.0325+');
  assert.deepEqual(rows(section).map(row => row.at(-1)), ['$0.03', '$0.0025+']);
});
