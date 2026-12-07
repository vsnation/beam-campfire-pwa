// Beam PWA messages: @names on the chat contract, and private messages wallet to wallet.
//
// Names (contracts/chat, CHAT_CID). A name costs about 10 BEAM, once, and never expires. The
// registration is one transaction of three calls the app shader builds: buy NPH on BEAM's DEX
// (BEAM/NPH pool, 1% fee kind), add that NPH and BEAM to the same pool, and lock the LP tokens it
// gives in the chat contract, which has no way to give them back. Before anything is signed the
// built transaction is read in full (lib/contract_tx.js) and must be exactly those three calls, to
// those contracts, with the amounts on the screen to the groth, signed by this wallet's chat key.
//
// Messages (lib/chat_proto.js). Sent over BEAM's SBBS to the address the other person's name holds;
// SBBS encrypts them to that address. Each is signed with the sender's chat key, and a received one
// is shown only when its signature checks against a key that holds a name now: who wrote it comes
// from the signature, never from the address it came from (SBBS does not authenticate senders).
// They are kept on this device sealed (lib/chat_vault.js), never on a server.
//
// The chat key is derived from the wallet's master key with key material "pwa-chat.user" + CHAT_CID.
// No dApp can sign with it (lib/dapps/policy.js reserves it) or derive it (engine patch 0116), and no dApp
// reads messages at all (lib/dapps/session.js refuses read_messages).

import { t } from './i18n.js';
import { nativeApp, privilegedApp } from './contracts.js';
import { loadShader } from './shaders.js';
import { readContractTx, entryFee, toHex, fromHex, le, concat, bytesEqual, spendText } from './contract_tx.js';
import { keyHashOf, CHAT_CID } from './dapps/policy.js';
import * as P from './chat_proto.js';
import { parseBody, parseRich, PART_BYTES, FILE_MAX_BYTES, IMAGE_MIMES, AUDIO_MIMES, sniff, b64, unb64, plainText } from './chat_content.js';
import { budgetFor, unpack } from './chat_media.js';

export { CHAT_CID };
export const CHAT_SHADER_ID = 'c015e3e5db4543eb235ff1afdd2084fe0da3b27e82e0dd8002acd9986122d3e2';
export const CHAT_DEPLOY_HEIGHT = 4154536;
export const AMM_CID = '729fe098d9fd2b57705db1a05a74103dd4b891f535aef2ae69b47bcfdeef9cbf';
export const AID_NPH = 47;
export const LP_AID = 60;
const POOL_KIND = 2;

export const CHAT_METHOD = Object.freeze({ register: 4, updateProfile: 5 });
export const AMM_METHOD = Object.freeze({ addLiquidity: 5, trade: 7 });
export const CHAT_CHARGE = Object.freeze({ register: 280000, updateProfile: 195000 });
// Kernel comments the shaders write, checked byte for byte.
export const CHAT_KERNEL = Object.freeze({ register: 'Beam PWA chat: register', updateProfile: 'Beam PWA chat: update profile', trade: 'Amm trade', add: 'Amm add' }); // i18n-ignore: kernel comments, never shown

export const NAME_MIN = 3;
export const NAME_MAX = 32;
export const DISPLAY_MAX_BYTES = 64;
/** The address comment in the wallet: the address messages arrive at. */
export const ADDRESS_COMMENT = 'Beam PWA messages'; // i18n-ignore: stored in the wallet database, not shown here

const NAME_RE = /^[a-z][a-z0-9_]*$/;
const KEY_RE = /^[0-9a-f]{64}0[01]$/;
const ADDR_RE = /^[0-9a-f]{1,80}$/;
const WHOIS_TTL_MS = 5 * 60 * 1000;
// "Nobody has this key" is kept briefly: a name registered a moment ago must not stay invisible.
const WHOIS_MISS_TTL_MS = 30 * 1000;
const WHOIS_MAX = 2000;
// Who holds a name, read whole (view_names) at most this often, and once more per read when a sender is new.
const DIRECTORY_TTL_MS = 60 * 1000;
// A name has cost about 10 BEAM; a quote far above that (the owner may raise the fee) is refused, not shown.
export const PRICE_CEILING = 2500000000n; // 25 BEAM
const READ_BATCH = 200;
// A message from a key not in the names list makes receive() read the list again, at most this often.
const LIST_REFRESH_MS = 20000;
// At most this many delivery notes per read, and per ACKS_WINDOW_MS across reads: each costs this device a
// proof of work, and the poller may read many times in a row.
const ACKS_MAX = 20;
const ACKS_WINDOW_MS = 5000;

const ARGS_REGISTER = 33 + 40 + NAME_MAX + DISPLAY_MAX_BYTES + 8;
const ARGS_UPDATE = 33 + 40 + DISPLAY_MAX_BYTES;
const ARGS_TRADE = 4 + 4 + 1 + 8;
const ARGS_ADD = 4 + 4 + 1 + 8 + 8;

/** The network fee of a registration: three calls (contract_tx.js entryFee). 0.051 BEAM. */
export const REGISTER_NETWORK_FEE =
  entryFee({ argsBytes: ARGS_TRADE, spendAssets: [AID_NPH, 0], charge: 0 }) + entryFee({ argsBytes: ARGS_ADD, spendAssets: [0, AID_NPH, LP_AID], charge: 0 }) + entryFee({ argsBytes: ARGS_REGISTER, spendAssets: [LP_AID], charge: CHAT_CHARGE.register });
/** The network fee of moving messages to another address: one call. */
export const UPDATE_NETWORK_FEE = entryFee({ argsBytes: ARGS_UPDATE, spendAssets: [], charge: CHAT_CHARGE.updateProfile });

export class ChatError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    // busy, noName, hasName, taken, lookalike, badName, badDisplay, notFound, priceMoved, unexpected,
    // addressNotHere, tooLong, self, sendFailed
    this.code = code;
    Object.assign(this, extra);
  }
}

function builtWrong(what) {
  throw new ChatError('unexpected', t('Messages built a different transaction than this screen shows, so it was not sent. Try again; if it keeps happening, report it.'), { detail: what });
}

const enc = new TextEncoder();
const utf8 = (s) => enc.encode(s);

// ---------------------------------------------------------------- names

/** Why `name` cannot be a name (the contract's rule, contract.h IsValidName), or null. */
export function nameProblem(name) {
  if (typeof name !== 'string' || name.length < NAME_MIN) return 'short';
  if (name.length > NAME_MAX) return 'long';
  if (!NAME_RE.test(name)) return /^[a-z]/.test(name) ? 'chars' : 'start';
  if (name.includes('__') || name.endsWith('_')) return 'underscores';
  return null;
}

/** What someone types, as a name: lower case, no "@", no spaces around. */
export const cleanName = (s) => String(s || '').trim().replace(/^@/, '').toLowerCase();

/** Why `display` cannot be a display name, or null: up to 64 UTF-8 bytes, something visible, no controls. */
export function displayProblem(display) {
  if (typeof display !== 'string') return 'bad';
  if (utf8(display).length > DISPLAY_MAX_BYTES) return 'long';
  if (display !== P.displayText(display) || /[\n\t]/.test(display)) return 'bad';
  if (display && !display.trim()) return 'bad';
  return null;
}

/** An SBBS address as 80 hex digits (the wallet prints it without leading zeros). */
export function addr80(a) {
  const s = String(a || '').toLowerCase();
  if (!ADDR_RE.test(s)) throw new ChatError('unexpected', t('That is not a messages address.'));
  return s.padStart(80, '0');
}

const sameAddr = (a, b) => {
  try {
    return addr80(a) === addr80(b);
  } catch {
    return false;
  }
};

/**
 * A valid-looking address nobody owns, for price quotes before this wallet has a messages address:
 * key 32 x 0x11, channel BE64(key[0..8]) % 1024 = 0x111 (contract.h IsValidAddrShape).
 */
export const QUOTE_ADDR = `0000000000000111${'11'.repeat(32)}`;

// ---------------------------------------------------------------- shader args

const join = (action, p = {}) => [`role=user`, `action=${action}`, `cid=${CHAT_CID}`, ...Object.entries(p).map(([k, v]) => `${k}=${v}`)].join(',');

export const chatArgs = Object.freeze({
  me: () => join('me'),
  viewParams: () => join('view_params'),
  viewName: (name) => join('view_name', { name }),
  whoisPk: (pk) => join('whois_pk', { pk }),
  viewNames: () => join('view_names'),
  register: ({ name, display, addr, predict = false }) => join('register', { name, ...(display ? { display: toHex(utf8(display)) } : {}), addr: addr80(addr), ...(predict ? { predict: 1 } : {}) }),
  updateProfile: ({ display, addr }) => join('update_profile', { ...(display ? { display: toHex(utf8(display)) } : {}), addr: addr80(addr) }),
});

function big(v, what) {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === 'string' && /^[0-9]+$/.test(v)) return BigInt(v);
  if (typeof v === 'bigint' && v >= 0n) return v;
  throw new ChatError('unexpected', t('The messages contract answered something unreadable.'), { detail: what });
}

function str(v) {
  return typeof v === 'string' ? v : '';
}

/** A profile as the shader prints it, checked. */
export function parseProfile(p) {
  if (!p || typeof p !== 'object') return null;
  if (typeof p.name !== 'string' || nameProblem(p.name) || !KEY_RE.test(str(p.pk)) || !ADDR_RE.test(str(p.addr))) return null;
  return { name: p.name, pk: p.pk, addr: p.addr, height: Number(p.height) || 0, display: P.displayText(str(p.display)).slice(0, DISPLAY_MAX_BYTES) };
}

/** The registration plan from a register output (predict or real): what it pays and locks. */
export function parsePlan(out) {
  const f = out && out.fee;
  if (!f || typeof f !== 'object') throw new ChatError('unexpected', t('The messages contract answered something unreadable.'), { detail: 'no fee' }); // i18n-ignore: a detail for logs, never shown
  const plan = { nphBuy: big(f.nph_buy, 'nph_buy'), beamTrade: big(f.beam_trade, 'beam_trade'), beamAdd: big(f.beam_add, 'beam_add'), lp: big(f.lp, 'lp'), lpAid: Number(f.lp_aid), feeLp: big(out.fee_lp, 'fee_lp') };
  const total = big(f.beam_total, 'beam_total');
  if (plan.lpAid !== LP_AID || total !== plan.beamTrade + plan.beamAdd || !plan.nphBuy || !plan.beamTrade || !plan.beamAdd || plan.lp < plan.feeLp || !plan.feeLp) throw new ChatError('unexpected', t('The messages contract answered something unreadable.'), { detail: 'plan' });
  if (total > PRICE_CEILING) throw new ChatError('priceHigh', t('Names cost far more than usual right now, so this wallet will not pay it. Nothing was sent.'));
  plan.beamTotal = total;
  plan.networkFee = REGISTER_NETWORK_FEE;
  return plan;
}

