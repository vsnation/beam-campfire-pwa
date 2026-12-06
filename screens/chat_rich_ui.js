// What a chat message can carry beyond text, on screen: replies, photos, files, voice, polls, reactions and BEAM
// sent in a chat. Used by both the chat with one person (messages.js chatThread) and a group (chat_groups_ui.js).
//
// A photo or voice message is shown only when every piece arrived and the whole matches its header, and only for
// the image and audio formats recognised by their bytes (lib/chat_content.js sniff); any other file is a card to
// save, never opened by the wallet. A photo is shown from a blob: URL of the checked bytes.
import { h, put } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { notice, openSheet, toast, hideToast, primary, textButton, copyText } from '../lib/ui.js';
import { formatAmount } from '../lib/amount.js';
import { wallet, txStatusText } from '../lib/wallet.js';
import { displayText, newMsgId, groupTo } from '../lib/chat_proto.js';
import { IMAGE_MIMES, AUDIO_MIMES, POLL_OPTIONS_MAX, POLL_OPTION_MAX, POLL_TEXT_MAX, IMAGE_MAX_PIXELS, plainText, cleanEmoji, imageSize } from '../lib/chat_content.js';
import { fitPhoto, packFile, recordVoice, PHOTO_TARGET, VOICE_MAX_SECONDS } from '../lib/chat_media.js';
import { deliverExport } from '../lib/export.js';
import { formatFileSize } from '../lib/wallet_file.js';
import { t } from '../lib/i18n.js';
import { haptic, tapFeedback, armTick, isIos } from '../lib/haptics.js';

/** A button that is felt when tapped (a buzz on Android, a tick on an iPhone): see tapFeedback. */
const fbButton = (props, ...children) => tapFeedback(h('button', props, ...children));
/** The same for a wide row (a menu item, a poll option): a buzz on Android; on an iPhone none (no switch over it). */
const fbRow = (props, ...children) => tapFeedback(h('button', props, ...children), 'select', globalThis.navigator, { iosTick: false });

export const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

/** The reaction a double tap sends: this wallet's own choice (a per-wallet preference), 👍 until one is made. */
export function favReaction(app) {
  const e = app && app.prefs ? cleanEmoji(app.prefs.chatFavReaction) : null;
  return e || '👍';
}

// Decoded photos and voice messages, as blob: URLs, while this wallet is open. Keyed by conversation, sender and
// the file's SHA-256 (a file id is the sender's choice: another sender reusing it gets another entry). At most
// MEDIA_CACHE_MAX bytes: the oldest go first.
const urls = new Map();
let cached = 0;
const MEDIA_CACHE_MAX = 48 * 1024 * 1024;
const mediaKey = (conv, m) => `${conv}|${m.dir === 'out' ? 'me' : m.from || conv}|${m.file.sha}`;

/** Lock or switching wallets: every decoded photo and voice message leaves memory (several wallets share a device). */
export function forgetMedia() {
  for (const u of urls.values()) if (u.href) URL.revokeObjectURL(u.href);
  // (a decode still running sees its entry gone and makes no URL)
  urls.clear();
  cached = 0;
  sending.clear();
  hideToast(waitNote); // a "getting it ready" note does not outlive this wallet's chats
  waitNote = null;
  stopRecording();
}

// ---------------------------------------------------------------- a file on its way out

// Files being sent from this device: `${conv}|${id}` -> {sent, total, els}. Kept here, not in the vault: it only
// means something while this page is sending them.
const sending = new Map();
let waitNote = null; // the "Getting the photo ready…" note on screen, if any

/** How a file post reports its pieces: the bubble is drawn once the message is kept (0 of n), then each piece. */
export function sendTracker(conv, id, refresh) {
  const k = `${conv}|${id}`;
  let drawn = false;
  return {
    onProgress(sent, total) {
      const p = sending.get(k) || { sent: 0, total, els: new Set() };
      Object.assign(p, { sent, total });
      sending.set(k, p);
      if (!drawn) {
        drawn = true;
        hideToast(waitNote);
        refresh();
      }
      for (const el of p.els) (el.isConnected ? paintProgress(el, p) : p.els.delete(el));
    },
    end() {
      sending.delete(k);
      refresh();
    },
  };
}

function paintProgress(el, p) {
  const pct = p.total ? Math.round((p.sent / p.total) * 100) : 0;
  // through the style object: the page's CSP refuses style="" attributes
  el.firstChild.firstChild.style.setProperty('--share', `${pct}%`);
  el.lastChild.textContent = t('Sending… {pct}%', { pct });
  el.setAttribute('aria-valuenow', String(pct));
}

