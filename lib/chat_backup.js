// Chats in a file, to move them to another device or another wallet (Settings -> Backup, Messages -> ⋯).
//
// Chats are kept only on the device that read them (lib/chat_vault.js), sealed under that wallet's database
// password. A new device (same 12 words) or a new wallet starts with none: this file carries them over.
//
// The file is a password envelope (lib/envelope.js sealWithPassword: PBKDF2-SHA256, at least 600,000
// rounds, then AES-256-GCM, the file's own fields bound as additional data). Nothing about the chats is in
// the clear: not the text, not who they are with, not how many. The password is the person's choice, asked
// twice, with the same strength rule as a wallet password; without it the file is noise.
//
// What goes in: every conversation (the other person's key, the name and display name last seen, the
// messages). What does not: who is blocked, where this device's reading stopped, the ids already had, the
// address messages arrive at. Those belong to the device, and a new device makes its own.
//
// Bringing a file in never removes or changes anything here: messages are added by id (one already here stays as
// it is), and only what fits: no chat or message already here is ever pushed out, whatever dates the file
// carries. A file may come from anyone (sent with its password), so it is trusted as little as possible:
//   - messages dated in the future are left out (they would sort above everything and could never be pushed out);
//   - outgoing messages that were never sent there are left out (a "Try again" would send them as you);
//   - who is blocked is not brought in (a file could silently silence a real contact);
//   - nothing is added to the ids already had (the seen set), which a file could otherwise fill;
//   - every imported message keeps the mark `imported`, and the thread draws it as brought in from a file;
//     the preview names the people already here whose chats the file adds to.
// Imported messages count as read and get no delivery note, and imported outgoing messages do not count as
// "this wallet has written here" for delivery notes (lib/chat.js).
//
// i18n-ignore-file: errors carry codes; the screens word them
import { sealWithPassword, openWithPassword, EnvelopeError } from './envelope.js';
import { cleanMsg, MESSAGES_MAX, CONVERSATIONS_MAX } from './chat_vault.js';
import { isConvKey, isGroupTo, displayText, BODY_MAX_CHARS, MAX_SKEW_MS } from './chat_proto.js';

// Beam PWA's messages started in December 2026; an earlier date is not a real one.
const EARLIEST_TS = Date.UTC(2026, 10, 1);

export const CHATS_FILE_FORMAT = 'beam-pwa-chats';
export const CHATS_FILE_VERSION = 1;
// The envelope's "wallet id" field: a label, so a chats file can be brought into any wallet.
const LABEL = 'beam-pwa-chats';
// 500 chats of 1,000 messages of up to 4,000 characters is about 2 GB; no real history comes near it, and a
// file this big would hang the page. Refused before anything is read.
export const CHATS_FILE_MAX_BYTES = 64 * 1024 * 1024;
const PAD_TO = 64 * 1024;
// The rounds every chats file is sealed with: the file format's own number (not the app's minimum, which may
// rise; files already made must still open).
export const CHATS_FILE_ROUNDS = 600000;
const NAME_RE = /^[a-z][a-z0-9_]{2,31}$/;

export class ChatBackupError extends Error {
  constructor(code, detail = '') {
    super(detail || code);
    this.code = code; // tooBig | tooMuch | notChats | newer | wrongPassword | damaged | empty
  }
}

// A message that was received, or sent (sent or delivered): never one that is still sending or failed.
const sentOrReceived = (m) => m.dir === 'in' || m.state === 'sent' || m.state === 'delivered';

/** Everything a chats file carries, read from the vault: {v, convs: [{pk, name, display, msgs}]}. */
export async function exportChats(vault) {
  const idx = await vault.index();
  const convs = [];
  for (const [pk, c] of Object.entries(idx.convs)) {
    const msgs = (await vault.messages(pk)).filter(sentOrReceived);
    if (!msgs.length) continue;
    convs.push({ pk, name: c.name || null, display: c.display || '', msgs: msgs.map(({ imported, ...m }) => m) });
  }
  return { v: CHATS_FILE_VERSION, convs };
}

