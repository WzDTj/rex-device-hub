#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { startHub } from './hub.mjs';

const platforms = ['ios', 'android'];
export const help = `rex-device-hub [ios|android] [device-id]
rex-device-hub --list [ios|android]

Show and control an already running simulator/emulator in a Rex terminal pane.
  -l, --list              List local devices, without starting one
      --fps N             Target frame rate (1–60; default 10)
      --max-dimension N   Longest frame edge in pixels (64–4096; default 640)
  -h, --help              Show this help
Quit with Ctrl+C or Ctrl+Q. No network port needs to be opened on your router.`;

export function parseOptions(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, list: { type: 'boolean', short: 'l' },
    fps: { type: 'string' }, 'max-dimension': { type: 'string' },
  } });
  const [platform, id] = positionals;
  if (positionals.length > 2 || (platform && !platforms.includes(platform)) || (values.list && id)) {
    throw new Error('Usage: rex-device-hub [--list] [ios|android] [device-id]. Try --help.');
  }
  const integer = (key, low, high, fallback) => {
    if (values[key] === undefined) return fallback;
    const raw = values[key], n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < low || n > high)
      throw new Error('--' + key + ' must be an integer from ' + low + ' to ' + high + '.');
    return n;
  };
  return { help: !!values.help, list: !!values.list, platform, id, fps: integer('fps', 1, 60, 10),
    maxDimension: integer('max-dimension', 64, 4096, 640) };
}

