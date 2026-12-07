// Beam PWA - app controller: boot, screen routing, lock and auto-lock.
import { applyLook, readTheme, readSkin } from './lib/theme.js';
import { t, onLanguageChange } from './lib/i18n.js';
import { h, clear } from './lib/dom.js';
import { engineSupport, loadEngine, nodeGuard, walletFiles, onEngineAbort, flushEngine, tabGuard, sinceLastSpend } from './lib/engine.js';
import { oneTab } from './lib/one_tab.js';
import { getPrefs } from './lib/store.js';
import { listWallets, initialWallet, loadPrefs, savePrefs, scopeTo, forgetStoredBalances, nameOf, dbPathOf } from './lib/wallets.js';
import { setScopeOpen } from './lib/wallet_scope.js';
import { wallet } from './lib/wallet.js';
import { updates, takeJustUpdated } from './lib/update.js';
import { installBack } from './lib/back.js';
import { navHistory } from './lib/nav.js';
import { swSupported, isControlled, clearReloadFlag, installedButBypassed, watchLoader, loaderBehind } from './lib/loader.js';
import { refreshPersistence } from './lib/storage.js';
import { reconcileOwnNode } from './lib/own_node.js';
import { BUILT, APP_VERSION } from './lib/version.js';
import { toast, canAutofocus } from './lib/ui.js';
import { installAutoLock } from './lib/auto_lock.js';
import { installChatNews } from './screens/chat_news_ui.js';
import { installResumeClock, takeResume, noteRoute, dropResume } from './lib/session_resume.js';

import welcome from './screens/welcome.js';
import backup from './screens/backup.js';
import confirmWords from './screens/confirm_words.js';
import restore from './screens/restore.js';
import importWallet from './screens/import_wallet.js';
import setPassword from './screens/set_password.js';
import passkeySetup from './screens/passkey_setup.js';
import ipNotice from './screens/ip_notice.js';
import fastStart from './screens/fast_start.js';
import unlock from './screens/unlock.js';
import home from './screens/home.js';
import send from './screens/send.js';
import review from './screens/review.js';
import txStatus from './screens/tx_status.js';
import receive from './screens/receive.js';
import activity from './screens/activity.js';
import settings from './screens/settings.js';
import nodeSettings from './screens/node.js';
import ownNode from './screens/own_node.js';
import changePassword from './screens/change_password.js';
import about from './screens/about.js';
import deleteWallet from './screens/delete_wallet.js';
import ownerKey from './screens/owner_key.js';
import problem from './screens/problem.js';
import install from './screens/install.js';
import swap from './screens/swap.js';
import dapps, { runnerStats } from './screens/dapps.js';
import names from './screens/names.js';
import airdrop from './screens/airdrop.js';
import airdropCreate from './screens/airdrop_create.js';
import airdropBatches from './screens/airdrop_batches.js';
import airdropCodes from './screens/airdrop_codes.js';
import messages, { chatThread } from './screens/messages.js';
import { groupThread } from './screens/chat_groups_ui.js';
import contacts from './screens/contacts.js';
import addresses from './screens/addresses.js';
import checkProof from './screens/check_proof.js';
import { NAME_SCREENS } from './screens/name_screens.js';
import { installConsent } from './screens/consent.js';
import { ETH_SCREENS } from './screens/eth_screens.js';
import { BUY_SCREENS } from './screens/buy_screens.js';
import { TOKEN_SCREENS } from './screens/token_screens.js';
import { DEX_SCREENS } from './screens/dex_screens.js';
import { MINTER_SCREENS } from './screens/minter_screens.js';
import { COINS_SCREENS } from './screens/coins_screens.js';
import { installPaymentNotices } from './screens/payment_notices.js';
import notifications from './screens/notifications.js';
import { STORE_SCREENS } from './screens/store_screens.js';
import { FUDDLE_SCREENS } from './screens/fuddle_screens.js';
import { consentLog, contractsState } from './lib/contracts.js';
import walletsScreen from './screens/wallets.js';
import addWallet from './screens/add_wallet.js';
import { otherTab, movedTab } from './screens/one_tab.js';

// Light or dark and the colours as chosen in Settings, before anything is drawn (lib/theme.js).
applyLook({ theme: readTheme(), skin: readSkin() });