// ---------------------------------------------------------------- built transaction checks

/** One entry: the contract, the method, not dependent, the charge, the comment and the signers. */
function entryIs(e, { cid, method, charge, comment, sigs }) {
  if (e.contractId !== cid) builtWrong(`a call to ${e.contractId}`); // i18n-ignore: builtWrong() detail for logs, never shown
  if (e.method !== method) builtWrong(`method ${e.method} on ${cid.slice(0, 8)}`); // i18n-ignore: builtWrong() detail for logs, never shown
  if (e.isDependent || e.isAdvanced) builtWrong('a dependent or advanced call'); // i18n-ignore: builtWrong() detail for logs, never shown
  if (e.charge !== charge) builtWrong(`charge ${e.charge}`); // i18n-ignore: builtWrong() detail for logs, never shown
  if (e.comment !== comment) builtWrong(`comment "${e.comment}"`); // i18n-ignore: builtWrong() detail for logs, never shown
  if (e.signatureKeyHashes.length !== sigs.length || sigs.some((h, i) => e.signatureKeyHashes[i] !== h)) builtWrong('signing keys'); // i18n-ignore: builtWrong() detail for logs, never shown
}

function spendIs(e, want, what) {
  const ok = e.spend.size === want.size && [...want].every(([k, v]) => e.spend.get(k) === v);
  if (!ok) builtWrong(`${what} moves ${spendText(e.spend)}, expected ${spendText(want)}`); // i18n-ignore: builtWrong() detail for logs, never shown
}

const textBytes = (s, n) => {
  const b = utf8(s);
  if (b.length > n) builtWrong('text too long'); // i18n-ignore: builtWrong() detail for logs, never shown
  return concat(b, new Uint8Array(n - b.length));
};

/**
 * A registration as built, checked against what the screen shows: {pk, keyHash, addr, name, display,
 * plan}. Returns the decoded transaction. A pool that moved since the quote is 'priceMoved'.
 */
export function checkRegisterTx(raw, { pk, keyHash, addr, name, display, plan }) {
  let d;
  try {
    d = readContractTx(raw);
  } catch (e) {
    builtWrong(`cannot read: ${e.message}`); // i18n-ignore: builtWrong() detail for logs, never shown
  }
  if (d.entries.length !== 3) builtWrong(`${d.entries.length} calls`); // i18n-ignore: builtWrong() detail for logs, never shown
  if (d.appShader != null || d.spendMax != null) builtWrong('an app body or a spend limit'); // i18n-ignore: builtWrong() detail for logs, never shown
  const [trade, add, reg] = d.entries;
  entryIs(trade, { cid: AMM_CID, method: AMM_METHOD.trade, charge: 0, comment: CHAT_KERNEL.trade, sigs: [] });
  entryIs(add, { cid: AMM_CID, method: AMM_METHOD.addLiquidity, charge: 0, comment: CHAT_KERNEL.add, sigs: [] });
  entryIs(reg, { cid: CHAT_CID, method: CHAT_METHOD.register, charge: CHAT_CHARGE.register, comment: CHAT_KERNEL.register, sigs: [keyHash] });
  // The amounts are the shader's own reading of the pool now: anything but the quote shown is refused.
  const regArgs = reg.args;
  if (regArgs.length !== ARGS_REGISTER) builtWrong('register arguments'); // i18n-ignore: builtWrong() detail for logs, never shown
  const lp = regArgs.slice(ARGS_REGISTER - 8).reduce((s, b, i) => s + (BigInt(b) << BigInt(8 * i)), 0n);
  const tradeBuy = trade.args.length === ARGS_TRADE ? trade.args.slice(9).reduce((s, b, i) => s + (BigInt(b) << BigInt(8 * i)), 0n) : -1n;
  if (lp !== plan.lp || tradeBuy !== plan.nphBuy || trade.spend.get(0) !== plan.beamTrade) throw new ChatError('priceMoved', t('The price moved while this was being prepared. Nothing was sent. Look at the new price.'));
  if (!bytesEqual(trade.args, concat(le(AID_NPH, 4), le(0, 4), le(POOL_KIND, 1), le(plan.nphBuy, 8)))) builtWrong('trade arguments'); // i18n-ignore: builtWrong() detail for logs, never shown
  if (!bytesEqual(add.args, concat(le(0, 4), le(AID_NPH, 4), le(POOL_KIND, 1), le(plan.beamAdd, 8), le(plan.nphBuy, 8)))) builtWrong('add arguments'); // i18n-ignore: builtWrong() detail for logs, never shown
  const want = concat(fromHex(pk), fromHex(addr80(addr)), textBytes(name, NAME_MAX), textBytes(display || '', DISPLAY_MAX_BYTES), le(plan.lp, 8));
  if (!bytesEqual(regArgs, want)) builtWrong('register arguments'); // i18n-ignore: builtWrong() detail for logs, never shown
  spendIs(trade, new Map([[0, plan.beamTrade], [AID_NPH, -plan.nphBuy]]), 'the trade'); // i18n-ignore: builtWrong() detail for logs, never shown
  spendIs(add, new Map([[0, plan.beamAdd], [AID_NPH, plan.nphBuy], [LP_AID, -plan.lp]]), 'the deposit'); // i18n-ignore: builtWrong() detail for logs, never shown
  spendIs(reg, new Map([[LP_AID, plan.lp]]), 'the name'); // i18n-ignore: builtWrong() detail for logs, never shown
  if (d.spend.size !== 1 || d.spend.get(0) !== plan.beamTotal) builtWrong(`the whole moves ${spendText(d.spend)}`); // i18n-ignore: builtWrong() detail for logs, never shown
  if (d.fee !== REGISTER_NETWORK_FEE) builtWrong(`a network fee of ${d.fee}`); // i18n-ignore: builtWrong() detail for logs, never shown
  return d;
}

/** Moving messages to another address, as built: one signed call that moves nothing. */
export function checkUpdateTx(raw, { pk, keyHash, addr, display }) {
  let d;
  try {
    d = readContractTx(raw);
  } catch (e) {
    builtWrong(`cannot read: ${e.message}`); // i18n-ignore: builtWrong() detail for logs, never shown
  }
  if (d.entries.length !== 1) builtWrong(`${d.entries.length} calls`); // i18n-ignore: builtWrong() detail for logs, never shown
  if (d.appShader != null || d.spendMax != null) builtWrong('an app body or a spend limit'); // i18n-ignore: builtWrong() detail for logs, never shown
  const e = d.entries[0];
  entryIs(e, { cid: CHAT_CID, method: CHAT_METHOD.updateProfile, charge: CHAT_CHARGE.updateProfile, comment: CHAT_KERNEL.updateProfile, sigs: [keyHash] });
  if (!bytesEqual(e.args, concat(fromHex(pk), fromHex(addr80(addr)), textBytes(display || '', DISPLAY_MAX_BYTES)))) builtWrong('profile arguments'); // i18n-ignore: builtWrong() detail for logs, never shown
  if (d.spend.size !== 0) builtWrong(`moves ${spendText(d.spend)}`); // i18n-ignore: builtWrong() detail for logs, never shown
  if (d.fee !== UPDATE_NETWORK_FEE) builtWrong(`a network fee of ${d.fee}`); // i18n-ignore: builtWrong() detail for logs, never shown
  return d;
}

// ---------------------------------------------------------------- groups
// Who is in a group, its admins, bans and invites live in the chat contract (contracts/chat); messages never
// do. Every change is a call signed by this wallet's chat key, built by the app shader and checked here to the
// byte before anyone is asked to approve it. None of them moves money: each costs only its network fee.

export const GROUP_NAME_MAX = 48; // bytes of UTF-8 (contract.h s_GroupNameMax)
export const GROUP_MEMBERS_MAX = 500;
export const GROUP_ROLE = Object.freeze({ member: 0, admin: 1, creator: 2 });
const GID_RE = /^[0-9a-f]{64}$/;

// method number, charge and kernel comment of each group call (contract.h Method::*, app.cpp s_Charge*)
export const GROUP_CALL = Object.freeze({
  create: { method: 7, charge: 180000, comment: 'Beam PWA chat: create group', args: 33 + 8 + GROUP_NAME_MAX + 32 + 32 + 4 + 1 }, // i18n-ignore: a kernel comment, never shown
  update: { method: 8, charge: 140000, comment: 'Beam PWA chat: update group', args: 33 + 32 + GROUP_NAME_MAX + 32 + 32 + 4 + 1 }, // i18n-ignore: a kernel comment, never shown
  invite: { method: 9, charge: 135000, comment: 'Beam PWA chat: invite', args: 33 + 32 + 33 }, // i18n-ignore: a kernel comment, never shown
  uninvite: { method: 10, charge: 90000, comment: 'Beam PWA chat: uninvite', args: 33 + 32 + 33 }, // i18n-ignore: a kernel comment, never shown
  join: { method: 11, charge: 250000, comment: 'Beam PWA chat: join', args: 33 + 32 }, // i18n-ignore: a kernel comment, never shown
  leave: { method: 12, charge: 215000, comment: 'Beam PWA chat: leave', args: 33 + 32 }, // i18n-ignore: a kernel comment, never shown
  remove: { method: 13, charge: 270000, comment: 'Beam PWA chat: remove', args: 33 + 32 + 33 + 1 }, // i18n-ignore: a kernel comment, never shown
  ban: { method: 13, charge: 270000, comment: 'Beam PWA chat: ban', args: 33 + 32 + 33 + 1 }, // i18n-ignore: a kernel comment, never shown
  unban: { method: 14, charge: 90000, comment: 'Beam PWA chat: unban', args: 33 + 32 + 33 }, // i18n-ignore: a kernel comment, never shown
  setRole: { method: 15, charge: 90000, comment: 'Beam PWA chat: set role', args: 33 + 32 + 33 + 1 }, // i18n-ignore: a kernel comment, never shown
  offerCreator: { method: 16, charge: 95000, comment: 'Beam PWA chat: offer group', args: 33 + 32 + 33 }, // i18n-ignore: a kernel comment, never shown
  acceptCreator: { method: 17, charge: 200000, comment: 'Beam PWA chat: accept group', args: 33 + 32 }, // i18n-ignore: a kernel comment, never shown
  delete: { method: 18, charge: 205000, comment: 'Beam PWA chat: delete group', args: 33 + 32 }, // i18n-ignore: a kernel comment, never shown
}); // i18n-ignore: kernel comments, never shown

/** The network fee of one group call (one contract call, no funds moved). */
export const groupFee = (kind) => entryFee({ argsBytes: GROUP_CALL[kind].args, spendAssets: [], charge: GROUP_CALL[kind].charge });

