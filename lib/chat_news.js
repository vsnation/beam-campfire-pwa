// New messages while the wallet is open somewhere else in the app: how many wait unread (the red count on
// Home's Chats tile, and on the app's icon where the phone shows one), and when a short card at the top may
// say who wrote. The rules live here; the card and the watcher are screens/chat_news_ui.js.
//
// Not annoying, by rule:
//   - a card only on a calm screen (Home, Activity, Settings...), never over a payment, an approval, a
//     password or the 12 words, a running dApp or an open sheet, never while the app is out of sight;
//   - never for the conversation already open, and never on the Messages list (it shows them itself);
//   - one card at a time: more messages update it instead of stacking; a buzz at most once in a while;
//   - nothing is queued for later: a message that could not be announced is simply counted.

/** How often the wallet looks for messages while no chat screen is open (a chat screen looks itself). */
export const WATCH_MS = 10000;
/** How long the wallet must have been connected and caught up before the watcher reads anything. */
export const SETTLE_MS = 5000;
/** A wallet seen without a name is looked at again after this long (its words may have a name elsewhere). */
export const RECHECK_UNNAMED_MS = 24 * 3600 * 1000;
/** ... and sooner when it has chats here (a registration may still have been waiting to confirm). */
export const RECHECK_UNNAMED_CHATS_MS = 3600 * 1000;

/**
 * Whether the watcher reads messages for this wallet at all. Only a wallet that has, or may have, an @name:
 * named when last seen; or never seen, and either restored/imported (named elsewhere perhaps) or with Messages
 * opened here. A wallet made here and never in Messages has no name and reads nothing (lib/chat_hint.js).
 */
export function watcherReads({ hint, record, hasChats, now = Date.now() }) {
  if (hint) {
    if (hint.named === true) return true;
    if (hint.at > now + 60000) return true; // dated in the future (a clock that was wrong): look again
    return now - hint.at > (hasChats ? RECHECK_UNNAMED_CHATS_MS : RECHECK_UNNAMED_MS);
  }
  return Boolean(hasChats || (record && (record.imported || record.restored)));
}

/** How long a card stays, unless touched. */
export const SHOW_MS = 5000;
/** The least time between two buzzes. */
export const BUZZ_GAP_MS = 15000;

// Screens a card may cover: calm ones only.
export const CALM_SCREENS = Object.freeze(
  new Set(['home', 'activity', 'settings', 'receive', 'names', 'airdrop', 'airdropBatches', 'contacts', 'addresses', 'notifications', 'about', 'nodeSettings', 'chatThread', 'groupThread', 'wallets']),
);
// Screens that read messages themselves (screens/messages.js poller).
export const CHAT_SCREENS = Object.freeze(new Set(['messages', 'chatThread', 'groupThread']));

/** The conversation a screen shows (a person's key, or g<id> for a group), or null. */
export function convOfRoute(screen, params) {
  const p = params || {};
  if (screen === 'chatThread') return typeof p.pk === 'string' ? p.pk : null;
  if (screen === 'groupThread') return p.gid != null ? `g${p.gid}` : null;
  return null;
}

/** Whether a message in conversation `key` may be announced now. */
export function mayAnnounce({ screen, params = null, key, overlay = false, hidden = false }) {
  if (hidden || overlay || !key) return false;
  if (!CALM_SCREENS.has(screen)) return false;
  return convOfRoute(screen, params) !== key;
}

/** The count as the badge shows it: up to 9, then "9+". Empty for none. */
export function badgeText(n) {
  const v = Math.max(0, Math.floor(Number(n) || 0));
  return v === 0 ? '' : v > 9 ? '9+' : String(v);
}

/**
 * What a card says, from the conversations that just got messages (keys, newest last) and the unread summary
 * (lib/chat.js unreadSummary): {key, title, text, count, more} for one conversation, or {key: null, names,
 * more} for several (the card then opens the Messages list).
 */
export function cardFor(keys, convs) {
  const known = [...new Set(keys)].filter((k) => convs && convs[k]);
  if (!known.length) return null;
  if (known.length === 1) {
    const k = known[0];
    const c = convs[k];
    // A stranger's words stay in the chat: the card says only that they wrote.
    return { key: k, group: Boolean(c.group), name: c.name || null, text: c.known ? c.lastText || '' : null, count: c.unread || 1, more: 0 };
  }
  const names = known.slice(-3).reverse().map((k) => ({ name: convs[k].name || null, group: Boolean(convs[k].group) }));
  return { key: null, names, more: known.length };
}

// The one place the count lives; the watcher (screens/chat_news_ui.js) fills it and listens for arrivals.
const listeners = new Set();
let arrivedHandler = null;
let refreshHandler = null;

export const news = {
  total: 0,
  convs: {},
  set(total, convs = {}) {
    const n = Math.max(0, Math.floor(Number(total) || 0));
    const changed = n !== this.total;
    this.total = n;
    this.convs = convs || {};
    if (changed) for (const fn of listeners) fn(n);
  },
  onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

/** The watcher's hooks (screens/chat_news_ui.js); null to remove them. */
export function setNewsHandlers({ arrived = null, refresh = null } = {}) {
  arrivedHandler = arrived;
  refreshHandler = refresh;
}

/** A chat screen read new messages ([{pk, id}], lib/chat.js receive): counted, and perhaps announced. */
export function noteArrived(added) {
  if (arrivedHandler && Array.isArray(added) && added.length) arrivedHandler(added);
}

/** Something was read (a chat opened): count again. */
export function refreshUnread() {
  if (refreshHandler) refreshHandler();
}
