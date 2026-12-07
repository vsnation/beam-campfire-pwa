// New messages while the wallet is open elsewhere in the app (lib/chat_news.js has the rules): a watcher that
// reads messages when no chat screen does, the red count (Home's Chats tile, and the app's icon where the phone
// shows one), and a short card at the top saying who wrote. Tap the card: the chat opens. Swipe it up, or wait
// five seconds: it goes. It never covers a payment, an approval or a secret, and never repeats itself.
import { h } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { haptic } from '../lib/haptics.js';
import { wallet } from '../lib/wallet.js';
import { t, tn } from '../lib/i18n.js';
import { displayText } from '../lib/chat_proto.js';
import { news, setNewsHandlers, mayAnnounce, cardFor, badgeText, CHAT_SCREENS, WATCH_MS, SHOW_MS, BUZZ_GAP_MS, SETTLE_MS, watcherReads } from '../lib/chat_news.js';
import { chatHint, setChatHint, hasChatRecords } from '../lib/chat_hint.js';
import { chatOf, avatar, at } from './messages.js';
import { groupAvatar, groupName } from './chat_groups_ui.js';

const overlayOpen = () => Boolean(document.querySelector('.overlay'));
const hidden = () => document.visibilityState === 'hidden';

/** The app's icon shows the count where the phone allows it (an installed app); nothing is asked for it. */
function iconBadge(n) {
  try {
    if (n > 0 && typeof navigator.setAppBadge === 'function') navigator.setAppBadge(n).catch(() => {});
    else if (typeof navigator.clearAppBadge === 'function') navigator.clearAppBadge().catch(() => {});
  } catch {
    /* not offered here */
  }
}

/** The red count for a tile or a tab: empty and hidden for none, "9+" past nine. Follows news until destroyed. */
export function countBadge(testid = 'chats-unread') {
  const el = h('span', { class: 'count-badge', 'data-testid': testid, 'aria-hidden': 'true' });
  const show = (n) => {
    el.textContent = badgeText(n);
    el.hidden = !n;
  };
  show(news.total);
  const off = news.onChange(show);
  return { el, off };
}

/** The spoken name of a count, for the tile's label: "Messages, 3 unread". */
export function unreadLabel(base, n) {
  return n ? tn({ one: '{label}, {n} unread', other: '{label}, {n} unread' }, n, { label: base }) : base;
}

/**
 * Starts the watcher for this app (once). It reads only while the wallet is open, on a wallet screen that is not
 * a chat (those read every 5 s themselves), and only while the app is in sight; a lock stops it and clears the
 * count, the card and the icon's badge.
 */
