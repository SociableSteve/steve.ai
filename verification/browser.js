import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createAgents } from '../src/agents.js';
import { createFactory } from '../src/factory.js';
import { web } from '../src/server.js';

process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0';
const { chromium } = await import('playwright-core');

const command = `node <<'NODE'
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { chromium } = require('/opt/factory/playwright');

(async () => {
  const role = readFileSync('/work/role.txt', 'utf8');
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.end('<button>Verify</button><output>Waiting</output><script>' +
      'document.querySelector("button").onclick = () => {' +
      'document.querySelector("output").textContent = ' + JSON.stringify(role + ' verified') +
      '};</script>');
  });
  server.listen(37461, '127.0.0.1');
  await once(server, 'listening');
  try {
    const browser = await chromium.launch({ timeout: 10000 });
    try {
      const page = await browser.newPage();
      await page.goto('http://127.0.0.1:37461', { timeout: 10000 });
      assert.equal(await page.locator('output').innerText(), 'Waiting');
      await page.getByRole('button', { name: 'Verify' }).click({ timeout: 5000 });
      assert.equal(await page.locator('output').innerText(), role + ' verified');
      console.log(role + ' verified');
    } finally {
      await browser.close();
    }
  } finally {
    server.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
NODE`;

test('Engineering and QA independently exercise a browser on isolated loopback', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'steve-browser-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const { messages } = JSON.parse(body);
    const last = messages.at(-1);
    if (last.role === 'tool') {
      const result = JSON.parse(last.content);
      assert.equal(result.succeeded, true, result.output);
      return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
    }
    assert.match(messages[0].content, /headless Chromium/);
    return Response.json({ choices: [{ message: {
      role: 'assistant', content: null, tool_calls: [{
        id: 'browser-smoke', type: 'function', function: {
          name: 'shell', arguments: JSON.stringify({ command })
        }
      }]
    } }] });
  });

  const agent = createAgents({ apiKey: 'browser-smoke', model: 'gpt-6-luna' });
  await Promise.all(['Engineering', 'QA'].map(async role => {
    const directory = join(root, role);
    await mkdir(join(directory, '.git'), { recursive: true });
    await writeFile(join(directory, 'role.txt'), role);
    const result = await agent(role, 'Check the interaction.', {}, { directory, record() {} });
    assert.equal(result.output, role + ' verified');
  }));
});

test('conversation citations and failed checks render as safe, usable links', async t => {
  const github = 'https://github.com/example/repo/actions/runs/123/job/456';
  const source = 'https://github.com/example/repo/blob/main/src/foo(bar).js';
  const review = 'https://github.com/example/repo/pull/9#discussion_r42';
  const bracketed = 'https://github.com/example/repo/blob/main/src/[id]';
  const apostrophe = "https://github.com/example/repo/blob/main/it's.js";
  const prLink = 'https://github.com/example/repo/pull/9';
  const thread = {
    id: 'thread', status: 'ready', title: 'CI investigation', messages: [
      { role: 'Human', text: '[A human message](https://example.com)' },
      { role: 'Product Owner', text: `See [failed check](${github}) and \`report-ci\`. [Source](${source}).
Read the earlier review (${review}), compare ${source}.
See “${bracketed}”, 'http://[::1]', (https://example.com),[Another source](https://example.org).
${prLink},[Merged PR](https://example.org/pull/9). ${prLink},[Related](#details) and '${apostrophe}'. [Unsafe](javascript:alert) <img src=x>` }
    ]
  };
  const mission = {
    id: 'blocked-mission', status: 'blocked', brief: { objective: 'Verify workflow' },
    blocker: {
      reason: 'CI failed', during: 'ci',
      failure: {
        kind: 'github-ci-failed', checks: [
          { name: 'report-ci', url: github, annotations: [{ path: '.github', line: 31, message: 'Unable to resolve action' }] },
          { name: 'External build', url: 'https://ci.example.com/job/42' },
          { name: 'Untrusted URL', url: 'javascript:alert' }
        ]
      }
    }
  };
  const server = web({
    conversation: { list: () => [thread], get: (_id, after) => ({ ...thread, messages: thread.messages.slice(after) }) },
    listSummaries: () => [mission]
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`http://127.0.0.1:${server.address().port}/#conversation/thread`);
  const citation = page.getByRole('link', { name: 'failed check' });
  await citation.waitFor();
  assert.equal(await citation.getAttribute('href'), github);
  assert.equal(await citation.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await page.locator('#transcript code').innerText(), 'report-ci');
  assert.equal(await page.getByRole('link', { name: 'Source', exact: true }).getAttribute('href'), source);
  assert.equal(await page.getByRole('link', { name: review, exact: true }).getAttribute('href'), review);
  assert.equal(await page.getByRole('link', { name: source, exact: true }).getAttribute('href'), source);
  assert.equal(await page.getByRole('link', { name: bracketed, exact: true }).getAttribute('href'), bracketed);
  assert.equal(await page.getByRole('link', { name: 'http://[::1]', exact: true }).getAttribute('href'), 'http://[::1]/');
  assert.equal(await page.getByRole('link', { name: 'https://example.com', exact: true }).getAttribute('href'), 'https://example.com/');
  assert.equal(await page.getByRole('link', { name: 'Another source', exact: true }).getAttribute('href'), 'https://example.org/');
  assert.deepEqual(await page.getByRole('link', { name: prLink, exact: true }).evaluateAll(links => links.map(link => link.href)),
    [prLink, prLink]);
  assert.equal(await page.getByRole('link', { name: apostrophe, exact: true }).getAttribute('href'), apostrophe);
  assert.equal(await page.getByRole('link', { name: 'Related', exact: true }).count(), 0);
  assert.equal(await page.getByRole('link', { name: 'Merged PR', exact: true }).getAttribute('href'), 'https://example.org/pull/9');
  assert.match(await page.locator('#transcript').innerText(), /discussion_r42\), compare/);
  assert.equal(await page.locator('#transcript a').count(), 12);
  assert.equal(await page.locator('#transcript img').count(), 0);
  await page.getByRole('link', { name: 'Missions', exact: true }).click();
  const checks = page.getByRole('list', { name: 'Failed GitHub checks' });
  await checks.waitFor();
  assert.equal(await checks.getByRole('link', { name: 'report-ci' }).getAttribute('href'), github);
  assert.match(await checks.innerText(), /\.github:31 · Unable to resolve action/);
  assert.equal(await checks.getByRole('link', { name: 'External build' }).getAttribute('href'), 'https://ci.example.com/job/42');
  assert.equal(await checks.getByRole('link').count(), 2);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  mission.blocker.reason = 'GitHub could not start a required check because Actions billing is blocked.';
  mission.blocker.failure.kind = 'github-actions-billing';
  await page.getByText('Outstanding issues: GitHub could not start a required check because Actions billing is blocked.').waitFor();
  assert.equal(await checks.getByRole('link', { name: 'report-ci' }).getAttribute('href'), github);
});

