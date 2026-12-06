// Group chats (lib/chat.js groups): the group conversation, creating a group, finding open groups, members,
// invites and what admins can do.
//
// Who is in a group, its admins, bans and invites are in the chat contract: every change is a signed call with
// its own approve sheet (only a network fee leaves the wallet). Messages are not: each one is signed once and
// sent to every member's address over SBBS, and a receiver believes it only from a current member.
// Actions are offered only to whom the contract allows them (a role above the other person's), so nobody pays a
// fee for a call the contract would refuse.
import { refreshUnread } from '../lib/chat_news.js';
import { h, put } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { screen, primary, secondary, textButton, notice, openSheet, toast, focusSoon } from '../lib/ui.js';
import { cleanName, nameProblem, groupNameProblem, GROUP_ROLE, GROUP_NAME_MAX } from '../lib/chat.js';
import { displayText, BODY_MAX_CHARS, groupTo } from '../lib/chat_proto.js';
import { haptic, tapFeedback } from '../lib/haptics.js';
import { t, dateLocale } from '../lib/i18n.js';
import { chatOf, why, at, avatar, poller, dayLabel, TICKS, TICK_WORDS, GROUP_MS } from './messages.js';
import { richParts, richKey, messageMenu, onHold, replyBar, attachButton, voiceButton, formatText, swipeToReply, composerKeys, commandHints, looksLikeTip, stickToNewest, doubleTapReact, jumpTo, parseTip, startTip } from './chat_rich_ui.js';

// A new group's room: every message goes to each member's address, so a large group makes each message slow
// to send. The contract allows 500; a group can be enlarged later by its admins.
const NEW_GROUP_SIZE = 50;

/** A group's round badge: the group icon on a colour fixed by its name. */
export function groupAvatar(name, size = '') {
  const a = avatar(name, size);
  a.replaceChildren(icon('users'));
  a.classList.add('group');
  return a;
}

const roleWord = (role) => (role === GROUP_ROLE.creator ? t('Creator') : role === GROUP_ROLE.admin ? t('Admin') : null);

/** Runs a group change; the approve sheet comes from the wallet. Returns true when it was sent. */
async function change(chat, kind, fields, labels) {
  try {
    // the approve sheet shows the group's name as the list does (never starting with an @)
    await chat.groupCall(kind, fields, labels && labels.group != null ? { ...labels, group: groupName(labels.group) } : labels);
    toast(t('Sent. It takes effect in about a minute.'));
    return true;
  } catch (e) {
    toast(why(e));
    return false;
  }
}

// ---------------------------------------------------------------- create, find

/** "New group": a name and who may join. */
export function createGroupSheet(app) {
  const chat = chatOf(app);
  let open = false;
  let busy = false;
  const input = h('input', { class: 'input', type: 'text', maxlength: String(GROUP_NAME_MAX), placeholder: t('Group name'), 'aria-label': t('Group name'), 'data-testid': 'group-name' });
  openSheet((close, rerender) => {
    const problem = input.value ? groupNameProblem(input.value) : null;
    const choice = (value, title, sub, testid) =>
      h(
        'button',
        { class: `row choice${open === value ? ' on' : ''}`, type: 'button', 'aria-pressed': String(open === value), 'data-testid': testid, onclick: () => ((open = value), rerender()) },
        icon(value ? 'globe' : 'lock'),
        h('span', { class: 'main' }, h('div', { class: 't', text: title }), h('div', { class: 's', text: sub })),
        open === value ? icon('check') : null,
      );
    const create = async () => {
      if (busy || !input.value || groupNameProblem(input.value)) return;
      busy = true;
      rerender();
      const ok = await change(chat, 'create', { name: input.value, maxMembers: NEW_GROUP_SIZE, open }, { group: input.value });
      busy = false;
      if (ok) {
        close();
        toast(t('{group} appears in Messages once it is on the blockchain, in about a minute.', { group: input.value }));
      } else rerender();
    };
    input.oninput = () => {
      rerender();
    };
    focusSoon(input);
    return [
      h('h2', { class: 'title', text: t('New group') }),
      h('label', { class: 'field' }, t('Group name'), input),
      problem ? h('p', { class: 'small warn', 'data-testid': 'group-name-problem', text: problem === 'long' ? t('That name is too long.') : t('A group name is 1 to 48 bytes of ordinary text.') }) : null,
      h('div', { class: 'card list' }, choice(false, t('Invite only'), t('Admins invite people by their @name.'), 'group-invite-only'), choice(true, t('Open'), t('Anyone with an @name can find it and join.'), 'group-open')),
      h('p', { class: 'small', text: t('Room for {n} people. Messages go straight to each member; nobody else can read them.', { n: NEW_GROUP_SIZE }) }),
      primary(busy ? t('Preparing…') : t('Create group'), create, { 'data-testid': 'group-create', disabled: busy || !input.value || Boolean(problem) }),
      textButton(t('Cancel'), close),
    ];
  }, { label: t('New group') });
}