/** Why `name` cannot be a group name (contract.h IsValidText, non-empty), or null. */
export function groupNameProblem(name) {
  if (typeof name !== 'string' || !name.trim()) return 'empty';
  if (utf8(name).length > GROUP_NAME_MAX) return 'long';
  if (P.displayText(name) !== name) return 'chars';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'chars';
  // "@bob" would read as a person in the list
  if (/^\s*@/.test(name)) return 'chars';
  return null;
}

export const groupArgs = Object.freeze({
  list: () => join('list_groups'),
  view: (gid) => join('view_group', { gid }),
  mine: () => join('my_groups'),
  invites: () => join('my_invites'),
  create: ({ nonce, name, maxMembers, open }) => join('create_group', { nonce: String(nonce), gname: toHex(utf8(name)), max_members: maxMembers, open: open ? 1 : 0 }),
  update: ({ gid, name, maxMembers, open }) => join('update_group', { gid, gname: toHex(utf8(name)), max_members: maxMembers, open: open ? 1 : 0 }),
  invite: (gid, target) => join('invite', { gid, target }),
  uninvite: (gid, target) => join('uninvite', { gid, target }),
  join: (gid) => join('join', { gid }),
  leave: (gid) => join('leave', { gid }),
  remove: (gid, target, ban) => join('remove', { gid, target, ban: ban ? 1 : 0 }),
  unban: (gid, target) => join('unban', { gid, target }),
  setRole: (gid, target, role) => join('set_role', { gid, target, new_role: role }),
  offerCreator: (gid, target) => join('offer_creator', { gid, target }),
  acceptCreator: (gid) => join('accept_creator', { gid }),
  delete: (gid) => join('delete_group', { gid }),
});

/** The exact argument bytes the contract gets for a group call (contract.h, #pragma pack 1, little-endian). */
export function groupCallBytes(kind, { pk, gid, target, nonce, name, maxMembers, open, ban, role }) {
  const zero32 = new Uint8Array(32);
  switch (kind) {
    case 'create':
      return concat(fromHex(pk), le(BigInt(nonce), 8), textBytes(name, GROUP_NAME_MAX), zero32, zero32, le(maxMembers, 4), le(open ? 1 : 0, 1));
    case 'update':
      return concat(fromHex(pk), fromHex(gid), textBytes(name, GROUP_NAME_MAX), zero32, zero32, le(maxMembers, 4), le(open ? 1 : 0, 1));
    case 'invite':
    case 'uninvite':
    case 'unban':
    case 'offerCreator':
      return concat(fromHex(pk), fromHex(gid), fromHex(target));
    case 'remove':
    case 'ban':
      return concat(fromHex(pk), fromHex(gid), fromHex(target), le(ban ? 1 : 0, 1));
    case 'setRole':
      return concat(fromHex(pk), fromHex(gid), fromHex(target), le(role, 1));
    default: // join, leave, acceptCreator, delete
      return concat(fromHex(pk), fromHex(gid));
  }
}

/** A group call as built, checked against what the screen asked for: one signed call that moves nothing. */
export function checkGroupTx(raw, kind, { keyHash, ...fields }) {
  let d;
  try {
    d = readContractTx(raw);
  } catch (e) {
    builtWrong(`cannot read: ${e.message}`); // i18n-ignore: builtWrong() detail for logs, never shown
  }
  if (d.entries.length !== 1) builtWrong(`${d.entries.length} calls`); // i18n-ignore: builtWrong() detail for logs, never shown
  if (d.appShader != null || d.spendMax != null) builtWrong('an app body or a spend limit'); // i18n-ignore: builtWrong() detail for logs, never shown
  const c = GROUP_CALL[kind];
  const e = d.entries[0];
  entryIs(e, { cid: CHAT_CID, method: c.method, charge: c.charge, comment: c.comment, sigs: [keyHash] });
  if (!bytesEqual(e.args, groupCallBytes(kind, fields))) builtWrong(`${kind} arguments`); // i18n-ignore: builtWrong() detail for logs, never shown
  if (d.spend.size !== 0) builtWrong(`moves ${spendText(d.spend)}`); // i18n-ignore: builtWrong() detail for logs, never shown
  if (d.fee !== groupFee(kind)) builtWrong(`a network fee of ${d.fee}`); // i18n-ignore: builtWrong() detail for logs, never shown
  return d;
}

