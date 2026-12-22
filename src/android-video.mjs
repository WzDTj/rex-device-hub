import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const limit = 24 * 1024 * 1024;
// image2pipe is a byte stream: pipe reads are unrelated to image or chunk boundaries.
export async function* readPngStream(source) {
  let bytes = Buffer.alloc(0), pos = 0;
  for await (const part of source) {
    bytes = bytes.length ? Buffer.concat([bytes, part]) : Buffer.from(part);
    while (bytes.length >= (pos || 8)) {
      if (!pos) {
        if (!bytes.subarray(0, 8).equals(signature)) throw Error('Invalid PNG from ffmpeg');
        pos = 8;
      }
      if (bytes.length - pos < 12) break;
      const len = bytes.readUInt32BE(pos), end = pos + 12 + len;
      if (end > limit) throw Error('Android frame exceeds the PNG budget');
      if (bytes.length < end) break;
      const isEnd = bytes.toString('ascii', pos + 4, pos + 8) === 'IEND';
      pos = end;
      if (isEnd) {
        if (len !== 0) throw Error('Invalid PNG terminator');
        yield bytes.subarray(0, end);
        bytes = bytes.subarray(end);
        pos = 0;
      }
    }
  }
  if (bytes.length) throw Error('Truncated PNG from ffmpeg');
}

export async function* decodeFrames(packets, signal) {
  signal.throwIfAborted();
  const proc = spawn('ffmpeg', [
    '-nostdin', '-hide_banner', '-loglevel', 'error',
    '-analyzeduration', '0', '-probesize', '32', '-fpsprobesize', '0',
    '-threads', '1', '-flags', 'low_delay', '-f', 'h264', '-i', 'pipe:0',
    '-an', '-fps_mode', 'passthrough', '-threads', '1', '-vcodec', 'png',
    '-compression_level', '1', '-f', 'image2pipe', 'pipe:1',
  ], { stdio: ['pipe', 'pipe', 'pipe'] });
  let diagnostic = '', failure;
  proc.stderr.on('data', (data) => { diagnostic = (diagnostic + data).slice(-512); });
  const reaped = once(proc, 'close').then(([code, sig]) => ({code, sig}), (e) => {
    failure = e.code === 'ENOENT' ? Error('Android preview requires ffmpeg on PATH') : e;
    return {code: -1};
  });
  const stop = () => { proc.stdin.destroy(); proc.kill('SIGKILL'); };
  const feed = pipeline(Readable.from(packets), proc.stdin).catch(e => {
    if (!signal.aborted && e.code !== 'EPIPE' && e.code !== 'ERR_STREAM_PREMATURE_CLOSE') failure = e;
    stop();
  });
  signal.addEventListener('abort', stop, {once: true});
  if (signal.aborted) stop();
  try {
    for await (const png of readPngStream(proc.stdout)) {
      if (signal.aborted) break;
      yield png;
    }
    const {code} = await reaped;
    if (!signal.aborted && (failure || code !== 0)) throw failure ?? Error('ffmpeg: ' + (diagnostic.trim() || 'decoder exited'));
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
    await reaped;
    // The owner closes its upstream session to unblock packets.readFrame().
    // Do not await a blocked upstream read here before returning control to the owner.
    void feed;
  }
}
