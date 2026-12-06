// What a chat message can carry beyond text, on screen: replies, photos, files, voice, polls, reactions and BEAM
// sent in a chat. Used by both the chat with one person (messages.js chatThread) and a group (chat_groups_ui.js).
//
// A photo or voice message is shown only when every piece arrived and the whole matches its header, and only for
// the image and audio formats recognised by their bytes (lib/chat_content.js sniff); any other file is a card to
// save, never opened by the wallet. A photo is shown from a blob: URL of the checked bytes.
import { h, put } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { notice, openSheet, toast, primary, textButton, copyText } from '../lib/ui.js';
import { formatAmount } from '../lib/amount.js';
import { wallet, txStatusText } from '../lib/wallet.js';
import { displayText } from '../lib/chat_proto.js';
import { IMAGE_MIMES, AUDIO_MIMES, POLL_OPTIONS_MAX, POLL_OPTION_MAX, POLL_TEXT_MAX, IMAGE_MAX_PIXELS, plainText, cleanEmoji, imageSize } from '../lib/chat_content.js';
import { fitPhoto, packFile, recordVoice, PHOTO_TARGET, VOICE_MAX_SECONDS } from '../lib/chat_media.js';
import { deliverExport } from '../lib/export.js';
import { formatFileSize } from '../lib/wallet_file.js';
import { t } from '../lib/i18n.js';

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
  stopRecording();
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