/** Open groups anyone with a name may join. */
export function findGroupsSheet(app) {
  const chat = chatOf(app);
  openSheet((close) => {
    const body = h('div', { 'data-testid': 'groups-open' }, h('div', { class: 'spinner' }));
    Promise.all([chat.openGroups(), chat.myGroups().catch(() => [])])
      .then(([list, mine]) => {
        const inIt = new Set(mine.map((g) => g.gid));
        if (!list.length) return put(body, h('p', { class: 'small', text: t('No open groups yet. Create one: anyone with an @name can then find it here.') }));
        put(
          body,
          h(
            'div',
            { class: 'card list' },
            ...list.map((g) =>
              h(
                'div',
                { class: 'row', 'data-testid': 'group-open-row', 'data-name': g.name },
                groupAvatar(g.name),
                h('span', { class: 'main' }, h('div', { class: 't', text: groupName(g.name) }), h('div', { class: 's', text: t('Members: {n}', { n: g.members }) })),
                inIt.has(g.gid)
                  ? h('span', { class: 'tag', text: t('Joined') })
                  : g.members >= g.maxMembers
                    ? h('span', { class: 'tag', text: t('Full') })
                    : secondary(t('Join'), async () => {
                        if (await change(chat, 'join', { gid: g.gid }, { group: g.name })) close();
                      }, { 'data-testid': 'group-join' }),
              ),
            ),
          ),
        );
      })
      .catch((e) => put(body, notice('error', why(e))));
    return [h('h2', { class: 'title', text: t('Find groups') }), body, textButton(t('Close'), close)];
  }, { label: t('Find groups') });
}

/** A group's name as shown: never starting with "@", so no group reads as a person (the contract allows it). */
export function groupName(name) {
  // (also any invisible or combining marks before it: "\u200d@alice" must not pass as @alice)
  return displayText(String(name || '')).replace(/^[\s@\uff20\ufe6b\p{Cf}\p{M}]+/u, '') || '…';
}

/** An invite in the Messages list: who asked, and Join or Decline. */
export function inviteRow(app, inv, onHide = () => {}) {
  const chat = chatOf(app);
  return h(
    'div',
    { class: 'row invite', 'data-testid': 'group-invite', 'data-name': inv.name },
    groupAvatar(inv.name),
    h('span', { class: 'main' }, h('div', { class: 't', text: groupName(inv.name) }), h('div', { class: 's', text: inv.byName ? t('{who} invited you', { who: at(inv.byName) }) : t('You are invited') })),
    inv.deleted
      ? null
      : secondary(t('Join'), () => change(chat, 'join', { gid: inv.gid }, { group: inv.name }), { 'data-testid': 'group-invite-join' }),
    // Hide: free, on this device and for this wallet only. Declining on-chain (an "uninvite" signed by the
    // invited key itself) costs a network fee, so it is offered in the menu, not as the first choice.
    textButton(t('Hide'), () => inviteMenu(app, chat, inv, onHide), { 'data-testid': 'group-invite-decline' }),
  );
}

/** The invites this wallet hid (group ids), kept per wallet on this device. */
export function hiddenInvites(app) {
  const x = app && app.prefs && app.prefs.chatHiddenInvites;
  return new Set(Array.isArray(x) ? x.filter((g) => typeof g === 'string' && /^[0-9a-f]{64}$/.test(g)) : []);
}

