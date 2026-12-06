// A reload of this tab (a pull down to refresh) opens the wallet that was open again, without the password, as
// long as the auto-lock would not have locked it by now: the phone asleep, or the wallet unused, for the chosen
// minutes means the password again, as before. Closing the tab or the app, a lock, a switch to another wallet,
// a delete, or an update (new code: lib/update.js) always means the password.
//
// How it is kept, so that nothing on disk opens anything:
//   - the database password, encrypted (AES-GCM, bound to the wallet's id) with a fresh random key: the
//     ciphertext and the times of use sit in this tab's sessionStorage (which a browser may write to disk);
//   - the key only in the memory of the app's own loader (sw.js "resume-hold"), never in any storage. The
//     loader lives while the app is open and in sight (the page reminds it every 20 s); once the app is closed
//     or asleep long enough the browser stops it, and the key is gone with it. The loader hands a key out once
//     ("resume-take") and forgets it; the reloaded page seals again with a new one.
//   - a resume also needs the page to have been reloaded (not opened afresh, not a closed tab brought back)
//     within seconds of the page before it leaving.
// Both halves are dropped at every lock.
import { askLoader } from './loader.js';

const SS = 'beam.resume.v1'; // sessionStorage: { walletId, tab, iv, ct, activeAt, hiddenAt, leftAt, route }
const TAB_RE = /^[0-9a-f]{32}$/;
/** A reload that comes later than this after the page before it left is not a reload. */
export const RELOAD_WINDOW_MS = 15000;
/** The loader keeps a key at most this long, whatever the auto-lock. */
export const HOLD_MAX_MS = 60 * 60000;
const KEEP_ALIVE_MS = 20000;

function ss(win = globalThis) {
  try {
    return win.sessionStorage || null;
  } catch {
    return null;
  }
}

const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
const controlled = () => Boolean(globalThis.navigator && navigator.serviceWorker && navigator.serviceWorker.controller);

function read() {
  try {
    const raw = ss() && ss().getItem(SS);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function write(v) {
  try {
    if (ss()) ss().setItem(SS, JSON.stringify(v));
  } catch {
    /* storage full or refused: no resume, the password next time */
  }
}

function forget() {
  try {
    if (ss()) ss().removeItem(SS);
  } catch {
    /* nothing kept */
  }
}

/** Forgets the open session: the ciphertext here and the key in the loader. Every lock, switch and delete. */
export async function dropResume() {
  const v = read();
  forget();
  if (v && TAB_RE.test(String(v.tab)) && controlled()) await askLoader({ type: 'resume-drop', tab: v.tab }, { timeoutMs: 3000 }).catch(() => {});
}

/**
 * Keeps the open wallet's database password for a reload of this tab (see above). still(): whether the wallet is
 * still open with this password; a lock while this runs wins (nothing is kept).
 */
export async function sealResume(walletId, dbPass, { still = () => true, now = Date.now() } = {}) {
  if (!walletId || !dbPass || !ss() || !controlled() || !globalThis.crypto || !crypto.subtle) return;
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const tab = hex(crypto.getRandomValues(new Uint8Array(16)));
  try {
    const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(walletId) }, key, new TextEncoder().encode(dbPass)));
    if (!still()) return;
    const prev = read();
    const held = await askLoader({ type: 'resume-hold', tab, key: raw.slice().buffer, until: now + HOLD_MAX_MS }, { timeoutMs: 5000 });
    if (!held || held.result !== 'held') return;
    if (!still()) {
      await askLoader({ type: 'resume-drop', tab }, { timeoutMs: 3000 }).catch(() => {});
      return;
    }
    write({ walletId, tab, iv: b64(iv), ct: b64(ct), activeAt: now, hiddenAt: null, leftAt: null, route: null });
    // the key the earlier seal left with the loader, if any
    if (prev && TAB_RE.test(String(prev.tab)) && prev.tab !== tab) askLoader({ type: 'resume-drop', tab: prev.tab }, { timeoutMs: 3000 }).catch(() => {});
  } catch {
    /* an older loader, or none: no resume, the password next time */
  } finally {
    raw.fill(0);
  }
}

/** Whether this page was loaded by a reload of the one before (not a new tab, not a closed tab brought back). */
function wasReload(win = globalThis) {
  try {
    const nav = win.performance && win.performance.getEntriesByType && win.performance.getEntriesByType('navigation')[0];
    return Boolean(nav && nav.type === 'reload');
  } catch {
    return false;
  }
}

/**
 * On a reload: {dbPass, route} for wallet `walletId`, when this tab kept one, the page before left moments ago,
 * and the auto-lock (idle or out of sight for `autoLockMs`) would not have locked it yet; otherwise null. What
 * this tab kept is used once: it is deleted here either way, and an open wallet seals again with a new key.
 */
