// Beam PWA messages: the wire format and the checks every received message passes.
//
// Transport is BEAM's SBBS (wallet API send_message / read_messages): end-to-end encrypted to the
// receiver's address, kept by the nodes up to 12 hours. SBBS does not say who sent a message - the
// "sender" it reports is whatever the sender wrote (wallet.cpp SetTxParameter.m_From). So:
//
// - every message is signed with the sender's chat key, the key registered with an @name in the chat
//   contract (contracts/chat). sign_message with the key material the app shader reports ("me":
//   "pwa-chat.user" + contract id) signs with the very key the contract holds;
// - the signed text binds the contract, the kind, both keys, a random id, the time and the body's
//   SHA-256, so a message cannot be re-addressed, re-dated, edited or replayed into another deployment;
// - the receiver accepts only messages to its own key, from a key that holds an @name now, inside the
//   time window, not seen before (sender key + id), with a valid signature (verify_signature);
// - a group message (kind 'gm') is signed once, with the group in place of the receiver ("to" is "g" + the
//   group id), and the same signed message goes to every member's address: it cannot be replayed into a
//   chat or another group, and the receiver accepts it only from a key that is a member of that group now
//   (the chat contract's member list), while it is a member itself;
// - the "sender" SBBS reports is ignored. Each message goes out with a fresh random one: the receiving
//   wallet keeps one message per (sender's second, sender field) and drops the rest silently, so a fixed
//   field would lose two messages sent in the same second, and a forger could block someone's next
//   messages by sending first under their field.
//
// i18n-ignore-file: a wire format; refusals are codes for the caller, never shown as they are
import { parseBody } from './chat_content.js';

export const PROTO = 1;
export const KINDS = Object.freeze(['dm', 'ack', 'gm', 'rich', 'part', 'react', 'vote']);
/** Kinds that may go to a group ("to" = "g" + id); 'gm' only goes to one, 'dm' and 'ack' never. */
const TO_GROUP_OK = new Set(['gm', 'rich', 'part', 'react', 'vote']);
/** Longest body of a file piece, in UTF-8 bytes (base64 of lib/chat_content.js PART_BYTES, with its JSON). */
export const PART_BODY_MAX_BYTES = 24300;

/** Longest message text, in characters (code points). */
export const BODY_MAX_CHARS = 4000;
/** And in UTF-8 bytes. */
export const BODY_MAX_BYTES = 16000;
/** A message older than this is refused (the nodes keep SBBS messages 12 hours; ids are remembered 14 days). */
export const MAX_AGE_MS = 13 * 24 * 3600 * 1000;
/** Clock skew allowed into the future. */
export const MAX_SKEW_MS = 10 * 60 * 1000;

const KEY_RE = /^[0-9a-f]{64}0[01]$/;
const ID_RE = /^[0-9a-f]{32}$/;
const CID_RE = /^[0-9a-f]{64}$/;
// ECC::Signature serialised: nonce point (33 bytes: X, then Y as 00 or 01) + scalar (32 bytes)
const SIG_RE = /^[0-9a-f]{130}$/;
// secp256k1's group order. The engine's verify_signature THROWS ("invalid scalar") for a scalar at or above it
// instead of answering false; such a message is refused here, before the engine is asked.
const ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** A signature the engine can decode: Y flag 0 or 1, scalar below the group order. */
export function sigDecodable(sig) {
  if (typeof sig !== 'string' || !SIG_RE.test(sig)) return false;
  const y = sig.slice(64, 66);
  return (y === '00' || y === '01') && BigInt(`0x${sig.slice(66)}`) < ORDER;
}

const enc = new TextEncoder();

export const isKey = (s) => typeof s === 'string' && KEY_RE.test(s);
const GROUP_RE = /^g[0-9a-f]{64}$/;
/** A group's "to": "g" + its 32-byte id in hex. */
export const isGroupTo = (s) => typeof s === 'string' && GROUP_RE.test(s);
export const groupTo = (gid) => `g${gid}`;
/** A conversation's key in the vault: the other person's key, or a group's "g" + id. */
export const isConvKey = (s) => isKey(s) || isGroupTo(s);
export const isMsgId = (s) => typeof s === 'string' && ID_RE.test(s);

function hex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(text) {
  return hex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', enc.encode(text))));
}

/** A fresh message id: 16 random bytes. */
export function newMsgId(random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))) {
  return hex(random(16));
}

/**
 * A random SBBS sender field: channel 0, 32 random bytes, as the 80 hex digits send_message takes.
 * Nobody ever replies to it (replies go to the address the contract holds).
 */
export function randomSender(random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))) {
  return '0'.repeat(16) + hex(random(32));
}