function inviteMenu(app, chat, inv, onHide) {
  openSheet((close) => [
    h('h2', { class: 'title', text: groupName(inv.name) }),
    h(
      'div',
      { class: 'card list chat-menu' },
      h('button', { class: 'row', type: 'button', 'data-testid': 'group-invite-hide', onclick: async () => {
        close();
        const next = [...hiddenInvites(app), inv.gid].slice(-500);
        await app.setPrefs({ chatHiddenInvites: next }).catch(() => {});
        onHide();
      } }, icon('eye'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Hide this invite') }), h('div', { class: 's', text: t('Only here, and free. You can still be invited again.') }))),
      h('button', { class: 'row danger', type: 'button', 'data-testid': 'group-invite-refuse', onclick: async () => {
        close();
        change(chat, 'uninvite', { gid: inv.gid, target: (await chat.me()).pk }, { group: inv.name, self: true });
      } }, icon('close'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Decline for everyone to see') }), h('div', { class: 's', text: t('Removes the invite from the contract. This costs a network fee.') }))),
    ),
    textButton(t('Cancel'), close),
  ], { label: t('Invite') });
}

// ---------------------------------------------------------------- the group conversation

export function groupThread(app, params = {}) {
  const chat = chatOf(app);
  const gid = params.gid;
  const key = groupTo(gid);
  let alive = true;
  let view = null;
  let me = null;
  const list = h('div', { class: 'chat-thread', 'data-testid': 'chat-thread', role: 'log', 'aria-live': 'polite' });
  const box = h('textarea', { class: 'input chat-input', rows: '1', maxlength: String(BODY_MAX_CHARS), placeholder: t('Message'), 'aria-label': t('Message'), 'data-testid': 'chat-compose' });
  const sendBtn = tapFeedback(h('button', { class: 'chat-send', type: 'button', 'aria-label': t('Send'), 'data-testid': 'chat-send', disabled: true }, icon('plane')), 'light');
  // A tap on Send leaves the keyboard up (the box keeps its focus), as messengers do: no drop and come back.
  sendBtn.addEventListener('mousedown', (e) => e.preventDefault());
  const out = h('div', { class: 'hidden' });

  const headAvatar = h('span', {});
  const headName = h('span', { class: 'n' });
  const headSub = h('span', { class: 's' });
  const head = h('span', { class: 'chat-head' }, headAvatar, h('span', { class: 'who' }, headName, headSub));
  function drawHead() {
    const name = view ? view.group.name : params.name || '…';
    put(headAvatar, groupAvatar(name));
    put(headName, groupName(name));
    put(headSub, icon('lock'), view ? t('{n} members · only they can read this', { n: view.members.length }) : t('Only members can read this'));
  }
  drawHead();

  const nameOf = (pk) => {
    const m = view && view.members.find((x) => x.pk === pk);
    return m && m.name ? m.name : null;
  };
  const drawn = new Map();
  let lastKeys = '';
  let lastMsg = null;

  async function render() {
    let msgs;
    try {
      msgs = await chat.messages(key);
    } catch (e) {
      return put(list, notice('error', why(e)));
    }
    if (!alive) return;
    const nearBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120;
    const nodes = [];
    if (!msgs.length) nodes.push(['hello', () => h('div', { class: 'chat-hello' }, groupAvatar(view ? view.group.name : params.name, 'big'), h('strong', { text: groupName(view ? view.group.name : params.name) }), h('p', { class: 'small', text: t('Messages here go to every member, signed by you. Only members can read them.') }))]);
    let day = '';
    msgs.forEach((m, i) => {
      const d = dayLabel(m.ts);
      if (d !== day) {
        day = d;
        nodes.push([`day:${d}`, () => h('div', { class: 'chat-day' }, h('span', { text: d }))]);
      }
      const same = (a, b) => a && b && a.dir === b.dir && (a.dir === 'out' || a.from === b.from) && Math.abs(b.ts - a.ts) < GROUP_MS && dayLabel(a.ts) === dayLabel(b.ts);
      const joinsPrev = same(msgs[i - 1], m);
      const joinsNext = same(m, msgs[i + 1]);
      const pos = joinsPrev ? (joinsNext ? 'mid' : 'last') : joinsNext ? 'first' : 'solo';
      nodes.push([`m:${m.dir}:${m.from || ''}:${m.id}:${m.state || ''}:${pos}:${nameOf(m.from) || (view ? '-' : '')}:${richKey(m)}`, () => bubble(m, pos, msgs)]);
    });
    lastMsg = msgs[msgs.length - 1] || null;
    const keys = nodes.map((n) => n[0]).join('|');
    if (keys === lastKeys) return;
    lastKeys = keys;
    const els = nodes.map(([k, make]) => {
      if (!drawn.has(k)) drawn.set(k, make());
      return drawn.get(k);
    });
    const keep = new Set(nodes.map((n) => n[0]));
    for (const k of [...drawn.keys()]) if (!keep.has(k)) drawn.delete(k);
    els.forEach((el, i) => {
      if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null);
    });
    while (list.children.length > els.length) list.lastChild.remove();
    chat.markRead(key).then(refreshUnread, () => {});
    if (nearBottom) window.scrollTo(0, document.documentElement.scrollHeight);
  }

  function bubble(m, pos, msgs = []) {
    const time = new Date(m.ts).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' });
    const rich = richParts(chat, key, m, msgs, { app, nameOf: (pk) => (nameOf(pk) ? at(nameOf(pk)) : ''), refresh: () => ((lastKeys = ''), render()) });
    const failed = m.dir === 'out' && m.state === 'failed' && !m.imported;
    const fromFile = m.imported ? h('span', { class: 'from-file', title: t('Brought in from a file'), 'aria-label': t('Brought in from a file'), 'data-testid': 'chat-imported' }, icon('file')) : null;
    // In a group there are no delivery ticks (a note from every member would tell everyone when each reads).
    const tick = m.dir === 'out' && m.state !== 'delivered' ? h('span', { class: `tick ${m.state || ''}`, title: t(TICK_WORDS[m.state] || TICK_WORDS.sent), 'aria-label': t(TICK_WORDS[m.state] || TICK_WORDS.sent) }, icon(TICKS[m.state] || 'check')) : null;
    const meta = h('span', { class: 'meta' }, fromFile, h('span', { text: time }), tick);
    const sender = m.dir === 'in' && (pos === 'first' || pos === 'solo') ? h('div', { class: 'sender', 'data-hue': avatar(nameOf(m.from) || m.from || '').dataset.hue, 'data-testid': 'chat-sender', text: nameOf(m.from) ? at(nameOf(m.from)) : view ? t('A former member') : '…' }) : null;
    const text = displayText(m.body);
    const el = h(
      'div',
      { class: `bubble ${m.dir} ${pos}${failed ? ' failed' : ''}${m.imported ? ' imported' : ''}${rich.media ? ' has-media' : ''}`, 'data-testid': 'chat-msg', 'data-dir': m.dir, 'data-state': m.state || '' },
      sender,
      rich.quote,
      rich.media,
      text || !rich.media ? h('div', { class: 'text' }, ...formatText(text), meta) : h('div', { class: 'text media-meta' }, meta),
      failed && !m.file && !m.poll ? h('button', { class: 'retry', type: 'button', 'data-testid': 'chat-retry', onclick: () => send(m.body, m.id) }, icon('refresh'), t('Not sent to everyone. Try again')) : null,
      rich.reacts,
    );
    const again = () => ((lastKeys = ''), render());
    el.dataset.msgId = `${m.owner}:${m.id}`;
    onHold(el, () => messageMenu(chat, key, m, { onReply: startReply, refresh: again, app }));
    swipeToReply(el, () => startReply(m));
    doubleTapReact(el, chat, key, m, again, app);
    if (rich.quote) {
      rich.quote.onclick = () => {
        jumpTo(list, m, rich.quote);
      };
    }
    return el;
  }

  let replyTo = null;
  const replySlot = h('div', { class: 'reply-slot' });
  function startReply(m) {
    replyTo = m;
    put(replySlot, replyBar(m, (pk) => (nameOf(pk) ? at(nameOf(pk)) : ''), () => startReply(null)));
    if (m) box.focus();
  }

  async function send(text, id = undefined) {
    const body = text != null ? text : box.value.trim();
    if (!body) return;
    // "/tip @name 2.5": to a member of this group, through the wallet's Send review (approval and password).
    const tip = text == null ? parseTip(body) : null;
    // A tip this cannot read ("/tip", "/tip @alice", "/tip alice 2", "/tip @alice five") is said, never posted as a
    // message: the sender would think they tipped. Other text starting with "/tip" ("/tip is broken") is a message.
    if (!tip && text == null && looksLikeTip(body)) return toast(t('To tip, write /tip @username and the amount, for example /tip @alice 1.5. Nothing was sent.'));
    if (tip) {
      // Who gets it: the @username written, or else whoever wrote the message this replies to.
      const to = tip.name ? view && view.members.find((x) => x.name === tip.name) : replyTo && replyTo.dir === 'in' ? view && view.members.find((x) => x.pk === replyTo.from) : null;
      if (!tip.name && !(replyTo && replyTo.dir === 'in')) return toast(t('In a group, name who gets it (/tip @username amount asset-id), or reply to their message.'));
      if (!to) return toast(tip.name ? t('{name} is not in this group.', { name: at(tip.name) }) : t('They are not in this group any more.'));
      const person = await chat.lookupPk(to.pk, true).catch(() => null);
      if (!person) return toast(t('This person no longer has a name, so messages cannot reach them.'));
      const re = replyTo || null;
      startReply(null);
      box.value = '';
      box.dispatchEvent(new Event('input')); // the height and the send/mic switch follow
      return startTip(app, key, person, tip.amount, tip.aid, re);
    }
    if (text == null) {
      box.value = '';
      box.dispatchEvent(new Event('input')); // the height and the send/mic switch follow
    }
    const re = replyTo && text == null ? replyTo : null;
    if (re) startReply(null);
    const p = re ? chat.post(key, { text: body, re }) : chat.sendGroup(gid, body, id ? { id } : {});
    setTimeout(() => render(), 50);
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
  const composerIn = h('div', { class: 'chat-composer-in' });
  const helpers = { getReply: () => replyTo, clearReply: () => startReply(null), refresh: () => render(), slot: composerIn };
  const mic = voiceButton(chat, key, helpers);
  const swapSend = () => {
    const typed = Boolean(box.value.trim());
    sendBtn.classList.toggle('hidden', !typed);
    mic.classList.toggle('hidden', typed);
  };
  box.addEventListener('input', swapSend);
  const formatBar = composerKeys(box, { getReply: () => replyTo, setReply: startReply, lastMessage: () => lastMsg, onChange: () => (grow(), swapSend()) });
  put(composerIn, attachButton(app, chat, key, helpers), box, sendBtn, mic);
  swapSend();
  const hints = commandHints(box, { getReply: () => replyTo, group: true, onChange: () => (grow(), swapSend()) });
  const composer = h('div', { class: 'chat-composer' }, replySlot, hints, formatBar, composerIn);

  async function load(fresh = false) {
    try {
      [view, me] = await Promise.all([chat.viewGroup(gid, fresh), chat.me()]);
    } catch {
      return;
    }
    if (!alive) return;
    drawHead();
    const inIt = view && !view.group.deleted && view.members.some((x) => x.pk === me.pk);
    if (!inIt) {
      put(out, notice('warn', view && !view.group.deleted ? t('You are not in this group any more. The history stays on this device.') : t('This group does not exist any more. The history stays on this device.')));
      out.classList.remove('hidden');
      box.disabled = true;
    } else {
      out.classList.add('hidden');
      box.disabled = false;
    }
    grow();
    lastKeys = '';
    render();
  }

  function openMenu() {
    const name = view ? view.group.name : params.name || '';
    const myRole = view && me ? (view.members.find((x) => x.pk === me.pk) || { role: -1 }).role : -1;
    openSheet(
      (close) => [
        h('div', { class: 'chat-menu-head' }, groupAvatar(name, 'big'), h('strong', { text: groupName(name) })),
        h(
          'div',
          { class: 'card list chat-menu' },
          h('button', { class: 'row', type: 'button', 'data-testid': 'group-members', onclick: () => (close(), membersSheet(app, gid, () => load(true))) }, icon('users'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Members') }), h('div', { class: 's', text: myRole >= GROUP_ROLE.admin ? t('Invite people, choose admins, remove someone.') : t('Who is in this group.') }))),
          myRole >= 0
            ? h('button', { class: 'row danger', type: 'button', 'data-testid': 'group-leave', onclick: async () => {
                close();
                if (await change(chat, 'leave', { gid }, { group: name })) app.back('messages');
              } }, icon('close'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Leave group') }), h('div', { class: 's', text: myRole === GROUP_ROLE.creator ? t('As its creator, hand it over first, or remove everyone and delete it.') : t('Its messages stop reaching you.') })))
            : null,
          h('button', { class: 'row danger', type: 'button', 'data-testid': 'chat-delete', onclick: async () => {
            close();
            try {
              await chat.deleteConversation(key);
              app.back('messages');
            } catch (e) {
              toast(why(e));
            }
          } }, icon('trash'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Delete chat') }), h('div', { class: 's', text: t('Only from this device. Everyone else keeps theirs.') }))),
        ),
        textButton(t('Cancel'), close),
      ],
      { label: groupName(name) },
    );
  }
  const menuBtn = h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('More'), 'data-testid': 'chat-menu', onclick: openMenu }, icon('more'));

  const el = screen({ title: '', back: () => app.back('messages'), right: menuBtn, cls: 'plain chat-screen' }, list, out, composer);
  el.querySelector('.topbar h1').replaceChildren(head);
  const stop = poller(app, () => alive, (added) => {
    if (added.some((a) => a.pk === key)) render();
  });
  const reload = setInterval(() => alive && load(), 30000);
  render().then(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const unstick = stickToNewest(el);
  // a tip sent from this chat (review.js) tells it once its card is kept: drawn now, not on the next look
  const onChanged = (e) => alive && e.detail && e.detail.conv === key && render();
  window.addEventListener('campfire:chat-changed', onChanged);
  load(true);
  return {
    el,
    destroy() {
      alive = false;
      unstick();
      window.removeEventListener('campfire:chat-changed', onChanged);
      stop();
      clearInterval(reload);
    },
  };
}

// ---------------------------------------------------------------- members

/** Members, invites and bans; what this wallet's role allows. onChange: reload the conversation. */
export function membersSheet(app, gid, onChange = () => {}) {
  const chat = chatOf(app);
  openSheet((close, rerender) => {
    const body = h('div', { 'data-testid': 'group-members-sheet' }, h('div', { class: 'spinner' }));
    Promise.all([chat.viewGroup(gid, true), chat.me()])
      .then(([v, me]) => {
        if (!v) return put(body, notice('warn', t('This group does not exist any more.')));
        const mine = v.members.find((x) => x.pk === me.pk);
        const myRole = mine ? mine.role : -1;
        const g = v.group;
        const act = async (kind, fields, labels) => {
          if (await change(chat, kind, { gid, ...fields }, { group: g.name, ...labels })) {
            close();
            onChange();
          }
        };
        const memberRow = (x) => {
          const who = x.name ? at(x.name) : t('A former member');
          const word = roleWord(x.role);
          // Only someone ranked above can act on a member; only the creator makes or unmakes admins.
          const can = mine && x.pk !== me.pk && myRole > x.role;
          return h(
            'div',
            { class: 'row', 'data-testid': 'group-member', 'data-name': x.name || '' },
            avatar(x.name),
            h('span', { class: 'main' }, h('div', { class: 't', text: x.pk === me.pk ? t('{who} (you)', { who }) : who }), word ? h('div', { class: 's', text: word }) : null),
            can
              ? h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('More'), 'data-testid': 'group-member-menu', onclick: () => memberMenu(x, who) }, icon('more'))
              : null,
          );
        };
        const memberMenu = (x, who) =>
          openSheet((close2) => [
            h('div', { class: 'chat-menu-head' }, avatar(x.name, 'big'), h('strong', { text: who })),
            h(
              'div',
              { class: 'card list chat-menu' },
              myRole === GROUP_ROLE.creator && x.role === GROUP_ROLE.member ? h('button', { class: 'row', type: 'button', 'data-testid': 'group-make-admin', onclick: () => (close2(), act('setRole', { target: x.pk, role: GROUP_ROLE.admin }, { who })) }, icon('shield'), h('span', { class: 'main', text: t('Make {who} an admin', { who }) })) : null,
              myRole === GROUP_ROLE.creator && x.role === GROUP_ROLE.admin ? h('button', { class: 'row', type: 'button', 'data-testid': 'group-make-member', onclick: () => (close2(), act('setRole', { target: x.pk, role: GROUP_ROLE.member }, { who })) }, icon('person'), h('span', { class: 'main', text: t('Make {who} a member', { who }) })) : null,
              myRole === GROUP_ROLE.creator ? h('button', { class: 'row', type: 'button', 'data-testid': 'group-hand-over', onclick: () => (close2(), act('offerCreator', { target: x.pk }, { who })) }, icon('key'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Hand the group over to {who}', { who }) }), h('div', { class: 's', text: t('They become its creator when they accept.') }))) : null,
              h('button', { class: 'row danger', type: 'button', 'data-testid': 'group-remove', onclick: () => (close2(), act('remove', { target: x.pk }, { who })) }, icon('close'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Remove {who}', { who }) }), h('div', { class: 's', text: t('They can be invited again.') }))),
              h('button', { class: 'row danger', type: 'button', 'data-testid': 'group-ban', onclick: () => (close2(), act('ban', { target: x.pk }, { who })) }, icon('alert'), h('span', { class: 'main' }, h('div', { class: 't', text: t('Ban {who}', { who }) }), h('div', { class: 's', text: t('Removed, and they cannot join again until unbanned.') }))),
            ),
            textButton(t('Cancel'), close2),
          ], { label: who });
        // Invite by @name (admins; in an open group anyone can simply join)
        const inviteBox = h('input', { class: 'input mono-s', type: 'text', autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', placeholder: t('name'), 'aria-label': t('Their @name'), 'data-testid': 'group-invite-name' });
        const inviteOut = h('div', { 'data-testid': 'group-invite-result' });
        let seq = 0;
        inviteBox.addEventListener('input', async () => {
          const n = cleanName(inviteBox.value);
          if (inviteBox.value !== n) inviteBox.value = n;
          const my = ++seq;
          put(inviteOut);
          if (nameProblem(n)) return;
          try {
            const r = await chat.lookupName(n);
            if (my !== seq) return;
            if (!r.profile) return put(inviteOut, h('p', { class: 'small', text: t('Nobody has {name}.', { name: at(n) }) }));
            if (v.members.some((x) => x.pk === r.profile.pk)) return put(inviteOut, h('p', { class: 'small', text: t('{name} is already in this group.', { name: at(n) }) }));
            put(inviteOut, primary(t('Invite {who}', { who: at(n) }), () => act('invite', { target: r.profile.pk }, { who: at(n) }), { 'data-testid': 'group-invite-go' }));
          } catch (e) {
            if (my === seq) put(inviteOut, notice('error', why(e)));
          }
        });
        const offer = v.creatorOffer === me.pk ? notice('info', h('span', { text: `${t('You are offered this group.')} ` }), h('button', { class: 'btn btn-text btn-small inline', type: 'button', 'data-testid': 'group-accept', onclick: () => act('acceptCreator', {}, {}) }, t('Take it over'))) : null;
        put(
          body,
          offer,
          h('p', { class: 'small', text: `${g.open ? t('Open: anyone with an @name can join.') : t('Invite only.')} ${t('Members: {n}', { n: v.members.length })} / ${g.maxMembers}` }),
          myRole >= GROUP_ROLE.admin && v.members.length < g.maxMembers ? h('label', { class: 'field' }, t('Invite by @name'), h('span', { class: 'at-input' }, h('span', { class: 'at', text: '@' }), inviteBox), inviteOut) : null,
          h('div', { class: 'card list' }, ...v.members.sort((a, b) => b.role - a.role).map(memberRow)),
          myRole >= GROUP_ROLE.admin && v.invites.length
            ? [h('h3', { class: 'section-title', text: t('Invited') }), h('div', { class: 'card list' }, ...v.invites.map((x) => h('div', { class: 'row', 'data-testid': 'group-invited' }, avatar(x.name), h('span', { class: 'main', text: x.name ? at(x.name) : '…' }), textButton(t('Withdraw'), () => act('uninvite', { target: x.pk }, { who: x.name ? at(x.name) : '' })))))]
            : null,
          myRole >= GROUP_ROLE.admin && v.bans.length
            ? [h('h3', { class: 'section-title', text: t('Banned') }), h('div', { class: 'card list' }, ...v.bans.map((x) => h('div', { class: 'row', 'data-testid': 'group-banned' }, avatar(x.name), h('span', { class: 'main', text: x.name ? at(x.name) : '…' }), myRole >= x.role ? textButton(t('Unban'), () => act('unban', { target: x.pk }, { who: x.name ? at(x.name) : '' })) : null)))]
            : null,
          myRole === GROUP_ROLE.creator && v.members.length === 1
            ? textButton(t('Delete this group'), () => act('delete', {}, {}), { 'data-testid': 'group-delete', class: 'btn btn-text danger' })
            : null,
        );
      })
      .catch((e) => put(body, notice('error', why(e))));
    void rerender;
    return [h('h2', { class: 'title', text: t('Members') }), body, textButton(t('Close'), close)];
  }, { label: t('Members') });
}
