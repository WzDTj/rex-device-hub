import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { access } from 'node:fs/promises';
import { startHub,parseLocalLine } from '../src/hub.mjs';

test('parse only an authenticated loopback Local: line; redact malformed credentials', () => {
  assert.equal(parseLocalLine('Network: pass --host 0.0.0.0'),null);
  assert.deepEqual(parseLocalLine('  Local:   http://localhost:55333/?token=abc-123_X'),{hubUrl:'http://127.0.0.1:55333',token:'abc-123_X'});
  for(const url of ['http://localhost:55333/','http://evil.test:12/?token=private','http://localhost.evil.test:12/?token=private','https://localhost:12/?token=private']) {
    assert.throws(()=>parseLocalLine('Local: '+url),err=>!err.message.includes('private') && /loopback/.test(err.message));
  }
});
function mock(onSpawn,ignoreTerm=false) {
  const sig=[]; let path;
  const spawnProcess=(cmd,args,opts)=>{
    assert.equal(cmd,process.execPath);
    for(const [key,val] of [['--host','127.0.0.1'],['--port','0'],['--platform','ios'],['--transport','mjpeg']]) assert.equal(args[args.indexOf(key)+1],val);
    assert.ok(args.includes('--require-token')); assert.equal(opts.stdio[2],'ignore'); path=opts.env.EXPO_DEVICE_HUB_STATE_DIR;
    const c=Object.assign(new EventEmitter(),{stdout:new PassThrough(),pid:123456,kill(s){
      sig.push(s); if(s!=='SIGTERM'||!ignoreTerm)setImmediate(()=>{c.stdout.end();c.emit('close',null,s);}); return true;
    }});
    setImmediate(()=>onSpawn(c));return c;
  };
  return {spawnProcess,sig,path:()=>path};
}
test('launch parses split startup output, closes only its child once, removes discovery state',async()=>{
  const m=mock(c=>{c.stdout.write('Expo Device Hub ready\n  Loc');c.stdout.write('al: http://localhost:54544/?token=foo_bar\n');});
  const h=await startHub({...m,stopMs:100});
  assert.equal(h.hubUrl,'http://127.0.0.1:54544');assert.equal(h.token,'foo_bar');await access(m.path());
  await Promise.all([h.close(),h.close()]);assert.deepEqual(m.sig,['SIGTERM']);await assert.rejects(access(m.path()),{code:'ENOENT'});
});
test('abort and startup deadline reap an owned child, with bounded TERM fallback',async()=>{
  const ctrl=new AbortController(),a=mock(()=>ctrl.abort(Error('cancelled')));
  await assert.rejects(startHub({...a,signal:ctrl.signal}),/cancelled/);assert.deepEqual(a.sig,['SIGTERM']);await assert.rejects(access(a.path()),{code:'ENOENT'});
  const b=mock(()=>{},true);
  await assert.rejects(startHub({...b,startupMs:30,stopMs:20}),/Timed out/);assert.deepEqual(b.sig,['SIGTERM','SIGKILL']);await assert.rejects(access(b.path()),{code:'ENOENT'});
});
test('early Hub exit surfaces status without exposing a capability',async()=>{
  const m=mock(c=>{c.stdout.end();c.emit('close',7,null);});
  await assert.rejects(startHub({...m}),/before it was ready \(7\)/);assert.deepEqual(m.sig,[]);
});