/** A group as the shader prints it, checked; null if it is not one. */
export function parseGroup(g) {
  if (!g || typeof g !== 'object' || !GID_RE.test(str(g.gid)) || !KEY_RE.test(str(g.creator))) return null;
  const name = P.displayText(str(g.name)).slice(0, GROUP_NAME_MAX);
  if (!name.trim()) return null;
  const n = (v) => (Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
  return { gid: g.gid, name, creator: g.creator, open: Number(g.open) === 1, maxMembers: n(g.max_members), members: n(g.members), deleted: Number(g.deleted) === 1, height: n(g.height) };
}

/** view_group's answer: {group, members: [{pk, role, name}], bans: [...], invites: [...], creatorOffer}. */
export function parseGroupView(out) {
  const group = parseGroup(out && out.group);
  if (!group) return null;
  const people = (arr) =>
    (Array.isArray(arr) ? arr : [])
      .filter((x) => x && KEY_RE.test(str(x.pk)))
      .map((x) => ({ pk: x.pk, role: Math.min(2, Math.max(0, Number(x.role) || 0)), name: typeof x.name === 'string' && !nameProblem(x.name) ? x.name : null, by: KEY_RE.test(str(x.by)) ? x.by : null }));
  return { group, members: people(out.members), bans: people(out.bans), invites: people(out.invites), creatorOffer: KEY_RE.test(str(out.creator_offer)) ? out.creator_offer : null };
}

/** The approve sheet must show what was built and checked, to the groth. */
function consentMatches(getBuilt) {
  return (req) => {
    const d = getBuilt();
    const bad = { code: 'unexpected', message: t('The wallet built something other than what this screen shows. Nothing was sent.') };
    if (!d || req.kind !== 'contract') return bad;
    const same = (list, map) => list.length === map.size && list.every((x) => map.get(x.assetId) === x.amount);
    if (!same(req.spends, d.pays) || !same(req.receives, d.receives)) return bad;
    if (req.fee !== d.fee) return { code: 'unexpected', message: t('The network fee is not the one this screen expected. Nothing was sent.') };
    return null;
  };
}

// ---------------------------------------------------------------- the service

/**
 * deps:
 *   view(args) / transact(args, opts)   the chat app shader on the wallet's own app
 *   call(method, params)                any wallet API method on the wallet's own app
 *   vault()                             -> this wallet's ChatVault
 *   now()                               ms
 */
export function createChat(deps0) {
  // Once its wallet locks or another opens (forgetChat), this service does nothing more: a step that was still
  // running (a photo being made smaller, a recording) cannot write into the next wallet's chats.
  const closed = () => {
    if (svc.closed) throw new ChatError('locked', t('The wallet is locked.'));
  };
  const deps = {
    ...deps0,
    vault: async () => {
      closed();
      return deps0.vault();
    },
    call: async (...a) => {
      closed();
      return deps0.call(...a);
    },
    view: async (...a) => {
      closed();
      return deps0.view(...a);
    },
    transact: async (...a) => {
      closed();
      return deps0.transact(...a);
    },
  };
  const now = deps.now || (() => Date.now());
  const ackBudget = { at: -Infinity, left: 0 };
  /** One delivery note from the shared budget, or false when this window's notes are spent. */
  const takeAck = () => {
    if (now() - ackBudget.at >= ACKS_WINDOW_MS) Object.assign(ackBudget, { at: now(), left: ACKS_MAX });
    if (ackBudget.left <= 0) return false;
    ackBudget.left--;
    return true;
  };
  let meCache = null;
  let flow = null;
  const whois = new Map(); // pk -> {profile|null, at}

  const busy = () => new ChatError('busy', t('Another messages transaction is in progress. Finish or cancel it first.'));
  async function locked(fn) {
    if (flow) throw busy();
    const token = {};
    flow = token;
    try {
      return await fn();
    } finally {
      if (flow === token) flow = null;
    }
  }

  async function me(fresh = false) {
    if (meCache && !fresh) return meCache;
    const out = await deps.view(chatArgs.me());
    const pk = str(out && out.pk);
    const km = str(out && out.key_material);
    if (!KEY_RE.test(pk) || !/^[0-9a-f]{2,}$/.test(km)) throw new ChatError('unexpected', t('The messages contract answered something unreadable.'), { detail: 'me' });
    // The key material must be the chat's own ("pwa-chat.user" + cid): never sign with anything else.
    if (km !== toHex(utf8('pwa-chat.user')) + CHAT_CID) throw new ChatError('unexpected', t('The messages contract answered something unreadable.'), { detail: 'key material' }); // i18n-ignore: a detail for logs, never shown
    const profile = out.profile ? parseProfile(out.profile) : null;
    if (out.profile && (!profile || profile.pk !== pk)) throw new ChatError('unexpected', t('The messages contract answered something unreadable.'), { detail: 'my profile' }); // i18n-ignore: a detail for logs, never shown
    meCache = { pk, keyMaterial: km, keyHash: await keyHashOf(km), profile };
    if (deps.onMe && !svc.closed) Promise.resolve().then(() => deps.onMe(Boolean(profile))).catch(() => {});
    return meCache;
  }

  async function lookupPk(pk, fresh = false) {
    if (!KEY_RE.test(pk)) return null;
    const c = whois.get(pk);
    // A name is kept 5 minutes; "holds no name" only 30 s, so someone who just got one is found soon.
    if (!fresh && c && c.profile && now() - c.at < WHOIS_TTL_MS) return c.profile;
    if (!fresh && c && !c.profile && now() - c.at < WHOIS_MISS_TTL_MS) return null;
    const out = await deps.view(chatArgs.whoisPk(pk));
    const profile = out && Number(out.found) === 1 ? parseProfile(out.profile) : null;
    const checked = profile && profile.pk === pk ? profile : null;
    if (whois.size >= WHOIS_MAX) whois.clear();
    whois.set(pk, { profile: checked, at: now() });
    return checked;
  }

  // Every key that holds a name now, read in one view. A message from a key not in it is dropped without
  // asking the contract, so a flood from made-up keys costs one read per poll, not one per message.
  let dir = null;
  const directoryAt = () => (dir ? dir.at : -Infinity);
  // receive(): rows with an id up to `covered` were fetched before the names list was last read; the first
  // read of a session starts again from the beginning (sessionRead).
  let covered = 0;
  let sessionRead = false;
  let receiving = Promise.resolve();
  async function directory(fresh = false) {
    if (dir && !fresh && now() - dir.at < DIRECTORY_TTL_MS) return dir.byPk;
    const out = await deps.view(chatArgs.viewNames());
    if (!out || !Array.isArray(out.names)) throw new ChatError('unexpected', t('The messages contract answered something unreadable.'), { detail: 'names' }); // i18n-ignore: a detail for logs, never shown
    const byPk = new Map();
    for (const raw of out.names) {
      const p = parseProfile(raw);
      if (p) byPk.set(p.pk, p);
    }
    dir = { byPk, at: now() };
    for (const [pk, p] of byPk) whois.set(pk, { profile: p, at: dir.at });
    return byPk;
  }

  // ---- groups: who is in them, read from the contract
  const groupViews = new Map(); // gid -> {view, at}
  const groupCovered = new Map(); // gid -> rows up to this id were stored before its member list was last read
  let mine = null; // {gids, at}: the groups this wallet is in
  let mineCovered = 0;

  // A group the contract does not know (or no longer prints) answers with the shader's own error: that is
  // "not a group", never "could not check", or a crafted group id could make the inbox wait forever.
  async function readGroupView(gid) {
    try {
      const out = await deps.view(groupArgs.view(gid));
      return out && !out.error ? parseGroupView(out) : null;
    } catch (e) {
      if (e && e.code === 'shader') return null;
      throw e;
    }
  }

  async function groupView(gid, fresh = false) {
    if (!GID_RE.test(String(gid))) return null;
    const c = groupViews.get(gid);
    if (!fresh && c && now() - c.at < LIST_REFRESH_MS) return c.view;
    const view = await readGroupView(gid);
    if (groupViews.size >= 500) groupViews.clear();
    groupViews.set(gid, { view, at: now() });
    return view;
  }

  async function readMine() {
    const out = await deps.view(groupArgs.mine());
    const arr = out && Array.isArray(out.groups) ? out.groups : [];
    return arr.map((x) => {
      const g = parseGroup(x);
      return g && !g.deleted ? { ...g, role: Math.min(2, Math.max(0, Number(x.role) || 0)) } : null;
    }).filter(Boolean);
  }

  async function myGroupIds(fresh = false) {
    if (!fresh && mine && now() - mine.at < LIST_REFRESH_MS) return mine;
    const list = await readMine();
    mine = { gids: new Set(list.map((g) => g.gid)), at: now(), list };
    return mine;
  }

  async function newestRow(atLeast) {
    let a = atLeast;
    const r = await deps.call('read_messages', { newest: true });
    if (Array.isArray(r)) for (const x of r) if (Number.isSafeInteger(Number(x && x.id))) a = Math.max(a, Number(x.id));
    return a;
  }

  /**
   * May `from` write to group `gid` here? 'stop' (read again later), null (never: passed for good), or
   * {name, group}. Both lists (this wallet's groups, the group's members) are read again at most every
   * LIST_REFRESH_MS, and a row stored before a list was read is judged by that list alone, as for names.
   */
  async function groupGate(gid, from, myPk, id, fetchedMax) {
    try {
      let mg = await myGroupIds();
      if (!mg.gids.has(gid)) {
        if (id <= mineCovered) return null;
        if (now() - mg.at < LIST_REFRESH_MS) return 'stop';
        const ahead = await newestRow(fetchedMax);
        mg = await myGroupIds(true);
        mineCovered = Math.max(mineCovered, ahead);
        if (!mg.gids.has(gid)) return null;
      }
      const member = (v) => (v && !v.group.deleted && v.members.some((x) => x.pk === myPk) ? v.members.find((x) => x.pk === from) || null : null);
      let view = await groupView(gid);
      if (!member(view)) {
        if (id <= (groupCovered.get(gid) || 0)) return null;
        const c = groupViews.get(gid);
        if (c && now() - c.at < LIST_REFRESH_MS) return 'stop';
        const ahead = await newestRow(fetchedMax);
        view = await groupView(gid, true);
        groupCovered.set(gid, Math.max(groupCovered.get(gid) || 0, ahead));
        if (!member(view)) return null;
      }
      return { name: member(view).name, group: view.group };
    } catch {
      return 'stop';
    }
  }

  function forgetGroups(gid = null) {
    if (gid) groupViews.delete(gid);
    else groupViews.clear();
    mine = null;
  }

  /** {ok} when `addr` is this wallet's own, unexpired address. */
  async function addressIsMine(addr) {
    try {
      const r = await deps.call('validate_address', { address: addr80(addr).replace(/^0+(?=.)/, '') });
      return Boolean(r && r.is_mine === true && r.is_valid === true);
    } catch (e) {
      // Only the engine's own answer says "not this wallet's". A check that could not run (a timeout, a
      // locked wallet) is not an answer: it must not ask the person to pay to move their messages.
      if (e && e.rpc) return false;
      throw e;
    }
  }

  async function forgetAddress(addr) {
    await (await deps.vault()).change((tx) => {
      if (tx.index.address === addr) tx.index.address = null;
    });
  }

  /**
   * A new address for a registration or a move. Never the one an earlier attempt used: that attempt showed it
   * in a transaction anyone could see, and someone could have pointed their own name at it meanwhile.
   */
  async function freshAddress() {
    const saved = (await (await deps.vault()).index()).address;
    if (saved) await forgetAddress(saved);
    return ensureAddress();
  }

  /** The address messages arrive at: the saved one if it is still this wallet's, else a new one that never expires. */
  async function ensureAddress() {
    const vault = await deps.vault();
    const saved = (await vault.index()).address;
    if (saved && (await addressIsMine(saved))) return saved;
    const r = await deps.call('create_address', { type: 'regular', expiration: 'never', comment: ADDRESS_COMMENT });
    const addr = typeof r === 'string' ? r.toLowerCase() : '';
    if (!ADDR_RE.test(addr) || !(await addressIsMine(addr))) throw new ChatError('unexpected', t('The wallet could not make an address for messages.'));
    await vault.change((tx) => {
      tx.index.address = addr;
    });
    return addr;
  }

  async function signed(d) {
    const m = await me();
    // The signed text binds this contract: a message cannot be replayed into another deployment.
    const text = await P.signedText({ cid: CHAT_CID, ...d });
    const r = await deps.call('sign_message', { message: text, key_material: m.keyMaterial });
    const sig = str(r && r.signature).toLowerCase();
    const ok = await deps.call('verify_signature', { message: text, public_key: m.pk, signature: sig });
    if (ok !== true) throw new ChatError('sendFailed', t('The wallet could not sign this message.'));
    return P.wire(d, sig);
  }

  async function deliver(peer, d) {
    const w = await signed(d);
    await deps.call('send_message', { receiver: addr80(peer.addr), sender: P.randomSender(), message: w });
  }

  const svc = {
    get busy() {
      return Boolean(flow);
    },
    me,
    lookupPk,

    /** {name, taken, lookalike, profile} for a name typed in. */
    async lookupName(raw) {
      const name = cleanName(raw);
      if (nameProblem(name)) return { name, problem: nameProblem(name), taken: false, lookalike: false, profile: null };
      const out = await deps.view(chatArgs.viewName(name));
      const profile = Number(out && out.taken) === 1 ? parseProfile(out.profile) : null;
      if (profile) whois.set(profile.pk, { profile, at: now() });
      return { name, problem: null, taken: Boolean(profile), lookalike: Number(out && out.lookalike) === 1, profile };
    },

    /** What registering `name` costs now: the plan (beamTotal + networkFee is what leaves the wallet). */
    async quote(raw, display = '') {
      const name = cleanName(raw);
      const np = nameProblem(name);
      if (np) throw new ChatError('badName', t('A name is 3 to 32 letters a-z, digits and _, starting with a letter.'), { problem: np });
      if (displayProblem(display)) throw new ChatError('badDisplay', t('That display name cannot be used.'));
      const out = await deps.view(chatArgs.register({ name, display, addr: QUOTE_ADDR, predict: true }));
      if (out && out.error) return errorOf(out.error);
      return parsePlan(out);
    },

    /**
     * Registers `name` for this wallet at the price `plan` (from quote, shown to the person). Resolves
     * with {txId, name, plan, built}. A pool that moved since is refused ('priceMoved'), nothing sent.
     */
    register({ name: raw, display = '', plan }) {
      return locked(async () => {
        const name = cleanName(raw);
        if (nameProblem(name)) throw new ChatError('badName', t('A name is 3 to 32 letters a-z, digits and _, starting with a letter.'));
        if (displayProblem(display)) throw new ChatError('badDisplay', t('That display name cannot be used.'));
        const m = await me(true);
        if (m.profile) throw new ChatError('hasName', t('This wallet already has the name @{name}.', { name: m.profile.name }));
        const addr = await freshAddress();
        const a = chatArgs.register({ name, display, addr });
        let built = null;
        let thrown = null;
        try {
          const txId = await deps.transact(a, {
            intent: { action: 'chatRegister', name: `@${name}` },
            inspect: async (raw2, output) => {
              try {
                if (output && output.error) errorOf(output.error);
                built = checkRegisterTx(raw2, { pk: m.pk, keyHash: m.keyHash, addr, name, display, plan });
              } catch (e) {
                thrown = e;
                throw e;
              }
              return null;
            },
            expect: consentMatches(() => built),
          });
          meCache = null;
          if (deps.onMe && !svc.closed) Promise.resolve().then(() => deps.onMe(true)).catch(() => {});
          return { txId, name, plan, built };
        } catch (e) {
          throw shaderRefusal(thrown || e);
        }
      });
    },

    /**
     * Whether messages reach this wallet: 'ok', 'noName', or 'elsewhere' (the name's address is not
     * one of this wallet's: restored on another device, or the address was removed) - moveHere() fixes it.
     */
    async addressState() {
      const m = await me();
      if (!m.profile) return 'noName';
      return (await addressIsMine(m.profile.addr)) ? 'ok' : 'elsewhere';
    },

    /** Points this wallet's name at an address of this device (one call, about 0.02 BEAM network fee). */
    moveHere() {
      return locked(async () => {
        const m = await me(true);
        if (!m.profile) throw new ChatError('noName', t('This wallet has no name yet.'));
        if (await addressIsMine(m.profile.addr)) return { txId: null };
        const addr = await freshAddress();
        const display = m.profile.display;
        const a = chatArgs.updateProfile({ display, addr });
        let built = null;
        let thrown = null;
        try {
          const txId = await deps.transact(a, {
            intent: { action: 'chatMove', name: `@${m.profile.name}` },
            inspect: async (raw, output) => {
              try {
                if (output && output.error) errorOf(output.error);
                built = checkUpdateTx(raw, { pk: m.pk, keyHash: m.keyHash, addr, display });
              } catch (e) {
                thrown = e;
                throw e;
              }
              return null;
            },
            expect: consentMatches(() => built),
          });
          meCache = null;
          return { txId };
        } catch (e) {
          throw shaderRefusal(thrown || e);
        }
      });
    },

    /**
     * Conversations, most recent first: [{pk, name, display, lastTs, lastText, lastDir, unread, blocked}].
     * The name is the one the key holds now (null when it holds none), not the one stored with the chat.
     */
    async conversations() {
      const idx = await (await deps.vault()).index();
      const names = await directory().catch(() => null);
      return Object.entries(idx.convs)
        .map(([pk, c]) => {
          // A group keeps the name it was stored with (from the contract, when it last spoke); a person is shown
          // by the name their key holds now.
          if (P.isGroupTo(pk)) return { pk, ...c, group: true, gid: pk.slice(1), blocked: false };
          const p = names ? names.get(pk) || null : null;
          return { pk, ...c, name: names ? (p && p.name) || null : c.name, display: p ? p.display : c.display, blocked: Boolean(idx.blocked[pk]) };
        })
        .sort((a, b) => b.lastTs - a.lastTs);
    },

    /**
     * What waits unread, from what is kept here (no contract call): {total, convs: {key: {unread, name, lastText,
     * lastTs, group}}}, blocked chats left out. Nothing for a wallet without a name: it has no chats to open.
     */
    async unreadSummary() {
      const m = await me().catch(() => null);
      if (!m || !m.profile) return { total: 0, convs: {} };
      const idx = await (await deps.vault()).index();
      const convs = {};
      let total = 0;
      for (const [key, c] of Object.entries(idx.convs)) {
        const n = Number(c && c.unread) || 0;
        if (!n || idx.blocked[key]) continue;
        total += n;
        // known: a group joined, or a person this wallet has written to; a stranger's words are not shown outside
        // the chat (only that they wrote).
        const group = P.isGroupTo(key);
        convs[key] = { unread: n, name: c.name || null, lastText: c.lastText || '', lastTs: c.lastTs || 0, group, known: group || c.wrote === true };
      }
      return { total, convs };
    },

    /** Blocks the holder of `pk`: their messages are dropped unread, with no delivery note. */
    async block(pk) {
      if (!KEY_RE.test(pk)) return;
      await (await deps.vault()).change((tx) => {
        tx.index.blocked[pk] = now();
      });
    },

    async unblock(pk) {
      await (await deps.vault()).change((tx) => {
        delete tx.index.blocked[pk];
      });
    },

    async isBlocked(pk) {
      return Boolean((await (await deps.vault()).index()).blocked[pk]);
    },

    /**
     * A conversation's messages, each with `owner` (its sender's key) and `h` (its body's hash), which is what
     * replies name; a tip says `tipForMe` when it names this wallet.
     */
    async messages(pk) {
      const list = await (await deps.vault()).messages(pk);
      const m = await me().catch(() => null);
      for (const x of list) {
        x.owner = m ? ownerKey(pk, x, m.pk) : null;
        if (!x.h) x.h = await hashOf(x);
        if (x.tip) x.tipForMe = Boolean(m && x.tip.to === m.pk);
      }
      return list;
    },

    /** The chat was opened: no longer unread, and the messages in it not yet answered get their delivery notes. */
    async markRead(pk) {
      const ids = [];
      await (await deps.vault()).change(async (tx) => {
        if (!tx.index.convs[pk]) return;
        tx.index.convs[pk].unread = 0;
        // No delivery notes in groups: one per member would tell everyone when each of them reads.
        if (P.isGroupTo(pk) || tx.index.blocked[pk]) return;
        for (const x of (await tx.conv(pk)).msgs) {
          if (x.dir !== 'in' || x.acked || ids.length >= ACKS_MAX) continue;
          x.acked = true;
          ids.push(x.id);
        }
      });
      if (!ids.length) return;
      const m = await me();
      const peer = await lookupPk(pk).catch(() => null);
      if (!peer || !m.profile) return;
      for (const id of ids) await deliver(peer, P.draft({ cid: CHAT_CID, k: 'ack', from: m.pk, to: pk, body: id, ts: now() })).catch(() => {});
    },

    /** Deletes one message from this device only (the others keep theirs); in a group, that sender's only. */
    async deleteMessage(conv, id, dir, from = undefined) {
      await (await deps.vault()).change(async (tx) => {
        const c = await tx.conv(conv);
        c.msgs = c.msgs.filter((x) => !(x.id === id && x.dir === dir && (dir === 'out' || !P.isGroupTo(conv) || x.from === from)));
        const last = c.msgs[c.msgs.length - 1];
        if (tx.index.convs[conv]) tx.index.convs[conv] = { ...tx.index.convs[conv], lastText: last ? previewOf(last).slice(0, 200) : '', lastDir: last ? last.dir : 'in' };
      });
    },

    async deleteConversation(pk) {
      await (await deps.vault()).change(async (tx) => {
        delete tx.index.convs[pk];
        (await tx.conv(pk)).msgs = [];
      });
    },

    // ---------------------------------------------------------------- groups

    /** The groups this wallet is in: [{gid, name, creator, open, maxMembers, members, role}]. */
    async myGroups() {
      const list = await readMine();
      mine = { gids: new Set(list.map((g) => g.gid)), at: now(), list };
      return list;
    },

    /** Invites to this wallet: [{gid, name, …, by, byName, deleted}]. */
    async myInvites() {
      const out = await deps.view(groupArgs.invites());
      const arr = out && Array.isArray(out.invites) ? out.invites : [];
      return arr.map((x) => {
        const g = parseGroup(x);
        if (!g) return null;
        return { ...g, by: KEY_RE.test(str(x.by)) ? x.by : null, byName: typeof x.by_name === 'string' && !nameProblem(x.by_name) ? x.by_name : null, deleted: Number(x.deleted) === 1 };
      }).filter(Boolean);
    },

    /** Groups anyone with a name may join. */
    async openGroups() {
      const out = await deps.view(groupArgs.list());
      const arr = out && Array.isArray(out.groups) ? out.groups : [];
      return arr.map(parseGroup).filter((g) => g && g.open && !g.deleted);
    },

    /** A group with its members, bans and invites, as the contract has it now (null: no such group). */
    viewGroup: (gid, fresh = false) => groupView(gid, fresh),

    /**
     * A group change, signed by this wallet's chat key: kind is one of GROUP_CALL's. fields: {gid, target,
     * name, maxMembers, open, role}; labels for the approve sheet: {group, who, self}. Nothing but the network
     * fee leaves the wallet. Resolves with {txId, gid}.
     */
    groupCall(kind, fields = {}, labels = {}) {
      return locked(async () => {
        if (!GROUP_CALL[kind]) throw new ChatError('unexpected', t('The messages contract refused this.'));
        const m = await me(true);
        if (!m.profile) throw new ChatError('noName', t('Choose your @name first: messages are signed with it.'));
        if (kind !== 'create' && !GID_RE.test(str(fields.gid))) throw new ChatError('notFound', t('This group does not exist any more.'));
        if (fields.target !== undefined && !KEY_RE.test(str(fields.target))) throw new ChatError('notFound', t('This person no longer has a name, so messages cannot reach them.'));
        if (kind === 'create' || kind === 'update') {
          if (groupNameProblem(fields.name)) throw new ChatError('badGroupName', t('A group name is 1 to 48 bytes of ordinary text.'));
          if (!Number.isSafeInteger(fields.maxMembers) || fields.maxMembers < 1 || fields.maxMembers > GROUP_MEMBERS_MAX) throw new ChatError('badGroupName', t('A group has room for 1 to 500 people.'));
        }
        const nonce = kind === 'create' ? randomNonce() : undefined;
        const f = { ...fields, nonce, ban: kind === 'ban' };
        const args = groupArgsFor(kind, f);
        let built = null;
        let thrown = null;
        let gid = fields.gid || null;
        let txId;
        try {
          txId = await deps.transact(args, {
            intent: { action: 'chatGroup', kind, group: labels.group || fields.name || '', who: labels.who || '', self: Boolean(labels.self), role: fields.role },
            inspect: async (raw, output) => {
              try {
                if (output && output.error) groupErrorOf(output.error);
                if (kind === 'create') {
                  gid = str(output && output.gid);
                  if (!GID_RE.test(gid)) builtWrong('no group id'); // i18n-ignore: builtWrong() detail for logs, never shown
                }
                built = checkGroupTx(raw, kind, { keyHash: m.keyHash, pk: m.pk, ...f });
              } catch (e) {
                thrown = e;
                throw e;
              }
              return null;
            },
            expect: consentMatches(() => built),
          });
        } catch (e) {
          throw groupRefusal(thrown || e);
        }
        forgetGroups(gid);
        return { txId, gid };
      });
    },

    // ---------------------------------------------------------------- replies, files, polls, reactions

    /**
     * Posts to a conversation (a person's key, or "g" + group id): text with any of a reply, a file
     * ({bytes, name, mime, w, h, dur}), a poll ({q, opts, multi}) or a tip ({amount, aid, to, txId}); `re` is a
     * target from targetOf() (the message answered: id, sender, hash of its body). A file goes as a
     * header and then its pieces, each signed; onProgress(sent, total). Resolves with {id, state}.
     */
    async post(conv, { text = '', re, file, poll, tip, id = P.newMsgId(), onProgress = () => {} } = {}) {
      const m = await me();
      // A reply may be given as the message itself (it has an id; a target has re/rh/rf): named here by its own
      // id, sender and body, never by what that message itself replies to.
      if (re && re.id) re = await this.targetOf(conv, re);
      if (re && !(re.re && re.rh && re.rf)) re = null;
      if (!m.profile) throw new ChatError('noName', t('Choose your @name first: messages are signed with it.'));
      const group = P.isGroupTo(conv);
      let targets;
      let convName = null;
      let convDisplay = '';
      if (group) {
        const view = await groupView(conv.slice(1), true);
        if (!view || view.group.deleted || !view.members.some((x) => x.pk === m.pk)) throw new ChatError('notMember', t('You are not in this group.'));
        const names = await directory().catch(() => new Map());
        targets = [];
        for (const x of view.members) if (x.pk !== m.pk) targets.push(names.get(x.pk) || (await lookupPk(x.pk).catch(() => null)));
        convName = view.group.name;
      } else {
        if (conv === m.pk) throw new ChatError('self', t('That is you.'));
        const peer = await lookupPk(conv, true);
        if (!peer) throw new ChatError('notFound', t('This person no longer has a name, so messages cannot reach them.'));
        targets = [peer];
        convName = peer.name;
        convDisplay = peer.display;
      }
      const content = {};
      if (text) content.t = text;
      if (re) Object.assign(content, { re: re.re, rh: re.rh, rf: re.rf });
      if (poll) content.poll = poll;
      if (tip) content.tip = { amount: String(tip.amount), aid: Number(tip.aid) || 0, to: tip.to || (group ? null : conv) };
      let parts = null;
      if (file) {
        if (!(file.bytes instanceof Uint8Array) || !file.bytes.length || file.bytes.length > FILE_MAX_BYTES) throw new ChatError('tooLong', t('This file is too big to send (1 MB at most).'));
        const n = Math.ceil(file.bytes.length / PART_BYTES);
        // Every piece is its own message, with its own proof of work, to every member.
        if (n * Math.max(1, targets.length) > 400) throw new ChatError('tooLong', t('This file is too big to send to this many people. Send a smaller one.'));
        content.file = { f: P.newMsgId(), name: file.name || 'file', mime: file.mime, size: file.bytes.length, sha: await sha256Bytes(file.bytes), n, ...(file.w ? { w: file.w, h: file.h } : {}), ...(file.dur ? { dur: file.dur } : {}), ...(file.z ? { z: file.z } : {}) };
        parts = {};
        for (let i = 0; i < n; i++) parts[i] = b64(file.bytes.subarray(i * PART_BYTES, (i + 1) * PART_BYTES));
      }
      const body = JSON.stringify(content);
      if (!parseRich(body)) throw new ChatError('tooLong', t('This message is too long.'));
      const ts = now();
      const d = P.draft({ cid: CHAT_CID, k: 'rich', from: m.pk, to: conv, body, ts, id });
      const vault = await deps.vault();
      if (parts) await vault.putParts(conv, 'me', content.file.f, parts);
      const mine = { id, dir: 'out', ts, body: text, state: 'sending', h: await bodyHash(body), ...(re ? { re: re.re, rh: re.rh, rf: re.rf } : {}), ...(poll ? { poll: content.poll, votes: {} } : {}), ...(tip ? { tip: { ...content.tip, ...(tip.txId ? { txId: tip.txId } : {}) } } : {}), ...(content.file ? { file: content.file, got: content.file.n, done: true } : {}) };
      await vault.change(async (tx) => {
        const c = await tx.conv(conv);
        if (!c.msgs.some((x) => x.dir === 'out' && x.id === id)) c.msgs.push(mine);
        const cur = tx.index.convs[conv] || { unread: 0 };
        tx.index.convs[conv] = { ...cur, name: convName, display: convDisplay, lastTs: ts, lastText: previewOf(mine).slice(0, 200), lastDir: 'out' };
      }, ts);
      // Kept here now: a screen can show the message (and, for a file, how much of it has gone) from this moment.
      if (parts) {
        try {
          onProgress(0, content.file.n);
        } catch {
          // the screen's redraw: never stops the send
        }
      }
      let missed = 0;
      const fan = async (w) => {
        for (const peer of targets) {
          try {
            if (!peer) throw new Error('no address'); // i18n-ignore: internal, counted as a miss
            await deps.call('send_message', { receiver: addr80(peer.addr), sender: P.randomSender(), message: w });
          } catch {
            missed++;
          }
        }
      };
      try {
        await fan(await signed(d));
        if (parts) {
          const n = content.file.n;
          for (let i = 0; i < n; i++) {
            const pd = P.draft({ cid: CHAT_CID, k: 'part', from: m.pk, to: conv, body: JSON.stringify({ f: content.file.f, i, d: parts[i] }), ts: now() });
            await fan(await signed(pd));
            try {
              onProgress(i + 1, n);
            } catch {
              // as above
            }
          }
        }
      } catch {
        missed++;
      }
      const state = missed ? 'failed' : 'sent';
      await vault.change(async (tx) => {
        const x = (await tx.conv(conv)).msgs.find((y) => y.dir === 'out' && y.id === id);
        if (x && x.state === 'sending') x.state = state;
      }, now());
      if (missed) throw new ChatError('sendFailed', group ? t('This message did not reach everyone in the group. Try again.') : t('This message was not sent. Try again.'), { id });
      return { id, state };
    },

    /**
     * What names message `msg` of conversation `conv` for a reply, reaction or vote: {re, rh, rf} (its id, a
     * hash of the body its sender signed, the sender's key), or null when this message cannot be named.
     */
    async targetOf(conv, msg) {
      const m = await me();
      const rh = await hashOf(msg);
      const rf = ownerKey(conv, msg, m.pk);
      return rh && rf ? { re: msg.id, rh, rf } : null;
    },

    /** A reaction (an emoji, or '' to take it back) on message `msg` in a conversation; also kept here. */
    // opts.saved: called once the change is kept on this device, before it is sent (which can take a while in a
    // group), so the screen shows it at once.
    async react(conv, msg, emoji, opts = {}) {
      const tg = await this.targetOf(conv, msg);
      if (!tg) return;
      return this.mark(conv, tg, 'react', { ...tg, e: emoji }, opts);
    },

    /** A vote in poll `msg`: the chosen option indexes (none takes the vote back). */
    async vote(conv, msg, options, opts = {}) {
      const tg = await this.targetOf(conv, msg);
      if (!tg) return;
      return this.mark(conv, tg, 'vote', { ...tg, o: [...options].sort((a, b) => a - b) }, opts);
    },

    async mark(conv, tg, k, content, { saved = null } = {}) {
      const m = await me();
      if (!m.profile) throw new ChatError('noName', t('Choose your @name first: messages are signed with it.'));
      const body = JSON.stringify(content);
      if (!parseBody(k, body)) throw new ChatError('unexpected', t('Something went wrong.'));
      // Stamped now, before the lookups below: receivers keep each person's newest reaction or vote, so a quick
      // add-then-take-back must not reach them in the wrong order because the first send looked people up slower.
      const ts = now();
      const vault = await deps.vault();
      await vault.change(async (tx) => {
        const x = await findTarget((await tx.conv(conv)).msgs, conv, tg, m.pk);
        if (!x) return;
        if (k === 'react') {
          x.reacts = { ...(x.reacts || {}) };
          if (content.e) x.reacts.me = content.e;
          else delete x.reacts.me;
        } else if (x.poll) x.votes = { ...(x.votes || {}), me: content.o };
      }, now());
      if (saved) {
        try {
          saved();
        } catch {
          // the screen's redraw: never stops the send
        }
      }
      let targets = [];
      if (P.isGroupTo(conv)) {
        const view = await groupView(conv.slice(1));
        const names = await directory().catch(() => new Map());
        if (view) for (const x of view.members) if (x.pk !== m.pk) targets.push(names.get(x.pk) || (await lookupPk(x.pk).catch(() => null)));
      } else targets = [await lookupPk(conv).catch(() => null)];
      const w = await signed(P.draft({ cid: CHAT_CID, k, from: m.pk, to: conv, body, ts }));
      for (const peer of targets) if (peer) await deps.call('send_message', { receiver: addr80(peer.addr), sender: P.randomSender(), message: w }).catch(() => {});
    },

    /**
     * A file's bytes, when complete and matching its header: {bytes, mime} where mime is what the bytes are
     * (an image or audio format the wallet shows) or null (only to be saved). null when not all there.
     */
    async fileOf(conv, msg) {
      if (!msg || !msg.file || !msg.done || msg.bad) return null;
      const owner = msg.dir === 'out' ? 'me' : P.isGroupTo(conv) ? msg.from : conv;
      const parts = await (await deps.vault()).parts(conv, owner, msg.file.f);
      const bytes = joinParts(parts, msg.file.n);
      if (!bytes || bytes.length !== msg.file.size || (await sha256Bytes(bytes)) !== msg.file.sha) return null;
      // A packed file is unpacked here (with a cap); what it is comes from its bytes, never from the header.
      const plain = msg.file.z === 'gzip' ? await unpack(bytes).catch(() => null) : bytes;
      if (!plain) return null;
      const real = sniff(plain);
      const shown = real && (IMAGE_MIMES.includes(real) || AUDIO_MIMES.includes(real)) ? real : null;
      return { bytes: plain, mime: shown };
    },

    /** The most bytes a file may have in this conversation (every piece goes to every other member). */
    async fileBudget(conv) {
      if (!P.isGroupTo(conv)) return budgetFor(1);
      const view = await groupView(conv.slice(1));
      return budgetFor(view ? Math.max(1, view.members.length - 1) : 1);
    },

    /**
     * Sends `body` to group `gid`: signed once (the group in the signed text), the same message to every other
     * member's address. Kept as 'failed' (to try again) when it reached nobody or not everyone.
     */
    async sendGroup(gid, body, { id = P.newMsgId() } = {}) {
      const m = await me();
      if (!m.profile) throw new ChatError('noName', t('Choose your @name first: messages are signed with it.'));
      if (P.bodyProblem(body)) throw new ChatError('tooLong', t('This message is too long.'));
      const view = await groupView(gid, true);
      if (!view || view.group.deleted || !view.members.some((x) => x.pk === m.pk)) throw new ChatError('notMember', t('You are not in this group.'));
      const key = P.groupTo(gid);
      const ts = now();
      const d = P.draft({ cid: CHAT_CID, k: 'gm', from: m.pk, to: key, body, ts, id });
      const vault = await deps.vault();
      await vault.change(async (tx) => {
        const c = await tx.conv(key);
        const old = c.msgs.find((x) => x.dir === 'out' && x.id === id);
        if (old) {
          old.state = 'sending';
          old.ts = ts;
        } else c.msgs.push({ id, dir: 'out', ts, body, state: 'sending', h: await bodyHash(body) });
        const cur = tx.index.convs[key] || { unread: 0 };
        tx.index.convs[key] = { ...cur, name: view.group.name, display: '', lastTs: ts, lastText: plainText(body).slice(0, 200), lastDir: 'out' };
      }, ts);
      let state = 'sent';
      try {
        const w = await signed(d);
        const names = await directory().catch(() => new Map());
        let missed = 0;
        for (const x of view.members) {
          if (x.pk === m.pk) continue;
          const peer = names.get(x.pk) || (await lookupPk(x.pk).catch(() => null));
          try {
            if (!peer) throw new Error('no address'); // i18n-ignore: internal, counted as a miss
            await deps.call('send_message', { receiver: addr80(peer.addr), sender: P.randomSender(), message: w });
          } catch {
            missed++;
          }
        }
        if (missed) state = 'failed';
      } catch {
        state = 'failed';
      }
      await vault.change(async (tx) => {
        const x = (await tx.conv(key)).msgs.find((y) => y.dir === 'out' && y.id === id);
        if (x && x.state === 'sending') x.state = state;
      }, now());
      if (state === 'failed') throw new ChatError('sendFailed', t('This message did not reach everyone in the group. Try again.'), { id });
      return { id, ts, state };
    },

    /**
     * Sends `body` to the holder of key `pk` (found by name first). Resolves with the stored message;
     * a send that fails is kept as 'failed', to try again.
     */
    async send(pk, body, { id = P.newMsgId() } = {}) {
      const m = await me();
      if (!m.profile) throw new ChatError('noName', t('Choose your @name first: messages are signed with it.'));
      if (pk === m.pk) throw new ChatError('self', t('That is you.'));
      if (P.bodyProblem(body)) throw new ChatError('tooLong', t('This message is too long.'));
      const peer = await lookupPk(pk, true);
      if (!peer) throw new ChatError('notFound', t('This person no longer has a name, so messages cannot reach them.'));
      const ts = now();
      const d = P.draft({ cid: CHAT_CID, from: m.pk, to: pk, body, ts, id });
      const vault = await deps.vault();
      await vault.change(async (tx) => {
        const c = await tx.conv(pk);
        const old = c.msgs.find((x) => x.dir === 'out' && x.id === id);
        if (old) {
          old.state = 'sending';
          old.ts = ts;
        } else c.msgs.push({ id, dir: 'out', ts, body, state: 'sending', h: await bodyHash(body) });
        const cur = tx.index.convs[pk] || { unread: 0 };
        tx.index.convs[pk] = { ...cur, name: peer.name, display: peer.display, lastTs: ts, lastText: plainText(body).slice(0, 200), lastDir: 'out', wrote: true };
      }, ts);
      let state = 'sent';
      try {
        await deliver(peer, d);
      } catch {
        state = 'failed';
      }
      await vault.change(async (tx) => {
        const x = (await tx.conv(pk)).msgs.find((y) => y.dir === 'out' && y.id === id);
        if (x && x.state === 'sending') x.state = state;
        if (!tx.index.convs[pk]) tx.index.convs[pk] = { name: peer.name, display: peer.display, lastTs: ts, lastText: plainText(body).slice(0, 200), lastDir: 'out', unread: 0 };
      }, now());
      if (state === 'failed') throw new ChatError('sendFailed', t('This message was not sent. Try again.'), { id });
      return { id, ts, state };
    },

    /**
     * Reads what arrived since last time, keeps what passes every check, answers each message with a
     * delivery note. Resolves with {added: [{pk, id}], read: n, more}: more is true until a read comes back empty.
     * acks: false (the watcher that reads while no chat is open, screens/chat_news_ui.js): no delivery notes now;
     * they go when the chat is opened (markRead), so a reader of this wallet's notes cannot tell it is open.
     */
    receive({ acks = true } = {}) {
      // One at a time: two screens' pollers must not read (and delete) from the same position at once.
      const run = receiving.then(() => receiveOnce({ acks }));
      receiving = run.catch(() => {});
      return run;
    },
  };

  async function receiveOnce({ acks: acksNow = true } = {}) {
    {
      const m = await me();
      if (!m.profile) return { added: [], read: 0 };
      const vault = await deps.vault();
      const idx0 = await vault.index();
      const start = idx0.lastId;
      // Who may write: the keys that hold a name now. Without this list nothing is read, so nothing is lost.
      let names = await directory();
      // The rows read before (up to this position) are deleted from the wallet's table as this read starts
      // (engine patch 0118): anyone can add rows there, and a deleted chat must not stay in the wallet file.
      // The first read of a session starts from the beginning and deletes nothing: if the wallet file was saved
      // a little behind (a crash before its next flush), rows can sit below the stored position; read again,
      // what was already shown is recognised (the seen set) and nothing is lost.
      // (sessionRead is set only once such a read is stored: a first read that fails is done again.)
      const first = !sessionRead;
      const rows = first
        ? await deps.call('read_messages', { after: 0, count: READ_BATCH })
        : await deps.call('read_messages', { after: start, count: READ_BATCH, ...(start > 0 ? { delete_upto: start } : {}) });
      if (!Array.isArray(rows)) throw new ChatError('unexpected', t('The wallet answered something unreadable.'));
      const fetchedMax = rows.reduce((mx, r) => Math.max(mx, Number.isSafeInteger(Number(r && r.id)) ? Number(r.id) : 0), 0);
      // A row at or below the stored position on the first read is one the wallet file may have rolled back.
      let lastId = first ? 0 : start;
      let stopped = false;
      const accepted = [];
      for (const row of rows) {
        const id = Number(row && row.id);
        if (!Number.isSafeInteger(id) || id <= lastId) continue;
        // Anything that can never be valid (unreadable, malformed, not to us, too old) is passed for good.
        const pc = P.precheck(row.message, { myKey: m.pk, now: now() });
        if (!pc.ok || idx0.blocked[pc.msg.from]) {
          lastId = id;
          continue;
        }
        const msg = pc.msg;
        let peer = names.get(msg.from);
        // Every sender holds a name, in a group too: a made-up key never makes this wallet ask the contract about
        // a group (that comes after the name and the signature are checked).
        if (!peer && id > covered) {
          // A key not in the list, on a row that may have arrived after the list was read: its sender may have
          // got a name since. The list is read again at most every LIST_REFRESH_MS; until then this read stops
          // here and the next goes on (a new contact's first message waits at most that long). Message ids
          // follow arrival, and a sender holds a name before writing, so a key missing from a list read after
          // these rows were fetched never held one: up to `covered` such rows are passed at full speed.
          if (now() - directoryAt() < LIST_REFRESH_MS) {
            stopped = true;
            break;
          }
          let ahead = fetchedMax;
          try {
            // Before the list is read again, ask how far the table goes (engine patch 0118): one read of the list
            // then covers every row stored so far, so a backlog of made-up senders is passed in one go.
            const newest = await deps.call('read_messages', { newest: true });
            if (Array.isArray(newest)) for (const r of newest) if (Number.isSafeInteger(Number(r && r.id))) ahead = Math.max(ahead, Number(r.id));
            names = await directory(true);
          } catch {
            stopped = true;
            break;
          }
          covered = Math.max(covered, ahead);
          peer = names.get(msg.from);
        }
        if (!peer) {
          lastId = id;
          continue;
        }
        // The engine answering with an error (e.rpc) is a failed check: the row is passed for good, so no
        // crafted message can make this inbox read it forever. Only a check that could not run at all (a
        // timeout, a locked wallet) stops here and reads this row again next time.
        let ok;
        try {
          ok = await deps.call('verify_signature', { message: await P.signedText({ cid: CHAT_CID, ...msg }), public_key: msg.from, signature: msg.sig });
        } catch (e) {
          if (!(e && e.rpc)) {
            stopped = true;
            break;
          }
          ok = false;
        }
        if (ok !== true) {
          lastId = id;
          continue;
        }
        if (P.isGroupTo(msg.to)) {
          // A group message: accepted only from a key that is a member of that group now, while this wallet is
          // one too, both read from the contract (at most every LIST_REFRESH_MS per group, with the same "stored
          // before the list was read" rule as names above).
          const gate = await groupGate(msg.to.slice(1), msg.from, m.pk, id, fetchedMax);
          if (gate === 'stop') {
            stopped = true;
            break;
          }
          if (gate === null) {
            lastId = id;
            continue;
          }
          peer = { name: gate.name, display: '', group: gate.group };
        }
        lastId = id;
        accepted.push({ msg, peer });
      }
      const added = [];
      const acks = [];
      await vault.change(async (tx) => {
        for (const { msg, peer } of accepted) {
          if (tx.seen(msg.from, msg.id)) continue;
          tx.see(msg.from, msg.id, msg.ts);
          const group = P.isGroupTo(msg.to);
          const key = group ? msg.to : msg.from;
          const ts = Math.min(msg.ts, now());
          if (msg.k === 'ack') {
            // A delivery note marks one of our messages to them; anything else it names is ignored.
            if (!tx.index.convs[msg.from]) continue;
            const x = (await tx.conv(msg.from)).msgs.find((y) => y.dir === 'out' && y.id === msg.body);
            if (x && x.state !== 'failed') x.state = 'delivered';
            continue;
          }
          const body = parseBody(msg.k, msg.body);
          if (body == null) continue;
          // Reactions, votes and file pieces change a message already here; they are not messages themselves.
          if (msg.k === 'react' || msg.k === 'vote' || msg.k === 'part') {
            if (!tx.index.convs[key]) continue;
            const c = await tx.conv(key);
            if (msg.k === 'part') {
              // A piece is kept only for a header already here, from the same sender, within its count: no message
              // can make this wallet store pieces of a file nobody announced.
              const head = c.msgs.find((y) => y.dir === 'in' && y.file && y.file.f === body.f && (group ? y.from === msg.from : true));
              if (head && !head.done && !head.bad && !head.dropped && body.i < head.file.n) await storePart(vault, key, msg.from, body, head);
              continue;
            }
            // The message named by id, sender and body hash: a reaction to one text never lands on another.
            const target = await findTarget(c.msgs, key, body, m.pk);
            if (!target) continue;
            // Only someone's newest reaction or vote counts: an older one arriving late (or replayed) changes nothing.
            const mk = `${msg.k === 'react' ? 'r' : 'v'}:${msg.from}`;
            if (target.mts && target.mts[mk] >= msg.ts) continue;
            target.mts = { ...(target.mts || {}), [mk]: msg.ts };
            if (msg.k === 'react') {
              target.reacts = { ...(target.reacts || {}) };
              if (body.e) target.reacts[msg.from] = body.e;
              else delete target.reacts[msg.from];
            } else if (target.poll && body.o.every((i) => i < target.poll.opts.length) && (target.poll.multi || body.o.length <= 1)) {
              target.votes = { ...(target.votes || {}), [msg.from]: body.o };
            }
            continue;
          }
          const c = await tx.conv(key);
          // Already here (brought in from a chats file, which adds nothing to the seen set): not shown twice.
          if (c.msgs.some((y) => y.dir === 'in' && y.id === msg.id && (!group || y.from === msg.from))) continue;
          const rich = msg.k === 'rich' ? body : { t: msg.body };
          const stored = { id: msg.id, dir: 'in', ts, body: rich.t || '', h: await bodyHash(msg.body), ...(group ? { from: msg.from } : {}) };
          if (rich.re) Object.assign(stored, { re: rich.re, rh: rich.rh, rf: rich.rf });
          if (rich.poll) Object.assign(stored, { poll: rich.poll, votes: {} });
          if (rich.tip) stored.tip = rich.tip;
          if (rich.file) {
            stored.file = rich.file;
            stored.got = 0;
            // Room for it: older files make way (their pieces are deleted), first the sender's own, then those of
            // whoever holds the most here. Nobody can fill this device, or push out others' files by announcing.
            makeRoom(c.msgs, msg.from, rich.file.size, now());
          }
          // Kept in the order they arrived: a sender's clock cannot move a message above what was said before.
          // Delivery notes go out at once only where this wallet has written too (not in groups: a note from
          // every member would tell everyone when each reads); elsewhere when the chat is opened (markRead). A
          // stranger learns nothing about when this wallet is online, and cannot make it do proof of work just by
          // writing to it. Only messages written here count: an imported one says nothing about this wallet.
          const wrote = !group && c.msgs.some((y) => y.dir === 'out' && !y.imported);
          const ackNow = acksNow && wrote && acks.length < ACKS_MAX && takeAck();
          if (ackNow) stored.acked = true;
          c.msgs.push(stored);
          const cur = tx.index.convs[key] || { unread: 0, lastTs: 0 };
          const what = previewOf(stored);
          tx.index.convs[key] = group
            ? { ...cur, name: peer.group.name, display: '', unread: (cur.unread || 0) + 1, lastTs: Math.max(cur.lastTs || 0, ts), lastText: `${peer.name ? `@${peer.name}` : '…'}: ${what}`.slice(0, 200), lastDir: 'in' }
            : { ...cur, name: peer.name, display: peer.display, unread: (cur.unread || 0) + 1, lastTs: Math.max(cur.lastTs || 0, ts), lastText: what.slice(0, 200), lastDir: 'in', wrote };
          added.push({ pk: key, id: msg.id });
          if (ackNow) acks.push({ peer, id: msg.id });
        }
        tx.index.lastId = lastId;
      }, now());
      // Stored: from now on this session's reads may delete what lies behind the position it reached.
      if (first) sessionRead = true;
      // Delivery notes go out after the messages are stored; one that fails is not retried.
      for (const a of acks) {
        await deliver(a.peer, P.draft({ cid: CHAT_CID, k: 'ack', from: m.pk, to: a.peer.pk, body: a.id, ts: now() })).catch(() => {});
      }
      return { added, read: rows.length, more: !stopped && rows.length > 0 };
    }
  }
  return svc;
}

// ---------------------------------------------------------------- files, previews

async function sha256Bytes(bytes) {
  return toHex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes)));
}