const SCREENS = {
  welcome, backup, confirmWords, restore, importWallet, setPassword, passkeySetup, ipNotice, fastStart, unlock,
  home, send, review, txStatus, receive, activity, settings, nodeSettings, ownNode, changePassword, about, deleteWallet, ownerKey, problem, install, swap, dapps,
  names, airdrop, airdropCreate, airdropBatches, airdropCodes, messages, chatThread, groupThread,
  contacts, addresses, checkProof, notifications,
  ...NAME_SCREENS,
  ...ETH_SCREENS,
  ...BUY_SCREENS,
  ...TOKEN_SCREENS,
  ...DEX_SCREENS,
  ...MINTER_SCREENS,
  ...COINS_SCREENS,
  ...STORE_SCREENS,
  ...FUDDLE_SCREENS,
  wallets: walletsScreen,
  addWallet,
  otherTab,
  movedTab,
};
// Screens that need an unlocked, running wallet.
const NEEDS_WALLET = new Set(['wallets', 'home', 'send', 'review', 'txStatus', 'receive', 'activity', 'settings', 'nodeSettings', 'ownNode', 'changePassword', 'about', 'ownerKey', 'swap', 'dapps', 'names', 'airdrop', 'airdropCreate', 'airdropBatches', 'airdropCodes', 'messages', 'chatThread', 'groupThread', 'contacts', 'addresses', 'checkProof', 'notifications', ...Object.keys(NAME_SCREENS), ...Object.keys(ETH_SCREENS), ...Object.keys(BUY_SCREENS), ...Object.keys(TOKEN_SCREENS), ...Object.keys(DEX_SCREENS), ...Object.keys(MINTER_SCREENS), ...Object.keys(COINS_SCREENS), ...Object.keys(STORE_SCREENS), ...Object.keys(FUDDLE_SCREENS)]);

const root = document.getElementById('app');

// index.html's splash, in the language chosen (lib/i18n.js read its catalog before this module ran;
// lang-boot.js may have done it already from the texts kept for it).
function labelSplash() {
  const p = root && root.querySelector('.splash .hero p');
  if (p) p.textContent = t('Starting Beam PWA…');
  const bar = root && root.querySelector('.splash [role="progressbar"]');
  if (bar) bar.setAttribute('aria-label', t('Starting'));
}
labelSplash();

