import sharp from 'sharp';
import { setTimeout as delay } from 'node:timers/promises';

const MAX_FRAME = 12 * 1024 * 1024, MAX_HEADER = 8192;
const DELIMITER = Buffer.from('\r\n\r\n');

// Each Expo part declares its binary length. Never scan JPEG payloads for
// CRLF or a boundary: valid camera frames can contain either.
async function* jpegParts(body,boundary) {
  let header=Buffer.alloc(0), frame=null, pos=0;
  for await (const value of body) {
    let chunk=Buffer.from(value.buffer,value.byteOffset,value.byteLength);
    while (chunk.length) {
      if (!frame) {
        const probe=chunk.subarray(0,Math.min(chunk.length,MAX_HEADER-header.length));
        const joined=Buffer.concat([header,probe]);
        const end=joined.indexOf(DELIMITER);
        if (end<0) {
          if (joined.length>=MAX_HEADER) throw new Error('Invalid MJPEG headers.');
          header=joined; break;
        }
        const eat=end+4-header.length;
        const lines=joined.subarray(0,end).toString('latin1').replace(/^\r\n/,'');
        if (!lines.startsWith('--'+boundary+'\r\n') || !/^Content-Type:\s*image\/jpeg\s*$/im.test(lines))
          throw new Error('Unexpected MJPEG part.');
        const length=Number(/^Content-Length:\s*(\d+)\s*$/im.exec(lines)?.[1]);
        if (!Number.isSafeInteger(length)||length<2||length>MAX_FRAME) throw new Error('Invalid MJPEG frame length.');
        frame=Buffer.allocUnsafe(length); pos=0; header=Buffer.alloc(0); chunk=chunk.subarray(eat);
      } else {
        const n=Math.min(chunk.length,frame.length-pos);
        chunk.copy(frame,pos,0,n); pos+=n; chunk=chunk.subarray(n);
        if (pos===frame.length) { const ready=frame;frame=null;yield ready; }
      }
    }
  }
  if (frame) throw new Error('Simulator MJPEG stream ended mid-frame.');
}

// Read continuously, retain at most the newest complete JPEG plus one under
// construction, and encode only when the terminal is ready for another frame.
export async function* deviceFrames({url,token,signal,fps,maxDimension,input,setDisplayedAngle}) {
  const abort=new AbortController();
  const active=AbortSignal.any([signal,abort.signal]);
  let finished=false,latest,error,notify,reader;
  const wake=()=>{notify?.();notify=undefined;};
  const startup=setTimeout(()=>abort.abort(new Error('Timed out waiting for the first simulator frame.')),25000);
  try {
    const res=await fetch(url,{headers:{authorization:'Bearer '+token},redirect:'error',signal:active});
    if (!res.ok) throw new Error('Simulator stream returned HTTP '+res.status+'.');
    const type=res.headers.get('content-type')??'';
    const boundary=/^multipart\/x-mixed-replace\s*;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(type);
    if (!boundary || !res.body) throw new Error('Simulator did not return an MJPEG stream.');
    reader=(async()=>{
      try {
        for await (const jpeg of jpegParts(res.body,boundary[1]??boundary[2])) {
          clearTimeout(startup);
          latest={jpeg,angle:input.angle}; wake();
        }
        if (!active.aborted) error=new Error('Simulator video stream disconnected.');
      } catch(e) { error=e; }
      finally { finished=true;wake(); }
    })();
    let next=0;
    while (!active.aborted) {
      if (!latest) {
        if (finished) break;
        await new Promise(resolve=>{notify=resolve;}); continue;
      }
      const wait=next-performance.now();
      if (wait>0) await delay(wait,undefined,{signal:active});
      const {jpeg,angle}=latest; latest=null; next=performance.now()+1000/fps;
      let image=sharp(jpeg,{limitInputPixels:32_000_000,sequentialRead:true});
      if (angle) image=image.rotate(angle);
      const png=await image.resize({width:maxDimension,height:maxDimension,fit:'inside',withoutEnlargement:true})
                           .png({compressionLevel:1}).toBuffer();
      if (active.aborted) break;
      setDisplayedAngle(angle);
      yield png;
    }
    if (!signal.aborted && (error||active.aborted)) throw active.reason??error;
  } catch(err) {
    if (!signal.aborted) throw active.aborted ? active.reason : err;
  } finally {
    clearTimeout(startup); abort.abort(); await reader;
  }
}
