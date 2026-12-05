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
export function createChat(deps) {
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
          const p = names ? names.get(pk) || null : null;
          return { pk, ...c, name: names ? (p && p.name) || null : c.name, display: p ? p.display : c.display, blocked: Boolean(idx.blocked[pk]) };
        })
        .sort((a, b) => b.lastTs - a.lastTs);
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

    async messages(pk) {
      return (await deps.vault()).messages(pk);
    },

    /** The chat was opened: no longer unread, and the messages in it not yet answered get their delivery notes. */
    async markRead(pk) {
      const ids = [];
      await (await deps.vault()).change(async (tx) => {
        if (!tx.index.convs[pk]) return;
        tx.index.convs[pk].unread = 0;
        if (tx.index.blocked[pk]) return;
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

    async deleteConversation(pk) {
      await (await deps.vault()).change(async (tx) => {
        delete tx.index.convs[pk];
        (await tx.conv(pk)).msgs = [];
      });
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
        } else c.msgs.push({ id, dir: 'out', ts, body, state: 'sending' });
        const cur = tx.index.convs[pk] || { unread: 0 };
        tx.index.convs[pk] = { ...cur, name: peer.name, display: peer.display, lastTs: ts, lastText: body.slice(0, 200), lastDir: 'out' };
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
        if (!tx.index.convs[pk]) tx.index.convs[pk] = { name: peer.name, display: peer.display, lastTs: ts, lastText: body.slice(0, 200), lastDir: 'out', unread: 0 };
      }, now());
      if (state === 'failed') throw new ChatError('sendFailed', t('This message was not sent. Try again.'), { id });
      return { id, ts, state };
    },

    /**
     * Reads what arrived since last time, keeps what passes every check, answers each message with a
     * delivery note. Resolves with {added: [{pk, id}], read: n, more}: more is true until a read comes back empty.
     */
    receive() {
      // One at a time: two screens' pollers must not read (and delete) from the same position at once.
      const run = receiving.then(() => receiveOnce());
      receiving = run.catch(() => {});
      return run;
    },
  };

  async function receiveOnce() {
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
        lastId = id;
        if (ok !== true) continue;
        accepted.push({ msg, peer });
      }
      const added = [];
      const acks = [];
      await vault.change(async (tx) => {
        for (const { msg, peer } of accepted) {
          if (tx.seen(msg.from, msg.id)) continue;
          tx.see(msg.from, msg.id, msg.ts);
          if (msg.k === 'ack') {
            // A delivery note marks one of our messages to them; anything else it names is ignored.
            if (!tx.index.convs[msg.from]) continue;
            const x = (await tx.conv(msg.from)).msgs.find((y) => y.dir === 'out' && y.id === msg.body);
            if (x && x.state !== 'failed') x.state = 'delivered';
            continue;
          }
          const c = await tx.conv(msg.from);
          // Already here (brought in from a chats file, which adds nothing to the seen set): not shown twice.
          if (c.msgs.some((y) => y.dir === 'in' && y.id === msg.id)) continue;
          // Kept in the order they arrived: a sender's clock cannot move a message above what was said before.
          // Delivery notes go out at once only where this wallet has written too; elsewhere when the chat
          // is opened (markRead). A stranger learns nothing about when this wallet is online, and cannot
          // make it do proof of work just by writing to it.
          // Only messages written here count: an imported one says nothing about this wallet writing to them.
          const ackNow = c.msgs.some((y) => y.dir === 'out' && !y.imported) && acks.length < ACKS_MAX && takeAck();
          c.msgs.push({ id: msg.id, dir: 'in', ts: Math.min(msg.ts, now()), body: msg.body, ...(ackNow ? { acked: true } : {}) });
          const cur = tx.index.convs[msg.from] || { unread: 0, lastTs: 0 };
          tx.index.convs[msg.from] = { ...cur, name: peer.name, display: peer.display, unread: (cur.unread || 0) + 1, lastTs: Math.max(cur.lastTs || 0, Math.min(msg.ts, now())), lastText: msg.body.slice(0, 200), lastDir: 'in' };
          added.push({ pk: msg.from, id: msg.id });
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
  live = null;
}

/**
 * Messages on the running wallet's own apps, with the pinned shader. One per wallet session. Contract calls
 * go to the privileged app: engine patch 0116 lets only privilege 1 derive the messages key, so no dApp (all at
 * privilege 0) can. Plain wallet calls (read_messages, sign_message, addresses) stay on the ordinary app.
 */
export function chatFor(session, { vault }) {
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
  });
  live = { session, svc };
  return svc;
}