export const app = {
  prefs: null,
  // The selected wallet's record (several wallets: lib/wallets.js) and, while it is unlocked, its
  // database password. Setting them also points the store's per-wallet keys and the engine's
  // database at that wallet (lib/wallet_scope.js), so nothing can read or write another one.
  _record: null,
  _dbPass: null,
  get record() {
    return this._record;
  },
  set record(r) {
    this._record = r || null;
    scopeTo(this._record);
  },
  get dbPass() {
    return this._dbPass;
  },
  set dbPass(v) {
    this._dbPass = v || null;
    setScopeOpen(Boolean(this._dbPass));
    // closed (a lock, a switch, a delete): a reload of this tab asks for the password again
    if (!this._dbPass) dropResume().catch(() => {});
  },
  setup: null,
  current: null,
  currentName: null,
  params: null,
  lastActivity: Date.now(),
  hiddenAt: null,
  wallet,
  updates,
  persisted: null,
  // Run on lock and on the tripwire, to forget what a feature kept in memory (the Ethereum screens add one).
  lockHooks: new Set(),
  // Where Back goes (lib/nav.js); cleared on lock.
  nav: navHistory(),

  runLockHooks() {
    // A payment being filled in (an address, an amount, a chat tip) belongs to the wallet that was open: the
    // next one starts with an empty Send screen.
    this.sendDraft = null;
    this.chatTip = null;
    for (const f of this.lockHooks) {
      try {
        f();
      } catch (e) {
        console.error(e);
      }
    }
  },

  /**
   * Opens a screen. The one being left becomes Back's target, unless
   * opts.replace (move on without it) or opts.reset (forget all before).
   */
  go(name, params = {}, opts = {}) {
    if (!SCREENS[name]) throw new Error(`no screen ${name}`); // i18n-ignore: a programming error, never a screen's text
    // After the tripwire nothing else opens in this page: no unlock, no password field.
    if (this.intrusion) {
      name = 'problem';
      params = { kind: 'tripwire', detail: this.intrusion };
    } else {
      // One tab at a time (lib/one_tab.js): a tab that let the wallet go shows only that, and a tab
      // that never had it only "open in another tab", whatever asks for another screen.
      const tab = oneTab();
      if (tab.spent && name !== 'movedTab') {
        name = 'movedTab';
        params = { how: tab.how };
      } else if (!tab.spent && (tab.state === 'busy' || tab.state === 'asking') && name !== 'otherTab') name = 'otherTab';
    }
    if (NEEDS_WALLET.has(name) && !this.dbPass) name = this.record ? 'unlock' : 'welcome';
    this.nav.move(this.currentName ? { name: this.currentName, params: this.params } : null, { name, params }, opts);
    if (this.current && this.current.destroy) {
      try {
        this.current.destroy();
      } catch (e) {
        console.error(e);
      }
    }
    document.querySelectorAll('.overlay').forEach((o) => {
      o.dispatchEvent(new Event('campfire:dismiss'));
      o.remove();
    });
    clear(root);
    this.currentName = name;
    this.params = params;
    if (this.dbPass) noteRoute(name, params);
    if (this.onScreen) this.onScreen(name, params);
    const r = SCREENS[name](this, params) || {};
    this.current = r;
    root.appendChild(r.el || r);
    root.dataset.screen = name;
    window.scrollTo(0, 0);
    const focus = root.querySelector('[data-autofocus]');
    if (focus && canAutofocus()) focus.focus();
  },

  /** Whether this release has a screen called `name` (a feature built elsewhere may not be here yet). */
  has(name) {
    return Object.prototype.hasOwnProperty.call(SCREENS, name);
  },

  /** Back to the screen the person came from, or to `fallback` when there is none (after a reload or an unlock). */
  back(fallback = 'home', fallbackParams = {}) {
    const target = this.nav.backTarget(fallback, fallbackParams);
    return this.go(target.name, target.params, target.opts);
  },

  /** Saves preferences: the open wallet's own to it, the rest to the app (lib/wallets.js). */
  async setPrefs(patch) {
    this.prefs = await savePrefs(this.record, patch);
    return this.prefs;
  },

  /**
   * Stops the engine and forgets the database password. beforeUnlock: runs before the unlock
   * screen opens (a switch selects the next wallet there); params: more for that screen.
   */
  async lock(reason, { beforeUnlock = null, params = {} } = {}) {
    const wasOpen = Boolean(this.dbPass);
    this.dbPass = null;
    if (this.setup) this.setup = null;
    this.nav.clear();
    this.runLockHooks();
    // A payment under way keeps going behind the lock screen (lib/wallet.js): stopping
    // here would hold it until the next unlock. A move to another node needs the stop.
    const keptRunning = reason !== 'node' && wallet.paymentUnderWay();
    if (keptRunning) wallet.keepRunningLocked();
    else await wallet.stop();
    if (beforeUnlock) await beforeUnlock();
    if (wasOpen || this.currentName !== 'unlock') this.go('unlock', { ...params, reason, keptRunning });
  },

  /**
   * The tripwire (lib/loader.js): the web address now serves code Beam PWA did not
   * sign. Stop the engine, forget the database password, and say so. Never reload: a
   * reload would run the new code.
   */
  async intruded(reason) {
    if (this.intrusion) return;
    this.intrusion = reason || 'unsigned code'; // i18n-ignore: logged and read by the e2e harness; the tripwire screen does not show it
    console.warn('[campfire] tripwire:', this.intrusion);
    this.dbPass = null;
    this.setup = null;
    this.nav.clear();
    this.runLockHooks();
    this.go('problem', { kind: 'tripwire', detail: this.intrusion });
    await wallet.stop().catch(() => {});
  },

  /**
   * Another tab asked for the wallet (lib/one_tab.js "take-over"): lock it here and save. A payment
   * under way stops too (it carries on once the other tab unlocks). The lock is let go after this.
   */
  async letGoToOtherTab() {
    this.dbPass = null;
    this.setup = null;
    this.nav.clear();
    this.runLockHooks();
    await wallet.stop().catch((e) => console.warn('[campfire] stopping for the other tab', e && e.message));
    await flushEngine();
  },

  /**
   * This tab let the wallet go ('handed'; 'capped' when locking and saving had not finished within
   * the cap, RE1-7), another tab took it while this one was frozen ('stolen'), or this browser
   * cannot say whose it is ('unchecked', lib/one_tab.js RE1-1). 'away': restored from
   * the back/forward cache in a browser without Web Locks (RE1-2): its memory is the old copy and
   * another tab may hold the wallet now, so it starts again (it saved on the way out).
   */
  leftForOtherTab(how) {
    if (how === 'away') return location.reload();
    // A create or import that finished just before the hand-over may have opened its wallet after
    // the lock ran (lib/session.js): nothing of it stays here.
    this.dbPass = null;
    this.setup = null;
    if (how !== 'handed') {
      // Nothing is saved from here any more (lib/engine.js refuses the flush): just stop.
      this.nav.clear();
      this.runLockHooks();
      wallet.stop().catch(() => {});
    }
    if (!this.intrusion) this.go('movedTab', { how });
  },

  touch() {
    this.lastActivity = Date.now();
  },

  autoLockMs() {
    return (Number(this.prefs && this.prefs.autoLockMin) || 5) * 60000;
  },

  lockAllowedNow() {
    // Never in the middle of the first download/import: locking would throw it away.
    return Boolean(this.dbPass) && this.currentName !== 'fastStart' && !wallet.state.importing;
  },
};

