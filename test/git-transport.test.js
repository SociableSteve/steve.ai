import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gitTransport } from '../src/git-transport.js';

const remote = 'https://github.com/example/project.git';
const token = 'fixture-github-token';

test('an explicit GitHub token reaches only remote Git operations on the configured repository', async () => {
  const calls = [];
  const git = gitTransport(remote, {
    environment: { GH_TOKEN: token, OPENAI_API_KEY: 'not-needed', GIT_TRACE_CURL: '1' },
    execute: (file, args, options) => calls.push({ file, args, options })
  });
  await git(['clone', '--', remote, '/fixture']);
  await git(['-c', 'http.version=HTTP/1.1', 'clone', '--', remote, '/fixture']);
  await git(['ls-remote', '--exit-code', remote, 'refs/heads/main'], { timeout: 15_000 });
  await git(['push', '--', remote, 'head:refs/heads/factory/example']);
  await git(['fetch', '--no-tags', '--', remote, 'refs/pull/1/head']);
  await git(['fetch', '--', 'https://github.com/example/another.git', 'main']);
  await git(['remote', 'add', 'origin', remote]);
  const expected = 'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64');
  for (const call of calls.slice(0, 5)) {
    assert.equal(call.file, 'git');
    assert.ok(call.args.includes(`--config-env=http.${remote}.extraHeader=STEVE_GIT_AUTHORIZATION`));
    assert.ok(call.args.includes('http.followRedirects=false'));
    assert.ok(call.args.includes('credential.helper='));
    assert.equal(call.options.env.STEVE_GIT_AUTHORIZATION, expected);
    assert.equal(call.options.env.GIT_TRACE_CURL, undefined);
    assert.ok(call.args.every(argument => !argument.includes(token) && !argument.includes(expected)));
  }
  for (const { args, options } of calls.slice(5)) {
    assert.ok(!args.some(argument => argument.includes('extraHeader')));
    assert.equal(options.env.STEVE_GIT_AUTHORIZATION, undefined);
    assert.equal(options.env.OPENAI_API_KEY, undefined);
    assert.equal(options.env.GH_TOKEN, undefined);
  }
  assert.equal(calls[2].options.timeout, 15_000);
});

test('Git retains the CLI credential helper without an explicit token and redacts authenticated errors', async () => {
  const fallback = gitTransport(remote, {
    environment: {},
    execute(_file, args, { env }) {
      assert.ok(args.includes('credential.helper=!gh auth git-credential'));
      assert.equal(env.STEVE_GIT_AUTHORIZATION, undefined);
    }
  });
  await fallback(['fetch', '--', remote, 'main']);
  const explicit = gitTransport(remote, {
    environment: { GITHUB_TOKEN: token },
    execute(_file, _args, { env }) {
      throw Object.assign(new Error(`Authentication failed for ${token} and ${env.STEVE_GIT_AUTHORIZATION}`), { code: 128 });
    }
  });
  await assert.rejects(explicit(['push', '--', remote, 'main']), {
    message: 'Authentication failed for [redacted] and Authorization: Basic [redacted]', code: 128,
    failure: { kind: 'github-git-authentication', operation: 'push' }
  });
});

test('one credential challenge retries a scoped target read with the same authority', async () => {
  const calls = [];
  const git = gitTransport(remote, {
    environment: { GH_TOKEN: token },
    execute(_file, args, { env }) {
      calls.push({ args, auth: env.STEVE_GIT_AUTHORIZATION });
      if (calls.length === 1) throw new Error("fatal: could not read Username for 'https://github.com': terminal prompts disabled");
      return 'verified-target';
    }
  });
  assert.equal(await git(['ls-remote', '--exit-code', '--', remote, 'refs/heads/main']), 'verified-target');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].auth, calls[1].auth);
  assert.deepEqual(calls[0].args.slice(-5), calls[1].args.slice(-5));
  assert.ok(calls[1].args.includes('http.version=HTTP/1.1'));
});

test('a definitive auth denial is reported immediately and a failed challenge retries only once', async () => {
  let calls = 0;
  let ambiguous = false;
  const git = gitTransport(remote, {
    environment: {},
    execute() {
      calls++;
      throw new Error(ambiguous ? 'fatal: could not read Username' : 'Invalid username or token; fatal: could not read Username');
    }
  });
  const args = ['fetch', '--no-tags', '--', remote, 'refs/heads/main'];
  await assert.rejects(git(args), { failure: { kind: 'github-git-authentication', operation: 'fetch' } });
  assert.equal(calls, 1);
  ambiguous = true;
  await assert.rejects(git(args), { failure: { kind: 'github-git-authentication', operation: 'fetch' } });
  assert.equal(calls, 3);
});
