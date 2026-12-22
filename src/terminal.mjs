import { randomInt } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

const ESC = '\x1b', CSI = ESC + '[', ST = ESC + '\\';
const csi = s => CSI+s;
const kitty = (keys, payload='') => ESC+'_G'+keys+';'+payload+ST;
const removeImage = id => kitty('a=d,d=I,i='+id+',q=2');
const savedModes='?25;1002;1004;1006;1016;2004';
const pngHeader = Buffer.from('89504e470d0a1a0a0000000d49484452','hex');
const arrows = {A:'up',B:'down',C:'right',D:'left',H:'home',F:'end'};
const tildeKeys = {1:'home',3:'delete',4:'end',5:'pageup',6:'pagedown',7:'home',8:'end'};
const pasteEnd = CSI+'201~', pasteLimit = 64 * 1024;

// See https://sw.kovidgoyal.net/kitty/graphics-protocol/ (direct PNG, chunked transfer).
function frameInfo(png) {
  if (!Buffer.isBuffer(png) || png.length < 33 || png.length > 32*1024*1024 ||
      !png.subarray(0,16).equals(pngHeader)) throw new Error('Expected a PNG with IHDR (32 MiB limit)');
  const width=png.readUInt32BE(16), height=png.readUInt32BE(20);
  if (!width || !height) throw new Error('Invalid PNG dimensions');
  return {png,width,height};
}
function placement(frame, output, cell) {
  const cols=Math.max(1,output.columns || 80), rows=Math.max(1,output.rows || 24);
  const unit=frame.width * cell.h / (frame.height * cell.w);
  const w=Math.max(1,Math.min(cols,Math.round(rows*unit)));
  const h=Math.max(1,Math.min(rows,Math.round(cols/unit)));
  return {left:Math.floor((cols-w)/2), top:Math.floor((rows-h)/2), w,h}; // zero-based
}
function imagePacket(png,id,r,old) {
  const b64=png.toString('base64'), parts=[csi((r.top+1)+';'+(r.left+1)+'H')];
  // 4096 base64 bytes = 3072 source bytes; every intermediate chunk ends on a quartet.
  for(let pos=0;pos<b64.length;pos+=4096) {
    const head = pos===0 ? 'a=T,f=100,t=d,i='+id+',p=1,C=1,q=2,c='+r.w+',r='+r.h+',' : '';
    parts.push(kitty(head+'m='+(pos+4096<b64.length ? '1' : '0'),b64.slice(pos,pos+4096)));
  }
  if (old) parts.push(removeImage(old));
  return parts.join('');
}

