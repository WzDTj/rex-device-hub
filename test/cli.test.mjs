import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { setImmediate as turn } from 'node:timers/promises';
import { parseOptions, runCli } from '../src/cli.mjs';

function io() {
  let stdout='',stderr='';
  const input=new PassThrough(),output=new Writable({write(buf,_,cb){stdout+=buf;cb();}});
  const error=new Writable({write(buf,_,cb){stderr+=buf;cb();}});
  input.isTTY=output.isTTY=true;
  return {input,output,error,signals:new EventEmitter(),stdout:()=>stdout,stderr:()=>stderr};
}
const device=(platform,id='dev1',booted=true)=>({platform,id,booted,name:'Test sim'});

test('arguments are validated; help never loads platforms', async()=>{
  const o=parseOptions(['--fps','5','--max-dimension','480','android','emulator-5554']);
  assert.deepEqual([o.fps,o.maxDimension,o.platform,o.id],[5,480,'android','emulator-5554']);
  for(const args of [['bad'],['--fps','0'],['--fps','1.5'],['--max-dimension','1'],['--list','ios','xxx'],['--bad']]) assert.throws(()=>parseOptions(args));
  const s=io();
  assert.equal(await runCli(['--help'],{...s,openHub:assert.fail,loadBackend:assert.fail}),0);assert.match(s.stdout(),/Rex/);
});

test('Android list skips Hub; with no platform report an unavailable platform and still list the other',async()=>{
  const s=io(),backend={async listDevices(ctx){assert.equal(ctx.token,undefined);return [device('android')];}};
  const openHub=async()=>{throw Error('failed http://127.0.0.1:1/?token=DO_NOT_PRINT');};
  assert.equal(await runCli(['--list','android'],{...s,openHub:assert.fail,loadBackend:async()=>backend}),0);
  assert.match(s.stdout(),/android\trunning\tdev1/);
  assert.equal(await runCli(['--list'],{...s,openHub,loadBackend:async()=>backend}),0);
  assert.match(s.stderr(),/ios unavailable/);assert.doesNotMatch(s.stderr(),/DO_NOT_PRINT/);
});

test('only a running device is selectable; the listing Hub is closed',async()=>{
  const s=io();let closed=0;
  const hub={hubUrl:'http://127.0.0.1:1234',token:'secret',close:async()=>{closed++;}};
  const backend={listDevices:async ctx=>{assert.equal(ctx.token,'secret');return [device('ios','dev1',false)];},connectDevice:assert.fail};
  await assert.rejects(runCli(['ios','dev1'],{...s,openHub:async()=>hub,loadBackend:async()=>backend}),/stopped/);
  assert.equal(closed,1);
});

test('serial input coalesces drag events; SIGTERM closes terminal, capture and owned Hub',async()=>{
  const s=io(),events=[],seen=[],log=[];let handlers,release;
  const held=new Promise(r=>{release=r;});
  const session={
    async *frames(signal){yield Buffer.from('image');if(!signal.aborted)await new Promise(r=>signal.addEventListener('abort',r,{once:true}));},
    async sendInput(e){events.push(e);if(e.type==='down')await held;},async close(){log.push('session');}
  };
  const backend={listDevices:async()=>[device('ios')],connectDevice:async({device:d})=>{assert.equal(d.id,'dev1');return session;}};
  const hub={hubUrl:'http://127.0.0.1:1234',token:'test',close:async()=>{log.push('hub');}};
  const terminal={render:async b=>{seen.push(b.toString());},close:()=>log.push('terminal')};
  const task=runCli(['ios'],{...s,openHub:async()=>hub,loadBackend:async()=>backend,
    loadTerminal:async()=>({createTerminal(props){handlers=props;return terminal;}})});
  await turn();assert.deepEqual(seen,['image']);
  const down={type:'down',x:0.1,y:0.2},up={type:'up',x:0.6,y:0.6};
  handlers.onInput(down);for(let i=0;i<20;i++)handlers.onInput({type:'move',x:i/20,y:0.4});handlers.onInput(up);
  assert.deepEqual(events,[down]);release();await turn();assert.deepEqual(events,[down,{type:'move',x:0.95,y:0.4},up]);
  s.signals.emit('SIGTERM');assert.equal(await task,143);assert.deepEqual(log,['terminal','session','hub']);
  assert.equal(s.signals.listenerCount('SIGTERM'),0);assert.equal(s.input.listenerCount('error'),0);
});

test('render failure cleans up; noninteractive session does not connect',async()=>{
  const s=io();let closes=0,connects=0;
  const session={async *frames(){yield Buffer.from('bad');},async close(){closes++;},async sendInput(){}};
  const backend={listDevices:async()=>[device('android')],connectDevice:async()=>{connects++;return session;}};
  const setup={...s,openHub:assert.fail,loadBackend:async()=>backend,
    loadTerminal:async()=>({createTerminal:()=>({render:async()=>{throw Error('display failed');},close(){closes++;}})})};
  await assert.rejects(runCli(['android'],setup),/display failed/);assert.equal(closes,2);
  s.input.isTTY=false;await assert.rejects(runCli(['android'],setup),/interactive Rex/);assert.equal(connects,1);
});

test('abort during connection closes late-created helper without entering raw mode',async()=>{
  const s=io(),seen=[];let release;
  const backend={listDevices:async()=>[device('android')],connectDevice:async()=>new Promise(r=>{release=r;})};
  const task=runCli(['android'],{...s,openHub:assert.fail,loadBackend:async()=>backend,loadTerminal:async()=>({createTerminal:assert.fail})});
  await turn();assert.equal(typeof release,'function');s.signals.emit('SIGINT');release({close:async()=>seen.push('closed')});
  assert.equal(await task,130);assert.deepEqual(seen,['closed']);
});