/** The attachment part of a bubble: photo, voice, file card, poll or BEAM sent. */
function attachment(chat, conv, m, refresh, nameOf) {
  if (m.tip) {
    // The wallet's own name for the asset, and always its id: a token's ticker can be anyone's.
    const aid = m.tip.aid || 0;
    const amount = aid ? `${formatAmount(BigInt(m.tip.amount))} ${wallet.label(aid).unit} · #${aid}` : `${formatAmount(BigInt(m.tip.amount))} BEAM`; // i18n-ignore: an amount, the asset's unit and id
    if (m.dir === 'out') {
      // Mine: what the payment is doing now, read from the wallet (a payment can still fail or be cancelled).
      const s = h('span', { class: 's', text: t('Sent from your wallet') });
      if (m.tip.txId) wallet.txStatus(m.tip.txId).then((tx) => tx && (s.textContent = txStatusText(tx)), () => {});
      return h('div', { class: 'tip', 'data-testid': 'chat-tip' }, icon('send'), h('strong', { text: amount }), s);
    }
    // Someone else's word only: a chat message cannot show that money moved. Only Activity can.
    const forMe = m.tipForMe === true;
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
    try {
      await chat.vote(conv, m, next);
    } catch (e) {
      toast(e.message);
    }
    refresh();
  };
  return h(
    'div',
    { class: 'poll', 'data-testid': 'chat-poll' },
    h('strong', { class: 'q', text: displayText(m.poll.q) }),
    h('span', { class: 's', text: m.poll.multi ? t('Choose any') : t('Choose one') }),
    ...m.poll.opts.map((o, i) => {
      const b = h(
        'button',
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
      h('button', { class: `react${ks.includes('me') ? ' mine' : ''}`, type: 'button', onclick: async () => {
        await chat.react(conv, m, ks.includes('me') ? '' : e).catch((x) => toast(x.message));
        refresh();
      } }, `${e}${ks.length > 1 ? ` ${ks.length}` : ''}`), // i18n-ignore: an emoji and a count
    ),
  );
}

/** Everything a message carries beyond its text, in bubble order: [quote, attachment, reactions]. */
export function richParts(chat, conv, m, msgs, { nameOf = () => null, refresh = () => {} } = {}) {
  return { quote: m.re ? quote(chat, conv, m, msgs, nameOf) : null, media: attachment(chat, conv, m, refresh, nameOf), reacts: reactionsRow(chat, conv, m, refresh) };
}

/** A key that changes whenever what a bubble shows changes (so a cached bubble is drawn again). */
export function richKey(m) {
  return [m.re || '', m.got || 0, m.done ? 1 : 0, m.bad ? 1 : 0, m.dropped ? 1 : 0, JSON.stringify(m.reacts || {}), JSON.stringify(m.votes || {})].join(':');
}

/** The menu on a message (long press or right click): react, reply, copy. */
export function messageMenu(chat, conv, m, { onReply, refresh, app = null }) {
  openSheet((close, rerender) => [
    h(
      'div',
      { class: 'react-pick' },
      ...QUICK_REACTIONS.map((e) => {
        const b = h('button', { class: `react-big${app && favReaction(app) === e ? ' fav' : ''}`, type: 'button', 'data-testid': 'chat-react-pick', 'aria-label': e, onclick: async () => {
          close();
          await chat.react(conv, m, (m.reacts || {}).me === e ? '' : e).catch((x) => toast(x.message));
          refresh();
        } }, e);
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
      h('button', { class: 'row', type: 'button', 'data-testid': 'chat-reply', onclick: () => (close(), onReply(m)) }, icon('reply'), h('span', { class: 'main', text: t('Reply') })),
      m.body ? h('button', { class: 'row', type: 'button', 'data-testid': 'chat-copy', onclick: () => (close(), copyText(m.body, t('Copied'))) }, icon('copy'), h('span', { class: 'main', text: t('Copy text') })) : null,
      h('button', { class: 'row danger', type: 'button', 'data-testid': 'chat-delete-msg', onclick: async () => {
        close();
        await chat.deleteMessage(conv, m.id, m.dir, m.from).catch((x) => toast(x.message));
        refresh();
      } }, icon('trash'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Delete for me') }), h('div', { class: 's', text: t('Only from this device.') }))),
    ),
    textButton(t('Cancel'), close),
  ], { label: t('Message') });
}

/** Opens the menu on long press (touch) or right click (mouse). */
export function onHold(el, fn) {
  let timer = null;
  let held = false;
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    fn();
  });
  el.addEventListener('touchstart', () => {
    held = false;
    timer = setTimeout(() => {
      held = true;
      fn();
    }, 500);
  }, { passive: true });
  for (const ev of ['touchend', 'touchmove', 'touchcancel']) el.addEventListener(ev, () => clearTimeout(timer), { passive: true });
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
  return h('div', { class: 'reply-bar', 'data-testid': 'chat-reply-bar', 'data-hue': m.dir === 'out' ? 'me' : hueOf(who.replace(/^@/, '')) }, icon('reply'), h('div', { class: 'main' }, h('strong', { text: t('Reply to {who}', { who }) }), h('span', { text: oneLine(m).slice(0, 80) })), h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('Cancel'), onclick: onCancel }, icon('close')));
}

/** Sends a picked photo or file, fitted to the conversation's budget first; progress in a toast. */
async function sendPicked(chat, conv, file, asPhoto, reply, done) {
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
  done();
  try {
    await chat.post(conv, { file: payload, re: reply || undefined, onProgress: () => {} });
  } catch (e) {
    if (e && e.code !== 'sendFailed') toast(e.message);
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
      if (f) sendPicked(chat, conv, f, asPhoto, getReply(), () => (clearReply(), refresh()));
    }, { once: true });
    input.addEventListener('cancel', () => input.remove(), { once: true });
    input.click();
  };
  return h('button', { class: 'icon-btn chat-attach', type: 'button', 'aria-label': t('Attach'), 'data-testid': 'chat-attach', onclick: () =>
    openSheet((close) => {
      // the person, once their profile is known (a group has none: BEAM is sent to one person)
      const who = typeof person === 'function' ? person() : person;
      return [
      h('h2', { class: 'title', text: t('Send') }),
      h(
        'div',
        { class: 'card list chat-menu' },
        h('button', { class: 'row', type: 'button', 'data-testid': 'chat-attach-photo', onclick: () => (pick('image/*', true), close()) }, icon('image'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Photo') }), h('div', { class: 's', text: t('Made smaller before it goes; where it was taken is removed.') }))),
        h('button', { class: 'row', type: 'button', 'data-testid': 'chat-attach-file', onclick: () => (pick('', false), close()) }, icon('file'), h('span', { class: 'main' }, h('div', { class: 't', text: t('File') }), h('div', { class: 's', text: t('Sent as it is (compressed when that helps), with everything the file holds: for a photo, where it was taken.') }))),
        h('button', { class: 'row', type: 'button', 'data-testid': 'chat-attach-poll', onclick: () => (close(), pollSheet(chat, conv, refresh)) }, icon('poll'), h('span', { class: 'main', text: t('Poll') })),
        who ? h('button', { class: 'row', type: 'button', 'data-testid': 'chat-attach-tip', onclick: async () => {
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
  const btn = h('button', { class: 'chat-send chat-mic', type: 'button', 'aria-label': t('Voice message'), 'data-testid': 'chat-mic' }, icon('mic'));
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
        clock.textContent = t('{time}: the most a voice message can be. Send it?', { time: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` });
      }
    }, 500);
    const onHide = () => document.hidden && finish(false);
    document.addEventListener('visibilitychange', onHide);
    recording = { cancel: () => finish(false) };
    const bar = h('div', { class: 'chat-recording', 'data-testid': 'chat-recording' }, h('span', { class: 'rec-dot' }), clock, h('button', { class: 'btn btn-text', type: 'button', onclick: () => finish(false) }, t('Cancel')), h('button', { class: 'chat-send', type: 'button', 'aria-label': t('Send'), 'data-testid': 'chat-rec-send', onclick: () => finish(true) }, icon('plane')));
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
        await chat.post(conv, { file: { bytes: v.bytes, name: 'voice', mime: v.mime, dur: v.dur }, re: reply || undefined });
      } catch (e) {
        if (e && e.code !== 'sendFailed') toast(e.message);
      }
      refresh();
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
  const LIMIT = 72;
  const FIRE = 52;
  let x0 = 0;
  let y0 = 0;
  let dx = 0;
  let tracking = null; // null: undecided, true: horizontal swipe, false: a scroll
  const arrow = h('span', { class: 'swipe-reply', 'aria-hidden': 'true' }, icon('reply'));
  el.prepend(arrow);
  el.addEventListener('touchstart', (e) => {
    const p = e.touches[0];
    x0 = p.clientX;
    y0 = p.clientY;
    dx = 0;
    tracking = null;
    el.style.transition = 'none';
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    const p = e.touches[0];
    const mx = p.clientX - x0;
    const my = p.clientY - y0;
    if (tracking === null && (Math.abs(mx) > 8 || Math.abs(my) > 8)) tracking = Math.abs(mx) > Math.abs(my) * 1.4 && mx < 0;
    if (!tracking) return;
    dx = Math.max(-LIMIT, Math.min(0, mx));
    el.style.transform = `translateX(${dx}px)`;
    arrow.style.opacity = String(Math.min(1, -dx / FIRE));
    if (dx <= -FIRE && !el.dataset.armed) {
      el.dataset.armed = '1';
      if (navigator.vibrate) navigator.vibrate(8);
    } else if (dx > -FIRE) delete el.dataset.armed;
  }, { passive: true });
  const end = () => {
    el.style.transition = '';
    el.style.transform = '';
    arrow.style.opacity = '';
    if (tracking && dx <= -FIRE) onReply();
    delete el.dataset.armed;
    tracking = null;
    dx = 0;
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
    onChange();
  };
  const MARKS = { bold: () => wrap('**'), italic: () => wrap('__'), strike: () => wrap('~~'), code: () => (box.value.slice(box.selectionStart, box.selectionEnd).includes('\n') ? wrap('```\n', '\n```') : wrap('`')), spoiler: () => wrap('||'), quote: quoteLines };
  box.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    let act = null;
    if (e.key === 'Escape' && getReply()) {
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

/** Double-tap (or double-click) a message to send this wallet's favourite reaction; again takes it back. */
export function doubleTapReact(el, chat, conv, m, refresh, app = null) {
  el.addEventListener('dblclick', async (e) => {
    if (e.target.closest('a, button, audio, img, .poll')) return;
    e.preventDefault();
    const fav = favReaction(app);
    await chat.react(conv, m, (m.reacts || {}).me === fav ? '' : fav).catch((x) => toast(x.message));
    refresh();
  });
}

/** Tapping a quote goes to the message it quotes, and lights it up for a moment. */
export function jumpTo(list, m, quoteEl = null) {
  // Only to the very message the quote shows (its sender and id): never to another one sharing the id.
  const el = quoteEl && quoteEl.dataset.found === '1' ? list.querySelector(`[data-msg-id="${m.rf}:${m.re}"]`) : null;
  if (!el) return toast(t('That message is not here any more.'));
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1400);
}

// ---------------------------------------------------------------- tips typed in the chat

// "/tip @username {amount} {aid}": the asset by its id (a ticker can be anyone's), none for BEAM. @username may be
// left out in a chat with one person, or when replying (the tip goes to whoever wrote that message).
const TIP_RE = /^\/tip(?:\s+@([a-z][a-z0-9_]{2,31}))?\s+([0-9]{1,12}(?:[.,][0-9]{1,8})?)(?:\s+#?([0-9]{1,10}))?\s*$/i;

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
  const addr = String(person.addr).replace(/^0+(?=.)/, '');
  app.sendDraft = { address: addr, amount, assetId: aid, note: '' };
  app.chatTip = { conv, addr, aid, to: person.pk, ...(re ? { re } : {}) };
  app.go('send');
}
