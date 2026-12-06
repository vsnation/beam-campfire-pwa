// Beam PWA messages as this device keeps them: sealed, one wallet's at a time.
//
// Messages are private conversations, so nothing about them is stored in the clear: not the text,
// not who they are with, not when. Every record is AES-256-GCM under a key from the wallet's
// database password (lib/contacts.js deriveSealKey: HKDF for created and restored wallets, PBKDF2
// for imported ones), with the record's own name bound as additional data, so records cannot be
// swapped for each other (one conversation's history shown as another's) or moved between wallets.
//
// Keys, under the wallet's prefix (deleted with the wallet):
//   chat:meta      the header: kind, wallet id, key derivation, salt (not secret)
//   chat:index     where reading stopped, ids already had, one line per conversation
//   chat:c:<id>    one conversation's messages; id = SHA-256(salt, the other person's key), so even
//                  the key names do not say who the conversations are with
//
// A record that does not open is never written over: the screens say so and stop.
//
// i18n-ignore-file: errors carry codes; the screens word them

import { randomBytes, b64, unb64, PBKDF2_MIN_ITERATIONS } from './envelope.js';
import { deriveSealKey, KDF_HKDF, KDF_PBKDF2 } from './contacts.js';
import { prefixOf } from './wallet_scope.js';
import { store as appStore } from './store.js';
import { MAX_AGE_MS, isKey, isMsgId, isConvKey } from './chat_proto.js';
import { cleanFile, cleanPoll, cleanEmoji, TEXT_MAX_CHARS, POLL_OPTIONS_MAX, FILE_MAX_PARTS } from './chat_content.js';

export const CHAT_DATA_INFO = 'beam-pwa-chat-v1';
const KIND = 'beam-pwa-chat';
const VERSION = 1;
const MAX_ITERATIONS = 20000000;

/** Messages kept per conversation (the oldest go first). */
const RH_RE = /^[0-9a-f]{32}$/;
export const MESSAGES_MAX = 1000;
/** Conversations kept (the least recent go first, with their messages). */
export const CONVERSATIONS_MAX = 500;
/** Received ids remembered, so a message is shown once (older than MAX_AGE_MS are refused anyway). */
export const SEEN_MAX = 50000;
export const BLOCKED_MAX = 5000;

const STATES = new Set(['sending', 'sent', 'delivered', 'failed']);

export class ChatVaultError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // 'locked' | 'malformed' | 'wrong_secret' | 'weak'
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = () => globalThis.crypto.subtle;

export const chatKeys = (walletId) => {
  const p = `${prefixOf(walletId)}chat:`;
  return { meta: `${p}meta`, index: `${p}index`, conv: (id) => `${p}c:${id}` };
};

const aad = (h, rec) => enc.encode(JSON.stringify([h.v, h.kind, h.walletId, h.kdf, h.iterations || 0, h.salt, rec]));

function emptyIndex() {
  return { lastId: 0, address: null, seen: {}, convs: {}, blocked: {} };
}

/** Whose pieces a file message's are (the vault's piece records are kept per sender): 'me', or their key. */
export function fileOwner(conv, m) {
  return m.dir === 'out' ? 'me' : String(conv).startsWith('g') ? m.from : conv;
}