/** The bar under a file of mine that is still going out, or null. */
function progressOf(conv, m) {
  const p = m.dir === 'out' && m.state === 'sending' && m.file ? sending.get(`${conv}|${m.id}`) : null;
  if (!p) return null;
  const el = h('div', { class: 'send-progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'data-testid': 'chat-send-progress' }, h('span', { class: 'track' }, h('span', { class: 'fill' })), h('span', { class: 'label' }));
  paintProgress(el, p);
  p.els.add(el);
  return el;
}

/**
 * A photo or voice message of `m` ready to show: {href, mime}, null when it is not one (or not shown: an image of
 * more than IMAGE_MAX_PIXELS, which a small file can claim and then take gigabytes to draw), undefined when
 * damaged. Packed files are never shown here: they are saved, on a tap.
 */
function mediaOf(chat, conv, m) {
  const key = mediaKey(conv, m);
  const hit = urls.get(key);
  if (hit) {
    urls.delete(key);
    urls.set(key, hit);
    return hit.p;
  }
  // One decode per file, however many bubbles and quotes ask for it at once.
  const entry = { p: null, href: null, n: 0 };
  entry.p = (async () => {
    const got = await chat.fileOf(conv, m).catch(() => null);
    if (!got) return undefined;
    if (!got.mime) return null;
    if (IMAGE_MIMES.includes(got.mime)) {
      const size = imageSize(got.bytes);
      if (!size || !size.w || !size.h || size.w * size.h > IMAGE_MAX_PIXELS) return null;
    }
    if (urls.get(key) !== entry) return null; // forgotten meanwhile (a lock)
    entry.href = URL.createObjectURL(new Blob([got.bytes], { type: got.mime }));
    entry.n = got.bytes.length;
    cached += entry.n;
    trim(key);
    return { href: entry.href, mime: got.mime };
  })();
  urls.set(key, entry);
  return entry.p;
}

/** Lets go of the oldest decoded media past MEDIA_CACHE_MAX, never one still shown on screen. */
function trim(keep) {
  if (cached <= MEDIA_CACHE_MAX) return;
  const shown = new Set([...document.querySelectorAll('img[src^="blob:"], audio[src^="blob:"]')].map((e) => e.getAttribute('src')));
  for (const [k, v] of urls) {
    if (cached <= MEDIA_CACHE_MAX) break;
    if (k === keep || !v.href || shown.has(v.href)) continue;
    URL.revokeObjectURL(v.href);
    urls.delete(k);
    cached -= v.n;
  }
}

/** Saves a file's checked bytes (unpacked when it was packed), on a tap. */
async function saveFile(chat, conv, m) {
  const got = await chat.fileOf(conv, m).catch(() => null);
  if (!got) return toast(t('This file arrived damaged and is not shown.'));
  // A photo or voice message keeps its type and gets the matching ending; anything else is plain bytes.
  const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'audio/webm': '.webm', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a' }[got.mime]; // i18n-ignore: file endings
  const name = ext && !m.file.name.toLowerCase().endsWith(ext) ? `${m.file.name}${ext}` : m.file.name;
  await deliverExport(new File([got.bytes], name, { type: got.mime || 'application/octet-stream' }), { title: name });
}

/** The message `m` replies to among `msgs`: the same id, sender and body (chat.messages() gives owner and h). */
export function quoted(msgs, m) {
  return m.re ? msgs.find((x) => x.id === m.re && x.owner === m.rf && x.h === m.rh) || null : null;
}

/** A short line quoting the message replied to (or "a message that is not here"). */
/** The colour a name is drawn in (the same as its avatar's), as Telegram colours each person. */
export function hueOf(name) {
  let hash = 0;
  for (const c of String(name || '')) hash = (hash * 31 + c.codePointAt(0)) >>> 0;
  return String(hash % 8);
}

/** What a message is, in one line: its text without marks, or what it carries. */
function oneLine(q) {
  if (q.file) {
    const kind = IMAGE_MIMES.includes(q.file.mime) ? t('Photo') : AUDIO_MIMES.includes(q.file.mime) ? t('Voice message') : q.file.name;
    return q.body ? `${kind} · ${plainText(displayText(q.body))}` : kind;
  }
  if (q.poll) return `📊 ${q.poll.q}`;
  if (q.tip) return `💸 ${q.dir === 'out' ? t('BEAM sent') : t('Says they sent a payment')}`;
  return plainText(displayText(q.body));
}

/** The message replied to, as Telegram shows it: a bar and the author in their colour, one line, a thumbnail. */
function quote(chat, conv, m, msgs, nameOf) {
  const q = quoted(msgs, m);
  const who = q ? (q.dir === 'out' ? t('You') : nameOf(q.from) || '') : '';
  const hue = q && q.dir === 'in' ? hueOf(who.replace(/^@/, '')) : 'me';
  const thumb = h('span', { class: 'quote-thumb hidden' });
  if (q && q.file && q.done && !q.file.z && IMAGE_MIMES.includes(q.file.mime)) {
    mediaOf(chat, conv, q).then((u) => {
      if (!u || !IMAGE_MIMES.includes(u.mime)) return;
      put(thumb, h('img', { src: u.href, alt: '' }));
      thumb.classList.remove('hidden');
    }, () => {});
  }
  const icon_ = q && q.file ? (AUDIO_MIMES.includes(q.file.mime) ? icon('mic') : IMAGE_MIMES.includes(q.file.mime) ? null : icon('file')) : null;
  return h(
    'div',
    { class: 'quote', 'data-testid': 'chat-quote', 'data-re': m.re, 'data-found': q ? '1' : '', 'data-hue': hue, role: 'button', tabindex: '0' },
    thumb,
    // The reply arrow marks a real reply: a ">" quote written in a message is drawn without it.
    h('div', { class: 'quote-main' }, h('strong', {}, icon('reply'), who ? ` ${who}` : ''), h('span', { class: 'quote-text' }, icon_, q ? oneLine(q).slice(0, 120) : t('A message that is not here'))),
  );
}

/** The › on a card that opens something, at the end of its first line. */
function goMark() {
  const c = icon('chevron');
  c.classList.add('go');
  return c;
}

/** The attachment part of a bubble: photo, voice, file card, poll or BEAM sent. */
function attachment(chat, conv, m, refresh, nameOf, app = null) {
  if (m.tip) {
    // The wallet's own name for the asset, and always its id: a token's ticker can be anyone's.
    const aid = m.tip.aid || 0;
    const amount = aid ? `${formatAmount(BigInt(m.tip.amount))} ${wallet.label(aid).unit} · #${aid}` : `${formatAmount(BigInt(m.tip.amount))} BEAM`; // i18n-ignore: an amount, the asset's unit and id
    if (m.dir === 'out') {
      // Mine: what the payment is doing now, read from the wallet (a payment can still fail or be cancelled).
      const s = h('span', { class: 's', text: t('Sent from your wallet') });
      // followed while the card is on screen, until the payment is final (completed, cancelled or failed)
      let unknown = 0; // a payment this wallet does not know (a chat brought in from a file): asked a few times only
      const follow = () =>
        wallet.txStatus(m.tip.txId).then(
          (tx) => {
            if (tx) s.textContent = txStatusText(tx);
            else unknown++;
            if (s.isConnected && unknown < 3 && !(tx && [2, 3, 4].includes(Number(tx.status)))) setTimeout(follow, 5000);
          },
          () => s.isConnected && setTimeout(follow, 15000),
        );
      if (m.tip.txId) {
        wallet.txStatus(m.tip.txId).then((tx) => tx && (s.textContent = txStatusText(tx)), () => {});
        setTimeout(follow, 5000);
      }
      if (!m.tip.txId || !app) return h('div', { class: 'tip', 'data-testid': 'chat-tip' }, icon('send'), h('strong', { text: amount }), s);
      // a tap opens the payment itself: its status, the 12-hour wait and Cancel while the other side has not accepted
      const open = async () => {
        const tx = await wallet.txStatus(m.tip.txId).catch(() => null);
        // the payment's own figures where the wallet has them (a chat message is only its sender's word)
        const value = tx && tx.value != null && /^[0-9]+$/.test(String(tx.value)) ? BigInt(tx.value) : BigInt(m.tip.amount);
        const asset = tx && tx.asset_id != null && Number.isSafeInteger(Number(tx.asset_id)) ? Number(tx.asset_id) : aid;
        app.go('txStatus', { txId: m.tip.txId, amount: value, assetId: asset, fee: tx && tx.fee != null ? BigInt(tx.fee) : 0n, address: (tx && tx.receiver) || '' });
      };
      return fbRow({ class: 'tip tip-open', type: 'button', 'data-testid': 'chat-tip', 'aria-label': t('{amount}: open the payment', { amount }), onclick: open }, icon('send'), h('strong', { text: amount }), goMark(), s);
    }
    // Someone else's word only: a chat message cannot show that money moved. Only Activity can.
    const forMe = m.tipForMe === true;
    if (forMe && app) {
      // A tap opens Activity, where what really arrived is: the wallet's own record, never this message's word.
      // (No payment is picked out for it: a chat message can not say which one is its own.)
      return fbRow(
        // (no aria-label: a screen reader reads the card itself, its "they say… not checked" included)
        { class: 'tip claim tip-open', type: 'button', 'data-testid': 'chat-tip', onclick: () => app.go('activity', { from: 'chat' }) },
        icon('receive'),
        h('strong', { text: amount }),
        goMark(),
        h('span', { class: 's', text: t('They say they sent you this. Not checked: tap to see what arrived, in Activity.') }),
      );
    }
    const said = forMe ? t('They say they sent you this. Not checked: look in Activity.') : t('They say they sent this to {name}.', { name: nameOf(m.tip.to) || t('someone else') });
    return h('div', { class: `tip claim${forMe ? '' : ' other'}`, 'data-testid': 'chat-tip' }, icon(forMe ? 'receive' : 'send'), h('strong', { text: amount }), h('span', { class: 's', text: said }));
  }
  if (m.poll) return pollView(chat, conv, m, refresh);
  if (!m.file) return null;
  const f = m.file;
  if (m.bad) return h('div', { class: 'file-card bad', 'data-testid': 'chat-file-bad' }, icon('alert'), h('span', { text: t('This file arrived damaged and is not shown.') }));
  if (m.dropped) return h('div', { class: 'file-card gone', 'data-testid': 'chat-file-bad' }, icon('file'), h('span', { text: t('No longer kept on this device: a chat keeps a limited amount of files. Ask them to send it again if you need it.') }));
  if (!m.done) {
    // Files are not in chat backups; and pieces that have not come in an hour are not coming.
    if (m.imported) return h('div', { class: 'file-card bad', 'data-testid': 'chat-file-bad' }, icon('file'), h('span', { text: t('Files are not kept in chat backups.') }));
    if (Date.now() - m.ts > 3600 * 1000) return h('div', { class: 'file-card bad', 'data-testid': 'chat-file-bad' }, icon('alert'), h('span', { text: t('Some pieces of this file did not arrive. Ask them to send it again.') }));
    return h('div', { class: 'file-card', 'data-testid': 'chat-file-wait' }, h('div', { class: 'spinner small' }), h('span', { text: t('Arriving… {got} of {n}', { got: m.got || 0, n: f.n }) }));
  }
  const card = () =>
    h(
      'button',
      { class: 'file-card', type: 'button', 'data-testid': 'chat-file', onclick: () => saveFile(chat, conv, m) },
      icon('file'),
      h('span', { class: 'main' }, h('div', { class: 't', text: f.name }), h('div', { class: 's', text: `${formatFileSize(f.size)} · ${t('Tap to save')}` })),
      icon('download'),
    );
  // Only a photo or voice message is opened as it comes (and only when its bytes say so); any other file waits
  // for a tap, so a chat full of files costs nothing to open.
  if (f.z || !(IMAGE_MIMES.includes(f.mime) || AUDIO_MIMES.includes(f.mime))) return card();
  const holder = h('div', { class: 'media', 'data-testid': 'chat-media' });
  mediaOf(chat, conv, m).then((u) => {
    if (u === undefined) return put(holder, h('span', { class: 'small', text: t('This file arrived damaged and is not shown.') }));
    if (!u) return put(holder, card());
    if (IMAGE_MIMES.includes(u.mime)) {
      const img = h('img', { src: u.href, alt: t('Photo'), loading: 'lazy', 'data-testid': 'chat-photo', ...(f.w ? { width: String(f.w), height: String(f.h) } : {}) });
      img.onclick = () => {
        photoSheet(chat, conv, m, u.href);
      };
      put(holder, img);
    } else put(holder, h('audio', { controls: '', preload: 'metadata', src: u.href, 'data-testid': 'chat-voice' }));
  }, () => {});
  return holder;
}

function photoSheet(chat, conv, m, href) {
  openSheet((close) => [h('img', { class: 'photo-full', src: href, alt: t('Photo') }), h('div', { class: 'sheet-actions' }, textButton(t('Save'), () => saveFile(chat, conv, m)), textButton(t('Close'), close))], { label: t('Photo') });
}

function pollView(chat, conv, m, refresh) {
  const votes = m.votes || {};
  const counts = m.poll.opts.map((_, i) => Object.values(votes).filter((v) => v.includes(i)).length);
  const voters = Object.keys(votes).filter((k) => votes[k].length).length;
  const mine = new Set(votes.me || []);
  const choose = async (i) => {
    const next = m.poll.multi ? (mine.has(i) ? [...mine].filter((x) => x !== i) : [...mine, i]) : mine.has(i) ? [] : [i];
    let shown = false;
    const saved = () => ((shown = true), refresh());
    try {
      await chat.vote(conv, m, next, { saved });
    } catch (e) {
      toast(e.message);
    }
    if (!shown) refresh();
  };
  return h(
    'div',
    { class: 'poll', 'data-testid': 'chat-poll' },
    h('strong', { class: 'q', text: displayText(m.poll.q) }),
    h('span', { class: 's', text: m.poll.multi ? t('Choose any') : t('Choose one') }),
    ...m.poll.opts.map((o, i) => {
      const b = fbRow(
        { class: `opt${mine.has(i) ? ' on' : ''}`, type: 'button', 'data-testid': 'chat-poll-opt', 'aria-pressed': String(mine.has(i)), onclick: () => choose(i) },
        h('span', { class: 'o', text: displayText(o) }),
        h('span', { class: 'n', text: String(counts[i]) }),
      );
      // through the style object: the page's CSP refuses style="" attributes
      b.style.setProperty('--share', `${voters ? Math.round((counts[i] / voters) * 100) : 0}%`);
      return b;
    }),
    h('span', { class: 's', text: t('Votes: {n}', { n: voters }) }),
  );
}

/** Whether chip `e` is the reaction this person made a moment ago (drawn with a pop once). */
function popNow(conv, m, e, ks) {
  const j = justReacted;
  return Boolean(j && ks.includes('me') && j.k === `${conv}|${m.id}` && j.emoji === e && Date.now() - j.at < 1500);
}

/** Reactions under a bubble: each emoji with how many; yours highlighted (tap to take it back). */
function reactionsRow(chat, conv, m, refresh) {
  const r = m.reacts || {};
  const by = new Map();
  for (const [k, e] of Object.entries(r)) by.set(e, [...(by.get(e) || []), k]);
  if (!by.size) return null;
  return h(
    'div',
    { class: 'reacts', 'data-testid': 'chat-reacts' },
    ...[...by].map(([e, ks]) =>
      tapFeedback(h('button', { class: `react${ks.includes('me') ? ' mine' : ''}${popNow(conv, m, e, ks) ? ' pop' : ''}`, type: 'button', onclick: () => reactNow(chat, conv, m, ks.includes('me') ? '' : e, refresh) }, `${e}${ks.length > 1 ? ` ${ks.length}` : ''}`)), // i18n-ignore: an emoji and a count
    ),
  );
}

/** Everything a message carries beyond its text, in bubble order: [quote, attachment, reactions]. */
export function richParts(chat, conv, m, msgs, { nameOf = () => null, refresh = () => {}, app = null } = {}) {
  const media = attachment(chat, conv, m, refresh, nameOf, app);
  const progress = progressOf(conv, m);
  return { quote: m.re ? quote(chat, conv, m, msgs, nameOf) : null, media: progress ? h('div', { class: 'sending-media' }, media, progress) : media, reacts: reactionsRow(chat, conv, m, refresh) };
}

/** A key that changes whenever what a bubble shows changes (so a cached bubble is drawn again). */
export function richKey(m) {
  return [m.re || '', m.got || 0, m.done ? 1 : 0, m.bad ? 1 : 0, m.dropped ? 1 : 0, JSON.stringify(m.reacts || {}), JSON.stringify(m.votes || {})].join(':');
}

/** The menu on a message (long press or right click): react, reply, copy. */
export function messageMenu(chat, conv, m, { onReply, refresh, app = null }) {
  // on a touch screen a press may have begun selecting a word: cleared (a mouse's selection is kept)
  if (window.matchMedia?.('(hover: none)').matches) window.getSelection()?.removeAllRanges(); // i18n-ignore: CSS
  openSheet((close, rerender) => [
    h(
      'div',
      { class: 'react-pick' },
      ...QUICK_REACTIONS.map((e) => {
        const b = tapFeedback(h('button', { class: `react-big${app && favReaction(app) === e ? ' fav' : ''}`, type: 'button', 'data-testid': 'chat-react-pick', 'aria-label': e, onclick: async () => {
          close();
          await reactNow(chat, conv, m, (m.reacts || {}).me === e ? '' : e, refresh);
        } }, e));
        // Long press (or right click) on a reaction: it becomes this wallet's double-tap reaction.
        if (app) {
          onHold(b, async () => {
            await app.setPrefs({ chatFavReaction: e }).catch(() => {});
            toast(t('{emoji} is now your double-tap reaction.', { emoji: e }));
            rerender();
          });
        }
        return b;
      }),
    ),
    app ? h('p', { class: 'small center react-hint', text: t('Double-tap a message to send {emoji}. Long-press a reaction to choose another.', { emoji: favReaction(app) }) }) : null,
    h(
      'div',
      { class: 'card list chat-menu' },
      fbRow({ class: 'row', type: 'button', 'data-testid': 'chat-reply', onclick: () => (close(), onReply(m)) }, icon('reply'), h('span', { class: 'main', text: t('Reply') })),
      m.body ? h('button', { class: 'row', type: 'button', 'data-testid': 'chat-copy', onclick: () => (close(), copyText(m.body, t('Copied'))) }, icon('copy'), h('span', { class: 'main', text: t('Copy text') })) : null,
      fbRow({ class: 'row danger', type: 'button', 'data-testid': 'chat-delete-msg', onclick: async () => {
        close();
        await chat.deleteMessage(conv, m.id, m.dir, m.from).catch((x) => toast(x.message));
        refresh();
      } }, icon('trash'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Delete for me') }), h('div', { class: 's', text: t('Only from this device.') }))),
    ),
    textButton(t('Cancel'), close),
  ], { label: t('Message'), cls: 'msg-menu' });
}

/** Opens the menu on long press (touch) or right click (mouse). */
export function onHold(el, fn) {
  const HOLD_MS = 420; // as messengers: a beat shorter than the system's own text selection
  const SLOP = 10; // a finger is never still: moving less than this is still holding
  let timer = null;
  let pressTimer = null;
  let held = false;
  let from = null;
  const settle = () => {
    clearTimeout(timer);
    clearTimeout(pressTimer);
    timer = pressTimer = null;
    el.classList.remove('pressing');
  };
  let lift = null; // iPhone: the switch the finger's lift lands on, over the menu just opened
  const open = () => {
    settle();
    held = true;
    // nothing selected under the finger, and one buzz (where the device allows it)
    window.getSelection()?.removeAllRanges();
    haptic('medium');
    fn();
    // an iPhone ticks when the finger lifts, onto a switch at that point (above the menu, which stays open)
    // (it waits as long as the finger stays down: touchend takes it away 400 ms after the lift)
    if (from && isIos()) lift = armTick(from.x, from.y, 30000);
  };
  // A right click (a mouse), or the browser's own long press on Android: one menu, never two.
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (held) return;
    if (from) {
      open();
      return;
    }
    fn();
  });
  el.addEventListener('touchstart', (e) => {
    held = false;
    settle();
    if (e.touches.length !== 1) return (from = null);
    from = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    // the bubble gives a little under the finger once it is clearly a press, not a tap
    pressTimer = setTimeout(() => el.classList.add('pressing'), 140);
    timer = setTimeout(open, HOLD_MS);
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    const p = e.touches[0];
    if (from && p && Math.hypot(p.clientX - from.x, p.clientY - from.y) > SLOP) settle();
  }, { passive: true });
  el.addEventListener('touchend', (e) => {
    settle();
    from = null;
    // the finger leaving after a long press: no tap, no selection, no system menu (on an iPhone its tap goes to
    // the switch under it, for the tick); and the next click (a mouse, a key, a screen reader) is a click again,
    // not the end of this press
    // the lift's tap goes to the switch only while the switch is really there; otherwise it is cancelled, so it
    // can never land on a row of the menu that opened under the finger
    if (held && !(lift && lift.isUp()) && e.cancelable) e.preventDefault();
    // the lift's tap comes at once; the switch never waits over the menu for a later one
    const l = lift;
    lift = null;
    if (l) setTimeout(l, 400);
    if (held) setTimeout(() => (held = false), 400);
  });
  el.addEventListener('touchcancel', () => {
    settle();
    from = null;
    if (lift) lift();
    lift = null;
    if (held) setTimeout(() => (held = false), 400);
  }, { passive: true });
  // The tap a finger makes when it lets go after a long press is not a tap: swallowed.
  el.addEventListener('click', (e) => {
    if (!held) return;
    held = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
}

/** The bar above the composer while replying: what is being answered, and × to stop. */
export function replyBar(m, nameOf, onCancel) {
  if (!m) return null;
  const who = m.dir === 'out' ? t('You') : nameOf(m.from) || '';
  return h('div', { class: 'reply-bar', 'data-testid': 'chat-reply-bar', 'data-hue': m.dir === 'out' ? 'me' : hueOf(who.replace(/^@/, '')) }, icon('reply'), h('div', { class: 'main' }, h('strong', { text: t('Reply to {who}', { who }) }), h('span', { text: oneLine(m).slice(0, 80) })), fbButton({ class: 'icon-btn', type: 'button', 'aria-label': t('Cancel'), onclick: onCancel }, icon('close')));
}

/** Sends a picked photo or file, fitted to the conversation's budget first; progress in a toast. */
async function sendPicked(chat, conv, file, asPhoto, reply, clearReply, refresh) {
  // Making a photo smaller takes a moment on a phone: said, until its bubble shows.
  waitNote = toast(asPhoto ? t('Getting the photo ready…') : t('Getting the file ready…'), 60000);
  const budget = await chat.fileBudget(conv).catch(() => PHOTO_TARGET);
  let payload;
  try {
    if (asPhoto) {
      const fitted = await fitPhoto(file, Math.min(PHOTO_TARGET, budget));
      if (!fitted) return toast(t('This photo could not be made small enough to send.'));
      payload = { bytes: fitted.bytes, name: 'photo', mime: fitted.mime, w: fitted.w, h: fitted.h };
    } else {
      const raw = new Uint8Array(await file.arrayBuffer());
      const packed = await packFile(raw);
      if (packed.bytes.length > budget) return toast(t('This file is too big to send here ({max} at most, even compressed).', { max: formatFileSize(budget) }));
      payload = { bytes: packed.bytes, name: file.name || 'file', mime: file.type || 'application/octet-stream', ...(packed.z ? { z: packed.z } : {}) };
    }
  } catch {
    return toast(t('This file could not be read.'));
  }
  clearReply();
  await postFile(chat, conv, payload, reply, refresh);
}

/** Posts a file, its bubble showing how much has gone; the composer is free again at once. */
async function postFile(chat, conv, file, reply, refresh) {
  const id = newMsgId();
  const track = sendTracker(conv, id, refresh);
  try {
    await chat.post(conv, { id, file, re: reply || undefined, onProgress: track.onProgress });
  } catch (e) {
    hideToast(waitNote);
    // a wallet locked meanwhile: nothing to say in the next one
    if (e && e.code !== 'sendFailed' && e.code !== 'locked') toast(e.message);
  } finally {
    track.end();
  }
}


/** The 📎 button: photo, file, poll, and in a chat with one person, Send BEAM. */
export function attachButton(app, chat, conv, { getReply, clearReply, refresh, person = null }) {
  const pick = (accept, asPhoto) => {
    const input = h('input', { type: 'file', class: 'hidden', ...(accept ? { accept } : {}) });
    document.body.appendChild(input);
    input.addEventListener('change', () => {
      const f = input.files && input.files[0];
      input.remove();
      if (f) sendPicked(chat, conv, f, asPhoto, getReply(), clearReply, refresh);
    }, { once: true });
    input.addEventListener('cancel', () => input.remove(), { once: true });
    input.click();
  };
  return fbButton({ class: 'icon-btn chat-attach', type: 'button', 'aria-label': t('Attach'), 'data-testid': 'chat-attach', onclick: () =>
    openSheet((close) => {
      // the person, once their profile is known (a group has none: BEAM is sent to one person)
      const who = typeof person === 'function' ? person() : person;
      return [
      h('h2', { class: 'title', text: t('Send') }),
      h(
        'div',
        { class: 'card list chat-menu' },
        fbRow({ class: 'row', type: 'button', 'data-testid': 'chat-attach-photo', onclick: () => (pick('image/*', true), close()) }, icon('image'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Photo') }), h('div', { class: 's', text: t('Made smaller before it goes; where it was taken is removed.') }))),
        fbRow({ class: 'row', type: 'button', 'data-testid': 'chat-attach-file', onclick: () => (pick('', false), close()) }, icon('file'), h('span', { class: 'main' }, h('div', { class: 't', text: t('File') }), h('div', { class: 's', text: t('Sent as it is (compressed when that helps), with everything the file holds: for a photo, where it was taken.') }))),
        fbRow({ class: 'row', type: 'button', 'data-testid': 'chat-attach-poll', onclick: () => (close(), pollSheet(chat, conv, refresh)) }, icon('poll'), h('span', { class: 'main', text: t('Poll') })),
        who ? fbRow({ class: 'row', type: 'button', 'data-testid': 'chat-attach-tip', onclick: async () => {
          close();
          // The wallet's own Send and approve sheet make the payment; the chat only shows it afterwards. The
          // address is the one their name holds now, read again.
          const now = await chat.lookupPk(who.pk, true).catch(() => undefined);
          if (now === undefined) return toast(t('Could not check who this is right now. Try again in a moment.'));
          if (!now) return toast(t('This person no longer has a name, so messages cannot reach them.'));
          startTip(app, conv, now, '');
        } }, icon('send'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Send BEAM') }), h('div', { class: 's', text: t('To @{name}, shown in this chat.', { name: who.name }) }))) : null,
      ),
      textButton(t('Cancel'), close),
    ];
    }, { label: t('Send') }),
  }, icon('plus'));
}

function pollSheet(chat, conv, refresh) {
  const q = h('input', { class: 'input', type: 'text', maxlength: String(POLL_TEXT_MAX), placeholder: t('Question'), 'aria-label': t('Question'), 'data-testid': 'poll-q' });
  const opts = [h('input', { class: 'input', type: 'text', maxlength: String(POLL_OPTION_MAX), placeholder: t('Option {n}', { n: 1 }), 'data-testid': 'poll-opt' }), h('input', { class: 'input', type: 'text', maxlength: String(POLL_OPTION_MAX), placeholder: t('Option {n}', { n: 2 }), 'data-testid': 'poll-opt' })];
  let multi = false;
  openSheet((close, rerender) => {
    const list = opts.map((o) => h('div', { class: 'field' }, o));
    const ready = () => q.value.trim() && opts.filter((o) => o.value.trim()).length >= 2;
    const send = async () => {
      if (!ready()) return;
      const poll = { q: q.value.trim(), opts: opts.map((o) => o.value.trim()).filter(Boolean), multi };
      close();
      try {
        await chat.post(conv, { poll });
      } catch (e) {
        if (e && e.code !== 'sendFailed') toast(e.message);
      }
      refresh();
    };
    return [
      h('h2', { class: 'title', text: t('New poll') }),
      h('label', { class: 'field' }, t('Question'), q),
      ...list,
      opts.length < POLL_OPTIONS_MAX ? textButton(t('Add an option'), () => {
        opts.push(h('input', { class: 'input', type: 'text', maxlength: String(POLL_OPTION_MAX), placeholder: t('Option {n}', { n: opts.length + 1 }), 'data-testid': 'poll-opt' }));
        rerender();
      }) : null,
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: multi ? '' : null, onchange: (e) => (multi = e.target.checked) }), t('People may choose more than one')),
      primary(t('Send poll'), send, { 'data-testid': 'poll-send' }),
      textButton(t('Cancel'), close),
    ];
  }, { label: t('New poll') });
}

let recording = null; // the recording in progress: {cancel()}

/** Stops a recording in progress and throws it away (the wallet locked, another opened, the page hidden). */
export function stopRecording() {
  if (recording) recording.cancel();
}

/** The 🎤 button: hold-free: tap to record, tap again to send (or × to throw away). */
export function voiceButton(chat, conv, { getReply, clearReply, refresh, slot }) {
  const btn = tapFeedback(h('button', { class: 'chat-send chat-mic', type: 'button', 'aria-label': t('Voice message'), 'data-testid': 'chat-mic' }, icon('mic')), 'light');
  btn.onclick = async () => {
    // Taken before the microphone is asked for: a second tap meanwhile starts nothing (unless the browser's
    // question has gone unanswered for a while: then a tap asks again).
    if (recording && !(recording.asking && Date.now() - recording.asking > 15000)) return;
    let cancelled = false;
    recording = { asking: Date.now(), cancel: () => (cancelled = true) };
    const mine = recording;
    let rec;
    try {
      rec = await recordVoice();
    } catch {
      if (recording === mine) recording = null;
      return toast(t('The microphone could not be used. Allow it for this site in the browser settings.'));
    }
    if (cancelled || !slot.isConnected || recording !== mine) {
      if (recording === mine) recording = null;
      return rec.cancel();
    }
    const t0 = Date.now();
    const clock = h('span', { class: 'rec-time', text: '0:00' });
    // Nothing is ever sent without a tap on Send: at the limit the recording stops and waits. Leaving the chat,
    // hiding the page or locking the wallet throws it away.
    let stopped = null;
    const timer = setInterval(() => {
      if (!slot.isConnected || document.hidden) return finish(false);
      if (stopped) return;
      const s = Math.floor((Date.now() - t0) / 1000);
      clock.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      if (s >= VOICE_MAX_SECONDS) {
        stopped = rec.stop();
        bar.classList.add('stopped');
        haptic('medium'); // the recording stopped by itself: felt, not only seen
        clock.textContent = t('{time}: the most a voice message can be. Send it?', { time: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` });
      }
    }, 500);
    const onHide = () => document.hidden && finish(false);
    document.addEventListener('visibilitychange', onHide);
    recording = { cancel: () => finish(false) };
    const bar = h('div', { class: 'chat-recording', 'data-testid': 'chat-recording' }, h('span', { class: 'rec-dot' }), clock, fbButton({ class: 'btn btn-text', type: 'button', onclick: () => finish(false) }, t('Cancel')), fbButton({ class: 'chat-send', type: 'button', 'aria-label': t('Send'), 'data-testid': 'chat-rec-send', onclick: () => finish(true) }, icon('plane')));
    const before = [...slot.childNodes];
    put(slot, bar);
    let ended = false;
    async function finish(send) {
      if (ended) return;
      ended = true;
      recording = null;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onHide);
      if (slot.isConnected) put(slot, ...before);
      if (!send) return rec.cancel();
      const v = await (stopped || rec.stop());
      if (!v.bytes.length) return;
      const reply = getReply();
      clearReply();
      try {
        await postFile(chat, conv, { bytes: v.bytes, name: 'voice', mime: v.mime, dur: v.dur }, reply, refresh);
      } catch (e) {
        if (e && e.code !== 'sendFailed') toast(e.message);
      }
    }
  };
  return btn;
}

/** "Too large" in the person's words, for a file. */
export const budgetNote = (bytes) => notice('info', t('Files up to {max} can be sent here.', { max: formatFileSize(bytes) }));

// ---------------------------------------------------------------- formatting, swipe, keys

// Formatting as Telegram writes it: **bold**, __italic__ or _italic_, ~~strike~~, ||spoiler||, `code`,
// ```code block``` (```js for a language), lines starting with ">" as a quote, and https:// links; marks may sit
// inside each other (**bold _and italic_**). Drawn as text nodes and elements, never as HTML, so no message can
// add markup.
const INLINE_RE = /`([^`\n]+)`|\*\*(.+?)\*\*|__(.+?)__|(?<![\p{L}\p{N}_])_([^_\n]+?)_(?![\p{L}\p{N}_])|~~(.+?)~~|\|\|(.+?)\|\||(https:\/\/[^\s<>"'`|]+[^\s<>"'`|.,;:!?)\]])/gu;

function inline(text, depth = 0) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const deeper = (s) => (depth < 4 ? inline(s, depth + 1) : [s]);
    if (m[1] !== undefined) out.push(inlineCode(m[1]));
    else if (m[2] !== undefined) out.push(h('strong', {}, ...deeper(m[2])));
    else if (m[3] !== undefined || m[4] !== undefined) out.push(h('em', {}, ...deeper(m[3] !== undefined ? m[3] : m[4])));
    else if (m[5] !== undefined) out.push(h('s', {}, ...deeper(m[5])));
    else if (m[6] !== undefined) out.push(spoiler(deeper(m[6])));
    else if (m[7] !== undefined) out.push(linkTo(m[7]));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Inline code: tap to copy it, as in Telegram. */
function inlineCode(text) {
  const c = h('code', { class: 'tap-copy', title: t('Tap to copy'), text });
  c.addEventListener('click', (e) => {
    e.stopPropagation();
    copyText(text, t('Copied'));
  });
  return c;
}

/** A code block: its language (when one was written) and a Copy button, the text kept as written. */
function codeBlock(text, lang) {
  const body = text.replace(/^\n|\n$/g, '');
  return h(
    'div',
    { class: 'code-block', 'data-testid': 'chat-code-block' },
    h('div', { class: 'code-head' }, h('span', { text: lang || t('Code') }), h('button', { class: 'code-copy', type: 'button', 'data-testid': 'chat-code-copy', onclick: (e) => {
      e.stopPropagation();
      copyText(body, t('Copied'));
    } }, icon('copy'), t('Copy'))),
    h('pre', {}, h('code', { text: body })),
  );
}

/** A spoiler: blurred until tapped. */
function spoiler(children) {
  const s = h('span', { class: 'spoiler', role: 'button', tabindex: '0', 'aria-label': t('Spoiler: tap to show'), 'data-testid': 'chat-spoiler' }, ...children);
  const show = (e) => {
    if (s.classList.contains('shown')) return;
    e.preventDefault();
    e.stopPropagation();
    s.classList.add('shown');
    haptic('select');
    s.removeAttribute('role');
    s.removeAttribute('aria-label');
  };
  s.addEventListener('click', show);
  s.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && show(e));
  return s;
}

/** Lines: runs of lines starting with ">" become one quote block; the rest stays as written (with its line breaks). */
function lines(text) {
  const out = [];
  const rows = text.split('\n');
  let plain = [];
  let quoted = [];
  const flushPlain = () => {
    if (plain.length) out.push(...inline(plain.join('\n')));
    plain = [];
  };
  const flushQuote = () => {
    if (quoted.length) out.push(h('div', { class: 'blockquote', 'data-testid': 'chat-blockquote' }, ...inline(quoted.join('\n'))));
    quoted = [];
  };
  rows.forEach((r, i) => {
    const q = /^>\s?(.*)$/.exec(r);
    if (q) {
      if (plain.length) {
        flushPlain();
        if (out.length && typeof out[out.length - 1] === 'string') out[out.length - 1] = out[out.length - 1].replace(/\n$/, '');
      }
      quoted.push(q[1]);
    } else {
      if (quoted.length) flushQuote();
      plain.push(r);
    }
    void i;
  });
  flushQuote();
  flushPlain();
  return out;
}

/** Message text with its formatting, as nodes. */
export function formatText(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(/```([A-Za-z0-9+#.-]{1,20}(?=\n))?\n?([\s\S]+?)```/g)) {
    if (m.index > last) out.push(...lines(text.slice(last, m.index).replace(/\n$/, '')));
    out.push(codeBlock(m[2], m[1] || ''));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(...lines(text.slice(last).replace(/^\n/, '')));
  return out;
}

/** A link in a message: opening it asks first, showing where it really goes (the site sees your IP address). */
function linkTo(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return href;
  }
  if (url.protocol !== 'https:') return href;
  // No href: every way of opening it (a click, a middle click, a modified click, Enter) goes through the sheet.
  const a = h('a', { class: 'chat-link', role: 'link', tabindex: '0', 'data-testid': 'chat-link', text: href });
  a.addEventListener('auxclick', (e) => e.preventDefault());
  a.addEventListener('keydown', (e) => e.key === 'Enter' && (e.preventDefault(), a.click()));
  a.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openSheet((close) => [
      h('h2', { class: 'title', text: t('Open this link?') }),
      h('p', { class: 'mono-s break', text: url.href }),
      h('p', { class: 'small', text: t('It opens in your browser, and that site sees your IP address. Open it only if you trust who sent it.') }),
      primary(t('Open {site}', { site: url.hostname }), () => {
        close();
        window.open(url.href, '_blank', 'noopener,noreferrer');
      }, { 'data-testid': 'chat-link-open' }),
      textButton(t('Cancel'), close),
    ], { label: t('Open this link?') });
  });
  return a;
}

/**
 * Swipe a message to the left to answer it, as in Telegram: the bubble follows the finger, a reply arrow
 * appears, and past the threshold letting go starts the reply (with a short vibration where there is one).
 */
export function swipeToReply(el, onReply) {
  const FIRE = 56; // past this, letting go replies
  const LIMIT = 96; // the bubble goes no further, however far the finger does
  let x0 = 0;
  let y0 = 0;
  let dx = 0;
  let armed = false;
  let frame = 0;
  let tracking = null; // null: undecided, true: a horizontal swipe, false: a scroll
  const arrow = h('span', { class: 'swipe-reply', 'aria-hidden': 'true' }, icon('reply'));
  el.prepend(arrow);
  // Drawn once per frame, whatever the number of touch events: smooth on a 120 Hz screen and a slow phone alike.
  const paint = () => {
    frame = 0;
    const p = Math.min(1, -dx / FIRE);
    el.style.transform = dx ? `translate3d(${dx}px, 0, 0)` : ''; // i18n-ignore: CSS
    arrow.style.opacity = String(p);
    arrow.style.transform = `translateY(-50%) scale(${0.5 + 0.5 * p})`; // i18n-ignore: CSS
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(paint);
  };
  el.addEventListener('touchstart', (e) => {
    const p = e.touches[0];
    x0 = p.clientX;
    y0 = p.clientY;
    dx = 0;
    armed = false;
    tracking = e.touches.length === 1 ? null : false;
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    const p = e.touches[0];
    const mx = p.clientX - x0;
    const my = p.clientY - y0;
    if (tracking === null && (Math.abs(mx) > 8 || Math.abs(my) > 8)) {
      tracking = Math.abs(mx) > Math.abs(my) * 1.4 && mx < 0;
      if (tracking) el.classList.add('swiping');
    }
    if (!tracking) return;
    // follows the finger to the reply point, then pulls back (as a rubber band) up to LIMIT
    const pull = -Math.min(0, mx);
    dx = -(pull <= FIRE ? pull : Math.min(LIMIT, FIRE + (pull - FIRE) * 0.35));
    const now = -dx >= FIRE;
    if (now !== armed) {
      armed = now;
      arrow.classList.toggle('armed', armed);
      if (armed) haptic('select');
    }
    schedule();
  }, { passive: true });
  const end = () => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    const reply = tracking && armed;
    el.classList.remove('swiping');
    arrow.classList.remove('armed');
    dx = 0;
    armed = false;
    tracking = null;
    paint(); // back into place, eased by the .bubble transition
    if (reply) onReply();
  };
  el.addEventListener('touchend', end, { passive: true });
  el.addEventListener('touchcancel', end, { passive: true });
}

/**
 * The composer's keys, as on desktop messengers: Esc stops a reply; ↑ in an empty box answers the last message;
 * Ctrl/⌘+B and Ctrl/⌘+I put **bold** or _italic_ around the selection; Ctrl/⌘+Shift+X ~~strikes~~ it;
 * Ctrl/⌘+E makes it `code`. (Enter sends and Shift+Enter starts a new line, as before.)
 */
export function composerKeys(box, { getReply, setReply, lastMessage, onChange }) {
  const wrap = (mark, end = mark) => {
    const a = box.selectionStart;
    const b = box.selectionEnd;
    const v = box.value;
    box.value = v.slice(0, a) + mark + v.slice(a, b) + end + v.slice(b);
    box.setSelectionRange(a + mark.length, b + mark.length);
    box.dispatchEvent(new Event('input')); // its listeners follow (the "/" list among them)
    onChange();
  };
  // A quote: every selected line starts with "> ".
  const quoteLines = () => {
    const v = box.value;
    const a = v.lastIndexOf('\n', box.selectionStart - 1) + 1;
    const b = box.selectionEnd;
    const part = v.slice(a, b).split('\n').map((l) => (l.startsWith('> ') ? l : `> ${l}`)).join('\n');
    box.value = v.slice(0, a) + part + v.slice(b);
    box.setSelectionRange(a, a + part.length);
    box.dispatchEvent(new Event('input'));
    onChange();
  };
  const MARKS = { bold: () => wrap('**'), italic: () => wrap('__'), strike: () => wrap('~~'), code: () => (box.value.slice(box.selectionStart, box.selectionEnd).includes('\n') ? wrap('```\n', '\n```') : wrap('`')), spoiler: () => wrap('||'), quote: quoteLines };
  box.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    let act = null;
    // (Esc with the "/" list open closes the list only: the reply being written stays)
    if (e.key === 'Escape' && getReply() && box.dataset.cmdOpen !== '1') {
      e.preventDefault();
      setReply(null);
      return;
    }
    if (e.key === 'ArrowUp' && !box.value && !mod) {
      const m = lastMessage();
      if (m) {
        e.preventDefault();
        setReply(m);
      }
      return;
    }
    if (!mod || e.altKey) return;
    // Telegram's: Ctrl/⌘+B bold, +I italic, +Shift+X strike, +Shift+M monospace, +Shift+P spoiler, +Shift+. quote
    if (!e.shiftKey && k === 'b') act = 'bold';
    else if (!e.shiftKey && k === 'i') act = 'italic';
    else if (e.shiftKey && k === 'x') act = 'strike';
    else if (e.shiftKey && k === 'm') act = 'code';
    else if (e.shiftKey && k === 'p') act = 'spoiler';
    else if (e.shiftKey && (k === '.' || k === '>')) act = 'quote';
    if (!act) return;
    e.preventDefault();
    MARKS[act]();
  });
  // A bar over the composer while text is selected in it: the same marks, for a phone (no keyboard shortcuts).
  const bar = h('div', { class: 'format-bar hidden', role: 'toolbar', 'aria-label': t('Formatting'), 'data-testid': 'chat-format-bar' });
  const btn = (act, label, content) =>
    h('button', { type: 'button', 'aria-label': label, title: label, 'data-format': act, onmousedown: (e) => e.preventDefault(), onclick: () => {
      MARKS[act]();
      box.focus();
      sync();
    } }, content);
  bar.append(
    btn('bold', t('Bold'), h('strong', { text: 'B' })),
    btn('italic', t('Italic'), h('em', { text: 'I' })),
    btn('strike', t('Strikethrough'), h('s', { text: 'S' })),
    btn('code', t('Monospace'), h('code', { text: '</>' })),
    btn('spoiler', t('Spoiler'), h('span', { class: 'spoiler-icon', text: '▒' })),
    btn('quote', t('Quote'), h('span', { text: '❝' })),
  ); // i18n-ignore: the letters and marks of the buttons are the formatting itself
  const sync = () => bar.classList.toggle('hidden', !(document.activeElement === box && box.selectionEnd > box.selectionStart));
  for (const ev of ['select', 'keyup', 'mouseup', 'touchend', 'input', 'blur', 'focus']) box.addEventListener(ev, () => setTimeout(sync, 0));
  // Removed once the chat is gone, so a closed chat is not kept in memory by this listener.
  const onSel = () => (box.isConnected ? document.activeElement === box && sync() : document.removeEventListener('selectionchange', onSel));
  document.addEventListener('selectionchange', onSel);
  return bar;
}

/**
 * What can be typed after "/": shown over the composer while the box holds "/" and the start of a command (as
 * Telegram lists a bot's commands). The whole form comes first, /tip @username amount [asset id]; the short one,
 * /tip amount [asset id], where it applies (a chat with one person, or a reply to someone's message). A tap, Tab
 * or Enter writes the command so far; the rest is typed. Nothing is sent or paid from here.
 * `group`: a group chat; getReply: the message being answered; peerName: the person of a one-person chat.
 */
export function commandHints(box, { getReply, group = false, peerName = () => null, onChange = () => {} }) {
  // the options in a list box of their own; the example under it, outside it (a list box holds options only)
  const optionsBox = h('div', { role: 'listbox', 'aria-label': t('Commands') });
  const example = h('p', { class: 'small cmd-example' });
  const list = h('div', { class: 'cmd-hints card list chat-menu hidden', 'data-testid': 'chat-cmd-hints' }, optionsBox, example);
  let dismissed = null; // the text the list was closed for (Esc): it stays closed until the text changes
  const CMD = '/tip'; // i18n-ignore: the command itself, typed as it is in every language
  const options = () => {
    const reply = getReply();
    const rest = `${t('amount')} [${t('asset id')}]`;
    const name = !group && peerName();
    const out = [{ fill: name ? `${CMD} @${name} ` : `${CMD} @`, shown: `${CMD} @${t('username')} ${rest}`, what: t('To someone by their @name.') }];
    // the short form: to whoever wrote the message answered (someone else's), or in a chat with one person, to them
    if (reply && reply.dir === 'in') out.push({ fill: `${CMD} `, shown: `${CMD} ${rest}`, what: t('To whoever wrote the message you are answering.') });
    else if (!group) out.push({ fill: `${CMD} `, shown: `${CMD} ${rest}`, what: t('To this person.') });
    return out;
  };
  const pick = (o) => {
    box.value = o.fill;
    box.focus();
    box.setSelectionRange(o.fill.length, o.fill.length);
    sync();
    onChange();
  };
  const open = () => !list.classList.contains('hidden');
  const sync = () => {
    const v = box.value;
    if (dismissed !== null && v !== dismissed) dismissed = null;
    const shown = dismissed === null && /^\/[a-z]{0,3}$/i.test(v) && CMD.startsWith(v.toLowerCase());
    list.classList.toggle('hidden', !shown);
    box.dataset.cmdOpen = shown ? '1' : '';
    if (!shown) return;
    put(
      optionsBox,
      ...options().map((o) =>
        fbRow(
          { class: 'row', type: 'button', role: 'option', 'data-testid': 'chat-cmd-hint', onmousedown: (e) => e.preventDefault(), onclick: () => pick(o) },
          icon('send'),
          h('span', { class: 'main' }, h('div', { class: 't mono', text: o.shown }), h('div', { class: 's', text: o.what })),
        ),
      ),
    );
    example.textContent = t('For example, {a} sends 2.5 BEAM and {b} sends 0.01 of asset 36 (bETH). Without an asset id it is BEAM; your wallet asks you to approve every tip.', { a: `${CMD} @alice 2.5`, b: `${CMD} @alice 0.01 36` }); // i18n-ignore: commands as typed
  };
  box.addEventListener('input', sync);
  // With the list open: Enter or Tab writes the first command (the box's own Enter-send steps aside: list.open),
  // Esc closes the list. Not while an IME finishes a word, and not with Ctrl, Cmd or Alt.
  box.addEventListener('keydown', (e) => {
    if (!open() || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      dismissed = box.value;
      return sync();
    }
    if (e.key !== 'Tab' && e.key !== 'Enter') return;
    e.preventDefault();
    pick(options()[0]);
  });
  list.open = open;
  return list;
}

let justReacted = null; // {k: conv|id, emoji, at}: the reaction this person just made, for its pop

/** A big emoji at the point tapped, rising and fading (a double tap's answer, as messengers draw it). */
function burst(x, y, emoji) {
  if (x == null || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return; // i18n-ignore: CSS
  const b = h('span', { class: 'react-burst', 'aria-hidden': 'true', text: emoji });
  // through the style object: the page's CSP refuses style="" attributes
  b.style.setProperty('left', `${Math.round(x)}px`);
  b.style.setProperty('top', `${Math.round(y)}px`);
  document.body.appendChild(b);
  const gone = () => b.remove();
  b.addEventListener('animationend', gone, { once: true });
  setTimeout(gone, 1000);
}

/** A reaction (or '' to take it back), drawn as soon as it is kept on this device: sending it can take seconds. */
async function reactNow(chat, conv, m, emoji, refresh, onSaved = () => {}) {
  let shown = false;
  const saved = () => {
    shown = true;
    // the reaction just made pops in when its bubble is drawn again
    justReacted = emoji ? { k: `${conv}|${m.id}`, emoji, at: Date.now() } : null;
    onSaved();
    refresh();
  };
  await chat.react(conv, m, emoji, { saved }).catch((x) => toast(x.message));
  if (!shown) refresh();
}

// Parts of a bubble that a tap already means something on: a double tap there is not a reaction.
// (role="button": a quote, which jumps; .tap-copy: inline code, which copies)
const NOT_FOR_REACTING = 'a, button, [role="button"], audio, img, input, textarea, .poll, .chat-link, .tap-copy, .quote, .spoiler:not(.shown)'; // i18n-ignore: a CSS selector
const TAP_MS = 350; // the most a tap, and the gap between two taps, may last
const TAP_SLOP = 30; // how far apart (px) the two taps may land
let lastTouchAt = 0; // when a finger last left any message

/**
 * Double-tap (or double-click) a message to send this wallet's favourite reaction; again takes it back.
 * The taps are counted here: phones, iPhone Safari above all, do not reliably turn two taps into a dblclick.
 */
export function doubleTapReact(el, chat, conv, m, refresh, app = null) {
  let start = null; // the finger down now: where, when, and whether it began on something tappable
  let last = null; // the tap before: where and when
  let mouseSkip = false; // the first click of a double click landed on something tappable (a spoiler it then showed)
  let busy = false;
  let disarm = () => {};
  const fire = async (x, y) => {
    if (busy) return;
    busy = true;
    disarm();
    // felt the moment the double tap is made (Android; an iPhone ticked through the switch under the finger)
    haptic('light');
    const fav = favReaction(app);
    const adding = (m.reacts || {}).me !== fav;
    // the burst once the reaction is kept (not for a person with no @name yet, who gets a note)
    await reactNow(chat, conv, m, adding ? fav : '', refresh, () => adding && burst(x, y, fav));
    busy = false;
  };
  el.addEventListener('mousedown', (e) => {
    if (e.detail <= 1) mouseSkip = Boolean(e.target.closest(NOT_FOR_REACTING));
  });
  el.addEventListener('touchstart', (e) => {
    const p = e.touches.length === 1 ? e.touches[0] : null;
    start = p ? { x: p.clientX, y: p.clientY, t: Date.now(), skip: Boolean(e.target.closest(NOT_FOR_REACTING)) } : null;
    if (!p) last = null;
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    const p = e.touches[0];
    if (start && p && Math.hypot(p.clientX - start.x, p.clientY - start.y) > 10) start = null; // a scroll or a swipe
  }, { passive: true });
  el.addEventListener('touchend', (e) => {
    const touchedAt = (lastTouchAt = Date.now());
    const s = start;
    start = null;
    if (!s || s.skip || touchedAt - s.t > TAP_MS) {
      last = null;
      return;
    }
    if (last && s.t - last.t < TAP_MS && Math.hypot(s.x - last.x, s.y - last.y) < TAP_SLOP) {
      last = null;
      // no zoom, no second click and no word selected: the double tap was the reaction
      if (e.cancelable) e.preventDefault();
      fire(s.x, s.y);
      return;
    }
    last = { x: s.x, y: s.y, t: touchedAt };
    // An iPhone feels a tap only on a native switch: one waits under the finger for the second tap, which then
    // lands on it (a tick) and is the double tap. Put out only once this first tap's own click has gone by (that
    // click would land on it and count as the second tap); gone after the double-tap time, or once used. No click
    // (the page busy, or the tap swallowed), no switch: the double tap still works, without the tick.
    disarm();
    if (!isIos()) return;
    const at = { x: s.x, y: s.y, t: touchedAt };
    let armed = false;
    const arm = () => {
      if (armed || last === null || last.t !== at.t) return;
      armed = true;
      const left = TAP_MS - (Date.now() - at.t);
      if (left < 60) return;
      disarm = armTick(at.x, at.y, left, (e) => {
        last = null;
        lastTouchAt = Date.now();
        // what the tap would have hit without the switch: the message's own text, a double tap; anything else
        // (a reaction, a link, the next message), that, as if the switch had not been there
        const under = document.elementFromPoint(e.clientX, e.clientY);
        if (under && el.contains(under) && !under.closest(NOT_FOR_REACTING)) fire(at.x, at.y);
        // (a click that bubbles: an icon inside a button or link reaches it, as the finger's own tap would)
        else if (under) under.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window, clientX: e.clientX, clientY: e.clientY }));
      });
    };
    // (no timed fallback: a click arriving late would land on the switch and count as a second tap)
    el.addEventListener('click', () => setTimeout(arm, 0), { once: true });
  });
  el.addEventListener('dblclick', (e) => {
    // Made by a finger: counted above. Kept for the whole page, as the bubble may have been drawn again since.
    if (Date.now() - lastTouchAt < 800) return;
    if (mouseSkip || e.target.closest(NOT_FOR_REACTING)) return;
    e.preventDefault();
    window.getSelection()?.removeAllRanges();
    fire(e.clientX, e.clientY);
  });
}