// The engine stopped working in this page (its runtime aborted): say so, with one tap to
// start a new one, rather than a wallet that reaches no node and sees no payment.
onEngineAbort((why) => {
  console.error('[campfire] engine stopped:', why);
  if (app.intrusion) return;
  app.dbPass = null;
  app.setup = null;
  app.nav.clear();
  app.runLockHooks();
  const walletId = app.record && app.record.id;
  app.go('problem', { kind: 'engine', recentSpend: sinceLastSpend() < 5 * 60000, repeated: noteEngineCrash(walletId) >= 3 });
});

// The engine stopping again and again for one wallet: past three times in 30 minutes, its copy on this device
// may be damaged and re-adding it from its 12 words is worth offering. Counted per wallet (a crash belongs to
// the wallet that was open; a slow stop is not counted). An engine crash right after a reload is a known,
// open race (CLAUDE.md R15) that hits about 1 start in 5, so one or two crashes say nothing about the file.
function noteEngineCrash(walletId, now = Date.now()) {
  if (!walletId) return 1;
  try {
    const KEY = 'beam_engine_crashes';
    const all = JSON.parse(localStorage.getItem(KEY) || '{}');
    const store = all && typeof all === 'object' && !Array.isArray(all) ? all : {};
    const list = (Array.isArray(store[walletId]) ? store[walletId] : []).filter((at) => Number.isFinite(at) && now - at < 30 * 60000);
    list.push(now);
    store[walletId] = list.slice(-5);
    for (const id of Object.keys(store)) if (!store[id].some((at) => now - at < 30 * 60000)) delete store[id];
    localStorage.setItem(KEY, JSON.stringify(store));
    return list.length;
  } catch {
    return 1;
  }
}

// One tab at a time (lib/one_tab.js): asked by another tab, this one locks, saves and lets go.
oneTab().onLetGo(() => app.letGoToOtherTab());
oneTab().onLeft((how) => app.leftForOtherTab(how));

// Every contract request that spends is shown on the approve sheet; without it, all are refused.
installConsent(app);

// A banner (and, when allowed, a system notification) when a payment arrives while the app is open.
installPaymentNotices(app);

// Auto-lock, on screen and out of sight (lib/auto_lock.js): out of sight it locks there and then.
installAutoLock(app);
installResumeClock();
// New messages while the wallet is open elsewhere in the app: the red count and a short card (screens/chat_news_ui.js).
installChatNews(app, { needsWallet: (n) => NEEDS_WALLET.has(n) });

async function boot() {
  if (BUILT && swSupported()) {
    if (isControlled()) {
      clearReloadFlag();
      // Watches for code Beam PWA did not sign. Nothing here contacts the web address.
      // After an Update that brought a new loader, the page reloads under it as soon
      // as it has taken over, when nothing is unlocked; otherwise Home offers it.
      watchLoader({ onIntrusion: (why) => app.intruded(why), onMoved: () => (app.dbPass ? app.updates.emit() : location.reload()) }).catch((e) => console.warn('[campfire] loader watch', e.message));
    } else if (!(await installedButBypassed())) {
      // First open on this device (or the browser cleared it): set up the verified copy, with
      // progress. This comes BEFORE the engine check: on a static host that sends no headers
      // (GitHub Pages) the page only becomes cross-origin isolated - which the engine needs for
      // SharedArrayBuffer - once the verified copy serves it with COOP/COEP.
      return app.go('install');
    }
  }
  return app.continueBoot();
}