export function installChatNews(app, { needsWallet = () => true } = {}) {
  if (app.chatNewsInstalled) return;
  app.chatNewsInstalled = true;
  let timer = null;
  let reading = false;
  let card = null;
  let hideTimer = null;
  let lastBuzz = 0;
  let shown = []; // conversations on the card now, newest last

  const chatNow = () => (app.dbPass && wallet.session ? chatOf(app) : null);
  // Nothing is read until the wallet has connected and caught up, and stayed so for a moment: the first seconds
  // after an unlock are the engine's busiest, and opening its apps then is what froze Beam PWA 0.2.32 on Home
  // (engine patch 0119 fixed the cause; this keeps the watcher out of that window anyway).
  let syncedSince = null;
  const settled = () => syncedSince !== null && Date.now() - syncedSince >= SETTLE_MS;
  let settleTimer = null;
  wallet.onChange(() => {
    const s = wallet.state && wallet.state.sync;
    if (s && s.state === 'synced') {
      if (syncedSince === null) {
        syncedSince = Date.now();
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
          if (!settled()) return;
          refresh();
          if (!timer && !reading) tick();
        }, SETTLE_MS + 50);
      }
    } else syncedSince = null;
  });

  // Only a wallet that has, or may have, an @name is read at all (lib/chat_news.js watcherReads): a wallet made
  // here and never in Messages costs the engine nothing on Home.
  async function mayRead() {
    const rec = app.record;
    if (!rec || !app.dbPass) return false;
    const [hint, hasChats] = await Promise.all([chatHint(rec), hasChatRecords(rec)]);
    if (app.record !== rec || !app.dbPass) return false; // locked or switched meanwhile
    const ok = watcherReads({ hint, record: rec, hasChats });
    if (!hint && !ok) setChatHint(rec, false);
    return ok;
  }

  async function refresh() {
    const chat = chatNow();
    if (!chat) return news.set(0);
    if (!settled()) return; // counted once the wallet has caught up (above)
    if (!(await mayRead()) || chatNow() !== chat) return;
    try {
      const s = await chat.unreadSummary();
      if (app.dbPass && chatNow() === chat) news.set(s.total, s.convs);
    } catch {
      /* counted again on the next beat */
    }
  }

  function removeCard() {
    clearTimeout(hideTimer);
    if (card) {
      const el = card;
      card = null;
      shown = [];
      el.classList.add('leaving');
      setTimeout(() => el.remove(), 220);
    }
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(removeCard, SHOW_MS);
  }

  function open(c) {
    removeCard();
    if (!c.key) return app.go('messages');
    if (c.group) app.go('groupThread', { gid: c.key.slice(1), ...(c.name ? { name: c.name } : {}) });
    else app.go('chatThread', { pk: c.key, ...(c.name ? { name: c.name } : {}) });
  }

  function cardBody(c) {
    if (!c.key) {
      const who = c.names.map((x) => (x.group ? groupName(x.name) : x.name ? at(x.name) : '…')).join(', ');
      return [
        h('span', { class: 'news-avatar' }, icon('chat')),
        h('span', { class: 'news-main' }, h('strong', { class: 'news-title', text: tn({ one: 'New messages in {n} chat', other: 'New messages in {n} chats' }, c.more) }), h('span', { class: 'news-text', dir: 'auto', text: who })),
      ];
    }
    const title = c.group ? groupName(c.name) : c.name ? at(c.name) : t('New message');
    // a stranger (no chat written to them): only that they wrote, not their words
    const text = c.text == null ? t('Wrote to you') : displayText(c.text).slice(0, 140);
    return [
      c.group ? groupAvatar(c.name, 'news-avatar') : avatar(c.name, 'news-avatar'),
      h(
        'span',
        { class: 'news-main' },
        h('strong', { class: 'news-title', dir: 'auto', text: title }),
        h('span', { class: 'news-text', dir: 'auto', text: c.count > 1 ? t('{n} new · {text}', { n: c.count, text }) : text }),
      ),
    ];
  }

  function showCard(c) {
    const fresh = !card;
    if (!card) {
      card = h('div', { class: 'news-card', role: 'status', 'aria-live': 'polite', 'data-testid': 'chat-news' });
      // Swipe up to send it away; a tap opens the chat. Touch only: a mouse taps or uses the cross.
      let y0 = null;
      let dy = 0;
      card.addEventListener('touchstart', (e) => {
        y0 = e.touches[0].clientY;
        dy = 0;
        clearTimeout(hideTimer);
      }, { passive: true });
      card.addEventListener('touchmove', (e) => {
        if (y0 == null) return;
        dy = Math.min(0, e.touches[0].clientY - y0);
        card.style.setProperty('--news-dy', `${dy}px`);
      }, { passive: true });
      const settle = () => {
        y0 = null;
        if (dy < -28) return removeCard();
        if (!card) return;
        card.style.setProperty('--news-dy', '0px');
        scheduleHide();
      };
      card.addEventListener('touchend', settle);
      card.addEventListener('touchcancel', settle);
      document.body.appendChild(card);
    }
    const now = cardFor(shown, news.convs) || c;
    const go = h('button', { class: 'news-open', type: 'button', 'data-testid': 'chat-news-open', onclick: () => open(now) }, ...cardBody(now));
    const close = h('button', { class: 'news-close', type: 'button', 'aria-label': t('Dismiss'), 'data-testid': 'chat-news-close', onclick: removeCard }, icon('close'));
    card.replaceChildren(go, close);
    // One buzz for a card, and not again within a while however many messages come.
    if (fresh && Date.now() - lastBuzz > BUZZ_GAP_MS) {
      lastBuzz = Date.now();
      haptic('light');
    }
    scheduleHide();
  }

  async function arrived(added) {
    await refresh();
    if (!app.dbPass) return;
    const keys = added.map((a) => a && a.pk).filter((k) => mayAnnounce({ screen: app.currentName, params: app.params, key: k, overlay: overlayOpen(), hidden: hidden() }));
    if (!keys.length) return;
    for (const k of keys) {
      shown = shown.filter((x) => x !== k);
      shown.push(k);
    }
    const c = cardFor(shown, news.convs);
    if (c) showCard(c);
  }

  async function tick() {
    clearTimeout(timer);
    timer = null;
    if (hidden()) return; // carried on when the app is back in sight
    const chat = chatNow();
    if (chat && settled() && !reading && needsWallet(app.currentName) && !CHAT_SCREENS.has(app.currentName)) {
      reading = true;
      try {
        // (a wallet that cannot have a name skips the read; the next beat looks again)
        if ((await mayRead()) && chatNow() === chat) {
          let r;
          let reads = 0;
          do {
            r = await chat.receive({ acks: false }); // delivery notes go when the chat is opened
            if (r.added.length) await arrived(r.added);
          } while (r.more && app.dbPass && ++reads < 20);
        }
      } catch {
        /* tried again on the next beat */
      } finally {
        reading = false;
      }
    }
    timer = setTimeout(tick, WATCH_MS);
  }

  // A sheet that opens (an approval, a payment's confirmation) always comes first: the card goes at once, and it
  // sits below sheets anyway (css: z-index under .overlay).
  new MutationObserver(() => {
    if (card && overlayOpen()) removeCard();
  }).observe(document.body, { childList: true });
  news.onChange(iconBadge);
  setNewsHandlers({ arrived: (added) => arrived(added).catch(() => {}), refresh: () => refresh() });
  document.addEventListener('visibilitychange', () => {
    if (!hidden() && !timer && !reading) tick();
  });
  // A lock (or a switch to another wallet): nothing of this wallet's chats stays on screen or on the icon.
  app.lockHooks.add(() => {
    syncedSince = null;
    clearTimeout(settleTimer);
    removeCard();
    news.set(0, {});
    iconBadge(0);
  });
  // Opening a chat reads it: the card for it goes.
  app.onScreen = ((prev) => (name, params) => {
    if (prev) prev(name, params);
    if (card && (name === 'messages' || shown.some((k) => !mayAnnounce({ screen: name, params, key: k })))) removeCard();
    if (app.dbPass && name === 'home') refresh();
  })(app.onScreen);
  tick();
}
