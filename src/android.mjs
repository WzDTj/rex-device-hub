// Host-side Android adapter. The capture/control implementation is Expo's pinned
// serve-emu scrcpy mode, using authorized ADB. No gRPC allowlist or emulator launch flags.
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { execText } from 'expo-device-hub/vendor/serve-emu/dist/exec.js';
import { startScrcpy, waitForDeviceBoot } from 'expo-device-hub/vendor/serve-emu/dist/scrcpy.js';
import { SCRCPY_SERVER_PATH } from 'expo-device-hub/vendor/serve-emu/dist/scrcpy-server.js';
import { prepareDecodableScrcpySession } from 'expo-device-hub/vendor/serve-emu/dist/stream-session.js';
import { decodeFrames } from './android-video.mjs';

const SERIAL = /^emulator-\d+$/;
const JAR_URL = 'https://github.com/Genymobile/scrcpy/releases/download/v4.0/scrcpy-server-v4.0';
// https://raw.githubusercontent.com/Genymobile/scrcpy/v4.0/install_release.sh
const JAR_SHA256 = '84924bd564a1eb6089c872c7521f968058977f91f5ff02514a8c74aff3210f3a';
const SHA = bytes => createHash('sha256').update(bytes).digest('hex');
const keys = new Map(Object.entries({
  enter: 66, return: 66, backspace: 67, delete: 112, tab: 61, space: 62,
  arrowup: 19, up: 19, arrowdown: 20, down: 20, arrowleft: 21, left: 21,
  arrowright: 22, right: 22, escape: 4, esc: 4, back: 4, home: 3, recents: 187,
  end: 123, pageup: 92, pagedown: 93,
}));