/** The body's length checks; null when fine, else a code. A file piece is longer; its shape is checked later. */
export function bodyProblem(body, k = 'dm') {
  if (typeof body !== 'string') return 'body';
  if (k === 'part') return body.length > PART_BODY_MAX_BYTES ? 'tooLong' : null;
  if ([...body].length > BODY_MAX_CHARS + 200) return 'tooLong';
  if (enc.encode(body).length > BODY_MAX_BYTES + 800) return 'tooLong';
  if ((k === 'dm' || k === 'gm') && ([...body].length > BODY_MAX_CHARS || enc.encode(body).length > BODY_MAX_BYTES)) return 'tooLong';
  return null;
}

/** Where a kind may go: a group ("g" + id) or a person's key. */
export const toOk = (k, to) => (k === 'gm' ? isGroupTo(to) : TO_GROUP_OK.has(k) ? isGroupTo(to) || isKey(to) : isKey(to));

/** The exact text that is signed. Every field but the body has a fixed alphabet, so '|' cannot occur inside one. */
export async function signedText({ cid, k, from, to, id, ts, body }) {
  return ['pwa-chat/1', cid, k, from, to, id, String(ts), await sha256Hex(body)].join('|');
}

/** An unsigned message, checked. ts in milliseconds. */
export function draft({ cid, k = 'dm', from, to, body, ts = Date.now(), id = newMsgId() }) {
  if (!CID_RE.test(cid)) throw new TypeError('cid');
  if (!KINDS.includes(k)) throw new TypeError('kind');
  if (!isKey(from)) throw new TypeError('key');
  if (!toOk(k, to)) throw new TypeError('key');
  if (from === to) throw new TypeError('self');
  if (!isMsgId(id)) throw new TypeError('id');
  if (!Number.isSafeInteger(ts) || ts <= 0) throw new TypeError('ts');
  const p = bodyProblem(body, k);
  if (p) throw new RangeError(p);
  if (k === 'ack' && !isMsgId(body)) throw new TypeError('ack body');
  return { pwachat: PROTO, k, id, from, to, ts, body };
}

/** The message as it goes on the wire (send_message's `message` object). */
export function wire(d, sig) {
  if (!SIG_RE.test(sig)) throw new TypeError('sig');
  return { pwachat: PROTO, k: d.k, id: d.id, from: d.from, to: d.to, ts: d.ts, body: d.body, sig };
}

/**
 * The first checks on something read_messages returned, before anything is looked up or verified.
 * Returns {ok: true, msg} or {ok: false, why}. `seen(from, id)` says whether it was had before.
 */
export function precheck(raw, { myKey, now = Date.now(), seen = () => false }) {
  const m = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  if (!m || m.pwachat !== PROTO) return { ok: false, why: 'notOurs' };
  const keys = Object.keys(m);
  const want = ['pwachat', 'k', 'id', 'from', 'to', 'ts', 'body', 'sig'];
  if (keys.length !== want.length || !want.every((x) => keys.includes(x))) return { ok: false, why: 'shape' };
  if (!KINDS.includes(m.k)) return { ok: false, why: 'kind' };
  if (!isMsgId(m.id) || !isKey(m.from) || !sigDecodable(m.sig)) return { ok: false, why: 'shape' };
  // A group message is "to" its group (who is in it is checked against the contract after this); any other
  // kind is to this wallet's own key.
  if (!toOk(m.k, m.to)) return { ok: false, why: 'shape' };
  if (isKey(m.to) && m.to !== myKey) return { ok: false, why: 'notForMe' };
  if (m.from === myKey) return { ok: false, why: 'fromMe' };
  if (!Number.isSafeInteger(m.ts) || m.ts > now + MAX_SKEW_MS || m.ts < now - MAX_AGE_MS) return { ok: false, why: 'time' };
  if (bodyProblem(m.body, m.k)) return { ok: false, why: 'body' };
  if (!['dm', 'gm', 'ack'].includes(m.k) && parseBody(m.k, m.body) == null) return { ok: false, why: 'body' };
  if (m.k === 'ack' && !isMsgId(m.body)) return { ok: false, why: 'body' };
  if (seen(m.from, m.id)) return { ok: false, why: 'seen' };
  return { ok: true, msg: m };
}

// Characters that change how text around them reads (direction overrides and isolates, zero-width spaces,
// BOM), invisible controls, and blank look-alikes (Hangul fillers, braille blank, soft hyphen, variation
// selectors other than the emoji ones, tag characters). Removed before a body is shown; a newline and a tab
// stay. Kept on purpose: U+200C/U+200D (joiners: Persian, Hindi, and emoji like 👨‍👩‍👧) and U+FE0E/U+FE0F
// (text or emoji style). None of these can carry hidden words.
// eslint-disable-next-line no-control-regex, no-misleading-character-class
const HIDDEN_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f­͏؜ᅟᅠ឴឵᠋-᠏​‎‏‪-‮⁠-⁤⁦-⁯⠀ㅤ︀-︍﻿ﾠ￹-￻\u{e0000}-\u{e007f}]/gu;

/** The text to show for a body: hidden, blank-looking and direction-changing characters removed. */
export function displayText(body) {
  return String(body).replace(HIDDEN_RE, '');
}
