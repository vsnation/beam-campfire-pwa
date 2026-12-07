/* Messages: private chats by @name
 * Spec: ONE job: talk privately to people by @name.
 *       Primary CTA: "Get @alice" until this wallet has a name (the approve sheet shows the BEAM),
 *       then "New chat"; in a conversation, Send.
 *       Taps from app open: 1 (Home -> Messages), type a name, 2 (Get @name), then approve.
 *       After that: 1 (Messages), 2 (a chat), type, 3 (Send).
 * Exit-intent reasons and answers:
 *   - "What does it cost?" -> drawn before any button: − BEAM -> locked BEAM+NPH, once, never expires,
 *     the number exact to the cent, with the network fee.
 *   - "Who can read this?" -> one line, under the title: only the person you write to; kept on this
 *     phone, locked with the wallet.
 *   - "Is this really @bob?" -> every message is checked against the key that holds @bob now;
 *     anything that does not check is never shown.
 *   - "Did it arrive?" -> ✓ sent, ✓✓ delivered, ! not sent (tap to try again).
 *   - "Nothing here" -> says what to do: New chat.
 *   - "My name works on another phone" -> said, with one button to get messages here.
 */
import { h, put } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { screen, primary, secondary, textButton, notice, openSheet, toast, focusSoon, onHidden, onShown } from '../lib/ui.js';
import { formatAmount } from '../lib/amount.js';
import { wallet } from '../lib/wallet.js';
import { syncReason } from '../lib/sync.js';
import { chatFor, forgetChat, cleanName, nameProblem, ChatError, NAME_MAX } from '../lib/chat.js';
import { chatVaultFor } from '../lib/chat_vault.js';
import { setChatHint } from '../lib/chat_hint.js';
import { displayText, BODY_MAX_CHARS } from '../lib/chat_proto.js';
import { haptic, tapFeedback } from '../lib/haptics.js';
import { noteArrived, refreshUnread } from '../lib/chat_news.js';
import { t, tk, dateLocale } from '../lib/i18n.js';
import { exportChatsSheet, pickChatsFile } from './chat_backup_ui.js';
import { groupAvatar, groupName, inviteRow, hiddenInvites, createGroupSheet, findGroupsSheet } from './chat_groups_ui.js';
import { richParts, richKey, messageMenu, onHold, replyBar, attachButton, voiceButton, formatText, swipeToReply, composerKeys, commandHints, looksLikeTip, stickToNewest, doubleTapReact, jumpTo, parseTip, startTip, forgetMedia } from './chat_rich_ui.js';

const POLL_MS = 5000;
const QUOTE_DEBOUNCE_MS = 400;
const TX_POLL_MS = 5000;

// On lock or wallet switch: this wallet's chat service, decoded media and a tip in progress are dropped, so the
// next wallet opened on this device starts with none of them.
function forgetChatState(app) {
  forgetChat();
  forgetMedia();
  app.chatTip = null;
}

export function chatOf(app) {
  if (app.lockHooks && !app.chatLockHook) {
    app.chatLockHook = () => forgetChatState(app);
    app.lockHooks.add(app.chatLockHook);
  }
  const rec = app.record; // the hint goes to this wallet, whatever is open when me() answers
  return chatFor(wallet.session, { vault: async () => chatVaultFor(app), onMe: (named) => (rec ? setChatHint(rec, named) : undefined) });
}

/** A ChatError (or any error) in words, never blaming the person. */
export function why(e) {
  if (e && e.code === 'rejected') return t('Cancelled. Nothing was sent.');
  if (e && (e.code === 'wrong_secret' || e.code === 'malformed' || e.code === 'weak')) return t('Your messages on this device could not be opened, so they were left exactly as they are. Lock and unlock the wallet, then try again.');
  return (e && e.message) || t('Something went wrong. Try again.');
}

export const at = (name) => `@${name}`;
const beam = (g) => `${formatAmount(g, { maxDecimals: 2, minDecimals: 2 })} BEAM`;
const beamExact = (g) => `${formatAmount(g)} BEAM`;

/** A round badge with the name's first letter, its colour fixed by the name, so a person looks the same everywhere. */
export function avatar(name, size = '') {
  let hash = 0;
  for (const c of String(name || '')) hash = (hash * 31 + c.codePointAt(0)) >>> 0;
  return h('span', { class: `avatar ${size}`, 'aria-hidden': 'true', 'data-hue': String(hash % 8), text: (name || '?').slice(0, 1).toUpperCase() });
}

/** Polls for new messages while `alive()`, paused while the page is hidden; returns stop(). */
export function poller(app, alive, onNew) {
  let timer = null;
  let stopped = false;
  const chat = chatOf(app);
  let running = false;
  async function tick() {
    clearTimeout(timer);
    if (stopped || !alive() || running) return;
    running = true;
    try {
      // Read until nothing new is left (an answer can stop short of a full batch: the engine caps its size), at
      // most 50 reads a beat, so someone sending without pause cannot keep this from resting.
      let r;
      let reads = 0;
      do {
        r = await chat.receive();
        if (r.added.length) {
          onNew(r.added);
          noteArrived(r.added); // counted, and announced when it is another chat (screens/chat_news_ui.js)
        }
      } while (r.more && !stopped && ++reads < 50);
    } catch {
      /* tried again shortly */
    } finally {
      running = false;
    }
    if (!stopped) timer = setTimeout(tick, POLL_MS);
  }
  const offH = onHidden(() => clearTimeout(timer));
  const offS = onShown(() => tick());
  tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
    if (typeof offH === 'function') offH();
    if (typeof offS === 'function') offS();
  };
}