/** The pieces of a file, joined in order; null unless every piece is there. */
function joinParts(parts, n) {
  const chunks = [];
  for (let i = 0; i < n; i++) {
    if (typeof parts[i] !== 'string') return null;
    chunks.push(unb64(parts[i]));
  }
  const out = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/** Keeps one piece of a file and counts the pieces; a complete file is checked against its header's SHA-256. */
async function storePart(vault, conv, owner, part, head) {
  const parts = await vault.parts(conv, owner, head.file.f);
  if (part && parts[part.i] === undefined) {
    parts[part.i] = part.d;
    await vault.putParts(conv, owner, head.file.f, parts);
  }
  head.got = Object.keys(parts).filter((i) => Number(i) < head.file.n).length;
  if (head.got === head.file.n) {
    const bytes = joinParts(parts, head.file.n);
    if (bytes && bytes.length === head.file.size && (await sha256Bytes(bytes)) === head.file.sha) head.done = true;
    else head.bad = true; // pieces that do not make the file announced: never shown
  }
}

/** The most bytes of files from others one chat keeps (a whole group's photos for a long while). */
export const CONV_FILES_MAX = 64 * 1024 * 1024;
/** The most bytes of files one sender has kept in one chat. */
export const SENDER_FILES_MAX = 24 * 1024 * 1024;
const HOUR = 3600 * 1000;

/**
 * Makes room in a chat for a new file of `size` bytes from `from`. What a file weighs: its size once whole, its
 * announced size for its first hour (pieces are coming), afterwards only the pieces that came; one unfinished
 * after a day is given up. Over SENDER_FILES_MAX the sender's own oldest go; over CONV_FILES_MAX, the oldest of
 * whoever holds the most. A file that goes is marked dropped; the vault deletes its pieces.
 */
export function makeRoom(msgs, from, size, at) {
  const senderOf = (y) => y.from || 'peer';
  const live = msgs.filter((y) => y.dir === 'in' && y.file && !y.bad && !y.dropped);
  for (const y of live) if (!y.done && at - y.ts > 24 * HOUR) y.dropped = true;
  const weight = (y) => (y.done || at - y.ts < HOUR ? y.file.size : Math.min(y.file.size, (y.got || 0) * PART_BYTES));
  const files = live.filter((y) => !y.dropped).sort((a, b) => a.ts - b.ts);
  const me = from && msgs.some((y) => y.from) ? from : 'peer';
  const sum = (arr) => arr.reduce((s, y) => s + weight(y), 0);
  const own = files.filter((y) => senderOf(y) === me);
  while (own.length && sum(own) + size > SENDER_FILES_MAX) {
    const y = own.shift();
    y.dropped = true;
    files.splice(files.indexOf(y), 1);
  }
  while (files.length && sum(files) + size > CONV_FILES_MAX) {
    const per = new Map();
    for (const y of files) per.set(senderOf(y), (per.get(senderOf(y)) || 0) + weight(y));
    const top = [...per].sort((a, b) => b[1] - a[1])[0][0];
    const y = files.find((x) => senderOf(x) === top);
    y.dropped = true;
    files.splice(files.indexOf(y), 1);
  }
}

/** A body's hash as a reply, reaction or vote names it: the first 16 bytes of SHA-256 of its UTF-8, in hex. */
export async function bodyHash(body) {
  return (await sha256Bytes(new TextEncoder().encode(String(body)))).slice(0, 32);
}

/** A stored message's body hash (kept since it arrived; a plain text message's can be worked out again). */
async function hashOf(x) {
  if (!x) return null;
  if (x.h) return x.h;
  return x.file || x.poll || x.tip || x.re ? null : bodyHash(x.body);
}

/** Whose message this is: my key for mine, the sender's in a group, the other person's in a chat. */
function ownerKey(conv, x, myPk) {
  return x.dir === 'out' ? myPk : P.isGroupTo(conv) ? x.from || null : conv;
}

/** The message a target ({re, rh, rf}) names in `msgs`: same id, same sender, same body. */
export async function findTarget(msgs, conv, tg, myPk) {
  if (!tg || !tg.re) return null;
  for (const x of msgs) if (x.id === tg.re && ownerKey(conv, x, myPk) === tg.rf && (await hashOf(x)) === tg.rh) return x;
  return null;
}

/** One line for the list: what a message is, never a file's bytes. */
export function previewOf(m) {
  if (m.file) {
    const kind = IMAGE_MIMES.includes(m.file.mime) ? `🖼 ${t('Photo')}` : AUDIO_MIMES.includes(m.file.mime) ? `🎤 ${t('Voice message')}` : `📎 ${m.file.name}`;
    return m.body ? `${kind} · ${m.body}` : kind;
  }
  if (m.poll) return `📊 ${m.poll.q}`;
  if (m.tip) return `💸 ${m.dir === 'out' ? (m.tip.aid ? t('Tokens sent') : t('BEAM sent')) : t('Says they sent a payment')}`;
  return plainText(m.body);
}

/** A random non-zero 64-bit number, as decimal text: makes a new group's id (with this wallet's key). */
function randomNonce() {
  const b = globalThis.crypto.getRandomValues(new Uint8Array(8));
  const n = b.reduce((s, x, i) => s + (BigInt(x) << BigInt(8 * i)), 0n);
  return String(n === 0n ? 1n : n);
}

function groupArgsFor(kind, f) {
  switch (kind) {
    case 'create':
      return groupArgs.create(f);
    case 'update':
      return groupArgs.update(f);
    case 'remove':
      return groupArgs.remove(f.gid, f.target, false);
    case 'ban':
      return groupArgs.remove(f.gid, f.target, true);
    case 'setRole':
      return groupArgs.setRole(f.gid, f.target, f.role);
    case 'invite':
    case 'uninvite':
    case 'unban':
    case 'offerCreator':
      return groupArgs[kind](f.gid, f.target);
    default: // join, leave, acceptCreator, delete
      return groupArgs[kind](f.gid);
  }
}

function groupErrorOf(e) {
  const s = String(e);
  if (/register a name first/.test(s)) throw new ChatError('noName', t('Choose your @name first: messages are signed with it.'));
  if (/no such group/.test(s)) throw new ChatError('notFound', t('This group does not exist any more.'));
  if (/pick another nonce/.test(s)) throw new ChatError('busy', t('Something went wrong. Try again.'));
  throw new ChatError('unexpected', t('The messages contract refused this.'), { detail: s.slice(0, 200) });
}

function groupRefusal(e) {
  if (!(e && e.code === 'shader')) return e;
  try {
    groupErrorOf(e.message);
  } catch (x) {
    return x;
  }
  return e;
}

/** A shader error as a ChatError the screens can word. */
/** The contract's own refusal ({"error": ...} from the shader, a ContractError 'shader') in the person's words. */
function shaderRefusal(e) {
  if (!(e && e.code === 'shader')) return e;
  try {
    errorOf(e.message);
  } catch (x) {
    return x;
  }
  return e;
}

function errorOf(e) {
  const s = String(e);
  if (/name taken/.test(s)) throw new ChatError('taken', t('This name is taken.'));
  if (/too close/.test(s)) throw new ChatError('lookalike', t('This name looks too much like one that exists.'));
  if (/already has a name/.test(s)) throw new ChatError('hasName', t('This wallet already has a name.'));
  if (/address already used/.test(s)) throw new ChatError('addrUsed', t('This address already belongs to a name. Try again: a new one will be used.'));
  throw new ChatError('unexpected', t('The messages contract refused this.'), { detail: s.slice(0, 200) });
}

// ---------------------------------------------------------------- live wiring

let live = null;

/** Called when the wallet locks: the people looked up and this wallet's key leave memory with it. */
export function forgetChat() {
  if (live) live.svc.closed = true;
  live = null;
}

/**
 * Messages on the running wallet's own apps, with the pinned shader. One per wallet session. Contract calls
 * go to the privileged app: engine patch 0116 lets only privilege 1 derive the messages key, so no dApp (all at
 * privilege 0) can. Plain wallet calls (read_messages, sign_message, addresses) stay on the ordinary app.
 */
export function chatFor(session, { vault, onMe = null }) {
  if (live && live.session === session) return live.svc;
  const withApp = () => Promise.all([privilegedApp(), loadShader('chat')]);
  const svc = createChat({
    view: async (a) => {
      const [app, shader] = await withApp();
      return app.view(a, shader, { timeoutMs: 120000 });
    },
    transact: async (a, opts) => {
      const [app, shader] = await withApp();
      return app.transact(a, shader, { ...opts, timeoutMs: 120000 });
    },
    call: async (method, params) => (await nativeApp()).call(method, params),
    vault,
    onMe,
  });
  live = { session, svc };
  return svc;
}
