import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgents } from '../src/agents.js';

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