/** The file's text: the chats sealed under `password`. */
export async function sealChats(data, password) {
  // Padded to the next 64 KB, so the file's size does not tell how much was said (only roughly).
  // (in UTF-8 bytes: the file holds bytes, and most scripts take two to four per character)
  const bytes = new TextEncoder().encode(JSON.stringify(data)).length + 9; // + ',"pad":""'
  const padded = JSON.stringify({ ...data, pad: ' '.repeat(PAD_TO - (bytes % PAD_TO)) });
  const envelope = await sealWithPassword(padded, password, LABEL, { iterations: CHATS_FILE_ROUNDS });
  const text = JSON.stringify({ format: CHATS_FILE_FORMAT, v: CHATS_FILE_VERSION, envelope });
  // A file the other device would refuse is not made at all.
  if (text.length > CHATS_FILE_MAX_BYTES) throw new ChatBackupError('tooMuch');
  return text;
}

/** Is this a chats file at all (before any password is asked)? Returns the parsed outer object. */
export function readChatsFile(text, size = text.length) {
  if (size > CHATS_FILE_MAX_BYTES) throw new ChatBackupError('tooBig');
  let outer;
  try {
    outer = JSON.parse(text);
  } catch {
    throw new ChatBackupError('notChats');
  }
  if (!outer || typeof outer !== 'object' || outer.format !== CHATS_FILE_FORMAT) throw new ChatBackupError('notChats');
  if (outer.v !== CHATS_FILE_VERSION) throw new ChatBackupError(Number.isSafeInteger(outer.v) && outer.v > CHATS_FILE_VERSION ? 'newer' : 'notChats');
  if (!outer.envelope || typeof outer.envelope !== 'object' || outer.envelope.walletId !== LABEL) throw new ChatBackupError('notChats');
  // Chats files are always sealed at CHATS_FILE_ROUNDS: a file asking for more would only make the phone work
  // for a long time before saying no.
  if (outer.envelope.iterations !== CHATS_FILE_ROUNDS) throw new ChatBackupError('damaged', 'rounds');
  return outer;
}

/** Opens a chats file with its password. Resolves with {data, summary: {chats, messages}}. */
export async function openChats(outer, password) {
  let text;
  try {
    text = await openWithPassword(outer.envelope, password);
  } catch (e) {
    if (e instanceof EnvelopeError && e.code === 'wrong_secret') throw new ChatBackupError('wrongPassword');
    throw new ChatBackupError('damaged', String((e && e.code) || e));
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ChatBackupError('damaged', 'json');
  }
  const data = cleanChats(raw);
  const messages = data.convs.reduce((n, c) => n + c.msgs.length, 0);
  if (!data.convs.length) throw new ChatBackupError('empty');
  return { data, summary: { chats: data.convs.length, messages } };
}

/** Only well-formed entries, within the vault's limits. The file was sealed, but it may come from anywhere. */
export function cleanChats(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || raw.v !== CHATS_FILE_VERSION || !Array.isArray(raw.convs)) throw new ChatBackupError('damaged', 'shape');
  const seen = new Set();
  const convs = [];
  for (const c of raw.convs.slice(0, CONVERSATIONS_MAX)) {
    if (!c || typeof c !== 'object' || !isConvKey(c.pk) || seen.has(c.pk) || !Array.isArray(c.msgs)) continue;
    seen.add(c.pk);
    const ids = new Set();
    const msgs = [];
    for (const m of c.msgs.slice(-MESSAGES_MAX)) {
      const x = cleanMsg(m);
      // The cheap length first: spreading a huge body into characters would cost hundreds of MB.
      if (!x || x.body.length > BODY_MAX_CHARS * 2 || [...x.body].length > BODY_MAX_CHARS || ids.has(`${x.dir}:${x.id}`)) continue;
      // Not from the future (it would sort above everything here), not before BEAM's messages existed, and only
      // what was really sent or received: an unsent message would come with a "Try again" that sends it as you.
      if (x.ts > now + MAX_SKEW_MS || x.ts < EARLIEST_TS || !sentOrReceived(x)) continue;
      ids.add(`${x.dir}:${x.id}`);
      delete x.imported; // the mark is ours to set, never the file's
      // What a reply names (a body's hash) and when someone last reacted are worked out here, never taken from a
      // file: a file could make a later real reply point at text it chose, or freeze someone's reaction.
      delete x.h;
      delete x.mts;
      msgs.push(x);
    }
    if (!msgs.length) continue;
    // a person's @name follows the name rule; a group's name is ordinary text (shown as text, never trusted)
    const name = isGroupTo(c.pk) ? (typeof c.name === 'string' ? displayText(c.name).slice(0, 48) || null : null) : typeof c.name === 'string' && NAME_RE.test(c.name) ? c.name : null;
    convs.push({ pk: c.pk, name, display: typeof c.display === 'string' ? c.display.slice(0, 64) : '', msgs });
  }
  return { v: CHATS_FILE_VERSION, convs };
}