let scrollIntentUntil = 0; // a scroll the app makes for the person (a quote's jump): theirs until then

/**
 * Keeps a chat at its newest messages while the person is there, as messengers do: whatever grows it a moment
 * after it opens or after a send (a photo decoded, a notice, a card, a new message) keeps the bottom in view.
 * Scrolled up to read older ones, it is left alone. Returns a function that stops it (the screen's destroy).
 */
export function stickToNewest(el) {
  const doc = document.documentElement;
  const atBottom = () => window.innerHeight + window.scrollY >= doc.scrollHeight - 120;
  let stick = true; // it opens at the newest messages
  let lastHeight = doc.scrollHeight;
  // Only the person's own scrolling (a finger, a wheel, a key) moves the chat off its newest messages: the page
  // growing, or the browser putting the scroll back at the top after a screen change, does not.
  let touchedAt = 0;
  const touched = () => (touchedAt = Date.now());
  const openedAt = Date.now();
  const onScroll = () => {
    // Just after it opens, a scroll nobody made (the browser putting it back at the top after a screen change)
    // is undone; after that every scroll counts, made with a finger, a wheel, a key, a screen reader or a tap
    // on the iPhone's status bar.
    const input = Date.now() - Math.max(touchedAt, scrollIntentUntil - 1000) <= 1000;
    if (!input && Date.now() - openedAt < 1500) {
      if (stick && !atBottom()) window.scrollTo(0, doc.scrollHeight);
      return;
    }
    stick = atBottom();
  };
  for (const ev of ['touchstart', 'touchmove', 'pointerdown', 'wheel', 'keydown']) window.addEventListener(ev, touched, { passive: true });
  const follow = () => {
    const grew = doc.scrollHeight !== lastHeight;
    lastHeight = doc.scrollHeight;
    if (grew && stick) window.scrollTo(0, doc.scrollHeight);
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(follow) : null;
  if (ro) ro.observe(el);
  return () => {
    window.removeEventListener('scroll', onScroll);
    for (const ev of ['touchstart', 'touchmove', 'pointerdown', 'wheel', 'keydown']) window.removeEventListener(ev, touched);
    if (ro) ro.disconnect();
  };
}

/** Tapping a quote goes to the message it quotes, and lights it up for a moment. */
export function jumpTo(list, m, quoteEl = null) {
  // Only to the very message the quote shows (its sender and id): never to another one sharing the id.
  const el = quoteEl && quoteEl.dataset.found === '1' ? list.querySelector(`[data-msg-id="${m.rf}:${m.re}"]`) : null;
  if (!el) return haptic('error'), toast(t('That message is not here any more.'));
  haptic('select');
  scrollIntentUntil = Date.now() + 2000; // the person asked for this scroll: the chat does not pull back down
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1400);
}

