// Beam PWA messages: what a message can carry beyond text, and the checks on it. Pure functions, no engine.
//
// Kinds (lib/chat_proto.js) and their bodies:
//   dm, gm    plain text (to a person, to a group)
//   ack       a delivery note: the id of the message it answers
//   rich      JSON: {t?: text, re?: id replied to, rh?, rf?, file?: header, poll?: {q, opts, multi},
//             tip?: {amount, aid, to}}
//   A reply, reaction or vote names its target three ways: its id (re), its sender's key (rf) and a hash of the
//   exact body that sender sent (rh). The receiver honours it only when all three match a message it holds, so
//   nobody can send different texts under one id and make an answer to one look like an answer to another.
//   part      JSON: {f: file id, i: index, d: base64 bytes}: one piece of a file announced by a `rich` header
//   react     JSON: {re, rh, rf, e: emoji, or '' to take it back}
//   vote      JSON: {re, rh, rf, o: [option indexes]}
//
// A body is the sender's own text: everything here is checked before it is stored or shown, and anything that
// does not fit is refused as a whole. A file is shown only when every piece has arrived, from the same sender,
// and the SHA-256 of the whole equals the header's. Images and audio are shown only for a few formats, each
// recognised by its first bytes; any other file is only offered to save, never opened by the wallet.
//
// i18n-ignore-file: a wire format; refusals are null, never shown as they are

export const TEXT_MAX_CHARS = 4000;
const ID_RE = /^[0-9a-f]{32}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const DIGITS_RE = /^[1-9][0-9]{0,17}$/;
const KEY_RE = /^[0-9a-f]{64}0[01]$/;
const RH_RE = /^[0-9a-f]{32}$/;
// Characters that change how text around them reads (direction overrides and isolates, zero-width marks).
const TRICKY = '[\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2069\\ufeff]';
const TRICKY_RE = new RegExp(TRICKY, 'g');
const HAS_TRICKY = new RegExp(TRICKY); // no g flag: .test() keeps no position between calls
/** Text with direction-changing and invisible marks removed (a file named invoice‮fdp.exe reads as what it is). */
export const untricked = (s) => String(s).replace(TRICKY_RE, '');

/** A target: {re, rh, rf} all well-formed, or null. */
export function cleanTarget(x) {
  if (!x || typeof x.re !== 'string' || !ID_RE.test(x.re) || typeof x.rh !== 'string' || !RH_RE.test(x.rh) || typeof x.rf !== 'string' || !KEY_RE.test(x.rf)) return null;
  return { re: x.re, rh: x.rh, rf: x.rf };
}

/** One piece of a file: 18,000 bytes, about 24 KB as base64, so a stored message stays under the engine's 32 KB. */
export const PART_BYTES = 18000;
/** The largest file, any kind: 64 pieces. */
export const FILE_MAX_BYTES = 64 * PART_BYTES;
export const FILE_MAX_PARTS = Math.ceil(FILE_MAX_BYTES / PART_BYTES);
export const FILE_NAME_MAX = 120;
export const POLL_OPTIONS_MAX = 10;
export const POLL_TEXT_MAX = 200;
export const POLL_OPTION_MAX = 100;

// What the wallet will show itself. Anything else is a file to save.
export const IMAGE_MIMES = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
export const AUDIO_MIMES = Object.freeze(['audio/webm', 'audio/ogg', 'audio/mp4']);

const chars = (s) => [...s].length;
const str = (v, max) => (typeof v === 'string' && v.length <= max * 4 && chars(v) <= max ? v : null);
const nat = (v, max) => (Number.isSafeInteger(v) && v >= 0 && v <= max ? v : null);

/** A file header, checked; null if it is not one. */
export function cleanFile(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
  const id = typeof f.f === 'string' && ID_RE.test(f.f) ? f.f : null;
  const name = str(f.name, FILE_NAME_MAX);
  const mime = typeof f.mime === 'string' && /^[a-z]+\/[a-z0-9.+-]{1,60}$/.test(f.mime) ? f.mime : null;
  const size = nat(f.size, FILE_MAX_BYTES);
  const sha = typeof f.sha === 'string' && SHA_RE.test(f.sha) ? f.sha : null;
  const n = nat(f.n, FILE_MAX_PARTS);
  if (!id || name == null || !mime || !size || !sha || !n || n !== Math.ceil(size / PART_BYTES)) return null;
  const out = { f: id, name: untricked(name).replace(/[/\\\u0000-\u001f]/g, '_') || 'file', mime, size, sha, n };
  for (const k of ['w', 'h', 'dur']) if (f[k] !== undefined && nat(f[k], 100000) != null) out[k] = f[k];
  // gzip-packed (lib/chat_media.js packFile): size and sha are of the packed bytes, unpacked on arrival.
  if (f.z !== undefined) {
    if (f.z !== 'gzip') return null;
    out.z = 'gzip';
  }
  return out;
}

