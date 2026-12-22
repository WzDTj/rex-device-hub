import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { createTerminal } from '../src/terminal.mjs';

const esc = '\x1b', csi = esc + '[';
function png(width = 80, height = 160, size = 33, byte = 0) {
  const b = Buffer.alloc(size, byte);
  Buffer.from('89504e470d0a1a0a0000000d49484452','hex').copy(b);
  b.writeUInt32BE(width,16); b.writeUInt32BE(height,20);
  return b; // renderer reads only the IHDR, then transmits source bytes unchanged
}
function rig({ manual = false, raw = false } = {}) {
  const chunks = [], events = [], held = [];
  const input = new PassThrough();
  Object.assign(input,{isTTY:true, isRaw:raw, setRawMode(v) { this.isRaw = v; }});
  const output = new Writable({highWaterMark:128, write(bytes, _enc, done) {
    chunks.push(bytes.toString()); if (manual && bytes.includes(Buffer.from('a=T'))) held.push(done); else done();
  }});
  Object.assign(output,{isTTY:true, columns:80, rows:20});
  const r = {input,output,chunks,events,held,quit:0};
  r.terminal = createTerminal({input,output,onInput:e=>events.push(e),onQuit:()=>r.quit++});
  r.feed = b=>input.write(b); r.contents = ()=>chunks.join('');
  return r;
}
function graphics(text) {
  return [...text.matchAll(/\x1b_G([^;\x1b]+);([^\x1b]*)\x1b\\/g)].map(m=>({
    k:Object.fromEntries(m[1].split(',').map(it=>it.split('='))), payload:m[2]
  }));
}

