import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// Accept only the line written by the pinned local CLI, never a user-supplied URL.
export function parseLocalLine(line) {
  const lineMatch = /^\s*Local:\s+(\S+)\s*$/.exec(line);
  if (!lineMatch) return null;
  let url;
  try { url = new URL(lineMatch[1]); } catch { /* rejected below */ }
  const token = url?.searchParams.get('token');
  if (!url || url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname)
      || !url.port || url.username || url.password || url.pathname !== '/' || !token) {
    throw new Error('Expo Device Hub did not provide an authenticated loopback URL.');
  }
  return { hubUrl: 'http://127.0.0.1:' + url.port, token };
}

export async function startHub({
  fps = 10, maxDimension = 640, signal,
  spawnProcess = spawn, startupMs = 20_000, stopMs = 6_000,
} = {}) {
  signal?.throwIfAborted();
  const cli = require.resolve('expo-device-hub/dist/server/cli.mjs');
  // Expo writes a discovery file containing this short-lived token. Isolate that
  // file from unrelated Expo sessions and remove it even after a startup failure.
  const stateDir = await mkdtemp(join(tmpdir(), 'rex-device-hub-'));
  let child, close;
  try {
    signal?.throwIfAborted();
    child = spawnProcess(process.execPath, [cli, '--port', '0', '--host', '127.0.0.1',
      '--require-token', '--platform', 'ios', '--transport', 'mjpeg', '--video-fps',
      String(fps), '--max-dimension', String(maxDimension)], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, EXPO_DEVICE_HUB_STATE_DIR: stateDir },
    });
    let exited = false;
    const closed = new Promise(resolve => {
      const done = (code, endSignal) => { exited = true; resolve({ code, signal: endSignal }); };
      child.once('close', done);
      child.on('error', () => { if (!child.pid) done(null, null); });
    });
    let closing;
    close = () => closing ??= (async () => {
      if (!exited) {
        child.kill('SIGTERM');
        const timer = setTimeout(() => { if (!exited) child.kill('SIGKILL'); }, stopMs);
        try { await closed; } finally { clearTimeout(timer); }
      }
      await rm(stateDir, { recursive: true, force: true });
    })();
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let timer, onAbort;
    try {
      const endpoint = await new Promise((resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) return onAbort();
        timer = setTimeout(() => reject(new Error('Timed out starting Expo Device Hub. Check the local Xcode installation.')), startupMs);
        closed.then(({ code, signal: endSignal }) => reject(new Error(
          'Expo Device Hub exited before it was ready (' + (endSignal || code || 'no endpoint') + ').')));
        lines.on('line', line => {
          try { const e = parseLocalLine(line); if (e) resolve(e); } catch (err) { reject(err); }
        });
      });
      return { ...endpoint, close, closed };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      lines.close();
      child.stdout.resume();  // Drain subsequent output without logging the capability token.
    }
  } catch (err) {
    if (close) await close();
    else await rm(stateDir, { recursive: true, force: true });
    throw err;
  }
}
