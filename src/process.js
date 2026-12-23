import { execFile } from 'node:child_process';

export function run(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 120_000, maxBuffer: 1024 * 1024, ...options },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout.trim());
        const detail = (stderr || stdout || error.message).trim().slice(0, 4000);
        reject(Object.assign(new Error(`${file} exited with ${error.code ?? error.signal}: ${detail}`), {
          code: error.code, signal: error.signal
        }));
      });
  });
}