export function cleanPoll(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const q = str(p.q, POLL_TEXT_MAX);
  if (!q || !q.trim() || !Array.isArray(p.opts) || p.opts.length < 2 || p.opts.length > POLL_OPTIONS_MAX) return null;
  const opts = p.opts.map((o) => str(o, POLL_OPTION_MAX));
  if (opts.some((o) => !o || !o.trim())) return null;
  return { q: untricked(q), opts: opts.map(untricked), multi: p.multi === true };
}

/** A `rich` body, checked: {t, re, file, poll, tip} with at least one part, or null. */
export function parseRich(body) {
  let x;
  try {
    x = JSON.parse(body);
  } catch {
    return null;
  }
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const keys = Object.keys(x);
  if (keys.some((k) => !['t', 're', 'rh', 'rf', 'file', 'poll', 'tip'].includes(k))) return null;
  const out = {};
  if (x.t !== undefined) {
    const t = str(x.t, TEXT_MAX_CHARS);
    if (t == null) return null;
    out.t = t;
  }
  if (x.re !== undefined || x.rh !== undefined || x.rf !== undefined) {
    const tg = cleanTarget(x);
    if (!tg) return null;
    Object.assign(out, tg);
  }
  if (x.file !== undefined) {
    out.file = cleanFile(x.file);
    if (!out.file) return null;
  }
  if (x.poll !== undefined) {
    out.poll = cleanPoll(x.poll);
    if (!out.poll) return null;
  }
  if (x.tip !== undefined) {
    if (!x.tip || typeof x.tip !== 'object' || typeof x.tip.amount !== 'string' || !DIGITS_RE.test(x.tip.amount)) return null;
    // The asset by its id (a ticker can be anyone's): 0 is BEAM.
    if (x.tip.aid !== undefined && nat(x.tip.aid, 0xffffffff) == null) return null;
    // Who it is for, signed with it: in a group only that person is told to look for it.
    if (typeof x.tip.to !== 'string' || !KEY_RE.test(x.tip.to)) return null;
    out.tip = { amount: x.tip.amount, aid: x.tip.aid || 0, to: x.tip.to };
  }
  if ([out.file, out.poll, out.tip].filter(Boolean).length > 1) return null;
  if (!out.t && !out.file && !out.poll && !out.tip) return null;
  return out;
}

export function parsePart(body) {
  let x;
  try {
    x = JSON.parse(body);
  } catch {
    return null;
  }
  if (!x || typeof x !== 'object' || Object.keys(x).length !== 3) return null;
  if (typeof x.f !== 'string' || !ID_RE.test(x.f) || nat(x.i, FILE_MAX_PARTS - 1) == null || typeof x.d !== 'string') return null;
  if (!x.d || x.d.length > Math.ceil(PART_BYTES / 3) * 4 || !B64_RE.test(x.d)) return null;
  return { f: x.f, i: x.i, d: x.d };
}

/** A single emoji (or '' to take a reaction back): at most a few code points, no letters or digits. */
export function cleanEmoji(e) {
  if (e === '') return '';
  if (typeof e !== 'string' || chars(e) > 8 || e.length > 32 || HAS_TRICKY.test(e)) return null;
  return /^\p{Extended_Pictographic}/u.test(e) && !/[\p{L}\p{N}\s]/u.test(e) ? e : null;
}

export function parseReact(body) {
  let x;
  try {
    x = JSON.parse(body);
  } catch {
    return null;
  }
  if (!x || typeof x !== 'object' || Object.keys(x).length !== 4) return null;
  const tg = cleanTarget(x);
  const e = cleanEmoji(x.e);
  return !tg || e == null ? null : { ...tg, e };
}

export function parseVote(body) {
  let x;
  try {
    x = JSON.parse(body);
  } catch {
    return null;
  }
  if (!x || typeof x !== 'object' || Object.keys(x).length !== 4 || !Array.isArray(x.o)) return null;
  const tg = cleanTarget(x);
  if (!tg) return null;
  if (x.o.length > POLL_OPTIONS_MAX || x.o.some((i) => nat(i, POLL_OPTIONS_MAX - 1) == null) || new Set(x.o).size !== x.o.length) return null;
  return { ...tg, o: [...x.o].sort((a, b) => a - b) };
}

/** Which kind of file the bytes really are, by their first bytes (never the sender's word): an image or audio
 * mime the wallet shows, or null (only offered to save). */