function message(error) {
  return String(error?.message ?? error).replace(/([?&]token=|Bearer\s+)[^\s&)'"]+/gi, '$1[redacted]')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}
const cell = value => String(value).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
const descriptor = d => `${d.platform}\t${d.booted ? 'running' : 'stopped'}\t${cell(d.id)}\t${cell(d.name)}`;
const load = p => import(p === 'ios' ? './ios.mjs' : './android.mjs');

async function untilAbort(task, signal) {
  // Attach both handlers before checking the signal: a late rejection must be consumed.
  let handler;
  const stopped = new Promise((_, reject) => {
    handler = () => reject(signal.reason);
    signal.addEventListener('abort', handler, { once: true });
    if (signal.aborted) handler();
  });
  try { return await Promise.race([task, stopped]); }
  finally { signal.removeEventListener('abort', handler); }
}

async function select(devices, id, input, output, signal, interrupt) {
  if (id) {
    const found = devices.find(d => d.id === id);
    if (!found) throw new Error('Device ID not found. Use --list to see the IDs on this Mac.');
    if (!found.booted) throw new Error('Device is stopped. Start it in Simulator or Android Studio first.');
    return found;
  }
  const booted = devices.filter(d => d.booted);
  if (!booted.length) throw new Error('No running device. Start an iOS Simulator or Android Emulator on the Mac first.');
  if (booted.length === 1) return booted[0];
  if (!input.isTTY || !output.isTTY) throw new Error('Several devices are running. Specify a platform and device ID from --list.');
  output.write(booted.map((d, i) => (i + 1) + '. ' + descriptor(d)).join('\n') + '\n');
  const rl = createInterface({ input, output });
  rl.on('SIGINT', interrupt);
  try {
    const answer = (await rl.question('Choose a device [1–' + booted.length + ']: ', { signal })).trim();
    if (!/^\d+$/.test(answer) || !booted[Number(answer) - 1]) throw new Error('No such device number.');
    return booted[Number(answer) - 1];
  } finally { rl.removeListener('SIGINT', interrupt); rl.close(); }
}

// Never accumulate an unbounded queue of old drag positions over a slow connection.
function inputQueue(session, stop, signal) {
  const events = [];
  let busy = false;
  return event => {
    if (signal.aborted) return;
    if (event.type === 'move' && events.at(-1)?.type === 'move') events[events.length - 1] = event;
    else if (events.length < 32) events.push(event);
    else if (event.type === 'move') return;
    else {
      const stale = events.findIndex(e => e.type === 'move');
      if (stale < 0) return stop(new Error('Input is backed up. Reconnect to the device and try again.'));
      events.splice(stale, 1); events.push(event);
    }
    if (busy) return;
    busy = true;
    (async () => {
      try { while (!signal.aborted && events.length) await session.sendInput(events.shift()); }
      catch (err) { stop(err); }
      finally { busy = false; if (signal.aborted) events.length = 0; }
    })();
  };
}

export async function runCli(argv, {
  input = process.stdin, output = process.stdout, error = process.stderr, signals = process,
  openHub = startHub, loadBackend = load,
  loadTerminal = () => import('./terminal.mjs'),
} = {}) {
  const opts = parseOptions(argv);
  if (opts.help) { output.write(help + '\n'); return 0; }
  const control = new AbortController(), { signal } = control;
  let failure, exitCode = 0, hub, hubPending, session, sessionPending, term, sessionClosing;
  const stop = (err, code = 0) => {
    if (signal.aborted) return;
    failure = err; exitCode = code;
    control.abort(err ?? new Error('Session finished.'));
  };
  const onQuit = err => stop(err);
  const onEnd = () => stop();
  const onError = err => stop(err);
  const handlers = [['SIGINT', () => stop(null, 130)], ['SIGTERM', () => stop(null, 143)], ['SIGHUP', () => stop(null, 129)]];
  for (const [s, fn] of handlers) signals.on(s, fn);
  // Non-TTY stdin may already be closed for --list, which does not use input.
  if (!opts.list) { input.on('end', onEnd); input.on('error', onError); }
  output.on('close', onEnd); output.on('error', onError);
  const closeSession = () => {
    if (session) sessionClosing ??= Promise.resolve().then(() => session.close());
    return sessionClosing;
  };
  const getHub = () => hubPending ??= openHub({ fps: opts.fps, maxDimension: opts.maxDimension, signal })
    .then(h => { hub = h; return h; });
  const connections = new Map();
  try {
    const target = opts.platform ? [opts.platform] : platforms;
    const all = await untilAbort(Promise.all(target.map(async p => {
      try {
        const backend = await loadBackend(p);
        signal.throwIfAborted();
        const h = p === 'ios' ? await getHub() : undefined;
        const ctx = h ? { hubUrl: h.hubUrl, token: h.token, signal } : { signal };
        const devices = await backend.listDevices(ctx);
        connections.set(p, { backend, ctx });
        return devices;
      } catch (err) {
        if (signal.aborted || opts.platform) throw err;
        error.write(p + ' unavailable: ' + message(err) + '\n');
        return [];
      }
    })), signal);
    if (!connections.size) throw new Error('No simulator backends available on this Mac.');
    const devices = all.flat();
    if (opts.list) output.write(devices.length ? devices.map(descriptor).join('\n') + '\n' : 'No devices found.\n');
    else {
      const device = await select(devices, opts.id, input, output, signal, () => stop(null, 130));
      if (!input.isTTY || !output.isTTY) throw new Error('Open an interactive Rex pane to view the device (--list works in any shell).');
      const { backend, ctx } = connections.get(device.platform);
      if (device.platform !== 'ios' && hub) await hub.close();
      if (device.platform === 'ios') hub.closed?.then(() => stop(new Error('The local Expo Device Hub stopped.')));
      const { createTerminal } = await loadTerminal();
      signal.throwIfAborted();
      sessionPending = Promise.resolve(backend.connectDevice({ ...ctx, device, fps: opts.fps, maxDimension: opts.maxDimension }))
        .then(s => { session = s; return s; });
      await untilAbort(sessionPending, signal);
      signal.throwIfAborted();
      term = createTerminal({ input, output, onQuit, onInput: inputQueue(session, stop, signal) });
      const display = async () => {
        for await (const png of session.frames(signal)) {
          if (signal.aborted) break;
          await term.render(png);
        }
      };
      await untilAbort(display(), signal);
    }
  } catch (err) { if (!signal.aborted) stop(err); }
  finally {
    // Restore the pane immediately, not after a slow capture process finishes.
    stop();
    const cleanupErrors = [];
    try { term?.close(); } catch (err) { cleanupErrors.push(err); }
    // Adapters receive the same AbortSignal during connection and streaming.
    if (!session && sessionPending) await sessionPending.catch(() => {});
    try { await closeSession(); } catch (err) { cleanupErrors.push(err); }
    if (!hub && hubPending) await hubPending.catch(() => {});
    try { await hub?.close(); } catch (err) { cleanupErrors.push(err); }
    for (const [s, fn] of handlers) signals.removeListener(s, fn);
    input.removeListener('end', onEnd); input.removeListener('error', onError);
    output.removeListener('close', onEnd); output.removeListener('error', onError);
    if (!failure && cleanupErrors.length) failure = cleanupErrors[0];
  }
  if (failure) throw new Error(message(failure));
  return exitCode;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  runCli(process.argv.slice(2)).then(code => { process.exitCode = code; }, err => {
    process.stderr.write('rex-device-hub: ' + message(err) + '\n'); process.exitCode = 1;
  });
}
