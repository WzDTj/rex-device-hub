import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import sharp from 'sharp';

// This is the WebSocket server dependency of the pinned Hub. The runtime client
// uses Node's built-in WebSocket with the same auth subprotocol as Expo's UI.
const require = createRequire(import.meta.url);
const { WebSocketServer } = createRequire(require.resolve('expo-device-hub/package.json'))('ws');
const udid = '64EE85CC-04AE-488B-891C-54784265918C';
const token = 'test-session-token';
const device = { id: udid, name: 'iPhone', platform: 'ios', booted: true };

async function fixture(t, options = {}) {
  const messages = [], requests = [];
  const ws = new WebSocketServer({ noServer: true });
  const server = http.createServer((request, res) => {
    requests.push(request.url);
    if (request.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(401).end(); return;
    }
    if (request.url === '/api/devices') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ simulators: [device, { ...device, id: udid.replace(/^6/, '7'), booted: false }], emulators: [{platform:'android'}], errors: [] }));
    } else if (request.url === '/vendor/serve-sim/helper/' + udid + '/stream.mjpeg') {
      if (options.stream) return options.stream(res);
      res.writeHead(503).end();
    } else res.writeHead(404).end();
  });
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/vendor/serve-sim/helper/ws?device=' + udid ||
        request.headers['sec-websocket-protocol'] !== 'serve-sim.token.' + token) {
      socket.destroy(); return;
    }
    ws.handleUpgrade(request, socket, head, peer => {
      peer.on('error', () => {});
      peer.send(Buffer.from([131])); // serve-sim input admission
      if (options.screen) peer.send(encode(130, options.screen));
      peer.on('message', frame => {
        const tag = frame[0], payload = JSON.parse(frame.subarray(1));
        messages.push([tag, payload]);
        if (tag === 17 || tag === 18) peer.send(encode(tag + 128, { requestId:payload.requestId, ok:options.ack ?? true }));
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const peer of ws.clients) peer.terminate();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    ws.close();
  });
  return { hubUrl:'http://127.0.0.1:' + server.address().port, token, messages, requests };
}

const encode = (tag, payload) => Buffer.concat([Buffer.from([tag]),Buffer.from(JSON.stringify(payload))]);

test('discovers shutdown and booted iOS devices, not emulators, with Bearer auth', async t => {
  const { listDevices } = await import('../src/ios.mjs');
  const f = await fixture(t);
  const list = await listDevices(f);
  assert.deepEqual(list, [device, { ...device, id:udid.replace(/^6/,'7'), booted:false }]);
  await assert.rejects(listDevices({ ...f, token:'wrong' }), /401/);
  await assert.rejects(listDevices({ ...f, hubUrl:'http://192.0.2.1' }), /loopback/);
});

test('refuses a shutdown simulator without boot or capture', async t => {
  const { connectDevice } = await import('../src/ios.mjs');
  const f = await fixture(t);
  await assert.rejects(connectDevice({ ...f, device:{ ...device, id:udid.replace(/^6/,'7'), booted:false } }), /booted|running/i);
  assert.ok(f.requests.every(path => path === '/api/devices'));
});

test('decodes split, length-delimited MJPEG into resized PNG; stops on close', async t => {
  const { connectDevice } = await import('../src/ios.mjs');
  const jpeg = await sharp({create:{width:32,height:48,channels:3,background:'#1265ac'}}).jpeg().toBuffer();
  const header = Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' + jpeg.length + '\r\n\r\n');
  const f = await fixture(t, { stream(res) {
    res.writeHead(200,{'content-type':'multipart/x-mixed-replace; boundary=frame'});
    res.write(header.subarray(0,7));
    setImmediate(() => {
      res.write(Buffer.concat([header.subarray(7),jpeg.subarray(0,3)]));
      setImmediate(() => res.write(Buffer.concat([jpeg.subarray(3),Buffer.from('\r\n')])));
    });
  } });
  const connection = await connectDevice({ ...f, device, fps:10, maxDimension:24 });
  t.after(() => connection.close());
  const frames = connection.frames(new AbortController().signal)[Symbol.asyncIterator]();
  const first = await frames.next();
  const metadata = await sharp(first.value).metadata();
  assert.deepEqual([metadata.format,metadata.width,metadata.height], ['png',16,24]);
  const blocked = frames.next();
  await connection.close();
  assert.equal((await blocked).done,true);
});