test('a queued provider cooldown shows the retry time on the mission card', async t => {
  const providerRetryAt = '2026-12-24T00:30:00.000Z';
  const server = web({
    listSummaries: () => [{
      id: 'provider-wait', status: 'queued', providerRetryAt, brief: { objective: 'Check the report layout' }
    }]
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/#missions`);
  const card = page.locator('#mission-provider-wait');
  await card.getByText('Provider cooldown', { exact: true }).waitFor();
  const formatted = await page.evaluate(iso => new Date(iso).toLocaleString(undefined, {
    dateStyle: 'short', timeStyle: 'short'
  }), providerRetryAt);
  await card.getByText(`The model provider paused requests. Delivery resumes after ${formatted}`, { exact: true }).waitFor();
});

test('a mission can copy a client identifier when the model response could not be decoded', async t => {
  const clientRequestId = 'bf29eb68-bc64-47a4-8fc2-c7aff792df25';
  const server = web({
    listSummaries: () => [{
      id: 'bad-envelope', status: 'blocked', brief: { objective: 'Check delivery health' },
      blocker: {
        during: 'implementation', reason: 'Model API returned an invalid JSON envelope',
        failure: { kind: 'model-response', model: 'gpt-6-luna', clientRequestId }
      }
    }]
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ permissions: ['clipboard-read', 'clipboard-write'] });
  await page.goto(`http://127.0.0.1:${server.address().port}/#missions`);
  await page.getByRole('heading', { name: 'Model execution details' }).waitFor();
  await page.getByRole('button', { name: 'Copy diagnostic details' }).click();
  await page.getByText('Copied.').waitFor();
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(clipboard.includes('Client request ID ' + clientRequestId));
});

test('the mission card identifies checks that are still pending', async t => {
  const server = web({
    listVisible: () => [{
      id: 'ci-wait', status: 'ci', brief: { objective: 'Verify the report change' },
      checkProgress: { pendingCount: 4, pending: ['report-ci', 'browser', 'assurance', 'lint'] }
    }]
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`http://127.0.0.1:${server.address().port}/#missions`);
  await page.locator('#mission-ci-wait').getByText('Waiting for report-ci, browser, assurance (+1 more)', {
    exact: true
  }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test('run log search and role filters retain the complete downloadable history', async t => {
  const id = 'finished-mission';
  const at = '2026-12-23T20:00:00Z';
  const earlier = 'Proceed with publication once checks are complete.';
  const events = [
    { at, role: 'Engineering', message: 'Shell command', evidence: { output: 'marker in engineering evidence' } },
    { at, role: 'QA', message: 'Independent assessment recorded', evidence: { passed: true } },
    { at, role: 'Mission Owner', message: 'Reported delivery outcome', evidence: { summary: earlier } },
    { at, role: 'Runtime', message: 'GitHub CI passed' }
  ];
  const mission = { id, status: 'delivered', brief: { objective: 'Verify report' }, events,
    outcome: { summary: earlier }, target: { repository: 'example/workspace', base: 'release' } };
  const server = web({
    listSummaries: () => [{ ...mission, events: undefined, eventCount: events.length }],
    history: (_id, after) => ({ ...mission, events: events.slice(after) }),
    detail: () => mission
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/#missions`);
  await page.getByText('GitHub merged the verified change into release.', { exact: true }).waitFor();
  assert.equal(await page.getByText(earlier, { exact: true }).count(), 0);
  await page.getByText('Mission details and execution history', { exact: true }).click();
  await page.getByText(/^View full run log/).click();
  const history = page.locator('.execution-history');
  await history.getByText(/GitHub CI passed/).waitFor();
  assert.equal(await history.locator('li').count(), 4);
  await page.getByLabel('Search log').fill('marker');
  assert.equal(await history.locator('li').count(), 1);
  assert.match(await history.innerText(), /Engineering · Shell command/);
  await page.getByLabel('Agent or runtime').selectOption('QA');
  await page.getByText('No matching events').waitFor();
  const link = page.getByRole('link', { name: 'Download full run log' });
  const download = await page.request.get(new URL(await link.getAttribute('href'), page.url()).href);
  const log = await download.json();
  assert.equal(log.events.length, 4);
  assert.equal(log.events[2].evidence.summary, earlier);
  await page.getByLabel('Search log').fill('');
  assert.match(await history.innerText(), /QA · Independent assessment recorded/);
  await page.getByLabel('Agent or runtime').selectOption('');
  assert.equal(await history.locator('li').count(), 4);
});

test('long run logs render a recent window and search or download the full history', async t => {
  const id = 'large-run';
  const events = Array.from({ length: 204 }, (_, index) => ({ at: '2026-12-23T20:00:00Z',
    role: index < 10 ? 'QA' : 'Engineering', message: `Turn ${index}`,
    evidence: { output: index === 0 ? 'hidden earlier evidence' : 'expected output' } }));
  const mission = { id, status: 'delivered', brief: { objective: 'Exercise a long run log' }, events,
    modelTotals: { requests: 0 }, agentTotals: {} };
  const server = web({
    listSummaries: () => [{ ...mission, events: undefined, eventCount: events.length }],
    history: (_id, after) => ({ ...mission, after, events: events.slice(after) }),
    detail: () => mission
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const requests = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/details')) requests.push(url.search);
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/#missions`);
  await page.getByText('Mission details and execution history', { exact: true }).click();
  await page.getByText(/^View full run log/).click();
  const history = page.locator('.execution-history');
  const entries = history.getByRole('listitem');
  await page.getByText('Showing 100 of 204 events', { exact: true }).waitFor();
  assert.equal(await entries.count(), 100);
  assert.match(await entries.first().innerText(), /Turn 203/);
  assert.equal(await history.locator('pre').count(), 0);
  assert.deepEqual(requests, ['?limit=100']);
  const older = page.getByRole('button', { name: 'Show older events' });
  await page.route('**/details?before=104&limit=100', route => route.abort(), { times: 1 });
  await older.click();
  await page.getByText(/^Could not load mission history/).waitFor();
  assert.equal(await entries.count(), 100);
  await older.click();
  await page.getByText('Showing 200 of 204 events', { exact: true }).waitFor();
  assert.equal(await entries.count(), 200);
  assert.ok(requests.includes('?before=104&limit=100'));
  await page.getByLabel('Search log').fill('hidden earlier evidence');
  await entries.getByText(/QA · Turn 0/).waitFor();
  assert.equal(await entries.count(), 1);
  assert.match(await entries.first().innerText(), /QA · Turn 0/);
  await entries.first().getByText('Evidence', { exact: true }).click();
  await entries.first().getByText(/hidden earlier evidence/).waitFor();
  await page.getByLabel('Search log').fill('');
  assert.equal(await entries.count(), 100);
  assert.match(await entries.first().innerText(), /Turn 203/);
  const newest = entries.filter({ hasText: 'Engineering · Turn 203' });
  await newest.getByText('Evidence', { exact: true }).click();
  await newest.locator('pre').waitFor();
  events.push({ at: '2026-12-23T20:01:00Z', role: 'Runtime', message: 'New activity while viewing the log' });
  await history.getByText(/New activity while viewing the log/).waitFor();
  assert.ok(requests.includes('?after=204&limit=100'));
  assert.equal(await entries.count(), 100);
  assert.equal(await newest.locator('pre').isVisible(), true);
  await older.click();
  assert.equal(await entries.count(), 200);
  await older.click();
  assert.equal(await entries.count(), 205);
  assert.equal(await older.isVisible(), false);
  const link = page.getByRole('link', { name: 'Download full run log' });
  const download = await page.request.get(new URL(await link.getAttribute('href'), page.url()).href);
  assert.deepEqual((await download.json()).events, events);
  await page.getByLabel('Search log').fill('marker in unread tail');
  await page.getByText('No matching events').waitFor();
  await page.route('**/details', route => route.abort(), { times: 1 });
  events.push(...Array.from({ length: 150 }, (_, index) => ({ at: '2026-12-23T20:02:00Z',
    role: 'Runtime', message: index === 149 ? 'Marker in unread tail' : `Appended turn ${index}` })));
  await page.getByText('The full history could not be searched', { exact: true }).waitFor();
  await entries.getByText(/Marker in unread tail/).waitFor();
  assert.ok(requests.includes('?after=205&limit=100'));
  assert.equal(requests.filter(suffix => suffix === '').length, 3);
});

test('an open mission history retries a temporary read failure on background refresh', async t => {
  const id = 'retry-history';
  const server = web({
    listSummaries: () => [{ id, status: 'delivered', brief: { objective: 'A recoverable history' } }],
    history: () => ({ id, events: [{ at: '2026-12-23T20:00:00Z', role: 'Engineering', message: 'Recovered log event' }] })
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/api/missions/retry-history/details', route => route.abort(), { times: 1 });
  await page.goto(`http://127.0.0.1:${server.address().port}/#missions`);
  await page.getByText('Mission details and execution history', { exact: true }).click();
  const outage = page.getByText(/^Could not load mission history/);
  await outage.waitFor();
  await page.getByText(/^View full run log/).click();
  await page.getByText(/Engineering · Recovered log event/).waitFor({ timeout: 5000 });
  assert.equal(await outage.isVisible(), false);
});

test('mission filters narrow the list and direct links reveal a filtered mission', async t => {
  const missions = [
    { id: 'building', status: 'implementation', brief: { objective: 'Build the report' } },
    { id: 'broken', status: 'blocked', brief: { objective: 'Repair workflow' }, blocker: { reason: 'CI failed' } },
    { id: 'target-check', status: 'implementation', brief: { objective: 'Synchronize target' }, targetCheckBlocked: true },
    { id: 'done', status: 'delivered', brief: { objective: 'Ship reports. Add CSV export.' }, pr: { number: 24 } }
  ];
  const server = web({
    listSummaries: () => missions,
    history: id => ({ id, events: [] })
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`http://127.0.0.1:${server.address().port}/#missions`);
  await page.getByRole('heading', { name: 'Repair workflow' }).waitFor();
  await page.getByLabel('Filter missions by status').selectOption('attention');
  assert.equal(await page.getByRole('article').count(), 2);
  assert.equal(await page.getByRole('heading', { name: 'Repair workflow' }).count(), 1);
  assert.equal(await page.getByRole('heading', { name: 'Synchronize target' }).count(), 1);
  await page.getByLabel('Search missions').fill('#24');
  await page.getByText('No missions match the current filters.').waitFor();
  await page.getByLabel('Filter missions by status').selectOption('');
  assert.equal(await page.getByRole('heading', { name: 'Ship reports.' }).count(), 1);
  await page.getByLabel('Search missions').fill('CSV');
  assert.equal(await page.getByRole('heading', { name: 'Ship reports.' }).count(), 1);
  await page.evaluate(() => { location.hash = '#mission-building'; });
  await page.getByRole('heading', { name: 'Build the report' }).waitFor();
  assert.equal(await page.getByLabel('Search missions').inputValue(), '');
  assert.equal(await page.locator('#mission-building > details').evaluate(details => details.open), true);
});

test('a missing mission link preserves the current list and a temporary outage retries an archived link', async t => {
  const current = { id: 'current', status: 'implementation', brief: { objective: 'Current delivery' } };
  const archived = { id: 'past', archived: true, status: 'delivered', brief: { objective: 'Past delivery' } };
  const server = web({
    listSummaries: archive => [archive ? archived : current],
    history: id => ({ id, events: [] })
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/#missions`);
  await page.getByRole('heading', { name: 'Current delivery' }).waitFor();

  await page.evaluate(() => { location.hash = '#mission-unknown'; });
  await page.getByText('This mission could not be found.', { exact: true }).waitFor({ timeout: 3000 });
  assert.equal(await page.getByRole('heading', { name: 'Current delivery' }).isVisible(), true);
  assert.equal(await page.getByRole('button', { name: 'View archived missions' }).getAttribute('aria-pressed'), 'false');

  const failArchive = route => route.abort();
  await page.route('**/api/missions?archived=true', failArchive);
  await page.evaluate(() => { location.hash = '#mission-past'; });
  await page.getByText('Live mission updates are unavailable. Retrying…').waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Current delivery' }).isVisible(), true);
  await page.unroute('**/api/missions?archived=true', failArchive);
  await page.locator('#mission-past > details[open]').waitFor();
  assert.equal(await page.getByRole('button', { name: 'View active missions' }).getAttribute('aria-pressed'), 'true');
  assert.equal(await page.getByText('This mission could not be found.', { exact: true }).isVisible(), false);

  const slowPage = await browser.newPage();
  const base = `http://127.0.0.1:${server.address().port}`;
  let archiveReads = 0;
  const archiveResponse = Promise.withResolvers();
  await slowPage.route('**/api/missions?archived=true', async route => {
    archiveReads++;
    await archiveResponse.promise;
    await route.continue();
  });
  await slowPage.goto(base + '/#mission-past');
  try {
    await slowPage.getByRole('heading', { name: 'Current delivery' }).waitFor({ timeout: 1000 });
    await slowPage.route('**/api/missions', route => route.abort(), { times: 1 });
    await slowPage.getByText('Live mission updates are unavailable. Retrying…').waitFor({ timeout: 3000 });
    current.brief.objective = 'Updated live delivery';
    await slowPage.getByRole('heading', { name: 'Updated live delivery' }).waitFor({ timeout: 3000 });
    assert.equal(archiveReads, 1);
  } finally {
    archiveResponse.resolve();
  }
  await slowPage.locator('#mission-past > details[open]').waitFor();

  const activeOutage = await browser.newPage();
  await activeOutage.route('**/api/missions', route => route.abort());
  await activeOutage.goto(base + '/#mission-past');
  await activeOutage.locator('#mission-past > details[open]').waitFor();
});

test('archiving a mission refreshes the displayed list during a pending deep-link lookup', async t => {
  const current = { id: 'current', status: 'delivered', brief: { objective: 'Current delivery' } };
  const linked = { id: 'past', archived: true, status: 'delivered', brief: { objective: 'Past delivery' } };
  const server = web({
    listSummaries: archived => archived ? [linked, ...(current.archived ? [current] : [])] : current.archived ? [] : [current],
    archive(id) { current.archived = true; return id; },
    history: id => ({ id, events: [] })
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const release = Promise.withResolvers();
  await page.route('**/api/missions?archived=true', async route => {
    await release.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/#mission-past`);
    const card = page.locator('#mission-current');
    await card.locator('summary').first().click();
    await card.getByRole('button', { name: 'Archive mission' }).click();
    await page.locator('#mission-past > details[open]').waitFor({ timeout: 3000 });
    await card.getByText('Archived mission', { exact: true }).waitFor();
  } finally { release.resolve(); }
});

test('an older archive response cannot replace a newer visible mission list', async t => {
  const archived = [{ id: 'previous', archived: true, status: 'delivered', brief: { objective: 'Previous delivery' } }];
  const server = web({
    listSummaries: archive => archive ? archived : [],
    history: id => ({ id, events: [] })
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/#missions`);
  await page.getByRole('button', { name: 'View archived missions' }).click();
  await page.getByRole('heading', { name: 'Previous delivery' }).waitFor();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const held = Promise.withResolvers();
  const released = Promise.withResolvers();
  let reads = 0;
  await page.route('**/api/missions?archived=true', async route => {
    if (++reads !== 2) { await route.continue(); return; }
    const response = await route.fetch();
    held.resolve();
    await released.promise;
    await route.fulfill({ response });
  });
  try {
    await page.evaluate(() => { location.hash = '#mission-missing'; });
    await Promise.race([held.promise, delay(3000, undefined, { ref: false })
      .then(() => assert.fail('The archive recheck did not start'))]);
    archived.push({ id: 'newer', archived: true, status: 'delivered', brief: { objective: 'Newly archived delivery' } });
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const card = page.locator('#mission-newer');
    await card.getByRole('heading', { name: 'Newly archived delivery' }).waitFor({ timeout: 3000 });
    await card.locator('summary').first().click();
    released.resolve();
    await page.getByText('This mission could not be found.').waitFor();
    assert.equal(await card.locator('details').first().evaluate(details => details.open), true);
  } finally { released.resolve(); }
});

test('returning to missions refreshes the visible list while the first link read is stalled', async t => {
  const linked = { id: 'target', status: 'implementation', brief: { objective: 'Linked delivery' } };
  const newer = { id: 'newer', status: 'delivered', brief: { objective: 'New delivery' } };
  const active = [];
  const server = web({ listSummaries: archived => archived ? [] : active, history: id => ({ id, events: [] }) })
    .listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const held = Promise.withResolvers();
  const released = Promise.withResolvers();
  await page.route('**/api/missions', async route => {
    const response = await route.fetch();
    held.resolve();
    await released.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/#mission-target`);
    await Promise.race([held.promise, delay(3000, undefined, { ref: false })
      .then(() => assert.fail('The initial mission read did not start'))]);
    active.push(linked, newer);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.getByRole('heading', { name: 'New delivery' }).waitFor({ timeout: 3000 });
    released.resolve();
    await page.locator('#mission-target > details[open]').waitFor();
    assert.equal(await page.getByRole('heading', { name: 'New delivery' }).isVisible(), true);
  } finally { released.resolve(); }
});

test('a poll already in flight follows a linked mission archived after the link opens', async t => {
  const mission = { id: 'moving', status: 'delivered', brief: { objective: 'Moving delivery' } };
  const server = web({
    listSummaries: archived => (mission.archived === true) === archived ? [mission] : [],
    history: id => ({ id, events: [] })
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const testTime = new Date('2026-01-01T12:00:00Z');
  await page.clock.install({ time: testTime });
  await page.clock.pauseAt(new Date(testTime.getTime() + 1000));
  const firstSeen = Promise.withResolvers();
  const pollSeen = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const releasePoll = Promise.withResolvers();
  let reads = 0;
  const waitForRead = (read, message) => Promise.race([
    read.promise, delay(3000, undefined, { ref: false }).then(() => assert.fail(message))
  ]);
  await page.route('**/api/missions', async route => {
    if (++reads === 1) {
      const response = await route.fetch();
      firstSeen.resolve();
      await releaseFirst.promise;
      return route.fulfill({ response });
    }
    if (reads === 2) {
      pollSeen.resolve();
      await releasePoll.promise;
    }
    return route.continue();
  });
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/#mission-moving`);
    await waitForRead(firstSeen, 'The initial link read did not start');
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitForRead(pollSeen, 'The overlapping visible poll did not start');
    releaseFirst.resolve();
    const details = page.locator('#mission-moving > details[open]');
    await details.waitFor({ timeout: 3000 });
    mission.archived = true;
    releasePoll.resolve();
    await page.getByRole('button', { name: 'View active missions' }).waitFor({ timeout: 3000 });
    await details.waitFor({ timeout: 3000 });
    assert.equal(new URL(page.url()).hash, '#mission-moving');
  } finally {
    releaseFirst.resolve();
    releasePoll.resolve();
  }
});

test('an unavailable archive and failed recheck can use the active mission already found', async t => {
  const active = { id: 'active-delivery', status: 'delivered', brief: { objective: 'Active delivery' } };
  const archived = { id: 'older', archived: true, status: 'delivered', brief: { objective: 'Older delivery' } };
  const server = web({ listSummaries: archive => archive ? [archived] : [active], history: id => ({ id, events: [] }) })
    .listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/#missions`);
  await page.getByRole('button', { name: 'View archived missions' }).click();
  await page.getByRole('heading', { name: 'Older delivery' }).waitFor();
  await page.route('**/api/missions?archived=true', route => route.abort());
  let activeReads = 0;
  await page.route('**/api/missions', route => ++activeReads === 1 ? route.continue() : route.abort());
  await page.evaluate(() => { location.hash = '#mission-active-delivery'; });
  await page.locator('#mission-active-delivery > details[open]').waitFor({ timeout: 3000 });
  assert.equal(activeReads, 2);
  assert.equal(await page.getByText('Looking up this mission…').isVisible(), false);
});

test('a stale active response cannot reopen a mission just moved to the archive', async t => {
  const previous = { id: 'previous', status: 'delivered', archived: true, brief: { objective: 'Older delivery' } };
  const moving = { id: 'moving', status: 'delivered', brief: { objective: 'Moving delivery' } };
  const server = web({
    listSummaries: archive => archive ? [previous, ...(moving.archived ? [moving] : [])] : moving.archived ? [] : [moving],
    history: id => ({ id, events: [] })
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/#missions`);
  await page.getByRole('button', { name: 'View archived missions' }).click();
  await page.getByRole('heading', { name: 'Older delivery' }).waitFor();
  await page.route('**/api/missions', async route => {
    const response = await route.fetch();
    moving.archived = true;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.evaluate(() => { location.hash = '#mission-moving'; });
  await page.locator('#mission-moving > details[open]').waitFor();
  assert.equal(await page.getByRole('button', { name: 'View active missions' }).getAttribute('aria-pressed'), 'true');
});

test('an open linked mission follows its card when a later refresh finds it was archived', async t => {
  const mission = { id: 'moving', status: 'delivered', brief: { objective: 'Moving delivery' } };
  const server = web({
    listSummaries: archive => (mission.archived === true) === archive ? [mission] : [],
    history: id => ({ id, events: [] })
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/#mission-moving`);
  await page.locator('#mission-moving > details[open]').waitFor();
  mission.archived = true;
  await page.getByRole('button', { name: 'View active missions' }).waitFor();
  await page.locator('#mission-moving > details[open]').waitFor();
  assert.equal(new URL(page.url()).hash, '#mission-moving');
  mission.archived = false;
  const closedPage = await browser.newPage();
  await closedPage.goto(`http://127.0.0.1:${server.address().port}/#mission-moving`);
  const details = closedPage.locator('#mission-moving > details');
  await details.and(closedPage.locator('[open]')).waitFor();
  await details.locator('summary').first().evaluate(summary => {
    summary.click();
    if (summary.parentElement.open) throw new Error('The linked mission did not close');
    summary.click();
    if (!summary.parentElement.open) throw new Error('The mission did not reopen manually');
  });
  mission.archived = true;
  await details.waitFor({ state: 'detached' });
  assert.equal(await closedPage.getByRole('button', { name: 'View archived missions' }).getAttribute('aria-pressed'), 'false');
});

test('temporary workspace refresh failures keep the transcript, diagnostics and mission cards visible', async t => {
  const thread = {
    id: 'release', title: 'Release thread', status: 'blocked',
    messages: [{ role: 'Human', text: 'Check the current release' }],
    error: { message: 'The provider rejected this request.', failure: {
      kind: 'provider-policy', requestId: 'req_keep_visible'
    } }
  };
  const threads = [thread];
  const mission = { id: 'build', status: 'implementation', brief: { objective: 'Build the report' } };
  const server = web({
    listSummaries: () => [mission],
    conversation: {
      list: () => threads,
      get: (_id, after) => ({ ...thread, messages: thread.messages.slice(after) })
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/#conversation/release`);
  await page.getByText('req_keep_visible', { exact: true }).waitFor();
  const conversationOutage = page.getByText('Live conversation updates are unavailable. Retrying…');
  const failRefresh = route => route.abort();
  await page.route('**/api/conversations/release?after=1', failRefresh);
  threads.push({ id: 'next', title: 'Another conversation', status: 'ready' });
  await conversationOutage.waitFor();
  await page.getByRole('link', { name: 'Another conversation' }).waitFor();
  assert.equal(await page.getByText('Check the current release', { exact: true }).isVisible(), true);
  assert.equal(await page.getByText('req_keep_visible', { exact: true }).isVisible(), true);
  await page.unroute('**/api/conversations/release?after=1', failRefresh);
  await conversationOutage.waitFor({ state: 'hidden' });

  await page.getByRole('link', { name: 'Missions', exact: true }).click();
  await page.getByRole('heading', { name: 'Build the report' }).waitFor();
  await page.route('**/api/missions', failRefresh);
  const missionOutage = page.getByText('Live mission updates are unavailable. Retrying…');
  await missionOutage.waitFor();
  await page.getByRole('searchbox', { name: 'Search missions' }).fill('report');
  assert.equal(await missionOutage.isVisible(), true);
  assert.equal(await page.getByRole('heading', { name: 'Build the report' }).isVisible(), true);
  await page.unroute('**/api/missions', failRefresh);
  mission.status = 'delivered';
  await missionOutage.waitFor({ state: 'hidden' });
  await page.locator('#mission-build[data-tone="complete"]').waitFor();
});

test('browser refresh waits while hidden and updates immediately on return', async t => {
  let conversationReads = 0;
  let missionReads = 0;
  const thread = { id: 'release', title: 'Before returning', status: 'ready' };
  const mission = { id: 'build', status: 'implementation', brief: { objective: 'Build the report' } };
  const server = web({
    listSummaries: () => { missionReads++; return [mission]; },
    conversation: { list: () => { conversationReads++; return [thread]; } }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install();
  await page.addInitScript(() => {
    let hidden = false;
    Object.defineProperty(document, 'hidden', { get: () => hidden });
    window.setTestVisibility = value => {
      hidden = value;
      document.dispatchEvent(new Event('visibilitychange'));
    };
  });
  const hide = () => page.evaluate(() => window.setTestVisibility(true));
  const show = () => page.evaluate(() => window.setTestVisibility(false));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.getByRole('link', { name: thread.title }).waitFor();
  await hide();
  const readsWhileVisible = conversationReads;
  await page.clock.runFor(4_500);
  assert.equal(conversationReads, readsWhileVisible);
  thread.title = 'After returning';
  await show();
  await page.getByRole('link', { name: thread.title }).waitFor();

  await page.getByRole('link', { name: 'Missions', exact: true }).click();
  await page.getByRole('heading', { name: mission.brief.objective }).waitFor();
  await hide();
  const missionsWhileVisible = missionReads;
  await page.clock.runFor(4_500);
  assert.equal(missionReads, missionsWhileVisible);
  mission.status = 'delivered';
  await show();
  await page.locator('#mission-build[data-tone="complete"]').waitFor();
  assert.equal(conversationReads, readsWhileVisible + 1);
});

test('a conversation can be renamed and retains its transcript', async t => {
  const thread = {
    id: 'release', title: 'First message', status: 'ready',
    messages: [{ role: 'Human', text: 'Keep this conversation' }]
  };
  const server = web({
    conversation: {
      list: () => [thread],
      get: (_id, after) => ({ ...thread, messages: thread.messages.slice(after) }),
      rename(id, title) {
        assert.equal(id, thread.id);
        thread.title = title;
        return { id, title };
      }
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`http://127.0.0.1:${server.address().port}/#conversation/release`);
  await page.getByRole('button', { name: 'Rename', exact: true }).click();
  await page.getByLabel('Conversation name').fill('Release planning');
  await page.getByRole('button', { name: 'Save name' }).click();
  await page.getByRole('heading', { name: 'Release planning', exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Release planning', exact: true }).count(), 1);
  assert.equal(await page.getByText('Keep this conversation', { exact: true }).count(), 1);
});

test('a waiting Product Owner reply shows when it will retry and can be stopped', async t => {
  const thread = {
    id: 'throttled', status: 'waiting-provider', title: 'Release investigation',
    providerRetryAt: '2026-12-24T01:15:00.000Z', messages: [{ role: 'Human', text: 'Check the release evidence' }]
  };
  const server = web({
    conversation: {
      list: () => [thread],
      get: (_id, after) => ({ ...thread, messages: thread.messages.slice(after) }),
      cancel(id) {
        assert.equal(id, thread.id);
        thread.status = 'interrupted';
        thread.error = { message: 'The Product Owner reply was stopped.' };
        return id;
      }
    }
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, timezoneId: 'Etc/UTC' });
  await page.goto(`http://127.0.0.1:${server.address().port}/#conversation/throttled`);
  await page.getByText(/Provider rate limit. Will retry at/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Send message', exact: true }).isDisabled(), true);
  thread.status = 'working';
  await page.reload();
  await page.getByText(/Provider rate limit. Will retry at/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Send message', exact: true }).isDisabled(), true);
  const stop = page.getByRole('button', { name: 'Stop reply', exact: true });
  await stop.click();
  await page.getByRole('button', { name: 'Retry reply', exact: true }).waitFor();
  assert.equal(await stop.count(), 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test('a long reply can be stopped from the conversation composer', async t => {
  const thread = {
    id: 'waiting', status: 'working', title: 'Release investigation',
    messages: [{ role: 'Human', text: 'Check the release evidence' }]
  };
  const server = web({
    conversation: {
      list: () => [thread],
      get: (_id, after) => ({ ...thread, messages: thread.messages.slice(after) }),
      cancel(id) {
        assert.equal(id, thread.id);
        thread.status = 'interrupted';
        thread.error = { message: 'The Product Owner reply was stopped.' };
        return id;
      }
    }
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`http://127.0.0.1:${server.address().port}/#conversation/waiting`);
  const stop = page.getByRole('button', { name: 'Stop reply', exact: true });
  await stop.press('Enter');
  await page.getByText('The Product Owner reply was stopped.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Retry reply', exact: true }).waitFor();
  assert.equal(await page.getByText('Check the release evidence', { exact: true }).count(), 1);
  assert.equal(await stop.count(), 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test('an authenticated browser can download the full conversation evidence', async t => {
  const token = 'fixture-private-export-token';
  const thread = {
    id: 'export', status: 'ready', title: 'Report investigation',
    messages: [{ role: 'Human', text: 'Check the report.' }]
  };
  let detailUnavailable = false;
  let listUnavailable = false;
  const event = { role: 'Product Owner', message: 'Shell command', evidence: { output: 'Report evidence' } };
  const server = web({
    conversation: {
      list() {
        if (listUnavailable) throw new Error('Conversation list unavailable');
        return [thread];
      },
      get(_id, after) {
        if (detailUnavailable) throw Object.assign(new Error('The previous outcome is unavailable'), { status: 503 });
        return { ...thread, messages: thread.messages.slice(after) };
      },
      log: () => ({ thread, events: [event] })
    }
  }, { conversationLogToken: token }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ httpCredentials: { username: 'operator', password: token } });
  await page.goto(`http://127.0.0.1:${server.address().port}/#conversation/export`);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download conversation log', exact: true }).click()
  ]);
  assert.equal(download.suggestedFilename(), 'steve-conversation-export.json');
  const content = JSON.parse(await readFile(await download.path(), 'utf8'));
  assert.deepEqual(content.events, [event]);
  assert.deepEqual(content.messages, thread.messages);
  listUnavailable = true;
  await page.reload();
  await page.getByText('The conversation list could not refresh. Retrying…', { exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Download conversation log', exact: true }).isVisible(), true);
  listUnavailable = false;
  detailUnavailable = true;
  await page.reload();
  await page.getByText('The previous outcome is unavailable', { exact: true }).waitFor();
  const [fallback] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download conversation log', exact: true }).click()
  ]);
  assert.deepEqual(JSON.parse(await readFile(await fallback.path(), 'utf8')), content);
  detailUnavailable = false;
  await page.getByText('Check the report.', { exact: true }).waitFor();
  detailUnavailable = true;
  await page.getByText('The previous outcome is unavailable', { exact: true }).waitFor();
  await page.route('**/api/conversations', route => route.fulfill({ json: [{ ...thread, logAvailable: false }] }));
  await page.getByRole('link', { name: 'Download conversation log', exact: true }).waitFor({ state: 'hidden' });
});

test('conversation search narrows the list without changing the open transcript', async t => {
  const threads = [
    { id: 'ops', title: 'Operations', status: 'ready', target: { repository: 'example/reporting', base: 'main' },
      messages: [{ role: 'Human', text: 'Check the test results' }] },
    { id: 'release', title: 'Release plan', status: 'ready', target: { repository: 'example/dashboard', base: 'main' }, messages: [] },
    { id: 'qa', title: 'Quality goals', status: 'ready', target: { repository: 'example/dashboard', base: 'candidate' }, messages: [] }
  ];
  const server = web({
    conversation: {
      list: () => threads,
      get: (id, after) => {
        const thread = threads.find(item => item.id === id);
        return { ...thread, after, messages: thread.messages.slice(after) };
      }
    }
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`http://127.0.0.1:${server.address().port}/#conversation/ops`);
  const transcript = page.getByText('Check the test results', { exact: true });
  await transcript.waitFor();
  const search = page.getByRole('searchbox', { name: 'Search conversations' });
  const links = page.getByRole('navigation', { name: 'Recent conversations' }).getByRole('link');
  await search.fill('RELEASE');
  assert.deepEqual(await links.allTextContents(), ['Release plan']);
  await search.fill('candidate dashboard');
  assert.deepEqual(await links.allTextContents(), ['Quality goals']);
  await search.fill('missing');
  await page.getByText('No conversations match your search.', { exact: true }).waitFor();
  assert.equal(await transcript.count(), 1);
  await search.fill('');
  assert.equal(await links.count(), 3);
  assert.equal(await page.getByRole('link', { name: 'Operations', exact: true }).getAttribute('aria-current'), 'page');
  await search.fill('dashboard');
  const release = links.filter({ hasText: 'Release plan' });
  await release.focus();
  threads[1].status = 'working';
  await release.getByText('Product Owner is working').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('href')), '#conversation/release');
  assert.equal(await transcript.count(), 1);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test('a new Product Owner reply preserves the reading position and offers a jump to the latest message', async t => {
  const thread = { id: 'long-thread', title: 'Long conversation', status: 'ready', messages: Array.from({ length: 32 }, (_, i) => ({
    role: i % 2 ? 'Product Owner' : 'Human', text: `Conversation message ${i}`
  })) };
  const server = web({ conversation: {
    list: () => [thread], get: (_id, after) => ({ ...thread, messages: thread.messages.slice(after) })
  } }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 590, height: 750 } });
  await page.goto(`http://127.0.0.1:${server.address().port}/#conversation/long-thread`);
  await page.getByText('Conversation message 31', { exact: true }).waitFor();
  const content = page.locator('#thread-content');
  assert.ok(await content.evaluate(node => node.scrollTop > 0));
  await content.evaluate(node => { node.scrollTop = 0; });
  const jump = page.getByRole('button', { name: 'Jump to new reply' });
  assert.equal(await jump.isVisible(), false);

  thread.messages.push({ role: 'Product Owner', text: 'The new reply arrived' });
  await jump.waitFor({ timeout: 4000 });
  assert.equal(await content.evaluate(node => node.scrollTop), 0);
  await jump.click();
  await jump.waitFor({ state: 'hidden' });
  assert.ok(await content.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight < 5));
  assert.match(await page.locator(':focus').textContent(), /The new reply arrived/);

  thread.messages.push({ role: 'Product Owner', text: 'A reply while already at the bottom' });
  await page.getByText('A reply while already at the bottom', { exact: true }).waitFor();
  assert.equal(await jump.isVisible(), false);
  assert.ok(await content.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight < 5));
});

test('a conversational answer sends the question displayed with the linked mission', async t => {
  const missionId = '694971bc-90e3-4d21-a229-bfb8cf7be42d';
  const questionId = 'ea98f6ae-397e-4a3d-bf3d-15b7a6e84b4d';
  const question = 'Should the report keep the current filter?';
  const thread = {
    id: 'delivery-question', status: 'ready', title: 'Report delivery',
    messages: [{ role: 'Product Owner', text: 'I commissioned the report updates.', missionId }],
    missions: [{ id: missionId, status: 'clarification', objective: 'Update the report', productQuestion: question, productQuestionId: questionId }]
  };
  const submitted = Promise.withResolvers();
  const server = web({
    conversation: {
      list: () => [thread],
      get: (_id, after) => ({ ...thread, messages: thread.messages.slice(after) }),
      submit(id, text, _requestId, productQuestions) {
        submitted.resolve({ id, text, productQuestions });
        return id;
      }
    }
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/#conversation/${thread.id}`);
  await page.getByText(question, { exact: true }).waitFor();
  const input = page.getByRole('textbox', { name: 'Message the Product Owner' });
  await input.fill('Yes.');
  await input.press('Control+Enter');
  assert.deepEqual(await submitted.promise, {
    id: thread.id, text: 'Yes.', productQuestions: [{ missionId, questionId }]
  });
});

test('each conversation retains its draft across reloads and clears it only after a successful send', async t => {
  const threads = ['Operations', 'Release'].map(title => ({
    id: title.toLowerCase(), title, status: 'ready', messages: []
  }));
  let reject = true;
  const server = web({
    conversation: {
      list: () => threads,
      get(id, after) {
        const thread = threads.find(item => item.id === id);
        return { ...thread, messages: thread.messages.slice(after) };
      },
      create() {
        const thread = { id: 'follow-up', title: 'Follow-up', status: 'ready', messages: [] };
        threads.push(thread);
        return thread;
      },
      submit(id, text) {
        if (reject) throw new Error('Temporary send failure');
        const thread = threads.find(item => item.id === id);
        thread.messages.push({ role: 'Human', text });
        return id;
      }
    }
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/#conversation/operations`);
  const input = page.getByRole('textbox', { name: 'Message the Product Owner' });
  const select = name => page.getByRole('link', { name, exact: true }).click();
  const heading = name => page.getByRole('heading', { name, exact: true }).waitFor();
  await heading('Operations');
  await input.fill('Ask about pending checks');
  await select('Release');
  await heading('Release');
  await input.fill('Review the release checklist');
  await page.reload();
  await heading('Release');
  assert.equal(await input.inputValue(), 'Review the release checklist');
  await select('Operations');
  await heading('Operations');
  assert.equal(await input.inputValue(), 'Ask about pending checks');
  await input.press('Control+Enter');
  await page.getByText('Temporary send failure', { exact: true }).waitFor();
  await page.reload();
  await heading('Operations');
  assert.equal(await input.inputValue(), 'Ask about pending checks');
  reject = false;
  await input.press('Control+Enter');
  await page.getByText('Ask about pending checks', { exact: true }).waitFor();
  await page.reload();
  await heading('Operations');
  assert.equal(await input.inputValue(), '');
  await select('Release');
  await heading('Release');
  assert.equal(await input.inputValue(), 'Review the release checklist');

  for (const [id, name, sent, newer] of [
    ['release', 'Release', 'Review the release checklist', 'Confirm the release timing'],
    ['follow-up', 'Follow-up', 'Start a separate discussion', 'Ask for evidence on the next turn']
  ]) {
    const requested = Promise.withResolvers();
    const continueSend = Promise.withResolvers();
    t.after(() => continueSend.resolve());
    await page.route(`**/api/conversations/${id}/messages`, async route => {
      requested.resolve();
      await continueSend.promise;
      await route.continue();
    }, { times: 1 });
    if (id === 'follow-up') await page.getByRole('button', { name: 'New conversation' }).click();
    await input.fill(sent);
    await input.press('Control+Enter');
    await requested.promise;
    await input.fill(newer);
    continueSend.resolve();
    await page.getByText(sent, { exact: true }).waitFor();
    await select('Operations');
    await heading('Operations');
    await select(name);
    await heading(name);
    await page.reload();
    await heading(name);
    assert.equal(await input.inputValue(), newer);
  }
  await page.getByRole('button', { name: 'New conversation' }).click();
  assert.equal(await input.inputValue(), '');
});

test('a lost first-send response can be retried after reload without duplicating the conversation or reply', async t => {
  const data = await mkdtemp(join(tmpdir(), 'steve-browser-replay-'));
  let replies = 0;
  const factory = createFactory({
    data, repository: 'example/workspace', base: 'main', remote: {},
    async agent() {
      replies++;
      return { action: 'reply', text: 'The report is ready.' };
    }
  });
  const server = web(factory).listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await factory.close();
    await rm(data, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const sent = 'What is the report status?';
  await page.goto(`http://127.0.0.1:${server.address().port}/#conversations`);
  await page.route('**/api/conversations/*/messages', async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 202);
    await route.abort();
  }, { times: 1 });
  const input = page.getByRole('textbox', { name: 'Message the Product Owner' });
  await input.fill(sent);
  await input.press('Control+Enter');
  const error = page.locator('#conversation-error').getByText('Failed to fetch');
  await error.waitFor();
  await page.getByRole('navigation', { name: 'Recent conversations' }).getByRole('link', { name: sent }).waitFor();
  assert.equal(await error.isVisible(), true, 'a background refresh must preserve the failed-send message');
  await page.reload();
  assert.equal(await input.inputValue(), sent);
  await input.press('Control+Enter');
  await page.getByText('The report is ready.', { exact: true }).waitFor();
  assert.equal(factory.conversation.list().length, 1);
  const [thread] = factory.conversation.list();
  assert.equal(factory.conversation.get(thread.id).messages.length, 2);
  assert.equal(replies, 1);
  assert.equal(await input.inputValue(), '');
});

test('a new failed send remains visible over an earlier interrupted reply after polling', async t => {
  const thread = { id: 'earlier', title: 'Earlier conversation', status: 'interrupted',
    error: { message: 'The earlier reply was stopped.' }, messages: [] };
  const server = web({ conversation: {
    list: () => [thread],
    get: () => thread
  } }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/#conversation/earlier`);
  await page.getByText('The earlier reply was stopped.', { exact: true }).waitFor();
  await page.route('**/api/conversations/earlier/messages', route => route.abort(), { times: 1 });
  const input = page.getByRole('textbox', { name: 'Message the Product Owner' });
  await input.fill('Check the next report.');
  await input.press('Control+Enter');
  const error = page.locator('#conversation-error').getByText('Failed to fetch');
  await error.waitFor();
  thread.title = 'Earlier conversation refreshed';
  await page.getByRole('heading', { name: thread.title, exact: true }).waitFor();
  assert.equal(await error.isVisible(), true);
  assert.equal(await page.getByRole('button', { name: 'Retry reply', exact: true }).isVisible(), true);
  assert.equal(await input.inputValue(), 'Check the next report.');
});

test('Product Owner rejection details are copyable without replaying the prompt', async t => {
  const thread = {
    id: 'rejected', status: 'blocked', title: 'Provider rejection',
    messages: [{ role: 'Human', text: 'Check the current release' }],
    error: {
      message: 'The provider rejected this Product Owner request.',
      failure: {
        kind: 'provider-policy', code: 'invalid_prompt', requestId: 'req_test_copy', httpStatus: 400,
        clientRequestId: '33742a79-448e-4fc8-8c41-63c9095c14fa',
        model: 'gpt-6-luna', parameter: 'messages', policySignal: 'error-code', receivedAt: '2026-12-23T20:00:00.000Z',
        requestShape: { responseFormat: 'json_object', maxCompletionTokens: 4000, toolCount: 0,
          unexpected: 'Do not copy arbitrary fields' }
      }
    }
  };
  const server = web({
    conversation: { list: () => [thread], get: (_id, after) => ({ ...thread, messages: thread.messages.slice(after) }) }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ permissions: ['clipboard-read', 'clipboard-write'] });
  await page.goto(`http://127.0.0.1:${server.address().port}/#conversation/rejected`);
  await page.getByText('Request settings', { exact: true }).click({ timeout: 3000 });
  await page.getByText('Response format JSON object', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Copy diagnostic details' }).click();
  await page.getByText('Copied.').waitFor();
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(clipboard, /HTTP 400 · invalid_prompt/);
  assert.match(clipboard, /Parameter messages/);
  assert.match(clipboard, /req_test_copy/);
  assert.match(clipboard, /Client request ID 33742a79-448e-4fc8-8c41-63c9095c14fa/);
  assert.match(clipboard, /2026-12-23T20:00:00.000Z/);
  assert.match(clipboard, /Completion limit 4000 tokens/);
  assert.match(clipboard, /Tools 0/);
  assert.doesNotMatch(clipboard, /Check the current release|Do not copy arbitrary fields/);
  assert.equal(await page.getByRole('button', { name: 'Retry reply' }).count(), 0);
  thread.status = 'failed';
  thread.error = {
    message: 'The model returned an invalid response.',
    failure: { kind: 'model-response', model: 'gpt-6-luna', clientRequestId: '61faf87a-07a0-4679-9ccc-0265e4b4df35' }
  };
  await page.getByText('Model execution details', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Copy diagnostic details' }).click();
  await page.getByText('Copied.').waitFor();
  const withoutRequestId = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(withoutRequestId, /gpt-6-luna/);
  assert.match(withoutRequestId, /Client request ID 61faf87a-07a0-4679-9ccc-0265e4b4df35/);
  assert.doesNotMatch(withoutRequestId, /^Request ID /m);
  assert.equal(await page.getByRole('button', { name: 'Retry reply' }).count(), 1);
});
