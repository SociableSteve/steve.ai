import assert from 'node:assert/strict';
import test from 'node:test';
import { runCommand } from '../src/command.ts';

const options = { cwd: process.cwd(), timeoutMs: 3000 };

test('command output is bounded and reported as a failure', async () => {
  const limit = 10 * 1024 * 1024;
  const command = `"${process.execPath}" -e "process.stdout.write(Buffer.alloc(${limit + 1}, 120))"`;
  let displayedBytes = 0;
  const result = await runCommand(command, {
    ...options,
    onOutput: (chunk) => { displayedBytes += chunk.length; },
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.error, 'stdout exceeded 10 MiB');
  assert.equal(result.stdout.length, limit);
  assert.equal(displayedBytes, limit);
  assert.equal(result.stderr, '');
});

test('a background job does not hold command output open after shell exit', { skip: process.platform === 'win32' }, async () => {
  const result = await runCommand('sleep 30 & echo finished', options);
  assert.deepEqual(result, { exitCode: 0, stdout: 'finished\n', stderr: '' });
});