test('touch events, keyboard and Unicode text use confirmed native input over the authorized websocket', async t => {
  const { connectDevice } = await import('../src/ios.mjs');
  const f = await fixture(t);
  const connection = await connectDevice({ ...f, device });
  try {
    for (const type of ['down','move','up']) await connection.sendInput({type,x:.25,y:.65});
    await connection.sendInput({type:'key',key:'Enter'});
    await connection.sendInput({type:'text',text:'你好 👋'});
    const gestures=f.messages.filter(([tag]) => tag===3);
    assert.deepEqual(gestures.map(([,p]) => [p.type,p.x,p.y]), [
      ['begin',.25,.65], ['move',.25,.65], ['end',.25,.65],
    ]);
    assert.deepEqual(f.messages.filter(([tag])=>tag===6).map(([,p])=>[p.type,p.usage]),[['down',40],['up',40]]);
    assert.equal(f.messages.find(([tag])=>tag===18)[1].text,'你好 👋');
    await assert.rejects(connection.sendInput({type:'down',x:3,y:0}), /coordinate/i);
    await assert.rejects(connection.sendInput({type:'key',key:'not-a-key'}), /unsupported/i);
  } finally { await connection.close(); }
});

test('native clipboard rejection propagates rather than pretending the text was entered', async t => {
  const { connectDevice } = await import('../src/ios.mjs');
  const f=await fixture(t,{ack:false});
  const connection=await connectDevice({...f,device});
  try { await assert.rejects(connection.sendInput({type:'text',text:'test'})); }
  finally { await connection.close(); }
});

test('portrait raw framebuffer rotates for a landscape display, and taps match the image', async t => {
  const {connectDevice}=await import('../src/ios.mjs');
  const jpeg=await sharp({create:{width:10,height:18,channels:3,background:'red'}}).jpeg().toBuffer();
  const f=await fixture(t,{screen:{width:100,height:180,orientation:'landscape_left'},stream(res){
    res.writeHead(200,{'content-type':'multipart/x-mixed-replace; boundary=frame'});
    res.write(Buffer.concat([Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: '+jpeg.length+'\r\n\r\n'),jpeg,Buffer.from('\r\n')]));
  }});
  const conn=await connectDevice({...f,device});
  const abort=new AbortController(), iter=conn.frames(abort.signal)[Symbol.asyncIterator]();
  try {
    const meta=await sharp((await iter.next()).value).metadata();
    assert.deepEqual([meta.width,meta.height],[18,10]);
    await conn.sendInput({type:'down',x:.2,y:.3}); await conn.sendInput({type:'up',x:.2,y:.3});
    assert.deepEqual(f.messages.filter(([tag])=>tag===3).map(([,p])=>[p.type,p.x,p.y]),[
      ['begin',.3,.8],['end',.3,.8],
    ]);
    const pending=iter.next();abort.abort();assert.equal((await pending).done,true);
  } finally { await iter.return(); await conn.close(); }
});

test('slow consumer gets latest frame rather than playing stale frames', async t => {
  const {connectDevice}=await import('../src/ios.mjs');
  async function image(color){
    const jpeg=await sharp({create:{width:10,height:12,channels:3,background:color}}).jpeg().toBuffer();
    return Buffer.concat([Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: '+jpeg.length+'\r\n\r\n'),jpeg,Buffer.from('\r\n')]);
  }
  const [red,green,blue]=await Promise.all(['red','green','blue'].map(image));
  let writer;
  const f=await fixture(t,{stream(res){
    writer=res;
    writer.writeHead(200,{'content-type':'multipart/x-mixed-replace; boundary=frame'});writer.write(red);
  }});
  const conn=await connectDevice({...f,device,fps:15});
  const iter=conn.frames()[Symbol.asyncIterator]();
  try {
    await iter.next();
    writer.write(Buffer.concat([green,blue]));
    const pixel=await sharp((await iter.next()).value).raw().toBuffer();
    assert.ok(pixel[2]>200 && pixel[1]<20);
  } finally { await iter.return(); await conn.close(); }
});