// ---------------------------------------------------------------- tips typed in the chat

// "/tip @username {amount} {aid}": the asset by its id (a ticker can be anyone's), none for BEAM. @username may be
// left out in a chat with one person, or when replying (the tip goes to whoever wrote that message).
const TIP_RE = /^\/tip(?:\s+@([a-z][a-z0-9_]{2,31}))?\s+([0-9]{1,12}(?:[.,][0-9]{1,8})?)(?:\s+#?([0-9]{1,10}))?\s*$/i;

/**
 * Whether text that parseTip could not read was still meant as a tip: "/tip" alone, a name or a number right
 * after it, or "/tip word number …". Such text is never posted as a message (the sender would think they tipped).
 */
export function looksLikeTip(text) {
  const v = String(text || '').trim();
  return /^\/tip(\s*$|\s*@|\s+[-+]?[0-9.,#])/i.test(v) || /^\/tip\s+\S+\s+[-+]?[0-9.,#]\S*(\s+\S+)?$/i.test(v);
}

/** A tip typed in the composer: {name, amount, aid} (amount as typed, a decimal), or null when it is not one. */
export function parseTip(text) {
  const m = TIP_RE.exec(String(text || '').trim());
  if (!m) return null;
  const amount = m[2].replace(',', '.');
  if (!/[1-9]/.test(amount)) return null;
  const aid = m[3] ? Number(m[3]) : 0;
  if (!Number.isSafeInteger(aid) || aid > 0xffffffff) return null;
  return { name: m[1] ? m[1].toLowerCase() : null, amount, aid };
}

/**
 * Starts a tip: the wallet's own Send screen, filled in, then its review and approve sheet with the password.
 * Nothing is paid here; the chat shows "BEAM sent" only after the payment was approved and started (review.js).
 */
export function startTip(app, conv, person, amount, aid = 0, re = null) {
  // Only from the chat it belongs to, still open: a person who left it while the name was looked up is not
  // taken to Send, nor brought back to another chat afterwards.
  const p0 = app.params || {};
  const here = (app.currentName === 'chatThread' && p0.pk === conv) || (app.currentName === 'groupThread' && p0.gid != null && groupTo(p0.gid) === conv);
  if (!here) return;
  const addr = String(person.addr).replace(/^0+(?=.)/, '');
  app.sendDraft = { address: addr, amount, assetId: aid, note: '' };
  // back: the chat this began in (a person's or a group's), where the wallet returns once the payment has gone
  const back = { name: app.currentName, params: { ...p0 } };
  app.chatTip = { conv, addr, aid, to: person.pk, ...(re ? { re } : {}), back };
  app.go('send');
}
