// Photos, files and voice for Messages: made small enough to send before they are sent (browser only).
//
// Every piece of a file is its own SBBS message with its own proof of work, to every member of a group, so
// what goes out is fitted to a budget first:
//   - a photo is drawn again on a canvas (at most PHOTO_MAX_SIDE px), as WebP or JPEG, lowering the quality and
//     then the size until it fits. Drawing it again also drops everything the camera wrote into the file
//     (where it was taken, the device): only the picture goes;
//   - any other file is gzip-compressed when that makes it smaller (marked z: 'gzip', unpacked on arrival with
//     a cap, so a small file cannot unpack into gigabytes);
//   - a voice message is recorded as Opus at a low bit rate.
import { FILE_MAX_BYTES, PART_BYTES } from './chat_content.js';

export const PHOTO_MAX_SIDE = 1600;
/** What a photo aims at in a chat with one person: about 17 pieces. */
export const PHOTO_TARGET = 300 * 1000;
/** All the pieces of one file to all members together: at most this many messages. */
export const SENDS_MAX = 400;
/** A gzip file is refused when it would unpack to more than this. */
export const UNPACKED_MAX = 8 * 1024 * 1024;
export const VOICE_MAX_SECONDS = 120;

/** The most bytes one file may have in a conversation with `recipients` other people. */
export function budgetFor(recipients) {
  return Math.min(FILE_MAX_BYTES, Math.floor(SENDS_MAX / Math.max(1, recipients)) * PART_BYTES);
}

async function blobBytes(blob) {
  return new Uint8Array(await blob.arrayBuffer());
}

function encode(canvas, mime, q) {
  return new Promise((res) => canvas.toBlob((b) => res(b), mime, q));
}

/**
 * A photo fitted to `maxBytes`: {bytes, mime, w, h}, or null when even the smallest try does not fit.
 * `file` is a File or Blob the person picked.
 */
export async function fitPhoto(file, maxBytes = PHOTO_TARGET) {
  const img = await createImageBitmap(file);
  try {
    let scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(img.width, img.height));
    const webp = await (async () => {
      const c = document.createElement('canvas');
      c.width = c.height = 2;
      const b = await encode(c, 'image/webp', 0.8);
      return Boolean(b && b.type === 'image/webp');
    })();
    const mime = webp ? 'image/webp' : 'image/jpeg';
    for (let round = 0; round < 8; round++) {
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      // A transparent PNG drawn as JPEG would turn black: white underneath.
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      for (const q of [0.82, 0.7, 0.58, 0.46]) {
        const b = await encode(c, mime, q);
        if (b && b.size <= maxBytes) return { bytes: await blobBytes(b), mime: b.type || mime, w, h };
      }
      scale *= 0.75;
    }
    return null;
  } finally {
    if (img.close) img.close();
  }
}

/** Any file: gzip when that is smaller. {bytes, z} (z: 'gzip' or undefined). */
export async function packFile(bytes) {
  if (typeof CompressionStream !== 'function' || bytes.length < 512) return { bytes };
  const packed = await blobBytes(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).blob());
  return packed.length < bytes.length * 0.9 ? { bytes: packed, z: 'gzip' } : { bytes };
}

/** A gzip file unpacked, refused past UNPACKED_MAX (read piece by piece, never all at once first). */
export async function unpack(bytes) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > UNPACKED_MAX) {
      await reader.cancel();
      throw new Error('too big unpacked'); // i18n-ignore: internal, the caller shows its own words
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/** Records the microphone until stop() or VOICE_MAX_SECONDS: {stop(): Promise<{bytes, mime, dur}>, cancel()}. */
export async function recordVoice() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  const mime = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find((m) => globalThis.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
  const rec = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 16000 });
  const chunks = [];
  const t0 = Date.now();
  rec.ondataavailable = (e) => e.data && e.data.size && chunks.push(e.data);
  rec.start(1000);
  const end = () => stream.getTracks().forEach((t) => t.stop());
  // At the limit the recording stops and the microphone is let go; what was recorded waits for stop() or cancel().
  const timer = setTimeout(() => {
    if (rec.state === 'recording') rec.stop();
    end();
  }, (VOICE_MAX_SECONDS + 1) * 1000);
  return {
    stop: () =>
      new Promise((res) => {
        rec.onstop = async () => {
          clearTimeout(timer);
          end();
          const blob = new Blob(chunks, { type: (rec.mimeType || 'audio/webm').split(';')[0] });
          res({ bytes: await blobBytes(blob), mime: blob.type, dur: Math.round((Date.now() - t0) / 1000) });
        };
        if (rec.state === 'recording') rec.stop();
        else rec.onstop();
      }),
    cancel: () => {
      clearTimeout(timer);
      rec.onstop = null;
      if (rec.state === 'recording') rec.stop();
      end();
    },
  };
}