// ---------------------------------------------------------------- Messages (list, or get a name)

export default function messages(app) {
  const chat = chatOf(app);
  const body = h('div', { class: 'stack', 'data-testid': 'messages-body' });
  let alive = true;
  let stopPoll = null;
  let me = null;

  async function load() {
    put(body, h('div', { class: 'card empty' }, h('div', { class: 'spinner' }), h('p', { text: t('Opening your messages…') })));
    try {
      me = await chat.me(true);
    } catch (e) {
      return put(body, notice('error', why(e)), secondary(t('Try again'), load));
    }
    if (!alive) return;
    if (!me.profile) {
      // Chats brought in from a file can be read before this wallet has a name (a new wallet starts without
      // one): listed under the form, so they are never out of sight.
      const saved = await chat.conversations().catch(() => []);
      if (!alive) return;
      const savedList = saved.length ? [h('h3', { class: 'section-title', text: t('Your saved chats') }), h('div', { class: 'card list', 'data-testid': 'chat-saved' }, ...saved.map((c) => convRow(c)))] : [];
      return put(body, ...registerParts(), ...savedList);
    }
    await renderList();
    if (!stopPoll) stopPoll = poller(app, () => alive, () => renderList());
  }

  // ---------------- get a name
  function registerParts() {
    const input = h('input', { class: 'input mono-s', type: 'text', inputmode: 'text', autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', maxlength: String(NAME_MAX + 1), placeholder: t('yourname'), 'aria-label': t('Your @name'), 'data-testid': 'chat-name', 'data-autofocus': '' });
    const status = h('p', { class: 'small', 'data-testid': 'chat-name-status' });
    const flow = h('div', { 'data-testid': 'chat-price' });
    const reason = h('p', { class: 'small hidden', 'data-testid': 'chat-cta-reason' });
    const cta = primary(t('Get a name'), () => submit(), { 'data-testid': 'chat-register', disabled: true });
    let seq = 0;
    let timer = null;
    let state = { kind: 'idle' }; // idle | checking | free | taken | lookalike | bad | error
    let plan = null;
    let sending = false;

    function priceCard() {
      if (!plan) return h('div', { class: 'card flow-card' }, h('div', { class: 'flow-row' }, h('span', { class: 'flow-out', text: '− ≈10 BEAM' }), icon('send'), h('span', { class: 'flow-lock' }, icon('lock'), ' BEAM + NPH')), h('p', { class: 'small center', text: t('Once. Never expires.') })); // i18n-ignore: amounts and token symbols, drawn not said
      const total = plan.beamTotal + plan.networkFee;
      return h(
        'div',
        { class: 'card flow-card', 'data-testid': 'chat-flow' },
        h('div', { class: 'flow-row' }, h('span', { class: 'flow-out', 'data-testid': 'chat-total', text: `− ${beam(total)}` }), icon('send'), h('span', { class: 'flow-lock' }, icon('lock'), ' BEAM + NPH')), // i18n-ignore: amounts and token symbols, drawn not said
        h('p', { class: 'small center', text: t('Once. Never expires.') }),
        h('details', { class: 'small' }, h('summary', { text: t('Where it goes') }), h('p', { text: t('{amount} becomes liquidity in the BEAM/NPH pool, locked in the messages contract for good. {fee} is the network fee.', { amount: beamExact(plan.beamTotal), fee: beamExact(plan.networkFee) }) })),
      );
    }

    function render() {
      const name = cleanName(input.value);
      const texts = {
        idle: t('3 to 32 letters a-z, digits and _'),
        checking: t('Checking {name}…', { name: at(name) }),
        // "available", never "free": the name is not taken, and it costs BEAM.
        free: `✓ ${t('{name} is available', { name: at(name) })}`,
        taken: `✗ ${t('{name} is taken', { name: at(name) })}`,
        lookalike: `✗ ${t('{name} looks too much like a name that exists', { name: at(name) })}`,
        bad: t('A name is 3 to 32 letters a-z, digits and _, starting with a letter.'),
        error: state.text || '',
      };
      status.textContent = texts[state.kind];
      status.classList.toggle('ok', state.kind === 'free');
      status.classList.toggle('bad', ['taken', 'lookalike', 'bad', 'error'].includes(state.kind));
      put(flow, priceCard());
      let off = null;
      let receiveLink = false;
      if (state.kind === 'free' && plan) {
        const need = plan.beamTotal + plan.networkFee;
        if (!wallet.state.sync.canSend) off = t('Paused: {reason}.', { reason: syncReason(wallet.state.sync.title) });
        else if (wallet.available(0) < need) {
          off = t('You need {amount}. You have {have}.', { amount: beam(need), have: beam(wallet.available(0)) });
          receiveLink = true;
        }
      }
      cta.disabled = sending || state.kind !== 'free' || !plan || Boolean(off);
      cta.textContent = sending ? t('Preparing…') : state.kind === 'free' ? t('Get {name}', { name: at(name) }) : t('Get a name');
      put(reason, off || '', receiveLink ? ' ' : null, receiveLink ? h('button', { class: 'btn btn-text btn-small inline', type: 'button', onclick: () => app.go('receive') }, t('Receive BEAM')) : null);
      reason.classList.toggle('hidden', !off);
    }

    async function check() {
      const my = ++seq;
      const name = cleanName(input.value);
      try {
        const r = await chat.lookupName(name);
        if (my !== seq || !alive) return;
        if (r.problem) state = { kind: 'bad' };
        else if (r.taken) state = { kind: 'taken' };
        else if (r.lookalike) state = { kind: 'lookalike' };
        else {
          // The price is kept only if it belongs to the name on screen now: a slower, older quote is dropped.
          const quoted = await chat.quote(name);
          if (my !== seq || !alive) return;
          plan = quoted;
          state = { kind: 'free' };
        }
      } catch (e) {
        if (my !== seq || !alive) return;
        state = e instanceof ChatError && (e.code === 'taken' || e.code === 'lookalike') ? { kind: e.code } : { kind: 'error', text: why(e) };
      }
      render();
    }

    // A name on its way to a good one ("ab", "a_") stays quiet; one that can never become good ("1x", "a-b") says why now.
    const stillTyping = (v) => /^[a-z][a-z0-9_]*$/.test(v) && !v.includes('__') && ['short', 'underscores'].includes(nameProblem(v));
    input.addEventListener('input', () => {
      const v = cleanName(input.value);
      if (input.value !== v) input.value = v;
      clearTimeout(timer);
      seq++;
      if (!v) state = { kind: 'idle' };
      else if (nameProblem(v)) state = { kind: stillTyping(v) ? 'idle' : 'bad' };
      else {
        state = { kind: 'checking' };
        timer = setTimeout(check, QUOTE_DEBOUNCE_MS);
      }
      render();
    });

    async function submit() {
      if (sending || state.kind !== 'free' || !plan) return;
      const name = cleanName(input.value);
      sending = true;
      render();
      try {
        const r = await chat.register({ name, plan });
        if (!alive) return;
        put(body, ...pendingParts(r));
      } catch (e) {
        sending = false;
        if (!alive) return;
        if (e && e.code === 'priceMoved') {
          plan = null;
          state = { kind: 'checking' };
          render();
          check();
          toast(why(e));
          return;
        }
        state = e && e.code === 'rejected' ? state : { kind: 'error', text: why(e) };
        render();
        if (e && e.code === 'rejected') toast(why(e));
      }
    }

    render();
    focusSoon(input);
    return [
      h('div', { class: 'hero-mini center' }, h('div', { class: 'status-icon ok' }, icon('chat')), h('h2', { class: 'title', text: t('Private messages') }), h('p', { class: 'small', text: t('Write to anyone by @name. Only they can read it.') })),
      h('label', { class: 'field' }, h('span', { class: 'at-input' }, h('span', { class: 'at', text: '@' }), input), status),
      flow,
      reason,
      h('div', { class: 'actions' }, cta),
    ];
  }

  function pendingParts(r) {
    let tm = null;
    const box = h('div', { class: 'stack' });
    const show = (state) => {
      if (state === 'ok') {
        put(box, h('div', { class: 'status-icon ok' }, icon('check')), h('h2', { class: 'title center', 'data-testid': 'chat-registered', text: t('{name} is yours', { name: at(r.name) }) }), h('div', { class: 'actions' }, primary(t('Start a chat'), () => load(), { 'data-testid': 'chat-registered-go' })));
        return;
      }
      if (state === 'failed') {
        put(box, h('div', { class: 'status-icon bad' }, icon('close')), h('h2', { class: 'title center', text: t('The name did not go through') }), h('p', { class: 'small center', text: t('Nothing left your wallet. Someone may have taken the name first, or the price moved. Try again.') }), h('div', { class: 'actions' }, primary(t('Try again'), () => load())));
        return;
      }
      put(box, h('div', { class: 'status-icon wait' }, icon('clock')), h('h2', { class: 'title center', 'data-testid': 'chat-pending', text: t('{name} is on its way', { name: at(r.name) }) }), h('p', { class: 'small center', text: t('Yours once the network confirms it, usually within 2 minutes. You can leave this screen.') }));
    };
    async function poll() {
      clearTimeout(tm);
      if (!alive) return;
      try {
        const s = Number((await wallet.txStatus(r.txId)).status);
        if (s === 3) {
          wallet.refreshTxs();
          wallet.refreshStatus();
          return show('ok');
        }
        if (s === 2 || s === 4) return show('failed');
      } catch {
        /* again shortly */
      }
      tm = setTimeout(poll, TX_POLL_MS);
    }
    show('wait');
    poll();
    return [box];
  }

  // ---------------- the list
  async function renderList() {
    let convs;
    let where = 'ok';
    let invites = [];
    let groups = [];
    try {
      [convs, where, invites, groups] = await Promise.all([chat.conversations(), chat.addressState().catch(() => 'ok'), chat.myInvites().catch(() => []), chat.myGroups().catch(() => [])]);
    } catch (e) {
      return put(body, notice('error', why(e)), secondary(t('Try again'), load));
    }
    if (!alive) return;
    // Groups this wallet is in but has no messages from yet: listed too, so a new group is not out of sight.
    const have = new Set(convs.map((c) => c.pk));
    for (const g of groups) if (!have.has(`g${g.gid}`)) convs.push({ pk: `g${g.gid}`, gid: g.gid, group: true, name: g.name, lastTs: 0, lastText: '', lastDir: 'in', unread: 0 });
    // Who you are here: a slim line above the chats, not a card, so it never reads as a conversation.
    const head = h('div', { class: 'me-card', 'data-testid': 'chat-me' }, avatar(me.profile.name), h('div', { class: 'main' }, h('div', { class: 't', text: at(me.profile.name) }), h('div', { class: 's' }, icon('lock'), h('span', { text: t('Only the person you write to can read it.') }))));
    const moved =
      where === 'elsewhere'
        ? notice('warn', h('strong', { text: `${t('Messages to {name} go to another device.', { name: at(me.profile.name) })} ` }), h('button', { class: 'btn btn-text btn-small inline', type: 'button', 'data-testid': 'chat-move-here', onclick: () => moveHere() }, t('Get them here')))
        : null;
    const hidden = hiddenInvites(app);
    invites = invites.filter((inv) => !hidden.has(inv.gid));
    const invitesCard = invites.length ? [h('h3', { class: 'section-title', text: t('Invites') }), h('div', { class: 'card list', 'data-testid': 'group-invites' }, ...invites.map((inv) => inviteRow(app, inv, () => renderList())))] : [];
    const list = convs.length
      ? h('div', { class: 'card list', 'data-testid': 'chat-list' }, ...convs.map((c) => convRow(c)))
      : h(
          'div',
          { class: 'card empty', 'data-testid': 'chat-empty' },
          icon('chat'),
          h('p', { text: t('No chats yet.') }),
          h('p', { class: 'small', text: t('Write to someone by their @name.') }),
          // A new device starts with none: the way to bring them over is right here.
          textButton(t('Bring chats from a file'), () => pickChatsFile(app), { 'data-testid': 'chat-empty-import' }),
        );
    put(body, head, moved, ...invitesCard, list);
    // "New chat" appears once there is a name to write with.
    actions.classList.remove('hidden');
  }

  /** Long press (or right click) on a chat in the list: delete it or block them without opening it. */
  function rowMenu(c) {
    const who = c.group ? groupName(c.name) : c.name ? at(c.name) : t('No name now');
    openSheet((close) => [
      h('h2', { class: 'title', text: who }),
      h(
        'div',
        { class: 'card list chat-menu' },
        // (someone with no name cannot write to you: nothing to block)
        c.group || c.blocked || !c.name
          ? null
          : h('button', { class: 'row danger', type: 'button', 'data-testid': 'chat-row-block', onclick: async () => {
            close();
            await chat.block(c.pk).catch((e) => toast(why(e)));
            renderList();
          } }, icon('close'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Block {name}', { name: who }) }), h('div', { class: 's', text: t('Their messages stop reaching you. They are not told.') }))),
        h('button', { class: 'row danger', type: 'button', 'data-testid': 'chat-row-delete', onclick: async () => {
          close();
          await chat.deleteConversation(c.pk).catch((e) => toast(why(e)));
          renderList();
        } }, icon('trash'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Delete chat') }), h('div', { class: 's', text: c.group ? t('Only from this device. You stay in the group.') : t('Only from this device. {name} keeps their copy.', { name: who }) }))),
      ),
      textButton(t('Cancel'), close),
    ], { label: who });
  }

  function convRow(c) {
    const text = displayText(c.lastText).replace(/\s+/g, ' ').slice(0, 80);
    const unread = Math.min(c.unread || 0, 99);
    const row = h(
      'button',
      { class: `row chat-row${unread ? ' unread' : ''}${c.group ? ' group' : ''}`, 'data-testid': 'chat-row', 'data-name': c.name || '', 'data-group': c.group ? '1' : '', onclick: () => (c.group ? app.go('groupThread', { gid: c.gid, name: c.name }) : app.go('chatThread', { pk: c.pk, ...(c.name ? { name: c.name } : {}) })) },
      c.group ? groupAvatar(c.name) : avatar(c.name),
      h(
        'span',
        { class: 'main' },
        h('span', { class: 'line' }, h('span', { class: 't', text: c.group ? groupName(c.name) : c.name ? at(c.name) : t('No name now') }), h('span', { class: 'when', text: c.lastTs ? listTime(c.lastTs) : '' })),
        h('span', { class: 'line' }, h('span', { class: 's' }, c.lastDir === 'out' && c.lastTs ? h('span', { class: 'you', text: `${t('You')}: ` }) : null, text || (c.group && !c.lastTs ? t('No messages yet') : '')), c.blocked ? h('span', { class: 'tag', text: t('Blocked') }) : unread ? h('span', { class: 'badge', 'data-testid': 'chat-unread', text: String(unread) }) : null),
      ),
    );
    // A chat with nothing in it yet (a group just joined) has nothing to delete.
    if (c.lastTs) onHold(row, () => rowMenu(c));
    return row;
  }

  async function moveHere() {
    try {
      const r = await chat.moveHere();
      if (r.txId) toast(t('Sent. Messages arrive here once the network confirms it.'));
    } catch (e) {
      toast(why(e));
    }
  }

  const newChat = primary(h('span', {}, t('New chat')), () => openNewChat(app, chat), { 'data-testid': 'chat-new' });
  newChat.prepend(icon('plus'));
  const actions = h('div', { class: 'hidden' }, newChat);
  // Chats to and from a file: to read them on a new device or in another wallet (Settings -> Backup has it too).
  const listMenu = h('button', {
    class: 'icon-btn',
    type: 'button',
    'aria-label': t('More'),
    'data-testid': 'chats-menu',
    onclick: () =>
      openSheet(
        (close) => [
          h('h2', { text: t('Chats') }),
          h(
            'div',
            { class: 'card list chat-menu' },
            h('button', { class: 'row', type: 'button', 'data-testid': 'chats-menu-save', onclick: () => (close(), exportChatsSheet(app)) }, icon('download'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Save chats to a file') }), h('div', { class: 's', text: t('To read them on a new device or in another wallet.') }))),
            // The picker must open from the tap itself, so it opens before the menu closes.
            h('button', { class: 'row', type: 'button', 'data-testid': 'chats-menu-import', onclick: () => (pickChatsFile(app), close()) }, icon('file'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Bring chats from a file') }), h('div', { class: 's', text: t('Messages already here stay as they are; nothing is removed.') }))),
          ),
          textButton(t('Cancel'), close),
        ],
        { label: t('Chats') },
      ),
  }, icon('more'));
  const el = screen({ title: t('Messages'), back: () => app.back('home'), right: listMenu, actions: [actions], cls: 'plain' }, body);
  load();
  return {
    el,
    destroy() {
      alive = false;
      if (stopPoll) stopPoll();
    },
  };
}

/** New chat: type an @name, see who it is, open the chat. */
function openNewChat(app, chat) {
  openSheet((close) => {
    const input = h('input', { class: 'input mono-s', type: 'text', autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', placeholder: t('name'), 'aria-label': t('Their @name'), 'data-testid': 'chat-new-name' });
    const out = h('div', { 'data-testid': 'chat-new-result' });
    let seq = 0;
    let timer = null;
    input.addEventListener('input', () => {
      const v = cleanName(input.value);
      if (input.value !== v) input.value = v;
      clearTimeout(timer);
      const my = ++seq;
      put(out);
      if (nameProblem(v)) return;
      timer = setTimeout(async () => {
        try {
          const [r, me, convs] = await Promise.all([chat.lookupName(v), chat.me(), chat.conversations()]);
          if (my !== seq) return;
          if (!r.profile) return put(out, h('p', { class: 'small', text: t('Nobody has {name}.', { name: at(v) }) }));
          if (r.profile.pk === me.pk) return put(out, h('p', { class: 'small', text: t('That is you.') }));
          // The same name, held now by another key than the one written to before: said, never merged.
          const before = convs.find((c) => c.name === r.profile.name && c.pk !== r.profile.pk);
          put(
            out,
            h('div', { class: 'row' }, avatar(r.profile.name), h('span', { class: 'main' }, h('div', { class: 't', text: at(r.profile.name) }), r.profile.display ? h('div', { class: 's', text: r.profile.display }) : null)),
            before ? notice('warn', t('{name} belongs to someone else now. Your old chat with the previous owner stays separate.', { name: at(r.profile.name) })) : null,
            primary(t('Write to {name}', { name: at(r.profile.name) }), () => {
              close();
              app.go('chatThread', { pk: r.profile.pk, name: r.profile.name });
            }, { 'data-testid': 'chat-new-go' }),
          );
        } catch (e) {
          if (my === seq) put(out, notice('error', why(e)));
        }
      }, 300);
    });
    focusSoon(input);
    const groupRows = h(
      'div',
      { class: 'card list chat-menu' },
      h('button', { class: 'row', type: 'button', 'data-testid': 'chat-new-group', onclick: () => (close(), createGroupSheet(app)) }, icon('users'), h('span', { class: 'main' }, h('div', { class: 't', text: t('New group') }), h('div', { class: 's', text: t('Talk with several people at once.') }))),
      h('button', { class: 'row', type: 'button', 'data-testid': 'chat-find-groups', onclick: () => (close(), findGroupsSheet(app)) }, icon('globe'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Find groups') }), h('div', { class: 's', text: t('Open groups anyone with an @name can join.') }))),
    );
    return [h('h2', { class: 'title', text: t('New chat') }), h('label', { class: 'field' }, h('span', { class: 'at-input' }, h('span', { class: 'at', text: '@' }), input)), out, groupRows, textButton(t('Cancel'), close)];
  }, { label: t('New chat') });
}

// ---------------------------------------------------------------- one conversation

// Ticks as every messenger draws them: a clock while it goes, one tick sent, two delivered, ! not sent.
export const TICKS = { sending: 'clock', sent: 'check', delivered: 'checks', failed: 'alert' };
export const TICK_WORDS = { sending: tk('Sending…'), sent: tk('Sent'), delivered: tk('Delivered'), failed: tk('Not sent') };
// Messages from one side within this long of each other sit together, one tail for the group.
export const GROUP_MS = 5 * 60000;

export function chatThread(app, params = {}) {
  const chat = chatOf(app);
  const pk = params.pk;
  let alive = true;
  let peer = params.name ? { name: params.name, display: '' } : null;
  let sentHello = false;
  const list = h('div', { class: 'chat-thread', 'data-testid': 'chat-thread', role: 'log', 'aria-live': 'polite' });
  const box = h('textarea', { class: 'input chat-input', rows: '1', maxlength: String(BODY_MAX_CHARS), placeholder: t('Message'), 'aria-label': t('Message'), 'data-testid': 'chat-compose' });
  const sendBtn = tapFeedback(h('button', { class: 'chat-send', type: 'button', 'aria-label': t('Send'), 'data-testid': 'chat-send', disabled: true }, icon('plane')), 'light');
  // A tap on Send leaves the keyboard up (the box keeps its focus), as messengers do: no drop and come back.
  sendBtn.addEventListener('mousedown', (e) => e.preventDefault());
  const gone = h('div', { class: 'hidden' });

  // The header: who this is, and that only the two of you read it.
  const headAvatar = h('span', {});
  const headName = h('span', { class: 'n' });
  const head = h('span', { class: 'chat-head' }, headAvatar, h('span', { class: 'who' }, headName, h('span', { class: 's' }, icon('lock'), t('Only you two can read this'))));
  function drawHead() {
    put(headAvatar, avatar(peer && peer.name));
    put(headName, peer ? at(peer.name) : '…');
  }
  drawHead();

  // Drawn once per message and kept: a redraw only touches what changed, so a selection or the scroll
  // position survives the 5-second beat.
  const drawn = new Map(); // key -> element
  let lastKeys = '';
  let lastMsg = null;

  async function render() {
    let msgs;
    try {
      msgs = await chat.messages(pk);
    } catch (e) {
      return put(list, notice('error', why(e)));
    }
    if (!alive) return;
    const nearBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120;
    const nodes = [];
    if (!msgs.length) nodes.push(['hello', () => helloCard()]);
    let day = '';
    msgs.forEach((m, i) => {
      const d = dayLabel(m.ts);
      if (d !== day) {
        day = d;
        nodes.push([`day:${d}`, () => h('div', { class: 'chat-day' }, h('span', { text: d }))]);
      }
      const prev = msgs[i - 1];
      const next = msgs[i + 1];
      const joinsPrev = prev && prev.dir === m.dir && m.ts - prev.ts < GROUP_MS && dayLabel(prev.ts) === d;
      const joinsNext = next && next.dir === m.dir && next.ts - m.ts < GROUP_MS && dayLabel(next.ts) === d;
      const pos = joinsPrev ? (joinsNext ? 'mid' : 'last') : joinsNext ? 'first' : 'solo';
      nodes.push([`m:${m.id}:${m.state || ''}:${pos}:${richKey(m)}`, () => bubble(m, pos, msgs)]);
    });
    lastMsg = msgs[msgs.length - 1] || null;
    const keys = nodes.map((n) => n[0]).join('|');
    if (keys === lastKeys) return;
    lastKeys = keys;
    const els = nodes.map(([key, make]) => {
      if (!drawn.has(key)) drawn.set(key, make());
      return drawn.get(key);
    });
    const keep = new Set(nodes.map((n) => n[0]));
    for (const k of [...drawn.keys()]) if (!keep.has(k)) drawn.delete(k);
    // Only what is new or changed moves: unchanged messages stay where they are in the DOM.
    els.forEach((el, i) => {
      if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null);
    });
    while (list.children.length > els.length) list.lastChild.remove();
    chat.markRead(pk).then(refreshUnread, () => {});
    if (nearBottom) scrollDown();
  }

  function helloCard() {
    const wave = h('button', { class: 'chip', type: 'button', 'data-testid': 'chat-hello', onclick: () => !sentHello && ((sentHello = true), send('👋')) }, '👋 ', t('Say hello')); // i18n-ignore: an emoji
    return h(
      'div',
      { class: 'chat-hello' },
      avatar(peer && peer.name, 'big'),
      h('strong', { text: peer ? at(peer.name) : '' }),
      peer && peer.display ? h('span', { class: 'small', text: displayText(peer.display) }) : null,
      h('p', { class: 'small', text: t('Only {name} can read what you write here.', { name: peer ? at(peer.name) : '' }) }),
      wave,
    );
  }

  function bubble(m, pos, msgs = []) {
    const time = new Date(m.ts).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' });
    const rich = richParts(chat, pk, m, msgs, { app, nameOf: (k) => (peer && (!k || k === pk) ? at(peer.name) : ''), refresh: () => ((lastKeys = ''), render()) });
    // An imported message (brought in from a chats file) is never sent again from here.
    const failed = m.dir === 'out' && m.state === 'failed' && !m.imported;
    // Brought in from a chats file: marked, so a file cannot pass its messages off as ones that arrived here.
    const fromFile = m.imported ? h('span', { class: 'from-file', title: t('Brought in from a file'), 'aria-label': t('Brought in from a file'), 'data-testid': 'chat-imported' }, icon('file')) : null;
    const meta = h('span', { class: 'meta' }, fromFile, h('span', { text: time }), m.dir === 'out' ? h('span', { class: `tick ${m.state || ''}`, title: t(TICK_WORDS[m.state] || TICK_WORDS.sent), 'aria-label': t(TICK_WORDS[m.state] || TICK_WORDS.sent) }, icon(TICKS[m.state] || 'check')) : null);
    const text = displayText(m.body);
    const onlyEmoji = /^\p{Extended_Pictographic}(‍?\p{Extended_Pictographic}|️|\p{Emoji_Modifier})*$/u.test(text) && [...text].length <= 6;
    const el = h(
      'div',
      { class: `bubble ${m.dir} ${pos}${failed ? ' failed' : ''}${onlyEmoji && !rich.media && !rich.quote ? ' emoji' : ''}${m.imported ? ' imported' : ''}${rich.media ? ' has-media' : ''}`, 'data-testid': 'chat-msg', 'data-dir': m.dir, 'data-state': m.state || '' },
      rich.quote,
      rich.media,
      text || !rich.media ? h('div', { class: 'text' }, ...formatText(text), meta) : h('div', { class: 'text media-meta' }, meta),
      // A text message is sent again as it was; anything else is sent again from the composer.
      failed && !m.file && !m.poll && !m.tip ? h('button', { class: 'retry', type: 'button', 'data-testid': 'chat-retry', onclick: () => send(m.body, m.id) }, icon('refresh'), t('Not sent. Try again')) : null,
      rich.reacts,
    );
    const again = () => ((lastKeys = ''), render());
    el.dataset.msgId = `${m.owner}:${m.id}`;
    onHold(el, () => messageMenu(chat, pk, m, { onReply: startReply, refresh: again, app }));
    swipeToReply(el, () => startReply(m));
    doubleTapReact(el, chat, pk, m, again, app);
    if (rich.quote) {
      rich.quote.onclick = () => {
        jumpTo(list, m, rich.quote);
      };
    }
    return el;
  }

  // Replying: the bar above the composer; the next message (or photo, file, voice) answers it.
  let replyTo = null;
  const replySlot = h('div', { class: 'reply-slot' });
  function startReply(m) {
    replyTo = m;
    put(replySlot, replyBar(m, () => (peer ? at(peer.name) : ''), () => startReply(null)));
    if (m) box.focus();
  }

  function scrollDown() {
    window.scrollTo(0, document.documentElement.scrollHeight);
  }

  async function send(text, id = undefined) {
    const body = text != null ? text : box.value.trim();
    if (!body) return;
    // "/tip 2.5": not a message. The wallet's Send review asks for approval; nothing is paid from here.
    const tip = text == null ? parseTip(body) : null;
    // A tip this cannot read ("/tip", "/tip @alice", "/tip alice 2", "/tip @alice five") is said, never posted as a
    // message: the sender would think they tipped. Other text starting with "/tip" ("/tip is broken") is a message.
    if (!tip && text == null && looksLikeTip(body)) return toast(t('To tip, write the amount after /tip, for example /tip 1.5. Nothing was sent.'));
    if (tip) {
      // Who gets it, read again now: the address must be the one their name holds at this moment.
      let to;
      try {
        to = await chat.lookupPk(pk, true);
      } catch {
        return toast(t('Could not check who this is right now. Try again in a moment.'));
      }
      if (!to) return toast(t('This person no longer has a name, so messages cannot reach them.'));
      peer = to;
      if (tip.name && tip.name !== peer.name) return toast(t('In this chat a tip goes to {name}: write /tip and the amount.', { name: at(peer.name) }));
      const re = replyTo || null;
      startReply(null);
      box.value = '';
      box.dispatchEvent(new Event('input')); // the height and the send/mic switch follow
      return startTip(app, pk, peer, tip.amount, tip.aid, re);
    }
    if (text == null) {
      box.value = '';
      box.dispatchEvent(new Event('input')); // the height and the send/mic switch follow
    }
    const re = replyTo && text == null ? replyTo : null;
    if (re) startReply(null);
    const p = re ? chat.post(pk, { text: body, re }) : chat.send(pk, body, id ? { id } : {});
    setTimeout(() => render().then(scrollDown), 50);
    try {
      await p;
    } catch (e) {
      haptic('error'); // not sent: felt, as the bubble's "Not sent. Try again" shows
      if (e && e.code !== 'sendFailed') toast(why(e));
    }
    render();
  }

  function grow() {
    sendBtn.disabled = !box.value.trim() || box.disabled;
    box.style.height = 'auto';
    box.style.height = `${Math.min(box.scrollHeight, 140)}px`;
  }
  box.addEventListener('input', grow);
  box.addEventListener('keydown', (e) => {
    // (not while an IME finishes a word, keyCode 229 in Safari; not while the "/" list is open: Enter picks there)
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && !hints.open() && window.matchMedia('(pointer: fine)').matches) { // i18n-ignore: a CSS media query
      e.preventDefault();
      send();
    }
  });
  sendBtn.addEventListener('click', () => {
    send();
    box.focus();
  });

  // Who this is (their name and the address messages and BEAM go to). A lookup that could not run (the engine
  // busy, the network away) is tried again every few seconds; only an answer of "no name" closes the chat.
  const findPeer = () =>
    chat
    .lookupPk(pk, true)
    .then((p) => {
      if (!alive) return;
      if (p) {
        peer = p;
        drawHead();
        // drawn again with their name (the hello card, and quotes of their messages)
        drawn.clear();
        lastKeys = '';
        render();
      } else {
        // The key no longer holds a name: the history stays, nothing more can be sent.
        put(gone, notice('warn', t('This person no longer has a name, so messages cannot reach them.')));
        gone.classList.remove('hidden');
        box.disabled = true;
        grow();
      }
    })
    .catch(() => {
      if (alive) setTimeout(findPeer, 5000);
    });
  findPeer();

  const composerIn = h('div', { class: 'chat-composer-in' });
  const helpers = { getReply: () => replyTo, clearReply: () => startReply(null), refresh: () => render().then(scrollDown), slot: composerIn };
  const attach = attachButton(app, chat, pk, { ...helpers, person: () => (peer && peer.addr ? peer : null) });
  const mic = voiceButton(chat, pk, helpers);
  // The microphone while the box is empty, the send arrow once something is typed (as messengers do).
  const swapSend = () => {
    const typed = Boolean(box.value.trim());
    sendBtn.classList.toggle('hidden', !typed);
    mic.classList.toggle('hidden', typed);
  };
  box.addEventListener('input', swapSend);
  const formatBar = composerKeys(box, { getReply: () => replyTo, setReply: startReply, lastMessage: () => lastMsg, onChange: () => (grow(), swapSend()) });
  put(composerIn, attach, box, sendBtn, mic);
  swapSend();
  const hints = commandHints(box, { getReply: () => replyTo, group: false, peerName: () => (peer ? peer.name : null), onChange: () => (grow(), swapSend()) });
  const composer = h('div', { class: 'chat-composer' }, replySlot, hints, formatBar, composerIn);

  // Blocked: their messages are dropped unread and get no delivery note; the bar says so, with the way back.
  let blocked = false;
  function drawBlocked() {
    if (blocked) {
      put(
        composer,
        h('div', { class: 'chat-blocked', 'data-testid': 'chat-blocked' }, h('span', { text: t('You blocked {name}.', { name: peer ? at(peer.name) : '' }) }), h('button', { class: 'btn btn-text btn-small', type: 'button', onclick: () => setBlocked(false) }, t('Unblock'))),
      );
    } else put(composer, replySlot, hints, formatBar, composerIn);
  }
  async function setBlocked(on) {
    try {
      await (on ? chat.block(pk) : chat.unblock(pk));
      blocked = on;
      drawBlocked();
    } catch (e) {
      toast(why(e));
    }
  }
  chat.isBlocked(pk).then((b) => {
    if (!alive) return;
    blocked = b;
    drawBlocked();
  }, () => {});

  function openMenu() {
    const who = peer ? at(peer.name) : '';
    openSheet(
      (close) => [
        h('div', { class: 'chat-menu-head' }, avatar(peer && peer.name, 'big'), h('strong', { text: who })),
        h(
          'div',
          { class: 'card list chat-menu' },
          blocked
            ? h('button', { class: 'row', type: 'button', 'data-testid': 'chat-unblock', onclick: () => (close(), setBlocked(false)) }, icon('check'), h('span', { class: 'main', text: t('Unblock {name}', { name: who }) }))
            : h(
                'button',
                { class: 'row danger', type: 'button', 'data-testid': 'chat-block', onclick: () => (close(), setBlocked(true)) },
                icon('close'),
                h('span', { class: 'main' }, h('div', { class: 't', text: t('Block {name}', { name: who }) }), h('div', { class: 's', text: t('Their messages stop reaching you. They are not told.') })),
              ),
          h(
            'button',
            {
              class: 'row danger',
              type: 'button',
              'data-testid': 'chat-delete',
              onclick: async () => {
                close();
                try {
                  await chat.deleteConversation(pk);
                  app.back('messages');
                } catch (e) {
                  toast(why(e));
                }
              },
            },
            icon('trash'),
            h('span', { class: 'main' }, h('div', { class: 't', text: t('Delete chat') }), h('div', { class: 's', text: t('Only from this device. {name} keeps their copy.', { name: who }) })),
          ),
        ),
        textButton(t('Cancel'), close),
      ],
      { label: who },
    );
  }
  const menuBtn = h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('More'), 'data-testid': 'chat-menu', onclick: openMenu }, icon('more'));

  const el = screen({ title: '', back: () => app.back('messages'), right: menuBtn, cls: 'plain chat-screen' }, list, gone, composer);
  el.querySelector('.topbar h1').replaceChildren(head);
  const stop = poller(app, () => alive, (added) => {
    if (added.some((a) => a.pk === pk)) render();
  });
  // Ticks change when delivery notes arrive (the poller stores them): redrawn on the same beat.
  const redraw = setInterval(() => alive && render(), POLL_MS);
  render().then(scrollDown);
  const unstick = stickToNewest(el);
  // a tip sent from this chat (review.js) tells it once its card is kept: drawn now, not on the next look
  const onChanged = (e) => alive && e.detail && e.detail.conv === pk && render();
  window.addEventListener('campfire:chat-changed', onChanged);
  if (window.matchMedia('(pointer: fine)').matches) focusSoon(box); // i18n-ignore: a CSS media query
  return {
    el,
    destroy() {
      alive = false;
      unstick();
      window.removeEventListener('campfire:chat-changed', onChanged);
      stop();
      clearInterval(redraw);
    },
  };
}

/** "Today", "Yesterday", a weekday this week, else the date. */
export function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(today) - start(d)) / 86400000);
  if (days === 0) return t('Today');
  if (days === 1) return t('Yesterday');
  if (days > 1 && days < 7) return d.toLocaleDateString(dateLocale('en-GB'), { weekday: 'long' });
  return d.toLocaleDateString(dateLocale('en-GB'), { day: 'numeric', month: 'long', ...(d.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }) });
}

/** A chat list's time: the hour today, then "Yesterday", a short weekday, a short date. */
function listTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const label = dayLabel(ts);
  if (label === t('Today')) return d.toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' });
  if (label === t('Yesterday')) return label;
  const days = (Date.now() - ts) / 86400000;
  if (days < 7) return d.toLocaleDateString(dateLocale('en-GB'), { weekday: 'short' });
  return d.toLocaleDateString(dateLocale('en-GB'), { day: 'numeric', month: 'short' });
}