/** Everything after the verified copy is in place. No update check, no request to the web address. */
app.continueBoot = async function continueBoot() {
  // Served by the verified copy (or no service worker at all): now the engine must be able to run.
  // Only here is "this browser can't run it" the truth.
  const sup = engineSupport();
  if (!sup.ok) {
    // Installed, but this load went around the installed copy: say so, not "can't run".
    if (BUILT && swSupported() && !isControlled()) {
      const reg = await navigator.serviceWorker.getRegistration().catch(() => null);
      if (reg && reg.active) return app.go('problem', { kind: 'bypassed' });
    }
    return app.go('problem', { kind: 'unsupported', detail: sup.problems });
  }
  // One tab at a time (lib/one_tab.js), before the app's store, the engine or a wallet is opened:
  // every wallet's file is in one IndexedDB mount that each tab writes back whole.
  const tab = await oneTab().claim();
  if (tab === 'busy') return app.go('otherTab');
  if (tab === 'gone') return app.go('movedTab', { how: oneTab().how });
  app.prefs = await getPrefs();
  // The person's own node must be in this page's policy before the engine can reach it.
  if (BUILT && (await reconcileOwnNode(app))) return;
  // Several wallets: the one last opened comes first (a single-wallet device: its one wallet, as it was).
  app.record = initialWallet(await listWallets(), app.prefs);
  app.prefs = await loadPrefs(app.record);
  // No balance is kept in the clear for a locked wallet any more; an earlier version's go (lib/wallets.js).
  forgetStoredBalances().catch(() => {});
  loadEngine().catch((e) => console.warn('[campfire] engine', e.message)); // warm up
  refreshPersistence(app, { request: Boolean(app.record) });

  const qs = new URLSearchParams(location.search);
  const selftestMode = qs.get('selftest');
  if ((selftestMode === '1' || selftestMode === 'import' || selftestMode === 'buy') && (location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    try {
      const r = await fetch('__dev/flags', { cache: 'no-store' });
      const flags = r.ok ? await r.json() : null;
      if (flags && flags.selftest === true) {
        const { runSelfTest, runImportSelfTest, runBuySelfTest } = await import('./lib/selftest.js');
        if (selftestMode === 'import' && flags.importTest === true) return runImportSelfTest(app);
        if (selftestMode === 'buy') return runBuySelfTest();
        if (selftestMode === '1') return runSelfTest(app);
      }
    } catch {
      /* not the dev server: no self-test */
    }
  }

  // Once, after an Update: which version, and whether it came from another copy of the app.
  const updated = takeJustUpdated(APP_VERSION);
  // A reload of this tab while the wallet was open (a pull down to refresh): open again,
  // on the screen it was on, unless the auto-lock would have locked it by now (lib/session_resume.js).
  if (app.record && !updated) {
    const resumed = await takeResume(app.record.id, app.autoLockMs());
    if (resumed) {
      try {
        const { enterWallet } = await import('./screens/unlock.js');
        return await enterWallet(app, resumed.dbPass, resumed.route);
      } catch {
        /* it did not open: the password, as always */
      }
    }
  }
  app.go(app.record ? 'unlock' : 'welcome', updated ? { updated } : {});
  if (updated && !app.record) toast(updated, 6000);
};

installBack(app);

// Another language (Settings -> Appearance -> Language): the screen on show is drawn again in it, at
// the same place, with the same control focused (its catalog is read by then: lib/i18n.js).
// Only the two screens where a language is chosen (the first screen's mark, Settings) are drawn again:
// a catalog arriving late must never redraw another screen (redrawing closes every sheet, one mid-send
// included; release audit 0.2.17). Any other screen shows the new language from the next one on.
const REDRAWN_ON_LANGUAGE = new Set(['welcome', 'settings']);
onLanguageChange(() => {
  if (!app.currentName || app.intrusion || !REDRAWN_ON_LANGUAGE.has(app.currentName)) return;
  // A sheet opened meanwhile stays (a redraw closes every sheet): the next screen is in the new language.
  if (document.querySelector('.overlay')) return;
  const y = window.scrollY;
  const active = document.activeElement;
  const testid = active && active.dataset ? active.dataset.testid : null;
  const top = testid ? active.getBoundingClientRect().top : null;
  app.go(app.currentName, app.params, { replace: true });
  window.scrollTo(0, y);
  const again = testid ? root.querySelector(`[data-testid="${CSS.escape(testid)}"]`) : null;
  if (!again) return;
  if (typeof again.focus === 'function') again.focus({ preventScroll: true });
  // The control stays where it was on screen, also once the rows above it that fill in a moment later have.
  const keep = () => again.isConnected && window.scrollBy(0, again.getBoundingClientRect().top - top);
  keep();
  for (const ms of [60, 200, 500]) setTimeout(keep, ms);
});

boot().catch((e) => {
  console.error(e);
  clear(root);
  root.appendChild(h('main', { class: 'screen' }, h('div', { class: 'content' }, h('h2', { class: 'title', text: t('Beam PWA could not start') }), h('p', { class: 'lead', text: String(e && e.message) }), h('button', { class: 'btn btn-primary', onclick: () => location.reload() }, t('Reload')))));
});

// Read-only view for the e2e harness and the in-page self-test. No secrets on it.
window.__campfire = Object.freeze({
  screen: () => app.currentName,
  // Back's targets, screen names only, oldest first.
  backStack: () => app.nav.names(),
  sync: () => wallet.state.sync,
  height: () => (wallet.state.status ? wallet.state.status.current_height : null),
  inSync: () => (wallet.state.status ? wallet.state.status.is_in_sync === true : null),
  totals: () => Object.fromEntries([...wallet.state.totals].map(([k, v]) => [k, { available: String(v.available), receiving: String(v.receiving), sending: String(v.sending) }])),
  txs: () => wallet.state.txs.map((tx) => ({ txId: tx.txId, status: tx.status, income: tx.income, value: tx.value, fee: tx.fee, kernel: tx.kernel })),
  node: () => wallet.state.node,
  nodeMode: () => wallet.state.nodeMode,
  nodeSwitches: () => wallet.state.switchLog.map((e) => ({ ...e })),
  ownNodeConfirmed: () => (wallet.state.connEvent ? wallet.state.connEvent.own_node === true : null),
  explorer: () => wallet.state.explorer,
  guard: () => nodeGuard.state,
  scanning: () => wallet.state.scanning,
  connection: () => wallet.state.connEvent,
  createAddress: (type) => wallet.session.call('create_address', { type }).then((r) => ({ ok: true, r }), (e) => ({ ok: false, code: e.rpc && e.rpc.code, data: e.rpc && e.rpc.data })),
  version: () => (updates.available ? { available: updates.available.version } : null),
  // One tab at a time: this tab's state and the flushes it refused (lib/one_tab.js, lib/engine.js).
  oneTab: () => ({ state: oneTab().state, how: oneTab().how, mode: oneTab().mode, spent: oneTab().spent, clientId: oneTab().clientId, refusedSaves: tabGuard.refused }),
  // Saves the engine's files now, as the app does every 15 s: true when saved, false when refused.
  saveNow: () => flushEngine(),
  intrusion: () => app.intrusion || null,
  running: () => Boolean(wallet.session),
  persisted: () => app.persisted,
  loaderBehind: () => loaderBehind(),
  go: (name, params) => app.go(name, params),
  validate: (address) => wallet.validateAddress(address),
  addresses: async () => ((await wallet.session.call('addr_list', { own: true })) || []).map((a) => a.address).sort(),
  // Names and flags only: which files the engine holds, and what kind of wallet this is.
  walletFiles: () => walletFiles(),
  // Contract calls: the last consent decisions (amounts as the engine reported them) and counters.
  consents: () => consentLog(),
  contracts: () => contractsState(),
  // Counters of the running dApp frames (requests, refused, dropped messages); nothing a dApp sent.
  dapps: () => runnerStats(),
  // Every wallet on this device: names and flags, never an envelope.
  wallets: async () => (await listWallets()).map((r) => ({ id: r.id, name: nameOf(r), slot0: Boolean(r.slot0), selected: Boolean(app.record && app.record.id === r.id), open: Boolean(app.dbPass && app.record && app.record.id === r.id), running: Boolean(wallet.run && wallet.run.dbPath === dbPathOf(r)), imported: Boolean(r.imported), restored: Boolean(r.restored), passkey: Boolean(r.envelopes && r.envelopes.passkey) })),
  record: () => (app.record ? { imported: Boolean(app.record.imported), restored: Boolean(app.record.restored), scan: app.record.scan !== false, setupDone: Boolean(app.record.setupDone), passkey: Boolean(app.record.envelopes && app.record.envelopes.passkey) } : null),
});
