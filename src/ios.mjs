import { openInput } from './ios-input.mjs';
import { deviceFrames } from './ios-video.mjs';

function baseUrl(hubUrl,token) {
  const base=new URL(hubUrl);
  if (!['127.0.0.1','[::1]','localhost'].includes(base.hostname) || !['http:','https:'].includes(base.protocol)
    || base.username || base.password || base.search || base.hash || base.pathname!=='/')
    throw new Error('Expected a loopback Expo Device Hub origin.');
  if (typeof token!=='string' || !token.trim()) throw new Error('Expo Device Hub session token required.');
  return base;
}

export async function listDevices({hubUrl,token,signal}) {
  const url=new URL('/api/devices',baseUrl(hubUrl,token));
  const timeout=AbortSignal.timeout(15000);
  const res=await fetch(url,{headers:{authorization:'Bearer '+token},redirect:'error',signal:signal?AbortSignal.any([signal,timeout]):timeout});
  if (!res.ok) { await res.body?.cancel(); throw new Error('Device listing returned HTTP '+res.status+'.'); }
  const result=await res.json();
  if (!Array.isArray(result.simulators)) throw new Error('Invalid Expo iOS simulator list.');
  if (!result.simulators.length && result.errors?.length) throw new Error('Expo could not enumerate iOS simulators; check Xcode and its active developer directory.');
  return result.simulators.filter(d=>d.platform==='ios' && !d.physical).map(d=>({
    id:d.id,name:d.name,platform:'ios',booted:d.booted===true,
  }));
}

export async function connectDevice({hubUrl,token,device,signal,fps=10,maxDimension=640}) {
  const base=baseUrl(hubUrl,token);
  const id=typeof device==='string'?device:device?.id;
  if (typeof id!=='string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw new Error('Invalid iOS simulator UDID.');
  if (!Number.isFinite(fps)||fps<=0||fps>120 || !Number.isInteger(maxDimension)||maxDimension<1||maxDimension>4096)
    throw new Error('Invalid simulator fps or maxDimension.');
  // Native helpers address a particular simulator. Never implicitly boot one.
  const available=await listDevices({hubUrl,token,signal});
  if (!available.some(d=>d.id.toLowerCase()===id.toLowerCase()&&d.booted)) throw new Error('This iOS simulator is not booted.');
  const controller=new AbortController();
  const active=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
  const wsUrl=new URL('/vendor/serve-sim/helper/ws',base);
  wsUrl.protocol=base.protocol==='https:'?'wss:':'ws:';
  wsUrl.searchParams.set('device',id);
  const input=await openInput(wsUrl,token,active);
  const videoUrl=new URL('/vendor/serve-sim/helper/'+id+'/stream.mjpeg',base);
  let displayedAngle=0;
  return {
    frames(consumerSignal) {
      return deviceFrames({url:videoUrl,token,input,fps,maxDimension,
        signal:consumerSignal?AbortSignal.any([active,consumerSignal]):active,
        setDisplayedAngle:angle=>{displayedAngle=angle;}});
    },
    sendInput(event) { return input.send(event,displayedAngle); },
    async close() { controller.abort(); input.close(); },
  };
}