export async function takeResume(walletId, autoLockMs, now = Date.now(), { reload = wasReload() } = {}) {
  const v = read();
  if (!v) return null;
  forget();
  const tab = TAB_RE.test(String(v.tab)) ? v.tab : null;
  const since = v.hiddenAt || v.activeAt;
  const fresh =
    reload &&
    v.walletId === walletId &&
    Number.isFinite(since) &&
    now - since >= 0 &&
    now - since < autoLockMs &&
    Number.isFinite(v.leftAt) &&
    now - v.leftAt >= 0 &&
    now - v.leftAt < RELOAD_WINDOW_MS;
  if (!tab || !controlled()) return null;
  // The key is asked for (and so forgotten by the loader) even when it is not used.
  let got = null;
  try {
    got = await askLoader({ type: 'resume-take', tab }, { timeoutMs: 3000 });
  } catch {
    return null;
  }
  if (!fresh || !got || got.result !== 'ok' || !got.key) return null;
  const raw = new Uint8Array(got.key);
  try {
    const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt']);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(v.iv), additionalData: new TextEncoder().encode(walletId) }, key, unb64(v.ct));
    return { dbPass: new TextDecoder().decode(pt), route: routeOf(v.route) };
  } catch {
    return null;
  } finally {
    raw.fill(0);
  }
}

/** The wallet was used now (a tap, a key): kept beside the session, so a reload can judge the idle time. */
export function noteActive(now = Date.now()) {
  const v = read();
  if (v) write({ ...v, activeAt: now, hiddenAt: null });
}

/** Out of sight from now (another app, the screen off), or back in sight (null). */
export function noteHidden(at) {
  const v = read();
  if (v) write({ ...v, hiddenAt: at });
}

/**
 * Keeps the times current (taps and keys at most every 10 s, going out of and back into sight, leaving), and the
 * loader awake while the app is open and in sight, so the key it holds lives about as long as that.
 */
export function installResumeClock({ doc = globalThis.document, win = globalThis.window, now = () => Date.now() } = {}) {
  let last = 0;
  const active = () => {
    const t = now();
    if (t - last < 10000) return;
    last = t;
    noteActive(t);
  };
  win.addEventListener('pointerdown', active, { passive: true });
  win.addEventListener('keydown', active, { passive: true });
  // A reload hides the page on its way out: that is the reload itself, not the phone going to sleep, and must not
  // count as a fresh moment of use (the page is told it is leaving, with pagehide, just before).
  let leaving = false;
  win.addEventListener('pagehide', () => {
    leaving = true;
    const v = read();
    if (v) write({ ...v, leftAt: now() });
  });
  win.addEventListener('pageshow', () => (leaving = false));
  doc.addEventListener('visibilitychange', () => {
    if (leaving) return;
    if (doc.visibilityState === 'hidden') noteHidden(now());
    else {
      // back in sight: the auto-lock judges how long it was away; if it did not lock, this counts as use
      const v = read();
      if (v && v.hiddenAt) write({ ...v, hiddenAt: null, activeAt: now() });
    }
  });
  // The loader is stopped by the browser after a while with nothing to do: a word every 20 s while a key is held
  // and the app is in sight keeps it (and so the key) alive; asleep or closed, it goes.
  setInterval(() => {
    if (read() && doc.visibilityState === 'visible' && controlled()) navigator.serviceWorker.controller.postMessage({ type: 'resume-touch' });
  }, KEEP_ALIVE_MS);
}

// Screens a reload comes back to (with what they were opened with); any other (a payment's review, its status, a
// form half filled) comes back to Home. A chat comes back to the Messages list: who it was with is not written
// down here.
const ROUTES = new Set(['home', 'activity', 'settings', 'messages', 'dapps', 'names', 'receive', 'airdrop']);
const AS = { chatThread: 'messages', groupThread: 'messages' };

function routeOf(r) {
  return r && typeof r === 'object' && ROUTES.has(r.name) ? { name: r.name, params: r.params && typeof r.params === 'object' && !Array.isArray(r.params) ? r.params : {} } : null;
}

/** The screen now on, for a reload to come back to (only a simple one; see ROUTES). */
export function noteRoute(name, params = {}) {
  const v = read();
  if (!v) return;
  const as = AS[name] || name;
  let route = null;
  if (ROUTES.has(as)) {
    try {
      const p = as === name ? JSON.parse(JSON.stringify(params || {})) : {};
      route = { name: as, params: p && typeof p === 'object' && !Array.isArray(p) ? p : {} };
    } catch {
      route = null;
    }
  }
  write({ ...v, route });
}