export function cleanMsg(m) {
  if (!m || typeof m !== 'object' || !isMsgId(m.id) || (m.dir !== 'in' && m.dir !== 'out')) return null;
  if (!Number.isSafeInteger(m.ts) || typeof m.body !== 'string') return null;
  const out = { id: m.id, dir: m.dir, ts: m.ts, body: m.body };
  if (m.dir === 'out') out.state = STATES.has(m.state) ? m.state : 'sent';
  if (m.dir === 'in' && m.acked === true) out.acked = true;
  // Brought in from a chats file (lib/chat_backup.js mergeChats): drawn as such, never counted as written here.
  if (m.imported === true) out.imported = true;
  // In a group: who wrote it (their chat key).
  if (m.dir === 'in' && isKey(m.from)) out.from = m.from;
  // What a message can carry beyond text (lib/chat_content.js), each checked again here.
  // A hash of the exact body its sender signed: what a reply, reaction or vote must name to count.
  if (typeof m.h === 'string' && RH_RE.test(m.h)) out.h = m.h;
  // A reply: the message answered, by id, its sender's key and that hash (all three, or none).
  if (isMsgId(m.re) && typeof m.rh === 'string' && RH_RE.test(m.rh) && (isKey(m.rf) || m.rf === 'me')) Object.assign(out, { re: m.re, rh: m.rh, rf: m.rf });
  const file = cleanFile(m.file);
  if (file) {
    out.file = file;
    if (Number.isSafeInteger(m.got) && m.got >= 0 && m.got <= FILE_MAX_PARTS) out.got = m.got;
    if (m.done === true) out.done = true;
    if (m.bad === true) out.bad = true;
    // Not kept: this chat already held as many file bytes as it may (its pieces were never stored).
    if (m.dropped === true) out.dropped = true;
  }
  const poll = cleanPoll(m.poll);
  if (poll) {
    out.poll = poll;
    out.votes = {};
    if (m.votes && typeof m.votes === 'object') for (const [k, v] of Object.entries(m.votes).slice(0, 600)) if ((isKey(k) || k === 'me') && Array.isArray(v) && v.length <= POLL_OPTIONS_MAX && v.every((i) => Number.isSafeInteger(i) && i >= 0 && i < poll.opts.length)) out.votes[k] = v;
  }
  if (m.tip && typeof m.tip === 'object' && typeof m.tip.amount === 'string' && /^[1-9][0-9]{0,17}$/.test(m.tip.amount) && isKey(m.tip.to)) out.tip = { amount: m.tip.amount, aid: Number.isSafeInteger(m.tip.aid) && m.tip.aid >= 0 && m.tip.aid <= 0xffffffff ? m.tip.aid : 0, to: m.tip.to, ...(typeof m.tip.txId === 'string' && /^[0-9a-f]{32}$/.test(m.tip.txId) ? { txId: m.tip.txId } : {}) };
  if (m.reacts && typeof m.reacts === 'object') {
    const r = {};
    for (const [k, v] of Object.entries(m.reacts).slice(0, 600)) if ((isKey(k) || k === 'me') && cleanEmoji(v)) r[k] = v;
    if (Object.keys(r).length) out.reacts = r;
  }
  // When each person's newest reaction or vote here was signed: an older one arriving later changes nothing.
  if (m.mts && typeof m.mts === 'object') {
    const r = {};
    for (const [k, v] of Object.entries(m.mts).slice(0, 1200)) if (/^[rv]:/.test(k) && isKey(k.slice(2)) && Number.isSafeInteger(v) && v >= 0) r[k] = v;
    if (Object.keys(r).length) out.mts = r;
  }
  // too long: refused, never cut (the cheap length first; a code point is at most 2 UTF-16 units)
  if (out.body.length > TEXT_MAX_CHARS * 2 || (out.body.length > TEXT_MAX_CHARS && [...out.body].length > TEXT_MAX_CHARS)) return null;
  return out;
}

function cleanIndex(x) {
  if (!x || typeof x !== 'object') throw new ChatVaultError('malformed', 'index');
  const out = emptyIndex();
  out.lastId = Number.isSafeInteger(x.lastId) && x.lastId >= 0 ? x.lastId : 0;
  out.address = typeof x.address === 'string' && /^[0-9a-f]{1,80}$/.test(x.address) ? x.address : null;
  if (x.seen && typeof x.seen === 'object') for (const [k, v] of Object.entries(x.seen)) if (Number.isSafeInteger(v)) out.seen[k] = v;
  // People this wallet blocked: key -> when. Their messages are dropped unread and get no delivery note.
  if (x.blocked && typeof x.blocked === 'object') for (const [k, v] of Object.entries(x.blocked).slice(0, BLOCKED_MAX)) if (isKey(k) && Number.isSafeInteger(v)) out.blocked[k] = v;
  if (x.convs && typeof x.convs === 'object') {
    for (const [pk, c] of Object.entries(x.convs)) {
      if (!isConvKey(pk) || !c || typeof c !== 'object') continue;
      out.convs[pk] = {
        name: typeof c.name === 'string' ? c.name : null,
        display: typeof c.display === 'string' ? c.display : '',
        lastTs: Number.isSafeInteger(c.lastTs) ? c.lastTs : 0,
        lastText: typeof c.lastText === 'string' ? c.lastText : '',
        lastDir: c.lastDir === 'out' ? 'out' : 'in',
        unread: Number.isSafeInteger(c.unread) && c.unread > 0 ? c.unread : 0,
      };
    }
  }
  return out;
}