test('places complete Kitty PNGs, chunks and deletes only its own image IDs; restores terminal once',async t=>{
  const r=rig(); t.after(()=>r.terminal.close());
  assert.equal(r.input.isRaw,true);
  const frames=[png(80,160,8500,19),png(80,160,350,37)];
  for (const f of frames) await r.terminal.render(f);
  r.terminal.close(); r.terminal.close();
  const out=r.contents(), g=graphics(out), data=g.filter(x=>x.k.a!=='d');
  assert.match(out,/\x1b\[\?1049h/); assert.match(out,/\x1b\[1;31H/);
  assert.equal(out.split('?1049l').length,2); assert.equal(r.input.isRaw,false);
  const heads=data.filter(x=>x.k.a==='T'); assert.equal(heads.length,2);
  assert.equal(heads[0].k.f,'100'); assert.equal(heads[0].k.c,'20'); assert.equal(heads[0].k.r,'20');
  const ids=new Set(heads.map(x=>x.k.i)); assert.equal(ids.size,2);
  assert.ok(data.every(x=>x.payload.length<=4096));
  let parts=[],decoded=[]; for(const x of data){parts.push(x.payload);if(x.k.m==='0'){decoded.push(Buffer.from(parts.join(''),'base64'));parts=[];}}
  assert.deepEqual(decoded,frames);
  const dels=g.filter(x=>x.k.a==='d'); assert.ok(dels.length>=2);
  assert.ok(dels.every(x=>x.k.d==='I'&&ids.has(x.k.i))); // no global image deletion
});

test('maps SGR drag to its drawn rectangle, ignores bars and clamps release sent outside',async t=>{
  const r=rig(); t.after(()=>r.terminal.close()); await r.terminal.render(png());
  r.feed(csi+'<0;1;1M'+csi+'<0;1;1m'); // in left margin
  r.feed(csi+'<0;31;1M'+csi+'<32;'); r.feed('41;11M'+csi+'<0;80;20m');
  assert.deepEqual(r.events.map(x=>x.type),['down','move','up']);
  assert.ok(r.events[0].x<0.05&&r.events[0].y<0.05);
  assert.ok(r.events[1].x>0.49&&r.events[1].x<0.56);assert.equal(r.events[2].x,1);
});

test('fragmented UTF-8, arrow keys and paste stay distinct; q types, Ctrl+C / Ctrl+Q quit',async t=>{
  for(const stop of ['\x03','\x11']) {
    const r=rig({raw:true}); t.after(()=>r.terminal.close());
    const txt=Buffer.from('棋'); r.feed(txt.subarray(0,1));r.feed(txt.subarray(1));r.feed('q');
    r.feed(csi);r.feed('A\r');r.feed(csi+'200~abc\n');r.feed('q'+csi+'201~');
    r.feed(stop);r.terminal.close();
    assert.deepEqual(r.events,[
      {type:'text',text:'棋'},{type:'text',text:'q'},{type:'key',key:'up'},{type:'key',key:'enter'},
      {type:'text',text:'abc\nq'}
    ]);assert.equal(r.quit,1);assert.equal(r.input.isRaw,true);
  }
});

test('reflows the last image on resize even without a new frame; handles cell-size reports',async t=>{
  const r=rig();t.after(()=>r.terminal.close());await r.terminal.render(png());
  r.output.columns=12;r.output.rows=16;r.output.emit('resize');await tick();await tick();
  let last=graphics(r.contents()).filter(x=>x.k.a==='T').at(-1);
  assert.deepEqual([last.k.c,last.k.r],['12','12']);
  r.feed(csi+'6;10;10t');await tick();await tick();
  last=graphics(r.contents()).filter(x=>x.k.a==='T').at(-1);assert.deepEqual([last.k.c,last.k.r],['8','16']);
  assert.deepEqual(r.events,[]);
});

test('bounded renderer skips stale queued frames, preserves order and waits for slow writes',async t=>{
  const r=rig({manual:true}); t.after(()=>{while(r.held.length)r.held.shift()();r.terminal.close();});
  const imgs=[20,21,22].map(v=>png(80,160,300,v));let finished=false;
  const p0=r.terminal.render(imgs[0]).then(()=>{finished=true});const p1=r.terminal.render(imgs[1]);const p2=r.terminal.render(imgs[2]);
  await tick();assert.equal(r.held.length,1);assert.equal(finished,false);
  r.held.shift()();await tick();assert.equal(r.held.length,1);r.held.shift()();
  await Promise.all([p0,p1,p2]);const data=graphics(r.contents()).filter(x=>x.k.a==='T');
  assert.deepEqual(data.map(x=>Buffer.from(x.payload,'base64')),[imgs[0],imgs[2]]);
  await assert.rejects(r.terminal.render(Buffer.from('not PNG')),/PNG/i);
});

test('closing a stalled render resolves waiters and does not paint queued frames',async()=>{
  const r=rig({manual:true});
  const a=r.terminal.render(png()), b=r.terminal.render(png(90,180));
  await tick();r.terminal.close();await Promise.all([a,b]);assert.equal(r.input.isRaw,false);
  r.held.shift()();await tick();
  assert.equal(graphics(r.contents()).filter(x=>x.k.a==='T').length,1);
});

test('a failed terminal write rejects the active frame and restores raw mode without uncaught errors',async()=>{
  const r=rig({manual:true});const p=r.terminal.render(png());
  await tick();r.held.shift()(new Error('lost terminal'));
  await assert.rejects(p,/lost terminal/);await tick();
  assert.equal(r.quit,1);assert.equal(r.input.isRaw,false);
});

test('enables pixel mouse reports only after confirming the capability and cell dimensions',async t=>{
  const r=rig();t.after(()=>r.terminal.close());await r.terminal.render(png());
  r.feed(csi+'?1016;2$y');assert.ok(!r.contents().includes('?1016h'));
  r.feed(csi+'6;16;8t');assert.match(r.contents(),/\?1016h/);
  r.feed(csi+'<0;321;161M'+csi+'<0;321;161m');
  assert.deepEqual(r.events.map(e=>e.type),['down','up']);
  assert.ok(Math.abs(r.events[0].x-.5)<.01&&Math.abs(r.events[0].y-.5)<.01);
});
