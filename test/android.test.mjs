import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {Readable} from 'node:stream';
import {inventory, gestureFor, adaptSession} from '../src/android.mjs';
import {decodeFrames, readPngStream} from '../src/android-video.mjs';

test('inventory only includes local Android emulators and deduplicates booted AVDs', () => {
  assert.deepEqual(inventory('List of devices attached\nabc123\tdevice\nemulator-5554\tdevice\n10.0.0.2:5555\tdevice\n', 'API_35\nAndroid_10\n', new Map([['emulator-5554','API_35']])), [
    {id:'emulator-5554',name:'API_35',platform:'android',booted:true},
    {id:'avd:Android_10',name:'Android_10',platform:'android',booted:false},
  ]);
});

test('input becomes Expo normalized gesture, not a shell command', () => {
  assert.deepEqual(gestureFor({type:'down',x:1,y:0}), {type:'touch',action:'down',x:1,y:0,pointerId:0});
  assert.deepEqual(gestureFor({type:'key',key:'Enter'}), {type:'key',keycode:66});
  assert.deepEqual(gestureFor({type:'key',key:'Escape'}), {type:'key',keycode:4});
  assert.deepEqual(gestureFor({type:'text',text:"\n'\";&"}), {type:'text',text:"\n'\";&"});
  assert.throws(()=>gestureFor({type:'move',x:3,y:0}), /coordinates/);
  assert.throws(()=>gestureFor({type:'text',text:'a'.repeat(301)}), /300/);
  assert.throws(()=>gestureFor({type:'key',key:'unsupported'}), /Unsupported/);
});

test('long terminal paste is split on Unicode boundaries; navigation keys map to Android', async () => {
  const pieces=[];
  const ctl=adaptSession({meta:{width:10,height:10},onFatal:()=>()=>{},close:async()=>{},
    controls:{enqueue(gesture){pieces.push(gesture);return {completion:Promise.resolve()};}}});
  const paste='a'.repeat(299) + '棋🤖' + 'b'.repeat(298);
  await ctl.sendInput({type:'text',text:paste});
  assert.equal(pieces.map(p=>p.text).join(''),paste);
  assert.ok(pieces.every(p=>Buffer.byteLength(p.text)<=300));
  assert.deepEqual(['end','pageup','pagedown'].map(key=>gestureFor({type:'key',key}).keycode), [123,92,93]);
  await ctl.close();
});

test('session metadata updates dimensions for touches; it only closes owned handles once', async () => {
  let closeCount=0, sent, data=[{type:'session',width:640,height:320},{type:'frame',isConfig:true,data:Buffer.from('config')},{type:'frame',isKey:true,data:Buffer.from('keyframe')}];
  const ctl=adaptSession({meta:{width:320,height:640},onFatal:()=>()=>{},
    controls:{enqueue(gesture,size){ sent={gesture,size}; return {completion:Promise.resolve()}; }},
    readFrame:async()=>data.shift() ?? null, close:async()=>{closeCount++;}},{decode:async function*(packets){ yield* packets; }});
  const frames=ctl.frames()[Symbol.asyncIterator]();
  assert.equal((await frames.next()).value.toString(),'config');
  await ctl.sendInput({type:'up',x:0.25,y:0.5});
  assert.deepEqual(sent,{gesture:{type:'touch',action:'up',x:0.25,y:0.5,pointerId:0},size:{width:640,height:320}});
  assert.equal((await frames.next()).value.toString(),'keyframe');
  assert.equal((await frames.next()).done, true);
  await Promise.all([ctl.close(),ctl.close()]);
  assert.equal(closeCount,1);
  await assert.rejects(ctl.sendInput({type:'key',key:'back'}),/closed/);
});

test('aborting while the emulator has no frames releases the reader', {timeout:1000}, async () => {
  const abort = new AbortController(); let wake;
  const ctl = adaptSession({meta:{width:320,height:640},onFatal:()=>()=>{},
    readFrame:()=>new Promise(r=>{wake=r;}),close:()=>{wake?.(null);}},
    {decode:async function*(packets){ yield* packets; }});
  const reading=ctl.frames(abort.signal).next();
  await new Promise(resolve=>setImmediate(resolve));
  abort.abort();
  assert.equal((await reading).done,true);
});

const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+s6nUAAAAASUVORK5CYII=','base64');
test('PNG pipeline recognizes split headers, coalesced frames and truncation', async () => {
  const raw = Buffer.concat([tinyPng,tinyPng]), pieces=[raw.subarray(0,2),raw.subarray(2,7),raw.subarray(7,23),raw.subarray(23)];
  assert.deepEqual(await Array.fromAsync(readPngStream(Readable.from(pieces))), [tinyPng,tinyPng]);
  await assert.rejects(Array.fromAsync(readPngStream(Readable.from([tinyPng.subarray(0,-1)]))),/Truncated/);
});

test('synthetic H.264 actually decodes to three 64x80 PNG frames', {timeout:4000}, async t => {
  const fixture=spawnSync('ffmpeg',['-nostdin','-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=blue:size=64x80:rate=5','-frames:v','3','-threads','1','-c:v','libx264','-tune','zerolatency','-f','h264','pipe:1'],{timeout:2000});
  if (fixture.error?.code==='ENOENT' || /Unknown encoder/.test(fixture.stderr?.toString() ?? '')) return t.skip('ffmpeg/libx264 required for synthetic fixture');
  assert.equal(fixture.status,0,fixture.stderr?.toString());
  const frames=await Array.fromAsync(decodeFrames(Readable.from([fixture.stdout]),new AbortController().signal));
  assert.equal(frames.length,3);
  for (const png of frames) assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[64,80]);
});