async function sdkTool(dir, name) {
  for (const root of [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, join(homedir(), 'Library/Android/sdk')].filter(Boolean)) {
    const path = join(root, dir, name);
    try { await access(path); return path; } catch {}
  }
  return name;
}
async function verifiedJar(signal) {
  const path = SCRCPY_SERVER_PATH;
  try {
    if (SHA(await readFile(path)) !== JAR_SHA256) throw Error('Cached scrcpy v4.0 has an unexpected checksum: ' + path);
    return path;
  } catch (e) { if (e.code !== 'ENOENT') throw e; }

  // Download only the pinned official binary; never execute an unchecked artifact.
  const res = await fetch(JAR_URL, {signal: AbortSignal.any([signal, AbortSignal.timeout(20000)])});
  if (!res.ok) throw Error('scrcpy-server v4.0 download failed (HTTP ' + res.status + '). Expected cache: ' + path);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (SHA(bytes) !== JAR_SHA256) throw Error('scrcpy-server v4.0 download failed checksum validation');
  await mkdir(dirname(path), {recursive:true});
  const tmp = path + '.' + randomUUID() + '.tmp';
  try { await writeFile(tmp, bytes, {flag:'wx'}); await rename(tmp, path); }
  finally { await unlink(tmp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
  return path;
}

function ok(result, command) {
  if (result.error || result.status !== 0) throw Error(command + ': ' + (result.error?.message || result.stderr.trim() || 'failed'));
  return result.stdout.trim();
}
export function inventory(adbDevices, installed, activeNames = new Map()) {
  const result = [], seen = new Set();
  for (const line of adbDevices.split(/\r?\n/)) {
    const [id,state] = line.trim().split(/\s+/);
    if (!SERIAL.test(id)) continue;
    const name = activeNames.get(id) || id;
    result.push({id, name, platform:'android', booted:state === 'device'});
    seen.add(name);
  }
  for (const name of installed.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
    if (!seen.has(name)) result.push({id:'avd:' + name, name, platform:'android', booted:false});
  }
  return result;
}
export async function listDevices({signal} = {}) {
  const [adb, emulator] = await Promise.all([sdkTool('platform-tools','adb'), sdkTool('emulator','emulator')]);
  const [list, avds] = await Promise.all([
    execText(adb, ['devices'], {timeout:5000, signal}),
    execText(emulator, ['-list-avds'], {timeout:5000, signal}),
  ]);
  const text = ok(list, 'adb devices');
  signal?.throwIfAborted();
  const names = new Map();
  await Promise.all(inventory(text, '').filter(d => d.booted).map(async d => {
    const r = await execText(adb, ['-s', d.id, 'emu','avd','name'], {timeout:2500, signal});
    const name = r.stdout.trim().split(/\r?\n/)[0];
    if (r.status === 0 && name && name !== 'OK' && !name.startsWith('KO:')) names.set(d.id, name);
  }));
  signal?.throwIfAborted();
  return inventory(text, avds.status === 0 ? avds.stdout : '', names);
}
export function gestureFor(e) {
  if (['up','move','down'].includes(e?.type)) {
    if (![e.x,e.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) throw Error('Android touch coordinates must be in [0,1]');
    return {type:'touch', action:e.type, x:e.x, y:e.y, pointerId:0};
  }
  if (e?.type === 'key') {
    const keycode = keys.get(String(e.key).toLowerCase());
    if (keycode === undefined) throw Error('Unsupported Android key: ' + e.key);
    return {type:'key', keycode};
  }
  if (e?.type === 'text' && typeof e.text === 'string') {
    if (Buffer.byteLength(e.text) > 300) throw Error('Android text input is limited to 300 UTF-8 bytes per event');
    return {type:'text',text:e.text};
  }
  throw Error('Unsupported Android input');
}

// scrcpy bounds one injectable text packet to 300 bytes. Split pastes at a Unicode
// scalar boundary, retaining order and without partially delivering a UTF-8 character.
function* inputGestures(e) {
  if (e?.type !== 'text' || typeof e.text !== 'string') { yield gestureFor(e); return; }
  let part = '', size = 0;
  for (const ch of e.text) {
    const n = Buffer.byteLength(ch);
    if (size + n > 300) { yield {type:'text',text:part}; part = ''; size = 0; }
    part += ch; size += n;
  }
  if (part) yield {type:'text',text:part};
}

// Adapt Expo packets to the renderer. Frame sizes come from the stream, not from
// terminal geometry or a cached portrait-only size; v4 sends a fresh session on rotation.
export function adaptSession(session, {signal, decode = decodeFrames} = {}) {
  const cancel = new AbortController();
  let size = {width:session.meta.width, height:session.meta.height}, closeTask, reading = false;
  let fatal;
  const fail = info => { fatal = Error(info.message); cancel.abort(fatal); };
  const unregister = session.onFatal(fail);
  const close = () => {
    if (!closeTask) {
      closeTask = Promise.resolve().then(() => session.close());
      signal?.removeEventListener('abort', onAbort); unregister(); cancel.abort();
    }
    return closeTask;
  };
  const onAbort = () => { void close().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, {once:true});
  if (signal?.aborted) onAbort();
  async function* packets(stop) {
    while (!stop.aborted) {
      const p = await session.readFrame();
      if (stop.aborted || !p) break;
      if (p.type === 'session') size = {width:p.width,height:p.height};
      else if (p.type === 'frame') yield p.data;
    }
  }
  return {
    async *frames(external) {
      if (reading) throw Error('Android session already has a frame consumer');
      if (closeTask || external?.aborted) { await close(); return; }
      reading = true;
      const stop = external ? AbortSignal.any([cancel.signal,external]) : cancel.signal;
      // Always unblock readFrame even when the emulator is idle, including on Ctrl+C.
      stop.addEventListener('abort', onAbort, {once:true});
      try {
        yield* decode(packets(stop), stop);
        if (fatal) throw fatal;
      } catch (e) { if (fatal || !stop.aborted) throw fatal ?? e; }
      finally { stop.removeEventListener('abort', onAbort); await close(); }
    },
    async sendInput(event) {
      if (cancel.signal.aborted) throw fatal ?? Error('Android session closed');
      for (const gesture of inputGestures(event)) {
        await session.controls.enqueue(gesture, size).completion;
      }
    },
    close,
  };
}
export async function connectDevice({device, fps = 8, maxDimension = 640, signal} = {}) {
  const serial = typeof device === 'string' ? device : device?.id;
  if (!SERIAL.test(serial) || device?.booted === false) throw Error('Select a running Android emulator; boot the AVD in Android Studio first.');
  if (!Number.isFinite(fps) || fps < 1 || fps > 60) throw Error('Android fps must be 1–60');
  if (!Number.isInteger(maxDimension) || maxDimension < 16 || maxDimension > 4096) throw Error('Android maxDimension must be 16–4096');
  const lifetime = signal ?? new AbortController().signal;
  lifetime.throwIfAborted();
  const adb = await sdkTool('platform-tools','adb');
  const deps = {
    ensureServer: () => verifiedJar(lifetime),
    runAdb: (id,args,o) => execText(adb,['-s',id,...args],{signal:o.signal,timeout:o.timeoutMs}),
    spawnAdb: (id,args) => spawn(adb,['-s',id,...args],{stdio:['ignore','pipe','pipe']}),
  };
  await waitForDeviceBoot({serial, signal:lifetime, timeoutMs:10000}, deps);
  const raw = await startScrcpy({serial, signal:lifetime, maxFps:fps, maxSize:maxDimension,
    repeatFrameMs:Math.max(175,Math.ceil(1000 / fps)), keyFrameInterval:2}, deps);
  const session = await prepareDecodableScrcpySession(raw, lifetime);
  return adaptSession(session,{signal:lifetime});
}