// One PNG write (all APC chunks) at a time; while a write is pending only the newest frame
// is retained. A replaced render resolves without displaying. The shell's display is untouched.
export function createTerminal({input=process.stdin,output=process.stdout,onInput=()=>{},onQuit=()=>{}}={}) {
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode!=='function')
    throw new Error('Open this command in an interactive Rex/Kitty terminal (TTY required)');
  const previousRaw=Boolean(input.isRaw), previousFlow=input.readableFlowing;
  const base=randomInt(1,0x3fffffff)*2;
  const seen=new Set(), decoder=new StringDecoder('utf8');
  let closed=false, visible=0, active=null, queued=null, latest=null, rect=null, hand=null;
  let cell={w:8,h:16}, hasCellSize=false, supportsPixels=false, pixelMode=false;
  let buffer='', paste=null, pasteOverflow=false, escapeTimer=null;

  function emit(e) { onInput(e); } // owner dispatches backend events in arrival order
  function releaseHand() { if (hand) {const point=hand;hand=null;emit({type:'up',...point});} }
  function close() {
    if (closed) return;
    closed=true;
    clearTimeout(escapeTimer);
    input.off('data',read); input.off('end',end); output.off('resize',resize);
    output.off('close',end);
    try {
      // Only put an interrupted press back if the owner is still accepting events.
      releaseHand();
    } finally {
      hand=null; latest=null; rect=null;
      queued?.resolve(); queued=null; active?.resolve();
      // Node can emit error after invoking a failed write callback; retain the handler for it.
      const releaseOutput=()=>setImmediate(()=>output.off('error',fail)).unref();
      try {
        if (!output.destroyed && !output.writableEnded) {
          const reset=[...seen].map(removeImage).join('')+
            (pixelMode?csi('?1016l'):'')+csi('?1006l')+csi('?1002l')+
            csi('?1004l')+csi('?2004l')+csi('?25h')+csi('?1049l')+csi(savedModes+'r');
          // Even a slow stream writes the closing modes *after* the complete last PNG.
          output.write(reset,releaseOutput);
        } else releaseOutput();
      } finally {
        try { input.setRawMode(previousRaw); }
        finally { if (previousFlow!==true) input.pause(); }
      }
    }
  }
  function finish(error) { if (closed) return; close(); onQuit(error); }
  function end() { finish(); }
  function fail(e) { active?.reject(e); queued?.reject(e); finish(e); }
  function pump(job) {
    active=job;
    const r=placement(job.frame,output,cell);
    const id=visible===base?base+1:base;
    seen.add(id);
    try {
      // Node invokes write callbacks when the data has been handled, including slow pipes.
      output.write(imagePacket(job.frame.png,id,r,visible),err=>{
        if (err) { fail(err);return; }
        if (closed) { active=null;return; }
        if (rect && (r.w!==rect.w || r.h!==rect.h || r.top!==rect.top || r.left!==rect.left)) releaseHand();
        visible=id;rect=r;active=null;job.resolve();
        if(queued){const next=queued;queued=null;pump(next);}
      });
    } catch(err){fail(err);}
  }
  function queue(frame) {
    return new Promise((resolve,reject)=>{
      if(closed){resolve();return;}
      const job={frame,resolve,reject};
      if(active){queued?.resolve();queued=job;} else pump(job);
    });
  }
  async function render(png) {
    if(closed) return;
    latest=frameInfo(png);
    return queue(latest);
  }
  function resize() {
    if(closed) return;
    releaseHand();
    if (latest) void queue(latest).catch(fail);
    output.write(csi('16t'));
  }
  function usePixels() {
    if(!pixelMode && supportsPixels && hasCellSize){pixelMode=true;output.write(csi('?1016h'));}
  }
  function mouse(button,rawX,rawY,released) {
    if(!rect || !rawX || !rawY || (button&192))return; // ignore wheel/extra buttons
    const drag=(button&32)!==0, which=button&3;
    if(which!==0 && !(released && which===3))return;
    const x=((rawX-.5)/(pixelMode?cell.w:1)-rect.left)/rect.w;
    const y=((rawY-.5)/(pixelMode?cell.h:1)-rect.top)/rect.h;
    const point={x:Math.max(0,Math.min(1,x)),y:Math.max(0,Math.min(1,y))};
    if(released){if(hand){hand=null;emit({type:'up',...point});}}
    else if(drag){if(hand){hand=point;emit({type:'move',...point});}}
    else if(!hand && x>=0 && x<1 && y>=0 && y<1){hand=point;emit({type:'down',...point});}
  }
  function parseCSI(params,inter,final) {
    if(!params && !inter && final==='O')return releaseHand(); // focus lost
    let m;
    if((final==='M'||final==='m') && (m=/^<(\d+);(\d+);(\d+)$/.exec(params)))
      return mouse(+m[1],+m[2],+m[3],final==='m');
    if(final==='t' && (m=/^6;([1-9]\d*);([1-9]\d*)$/.exec(params))) {
      const h=+m[1],w=+m[2]; if(h>1024||w>1024)return;
      hasCellSize=true;
      if(cell.h!==h||cell.w!==w){cell={h,w};if(latest)void queue(latest).catch(fail);}
      return usePixels();
    }
    if(final==='y' && inter==='$' && /^\?1016;[12]$/.test(params)){
      supportsPixels=true;return usePixels();
    }
    if(final==='~' && params==='200'){paste='';pasteOverflow=false;return;}
    const key = (!inter && /^[\d;]*$/.test(params))
      ? (arrows[final] || (final==='~' && tildeKeys[params.split(';')[0]])) : null;
    if(key)emit({type:'key',key});
    // Drop terminal responses and unknown control sequences rather than typing them into an app.
  }
  function appendPaste(chunk) {
    if(pasteOverflow)return;
    if(paste.length+chunk.length>pasteLimit){pasteOverflow=true;paste='';} else paste+=chunk;
  }
  function read(chunk) {
    buffer+=typeof chunk==='string'?chunk:decoder.write(chunk);
    clearTimeout(escapeTimer);
    while(!closed && buffer) {
      if(paste!==null){
        const n=buffer.indexOf(pasteEnd);
        if(n<0) {
          // Keep enough suffix to recognize a bracketed-paste terminator split across reads.
          const safe=Math.max(0,buffer.length-pasteEnd.length+1);
          appendPaste(buffer.slice(0,safe));buffer=buffer.slice(safe);return;
        }
        appendPaste(buffer.slice(0,n));buffer=buffer.slice(n+pasteEnd.length);
        if(!pasteOverflow && paste)emit({type:'text',text:paste});paste=null;continue;
      }
      const ch=buffer[0];
      if(ch===ESC){
        if(buffer.length===1){
          escapeTimer=setTimeout(()=>{if(!closed&&buffer===ESC){buffer='';emit({type:'key',key:'escape'});}},160);
          escapeTimer.unref?.();return;
        }
        const tag=buffer[1];
        if(tag==='['){
          const m=/^\x1b\[([0-?]*)([ -/]*)([@-~])/.exec(buffer);
          if(!m) { // not complete yet or interrupted by a new ESC
            const next=buffer.indexOf(ESC,2);
            if(next>=0){buffer=buffer.slice(next);continue;}
            if(buffer.length>192)buffer='';return;
          }
          buffer=buffer.slice(m[0].length);parseCSI(m[1],m[2],m[3]);continue;
        }
        if(tag==='O'){
          if(buffer.length<3)return;
          const key=arrows[buffer[2]];buffer=buffer.slice(3);if(key)emit({type:'key',key});continue;
        }
        if('_P]^'.includes(tag)){
          const m=/\x1b\\|\x07/.exec(buffer);
          if(!m){if(buffer.length>8192)buffer='';return;}
          buffer=buffer.slice(m.index+m[0].length);continue;
        }
        buffer=buffer.slice(1);continue; // Alt+printable sends its printable character
      }
      if(ch==='\x03'||ch==='\x11'){buffer='';end();return;}
      if(ch<' '||ch==='\x7f'){
        buffer=buffer.slice(1);
        const key=({'\r':'enter','\n':'enter','\t':'tab','\x08':'backspace','\x7f':'backspace'})[ch];
        if(key)emit({type:'key',key});continue;
      }
      const text=/^[^\x00-\x1f\x7f]+/.exec(buffer)[0];
      buffer=buffer.slice(text.length);emit({type:'text',text});
    }
  }
  // https://invisible-island.net/xterm/ctlseqs/ctlseqs.html — button-event tracking, SGR, XTWINOPS.
  output.on('error',fail);output.once('close',end);
  output.on('resize',resize);input.on('data',read);input.once('end',end);
  try {
    input.setRawMode(true);
    output.write(csi(savedModes+'s')+csi('?1049h')+csi('?25l')+csi('?1002h')+csi('?1004h')+csi('?1006h')+csi('?2004h')+
      csi('16t')+csi('?1016$p'));
    input.resume();
  } catch(err){close();throw err;}
  return {render,close};
}