export function sniff(bytes) {
  const b = bytes;
  const at = (i, ...v) => v.every((x, j) => b[i + j] === x);
  if (b.length > 3 && at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (b.length > 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (b.length > 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  if (b.length > 6 && (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61))) return 'image/gif';
  if (b.length > 4 && at(0, 0x1a, 0x45, 0xdf, 0xa3)) return 'audio/webm';
  if (b.length > 4 && at(0, 0x4f, 0x67, 0x67, 0x53)) return 'audio/ogg';
  if (b.length > 12 && at(4, 0x66, 0x74, 0x79, 0x70)) return 'audio/mp4';
  return null;
}

/** The body of each kind, checked: the parsed value, or null. */
export function parseBody(k, body) {
  if (typeof body !== 'string') return null;
  switch (k) {
    case 'rich':
      return parseRich(body);
    case 'part':
      return parsePart(body);
    case 'react':
      return parseReact(body);
    case 'vote':
      return parseVote(body);
    default:
      return body;
  }
}

export const b64 = (u8) => {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
};
export const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Text without its formatting marks (**, __, _, ~~, `, ```), for one-line places: quotes, the reply bar, the
 * chat list. Links stay as they are. */
export function plainText(text) {
  return String(text || '')
    .replace(/```([\s\S]+?)```/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/__([^_\n]+?)__/g, '$1')
    .replace(/(?<![\p{L}\p{N}_])_([^_\n]+?)_(?![\p{L}\p{N}_])/gu, '$1')
    .replace(/~~([^~\n]+?)~~/g, '$1')
    .replace(/\|\|(.+?)\|\|/g, '▒▒▒')
    .replace(/^>\s?/gm, '');
}

/** The most pixels a received image may have: a small file can decode into gigabytes. */
export const IMAGE_MAX_PIXELS = 40 * 1000 * 1000;

/** An image's width and height, read from its own bytes (never the sender's word), or null. */
export function imageSize(b) {
  const u16 = (i) => (b[i] << 8) | b[i + 1];
  const u32 = (i) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
  const le16 = (i) => b[i] | (b[i + 1] << 8);
  // Read as what the bytes are (the same answer that decides how they are drawn), never by a guess from two
  // bytes: a JPEG carrying "WEBP" in a comment must be measured as the JPEG the browser will decode.
  const type = sniff(b);
  if (type === 'image/png' && b.length > 24) return { w: u32(16), h: u32(20) }; // PNG IHDR
  if (type === 'image/gif' && b.length > 10) {
    // GIF: the larger of the screen and the first frame (some decoders grow the canvas to the frame)
    let w = le16(6);
    let hh = le16(8);
    let i = 13;
    if (b[10] & 0x80) i += 3 * (1 << ((b[10] & 7) + 1));
    while (i < b.length) {
      if (b[i] === 0x21) {
        i += 2;
        while (i < b.length && b[i]) i += b[i] + 1;
        i++;
      } else if (b[i] === 0x2c && i + 9 < b.length) {
        w = Math.max(w, le16(i + 1) + le16(i + 5));
        hh = Math.max(hh, le16(i + 3) + le16(i + 7));
        break;
      } else break;
    }
    return { w, h: hh };
  }
  if (type === 'image/webp' && b.length > 30) {
    // WebP: VP8 (lossy), VP8L (lossless) or VP8X (extended)
    const kind = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (kind === 'VP8 ') return { w: le16(26) & 0x3fff, h: le16(28) & 0x3fff };
    if (kind === 'VP8L') return { w: 1 + (((b[22] & 0x3f) << 8) | b[21]), h: 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)) };
    if (kind === 'VP8X') return { w: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), h: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
    return null;
  }
  if (type === 'image/jpeg') {
    // JPEG: walk the segments to a start-of-frame
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      // fill bytes: any number of 0xFF before a marker
      if (b[i + 1] === 0xff) {
        i++;
        continue;
      }
      const m = b[i + 1];
      // markers without a length: TEM, RST0-7, SOI, EOI
      if (m === 0x01 || (m >= 0xd0 && m <= 0xd9)) {
        i += 2;
        continue;
      }
      const len = u16(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: u16(i + 7), h: u16(i + 5) };
      // Only the segments a JPEG has before its frame (tables, app data, comments) are stepped over; anything
      // else (a stray 00, the scan before a frame) means this reader does not follow it: not drawn, only saved.
      const known = m === 0xc4 || m === 0xcc || (m >= 0xdb && m <= 0xdf) || (m >= 0xe0 && m <= 0xef) || m === 0xfe;
      if (!known || len < 2) return null;
      i += 2 + len;
    }
  }
  return null;
}