/**
 * Which of the file's chats are with people already here (so the preview can name them before anything is
 * added). Resolves with [{pk, name}] for each conversation in the file that this vault already has.
 */
export async function overlapWith(vault, data) {
  const idx = await vault.index();
  return data.convs.filter((c) => idx.convs[c.pk]).map((c) => ({ pk: c.pk, name: idx.convs[c.pk].name || null })); // never the file's own name
}

/**
 * Adds the file's chats to the vault, and only what fits: no chat or message already here is pushed out. A
 * message already here (same direction and id) stays as it is. New chats are added while there is room for
 * them (CONVERSATIONS_MAX); a chat here takes only as many messages as it has room for (MESSAGES_MAX).
 * Resolves with {chats, messages, left}: the conversations that got anything new, how many messages were
 * added, and how many did not fit.
 */
export async function mergeChats(vault, data, now = Date.now()) {
  return vault.change(async (tx) => {
    let chats = 0;
    let added = 0;
    let left = 0;
    let room = CONVERSATIONS_MAX - Object.keys(tx.index.convs).length;
    for (const c of data.convs) {
      const cur = tx.index.convs[c.pk];
      if (!cur && room <= 0) {
        left += c.msgs.length;
        continue;
      }
      const conv = await tx.conv(c.pk);
      const have = new Set(conv.msgs.map((m) => `${m.dir}:${m.id}`));
      let fresh = c.msgs.filter((m) => !have.has(`${m.dir}:${m.id}`) && m.ts <= now + MAX_SKEW_MS);
      const space = MESSAGES_MAX - conv.msgs.length;
      if (fresh.length > space) {
        left += fresh.length - Math.max(0, space);
        fresh = fresh.slice(-Math.max(0, space)); // the newest that fit; nothing here is pushed out
        if (space <= 0) fresh = [];
      }
      if (!fresh.length) {
        // A chat whose messages were written but whose line in the index was not (a write cut short): the line is
        // made again from its messages, or the vault would empty it as one nobody started.
        if (!cur && conv.msgs.length) {
          tx.index.convs[c.pk] = indexLine(conv.msgs, c, null);
          room--;
          chats++;
        }
        continue;
      }
      // Imported messages are read, answered where they came from, and marked as brought in from a file.
      for (const m of fresh) {
        m.imported = true;
        if (m.dir === 'in') m.acked = true;
      }
      conv.msgs = mergeIn(conv.msgs, fresh);
      tx.index.convs[c.pk] = indexLine(conv.msgs, c, cur);
      if (!cur) room--;
      chats++;
      added += fresh.length;
    }
    return { chats, messages: added, left };
  }, now);
}

/**
 * The messages here keep the order they arrived in (a sender's clock cannot move one): the file's messages,
 * oldest first, are slotted in before the first message here that is later than them.
 */
function mergeIn(here, fresh) {
  const incoming = [...fresh].sort((a, b) => a.ts - b.ts);
  const out = [];
  let j = 0;
  for (const m of here) {
    while (j < incoming.length && incoming[j].ts < m.ts) out.push(incoming[j++]);
    out.push(m);
  }
  while (j < incoming.length) out.push(incoming[j++]);
  return out;
}

/** A conversation's line in the index, from its messages. */
function indexLine(msgs, c, cur) {
  const last = msgs[msgs.length - 1];
  return {
    name: (cur && cur.name) || c.name,
    display: (cur && cur.display) || c.display,
    // never earlier than it was: a back-dated message from a file must not sink a chat in the list
    lastTs: Math.max(cur ? cur.lastTs : 0, last.ts),
    lastText: last.body.slice(0, 200),
    lastDir: last.dir,
    unread: cur ? cur.unread : 0,
  };
}

/** How many of the file's chats are new here, and how much room there is for chats. */
export async function roomFor(vault, data) {
  const idx = await vault.index();
  const here = Object.keys(idx.convs).length;
  const fresh = data.convs.filter((c) => !idx.convs[c.pk]).length;
  return { here, fresh, room: CONVERSATIONS_MAX - here };
}

/** The file's name: the date it was made, nothing about whose chats they are. */
export function chatsFileName(now = Date.now()) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  return `beam-pwa-chats-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.json`;
}
