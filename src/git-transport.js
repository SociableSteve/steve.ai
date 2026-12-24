import { setTimeout as delay } from 'node:timers/promises';
import { run } from './process.js';

const explicitDenial = /invalid username or token|authentication failed/i;
const credentialChallenge = /could not read username/i;
const retryableReads = new Set(['ls-remote', 'fetch']);
const networkOperations = new Set(['clone', 'fetch', 'ls-remote', 'push']);

export function gitTransport(remote, { environment = process.env, execute = run } = {}) {
  const github = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/i.test(remote ?? '');
  const token = environment.GH_TOKEN || environment.GITHUB_TOKEN;
  const authorization = token && Buffer.from('x-access-token:' + token).toString('base64');
  const gitEnvironment = { ...environment, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0' };
  for (const key of ['OPENAI_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN']) delete gitEnvironment[key];

  return async function git(args, options) {
    const command = args[0] === '-c' ? args[2] : args[0];
    const forGitHub = github && networkOperations.has(command) && args.includes(remote);
    const useAuthorization = Boolean(forGitHub && authorization);
    const settings = ['-c', 'core.hooksPath=/dev/null'];
    let env = gitEnvironment;
    if (useAuthorization) {
      env = { ...gitEnvironment, STEVE_GIT_AUTHORIZATION: 'Authorization: Basic ' + authorization };
      for (const key of ['GIT_TRACE_CURL', 'GIT_CURL_VERBOSE', 'GIT_TRACE2_CONFIG_PARAMS', 'GIT_TRACE2_ENV_VARS']) delete env[key];
      settings.push('-c', 'credential.helper=', '-c', 'http.followRedirects=false',
        `--config-env=http.${remote}.extraHeader=STEVE_GIT_AUTHORIZATION`);
    } else if (forGitHub) {
      settings.push('-c', 'credential.helper=!gh auth git-credential');
    }
    async function invoke(retrySettings = []) {
      try { return await execute('git', [...settings, ...retrySettings, ...args], { ...options, env }); }
      catch (error) {
        if (useAuthorization) {
          error.message = error.message.replaceAll(token, '[redacted]').replaceAll(authorization, '[redacted]');
        }
        if (forGitHub && (explicitDenial.test(error.message) || credentialChallenge.test(error.message))) {
          error.failure = { kind: 'github-git-authentication', operation: command };
        }
        throw error;
      }
    }

    try { return await invoke(); }
    catch (error) {
      if (!retryableReads.has(command) || error.failure?.kind !== 'github-git-authentication' ||
          explicitDenial.test(error.message) || !credentialChallenge.test(error.message)) throw error;
      await delay(200, undefined, { signal: options?.signal });
      return invoke(['-c', 'http.version=HTTP/1.1']);
    }
  };
}