/**
 * One wallet's messages. kv is {get, set} (lib/store.js in the app, a Map wrapper in tests).
 * Changes run one at a time, in order (change()).
 */
export class ChatVault {
  #key = null;
  #header = null;
  #index = null;
  #convs = new Map();
  #opening = null;
  #queue = Promise.resolve();

  constructor({ kv, walletId, imported, dbPass, iterations = PBKDF2_MIN_ITERATIONS }) {
    if (!kv || typeof kv.get !== 'function' || typeof kv.set !== 'function') throw new TypeError('ChatVault needs a {get, set} storage');
    if (typeof dbPass !== 'string' || !dbPass) throw new ChatVaultError('locked', 'locked');
    this.kv = kv;
    this.walletId = walletId;
    this.keys = chatKeys(walletId);
    this.kdf = imported ? KDF_PBKDF2 : KDF_HKDF;
    this.dbPass = dbPass;
    this.iterations = iterations;
  }

  #open() {
    if (!this.#opening) {
      this.#opening = this.#doOpen().catch((e) => {
        this.#opening = null;
        throw e;
      });
    }
    return this.#opening;
  }

  async #doOpen() {
    const meta = await this.kv.get(this.keys.meta);
    if (meta === undefined || meta === null) {
      // No header: there must be nothing sealed either, or that would be lost by a new key.
      if ((await this.kv.get(this.keys.index)) != null) throw new ChatVaultError('malformed', 'records without a header');
      const h = { v: VERSION, kind: KIND, walletId: this.walletId, kdf: this.kdf, salt: b64(randomBytes(16)) };
      if (this.kdf === KDF_PBKDF2) h.iterations = this.iterations;
      this.#key = await this.#derive(h);
      await this.kv.set(this.keys.meta, h);
      this.#header = h;
      this.#index = emptyIndex();
      return;
    }
    if (!meta || typeof meta !== 'object' || meta.v !== VERSION || meta.kind !== KIND || typeof meta.salt !== 'string') throw new ChatVaultError('malformed', 'header');
    if (meta.walletId !== this.walletId) throw new ChatVaultError('wrong_secret', 'another wallet');
    if (meta.kdf !== this.kdf) throw new ChatVaultError(this.kdf === KDF_PBKDF2 ? 'weak' : 'malformed', 'key derivation');
    if (this.kdf === KDF_HKDF && meta.iterations !== undefined) throw new ChatVaultError('malformed', 'rounds');
    const h = { v: meta.v, kind: meta.kind, walletId: meta.walletId, kdf: meta.kdf, ...(meta.iterations !== undefined ? { iterations: meta.iterations } : {}), salt: meta.salt };
    this.#key = await this.#derive(h);
    this.#header = h;
    const idx = await this.#readRecord('index', this.keys.index);
    this.#index = idx == null ? emptyIndex() : cleanIndex(idx);
  }

  async #derive(h) {
    if (h.kdf === KDF_PBKDF2 && (!Number.isSafeInteger(h.iterations) || h.iterations < PBKDF2_MIN_ITERATIONS || h.iterations > MAX_ITERATIONS)) throw new ChatVaultError('weak', 'rounds');
    try {
      return await deriveSealKey(h, this.dbPass, CHAT_DATA_INFO);
    } catch {
      throw new ChatVaultError('locked', 'key');
    }
  }

  async #readRecord(rec, k) {
    const env = await this.kv.get(k);
    if (env === undefined || env === null) return null;
    if (!env || typeof env !== 'object' || env.v !== VERSION || env.kind !== KIND || env.rec !== rec || typeof env.iv !== 'string' || typeof env.ct !== 'string') throw new ChatVaultError('malformed', rec);
    try {
      const pt = await subtle().decrypt({ name: 'AES-GCM', iv: unb64(env.iv), additionalData: aad(this.#header, rec) }, this.#key, unb64(env.ct));
      return JSON.parse(dec.decode(pt));
    } catch {
      throw new ChatVaultError('wrong_secret', rec);
    }
  }

  async #writeRecord(rec, k, value) {
    const iv = randomBytes(12);
    const ct = await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: aad(this.#header, rec) }, this.#key, enc.encode(JSON.stringify(value)));
    await this.kv.set(k, { v: VERSION, kind: KIND, rec, iv: b64(iv), ct: b64(new Uint8Array(ct)) });
  }

  /** The record id of the conversation with `pk`: salted, so it does not name them. */
  async #convId(pk) {
    const d = await subtle().digest('SHA-256', enc.encode(`${this.#header.salt}|${pk}`));
    return Array.from(new Uint8Array(d).subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  async #conv(pk) {
    if (!isConvKey(pk)) throw new ChatVaultError('malformed', 'key');
    if (!this.#convs.has(pk)) {
      const id = await this.#convId(pk);
      const x = await this.#readRecord(`c:${id}`, this.keys.conv(id));
      const msgs = x && Array.isArray(x.msgs) ? x.msgs.map(cleanMsg).filter(Boolean) : [];
      this.#convs.set(pk, { msgs });
    }
    return this.#convs.get(pk);
  }

  /** The record id of a file's pieces: salted, like a conversation's. owner is the sender's key, or 'me'. */
  async #partsId(conv, owner, f) {
    const d = await subtle().digest('SHA-256', enc.encode(`${this.#header.salt}|a|${conv}|${owner}|${f}`));
    return Array.from(new Uint8Array(d).subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  /** A file's pieces as stored: {parts: {index: base64}} (empty when none). */
  async parts(conv, owner, f) {
    await this.#open();
    const id = await this.#partsId(conv, owner, f);
    const x = await this.#readRecord(`a:${id}`, this.keys.conv(`a${id}`));
    return x && x.parts && typeof x.parts === 'object' ? x.parts : {};
  }

  /** Stores a file's pieces (a whole new set: the caller merged what was there). */
  async putParts(conv, owner, f, parts) {
    await this.#open();
    const id = await this.#partsId(conv, owner, f);
    await this.#writeRecord(`a:${id}`, this.keys.conv(`a${id}`), { parts });
  }

  /** The index: {lastId, address, convs: {pk: {name, display, lastTs, lastText, lastDir, unread}}}. A copy. */
  async index() {
    await this.#open();
    return structuredClone({ lastId: this.#index.lastId, address: this.#index.address, convs: this.#index.convs, blocked: this.#index.blocked });
  }

  /** One conversation's messages, oldest first. A copy. */
  async messages(pk) {
    await this.#open();
    return structuredClone((await this.#conv(pk)).msgs);
  }

  /**
   * Runs fn(tx) alone and writes what it changed: conversations first, then the index (which says
   * where reading stopped), so a write cut short re-reads messages rather than losing them.
   *   tx.index                      the index, to change in place
   *   await tx.conv(pk)             that conversation ({msgs}), to change in place
   *   tx.seen(from, id) / tx.see(from, id, ts)
   */
  change(fn, now = Date.now()) {
    const run = this.#queue.then(async () => {
      await this.#open();
      const index = structuredClone(this.#index);
      const touched = new Map();
      const tx = {
        index,
        conv: async (pk) => {
          if (!touched.has(pk)) touched.set(pk, structuredClone(await this.#conv(pk)));
          return touched.get(pk);
        },
        seen: (from, id) => Object.prototype.hasOwnProperty.call(index.seen, `${from}:${id}`),
        see: (from, id, ts) => {
          index.seen[`${from}:${id}`] = ts;
        },
      };
      const r = await fn(tx);
      // What each touched conversation held before: a file whose message is gone takes its pieces with it.
      const before = new Map();
      for (const pk of touched.keys()) before.set(pk, await this.#conv(pk));
      // bounds
      // A conversation no longer in the index (deleted, or never started) is written empty.
      const dropped = [];
      for (const [pk, c] of touched) {
        c.msgs = c.msgs.map(cleanMsg).filter(Boolean);
        if (c.msgs.length > MESSAGES_MAX) c.msgs.splice(0, c.msgs.length - MESSAGES_MAX);
        if (!index.convs[pk]) {
          touched.delete(pk);
          dropped.push(pk);
        }
      }
      const convs = Object.entries(index.convs);
      if (convs.length > CONVERSATIONS_MAX) {
        convs.sort((a, b) => a[1].lastTs - b[1].lastTs);
        for (const [pk] of convs.slice(0, convs.length - CONVERSATIONS_MAX)) {
          delete index.convs[pk];
          touched.delete(pk);
          dropped.push(pk);
        }
      }
      const cutoff = now - MAX_AGE_MS - 24 * 3600 * 1000;
      let seen = Object.entries(index.seen).filter(([, ts]) => ts >= cutoff);
      if (seen.length > SEEN_MAX) seen = seen.sort((a, b) => b[1] - a[1]).slice(0, SEEN_MAX);
      index.seen = Object.fromEntries(seen);
      for (const pk of dropped) if (!before.has(pk)) before.set(pk, await this.#conv(pk));
      const gone = [];
      const deleted = new Set(dropped);
      for (const [pk, old] of before) {
        // (a file given up to make room, marked dropped, goes too)
        const kept = new Set(((touched.get(pk) || { msgs: [] }).msgs || []).filter((m) => m.file && !m.dropped).map((m) => fileOwner(pk, m) + '|' + m.file.f));
        // (one already given up before had its pieces deleted then; a whole chat deleted takes every file's, in
        // case one of those deletes did not happen)
        for (const m of old.msgs || []) if (m.file && (!m.dropped || deleted.has(pk)) && !kept.has(fileOwner(pk, m) + '|' + m.file.f)) gone.push([pk, fileOwner(pk, m), m.file.f]);
      }
      // The pieces of files no longer in any message: deleted (a photo deleted from a chat leaves no copy), and
      // before the messages are written: if this fails, the messages still name them and the next change tries again.
      for (const [pk, owner, f] of gone) {
        const id = await this.#partsId(pk, owner, f);
        if (typeof this.kv.del === 'function') await this.kv.del(this.keys.conv(`a${id}`));
        else await this.kv.set(this.keys.conv(`a${id}`), null);
      }
      for (const [pk, c] of touched) {
        const id = await this.#convId(pk);
        await this.#writeRecord(`c:${id}`, this.keys.conv(id), c);
        this.#convs.set(pk, c);
      }
      for (const pk of dropped) {
        const id = await this.#convId(pk);
        await this.#writeRecord(`c:${id}`, this.keys.conv(id), { msgs: [] });
        this.#convs.delete(pk);
      }
      await this.#writeRecord('index', this.keys.index, index);
      this.#index = index;
      return r;
    });
    this.#queue = run.catch(() => {});
    return run;
  }
}

// ---------------------------------------------------------------- the open wallet

let current = null; // {walletId, dbPass, vault}

/** The open wallet's chat vault ({record: {id, imported}, dbPass}), one per unlock; forgotten on lock. */
export function chatVaultFor(app, kv = null) {
  if (!app || !app.record || typeof app.record.id !== 'string') throw new ChatVaultError('locked', 'no wallet');
  if (!app.dbPass) throw new ChatVaultError('locked', 'locked');
  if (current && current.walletId === app.record.id && current.dbPass === app.dbPass) return current.vault;
  const vault = new ChatVault({ kv: kv || appStore, walletId: app.record.id, imported: Boolean(app.record.imported), dbPass: app.dbPass });
  current = { walletId: app.record.id, dbPass: app.dbPass, vault };
  if (app.lockHooks && !app.lockHooks.has(forgetChatVault)) app.lockHooks.add(forgetChatVault);
  return vault;
}

/** The vault of the wallet open now (after Messages opened it), or null: for the browser tests' own seeding. */
export function openedChatVault() {
  return current ? current.vault : null;
}

export function forgetChatVault() {
  current = null;
}
