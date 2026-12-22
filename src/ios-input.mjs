// Expo Device Hub 0.29 / serve-sim: binary HID frames (one tag byte + UTF-8
// JSON). Use its input-admission and completion messages, not a shell or a
// guessed HTTP tap endpoint. Tokens never appear in a URL.
const ACCEPT = 131, SCREEN = 130, BARRIER = 17, PASTE = 18;
const encoder = (tag, payload) => Buffer.concat([Buffer.from([tag]), Buffer.from(JSON.stringify(payload))]);
const usages = new Map(Object.entries({
  enter:40, return:40, escape:41, esc:41, backspace:42, tab:43, space:44,
  pageup:75, delete:76, end:77, pagedown:78, right:79, left:80, down:81, up:82,
  arrowright:79, arrowleft:80, arrowdown:81, arrowup:82,
}));
const rotation = {landscape_left:90,landscape_right:270,portrait_upside_down:180};
const deviceRotation = {portrait:0,pud:180,'landscape-left':270,'landscape-right':90};

// The capture can be a raw portrait surface even while SpringBoard is rotated.
// Rotate the raster once, and apply the inverse transform to incoming touches.
export function angleForScreen(s) {
  if (!s) return 0;
  if (s.deviceOrientation !== undefined) {
    const desired = deviceRotation[s.deviceOrientation] ?? rotation[s.screenOrientation] ?? 0;
    const native = rotation[s.screenOrientation] ?? (s.width > s.height ? desired : 0);
    const baked = s.framesUpright || (s.width > s.height && native % 180) ? native : 0;
    return (desired - baked + 360) % 360;
  }
  const angle = rotation[s.orientation] ?? 0;
  return s.framesUpright || (angle % 180 && s.width > s.height) ? 0 : angle;
}
function rawPoint(x,y,angle) {
  if (![x,y].every(n=>Number.isFinite(n)&&n>=0&&n<=1)) throw new Error('Touch coordinates must be in [0, 1].');
  if (angle === 90) return {x:y,y:1-x};
  if (angle === 180) return {x:1-x,y:1-y};
  if (angle === 270) return {x:1-y,y:x};
  return {x,y};
}

export async function openInput(url,token,signal) {
  signal.throwIfAborted();
  if (!/^[a-zA-Z0-9._~-]+$/.test(token)) throw new Error('Expected a Hub session token.');
  const ws = new WebSocket(url, 'serve-sim.token.' + token);
  ws.binaryType = 'arraybuffer';
  let screen, nextId = 0, failure;
  const pending = new Map(), admitted = Promise.withResolvers();
  const onAbort = () => stop(signal.reason ?? new Error('Closed simulator connection.'));
  const stop = err => {
    failure ??= err;
    admitted.reject(failure);
    for (const request of pending.values()) request.reject(failure);
    if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.close();
    signal.removeEventListener('abort',onAbort);
  };
  ws.addEventListener('error', () => stop(new Error('Could not reach the local simulator input socket.')));
  ws.addEventListener('close', ev => stop(new Error('Simulator input disconnected (' + ev.code + ').')));
  ws.addEventListener('message', ev => {
    const frame = Buffer.from(ev.data);
    if (frame[0] === ACCEPT) return admitted.resolve();
    if (frame[0] !== SCREEN && frame[0] !== 145 && frame[0] !== 146) return;
    let body;
    try { body=JSON.parse(frame.subarray(1).toString()); } catch { return; }
    if (frame[0] === SCREEN) { screen=body; return; }
    const job = pending.get(body?.requestId);
    if (!job || job.tag + 128 !== frame[0]) return;
    if (body.ok === true) job.resolve();
    else job.reject(new Error(frame[0] === 146 ? 'Simulator rejected paste.' : 'Simulator rejected input.'));
  });
  signal.addEventListener('abort',onAbort,{once:true});
  const timer = setTimeout(() => stop(new Error('Timed out waiting for simulator input admission.')),15000);
  try { await admitted.promise; } finally { clearTimeout(timer); }

  function transmit(tag,payload) {
    if (failure) throw failure;
    if (ws.readyState !== WebSocket.OPEN) throw new Error('Simulator input socket is closed.');
    if (ws.bufferedAmount > 256 * 1024) throw new Error('Simulator input queue is full.');
    ws.send(encoder(tag,payload));
  }
  async function confirmed(tag,data={}) {
    const id=++nextId, job={tag,...Promise.withResolvers()};
    pending.set(id,job);
    const timer=setTimeout(()=>job.reject(new Error('Simulator input acknowledgement timed out.')),10000);
    try { transmit(tag,{...data,requestId:id}); await job.promise; }
    finally { clearTimeout(timer); pending.delete(id); }
  }
  return {
    get angle() { return angleForScreen(screen); },
    close() { stop(new Error('Simulator connection closed.')); },
    async send(event, angle) {
      if (failure) throw failure;
      if (screen?.inputUnavailable) throw new Error('Simulator native input is unavailable.');
      if (!event || typeof event !== 'object') throw new Error('Invalid simulator input.');
      if (['down','move','up'].includes(event.type)) {
        const phase={down:'begin',move:'move',up:'end'}[event.type];
        transmit(3,{type:phase,...rawPoint(event.x,event.y,angle)});
        // Do not serialize each move through a round trip. A barrier after
        // release confirms all prior queued touch events completed.
        if (event.type==='up') await confirmed(BARRIER);
        return;
      }
      if (event.type==='text') {
        if (typeof event.text!=='string' || Buffer.byteLength(event.text)>65536) throw new Error('Text must be at most 64 KiB.');
        if (event.text) await confirmed(PASTE,{text:event.text});
        return;
      }
      if (event.type==='key' && typeof event.key==='string') {
        const key=event.key.toLowerCase();
        if (key==='home' || key==='recents') {
          transmit(4,{button:key==='home'?'home':'app_switcher'}); return;
        }
        const usage=usages.get(key);
        if (!usage) throw new Error('Unsupported iOS key: '+event.key);
        if (screen?.keyboardUnavailable) throw new Error('Simulator keyboard is unavailable.');
        transmit(6,{type:'down',usage}); transmit(6,{type:'up',usage});
        await confirmed(BARRIER);
        return;
      }
      throw new Error('Unsupported iOS input event.');
    }
  };
}
