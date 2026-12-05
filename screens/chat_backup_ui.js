// Chats in a file (lib/chat_backup.js), on Settings -> Backup and in Messages' menu.
//
// Save: Beam PWA password (who is asking: anyone holding an unlocked phone could otherwise carry the chats
// off under a password of their own) -> a password for the file, twice -> sealed -> a fresh tap saves it.
// Bring in: pick the file -> Beam PWA password -> its password -> what is in it (naming the people here it adds
// to) -> "Add these chats". Nothing here is removed or pushed out; imported messages keep a file mark.
import { h } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { notice, openSheet, toast, focusSoon } from '../lib/ui.js';
import { openWithPasswordFor } from '../lib/session.js';
import { deliverExport, CLOUD_MIN_PASSWORD } from '../lib/export.js';
import { passwordWeakness } from '../lib/password_strength.js';
import { formatFileSize } from '../lib/wallet_file.js';
import { chatVaultFor } from '../lib/chat_vault.js';
import { exportChats, sealChats, readChatsFile, openChats, mergeChats, overlapWith, roomFor, chatsFileName, ChatBackupError, CHATS_FILE_MAX_BYTES } from '../lib/chat_backup.js';
import { t } from '../lib/i18n.js';

const INPUT_ID = 'chats-file';

/** The person's words for what went wrong with a chats file: what happened, what to do. */
export function chatsProblem(e) {
  const code = e instanceof ChatBackupError ? e.code : '';
  if (code === 'notChats') return t('This is not a Beam PWA chats file. Choose the file you saved from Messages.');
  if (code === 'newer') return t('This file was made by a newer Beam PWA. Update this one, then try again.');
  if (code === 'tooBig') return t('This file is too big to open here.');
  if (code === 'wrongPassword') return t("That password didn't open the file. Check it and try again.");
  if (code === 'empty') return t('This file has no chats in it.');
  if (code === 'tooMuch') return t('Your chats are too many for one file (over 64 MB). Delete chats you no longer need, then save again.');
  if (e && e.code === 'locked') return t('Unlock the wallet first.');
  return t('This file is damaged and cannot be opened. Nothing was changed.');
}

/** What went wrong while saving or adding (not with the file itself): said as it is, never as "damaged". */
function stepProblem(e, step) {
  if (e instanceof ChatBackupError) return chatsProblem(e);
  // The reason in the person's words, never an internal message (a record id, an error class name).
  const name = (e && e.name) || '';
  const reason =
    e && (e.code === 'locked' || e.code === 'wrong_secret' || e.code === 'malformed')
      ? t('Your messages on this device could not be opened.')
      : name === 'QuotaExceededError'
        ? t('This device is out of storage space.')
        : t('Something went wrong.');
  return step === 'save' ? t('The chats file could not be made: {reason} Nothing was saved.', { reason }) : t('The chats could not be added: {reason} Try again; nothing here was removed.', { reason });
}

const counts = (s) => t('Chats: {chats} · Messages: {messages}', { chats: s.chats, messages: s.messages });

// Not saved by the browser: a password kept in the same browser profile as the wallet would protect nothing.
const field = (attrs) => h('input', { class: 'input', type: 'password', autocomplete: 'off', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', ...attrs });

/** The hidden file input both entry points use; picking a file opens the bring-in sheet. */
function fileInput(app) {
  const input = h('input', { type: 'file', id: INPUT_ID, class: 'file-input', tabindex: '-1', 'aria-hidden': 'true', 'data-testid': 'chats-file' });
  input.addEventListener('change', () => {
    const f = input.files && input.files[0];
    input.value = ''; // the same file again still counts as a pick
    if (f) importChatsSheet(app, f);
  });
  return input;
}

/** The card on Settings -> Backup. */
export function chatsBackupCard(app) {
  const input = fileInput(app);
  const pick = h('label', { class: 'btn btn-secondary card-btn', for: INPUT_ID, role: 'button', tabindex: '0', 'data-testid': 'chats-import' }, icon('file'), h('span', { text: t('Bring chats from a file') }));
  pick.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      input.click();
    }
  });
  return h(
    'div',
    { class: 'card', 'data-testid': 'chats-card' },
    h('h3', { text: t('Chats') }),
    h('p', { text: t('Your chats are kept only on this device. To read them on a new device or in another wallet, save them to a file here and bring that file in there.') }),
    h('button', { class: 'btn btn-secondary card-btn', onclick: () => exportChatsSheet(app), 'data-testid': 'chats-save' }, icon('download'), t('Save chats to a file')),
    pick,
    input,
  );
}

/** For Messages' menu: opens the file picker from the same tap (a picker needs one), then the bring-in sheet. */
export function pickChatsFile(app) {
  const input = fileInput(app);
  input.style.display = 'none';
  document.body.appendChild(input);
  input.addEventListener('change', () => input.remove(), { once: true });
  input.click();
}

/** Save chats: who is asking -> a password for the file -> sealed -> a fresh tap saves it. */
export async function exportChatsSheet(app) {
  // Nothing to save: said at once, before any password is asked.
  try {
    const idx = await chatVaultFor(app).index();
    if (!Object.keys(idx.convs).length) {
      toast(t('No chats to save yet.'));
      return;
    }
  } catch (e) {
    toast(stepProblem(e, 'save'));
    return;
  }
  let step = 'who';
  let file = null;
  let summary = null;
  let busy = false;
  let message = null;
  const pw = field({ 'aria-label': t('Beam PWA password'), placeholder: t('Password'), 'data-testid': 'chats-pw' });
  const pw1 = field({ 'aria-label': t('Password for the file'), placeholder: t('At least {min} characters', { min: CLOUD_MIN_PASSWORD }), 'data-testid': 'chats-pw1' });
  const pw2 = field({ 'aria-label': t('The same password again'), placeholder: t('The same password again'), 'data-testid': 'chats-pw2' });
  openSheet((close, rerender) => {
    const who = async () => {
      if (busy) return;
      if (!pw.value) {
        message = notice('warn', t('Enter your Beam PWA password.'));
        return rerender();
      }
      busy = true;
      rerender();
      try {
        await openWithPasswordFor(app, pw.value);
      } catch (e) {
        busy = false;
        message = notice('error', e.code === 'wrong_secret' ? t("That password didn't match. Try again.") : e.message);
        return rerender();
      }
      pw.value = '';
      busy = false;
      message = null;
      step = 'choose';
      rerender();
    };
    const seal = async () => {
      if (busy) return;
      // A file can be attacked offline for as long as anyone likes: as long as the cloud copy's password.
      const weak = passwordWeakness(pw1.value, { min: CLOUD_MIN_PASSWORD });
      if (weak) {
        message = notice('warn', weak.text);
        return rerender();
      }
      if (pw1.value !== pw2.value) {
        message = notice('warn', t("The two passwords don't match."));
        return rerender();
      }
      busy = true;
      rerender();
      try {
        const data = await exportChats(chatVaultFor(app));
        if (!data.convs.length) {
          busy = false;
          message = notice('info', t('No chats to save yet.'));
          return rerender();
        }
        summary = { chats: data.convs.length, messages: data.convs.reduce((n, c) => n + c.msgs.length, 0) };
        const text = await sealChats(data, pw1.value);
        file = new File([text], chatsFileName(), { type: 'application/json' });
        pw1.value = '';
        pw2.value = '';
        message = null;
        step = 'save';
      } catch (e) {
        message = notice('error', stepProblem(e, 'save'));
      }
      busy = false;
      rerender();
    };
    pw.onkeydown = (e) => {
      if (e.key === 'Enter') who();
    };
    pw2.onkeydown = (e) => {
      if (e.key === 'Enter') seal();
    };
    const cancel = h('button', { class: 'btn btn-text', onclick: () => close(), 'data-testid': 'chats-cancel' }, t('Cancel'));
    if (step === 'who') {
      focusSoon(pw);
      return [
        h('h2', { text: t('Save chats to a file') }),
        h('p', { class: 'lead', text: t('Enter your Beam PWA password.') }),
        h('label', { class: 'field' }, t('Password'), pw),
        message,
        h('button', { class: 'btn btn-primary', onclick: who, disabled: busy, 'data-testid': 'chats-continue' }, busy ? t('Checking…') : t('Continue')),
        cancel,
      ];
    }
    if (step === 'choose') {
      focusSoon(pw1);
      return [
        h('h2', { text: t('Choose a password for the file') }),
        h('p', { class: 'lead', 'data-testid': 'chats-choose-lead', text: t('Anyone with the file and this password can read your chats. You will need it to bring them in on the other device.') }),
        h('label', { class: 'field' }, t('Password for the file'), pw1),
        h('label', { class: 'field' }, t('Again'), pw2),
        message,
        h('button', { class: 'btn btn-primary', onclick: seal, disabled: busy, 'data-testid': 'chats-seal' }, busy ? t('Preparing…') : t('Seal the chats')),
        cancel,
      ];
    }
    return [
      h('h2', { text: t('Your chats file is ready') }),
      h(
        'div',
        { class: 'card file-card' },
        h('span', { class: 'ico' }, icon('file')),
        h('span', { class: 'main' }, h('div', { class: 't', 'data-testid': 'chats-file-name', text: file.name }), h('div', { class: 's', 'data-testid': 'chats-file-what', text: `${counts(summary)} · ${t('{size} · opens with the password you chose', { size: formatFileSize(file.size) })}` })),
      ),
      h(
        'button',
        {
          class: 'btn btn-primary',
          'data-testid': 'chats-save-file',
          onclick: async () => {
            const how = await deliverExport(file, { title: 'Beam PWA chats' }); // i18n-ignore: the file's title for the share sheet
            if (how === 'cancelled') return;
            toast(how === 'shared' ? t('Chats file shared') : t('Chats file saved to your downloads'));
            close();
          },
        },
        icon('download'),
        t('Save the file'),
      ),
      cancel,
    ];
  }, { label: t('Save chats to a file') });
}

/**
 * Bring chats in: the Beam PWA password (an unlocked phone is not enough: a file can add history to anyone's
 * chats) -> the file's password -> what is in it, naming the people here it adds to -> added.
 */
export async function importChatsSheet(app, f) {
  let step = 'who';
  let outer = null;
  let opened = null;
  let overlap = [];
  let space = null;
  let result = null;
  let busy = false;
  let message = null;
  // The size first: a file of gigabytes is refused before any of it is read.
  if (f.size > CHATS_FILE_MAX_BYTES) {
    message = notice('error', chatsProblem(new ChatBackupError('tooBig')));
    step = 'bad';
  } else {
    try {
      outer = readChatsFile(await f.text(), f.size);
    } catch (e) {
      message = notice('error', chatsProblem(e));
      step = 'bad';
    }
  }
  const walletPw = field({ 'aria-label': t('Beam PWA password'), placeholder: t('Password'), 'data-testid': 'chats-import-wallet-pw' });
  const pw = field({ 'aria-label': t('Password of the file'), placeholder: t('Password of the file'), 'data-testid': 'chats-file-pw' });
  openSheet((close, rerender) => {
    const who = async () => {
      if (busy) return;
      if (!walletPw.value) {
        message = notice('warn', t('Enter your Beam PWA password.'));
        return rerender();
      }
      busy = true;
      rerender();
      try {
        await openWithPasswordFor(app, walletPw.value);
      } catch (e) {
        busy = false;
        message = notice('error', e.code === 'wrong_secret' ? t("That password didn't match. Try again.") : e.message);
        return rerender();
      }
      walletPw.value = '';
      busy = false;
      message = null;
      step = 'pw';
      rerender();
    };
    const open = async () => {
      if (busy || !pw.value) return;
      busy = true;
      message = null;
      rerender();
      try {
        opened = await openChats(outer, pw.value);
        pw.value = '';
      } catch (e) {
        message = notice('error', chatsProblem(e));
        busy = false;
        return rerender();
      }
      try {
        overlap = await overlapWith(chatVaultFor(app), opened.data);
        space = await roomFor(chatVaultFor(app), opened.data);
        step = 'preview';
      } catch (e) {
        message = notice('error', stepProblem(e, 'add'));
      }
      busy = false;
      rerender();
    };
    const add = async () => {
      if (busy) return;
      busy = true;
      rerender();
      try {
        result = await mergeChats(chatVaultFor(app), opened.data);
        opened = null;
        step = 'done';
      } catch (e) {
        message = notice('error', stepProblem(e, 'add'));
      }
      busy = false;
      rerender();
    };
    walletPw.onkeydown = (e) => {
      if (e.key === 'Enter') who();
    };
    pw.onkeydown = (e) => {
      if (e.key === 'Enter') open();
    };
    const cancel = h('button', { class: 'btn btn-text', onclick: () => close(), 'data-testid': 'chats-import-cancel' }, t('Cancel'));
    if (step === 'bad') return [h('h2', { text: t('Bring chats from a file') }), message, cancel];
    if (step === 'who') {
      focusSoon(walletPw);
      return [
        h('h2', { text: t('Bring chats from a file') }),
        h('p', { class: 'lead', text: t('Enter your Beam PWA password.') }),
        h('label', { class: 'field' }, t('Password'), walletPw),
        message,
        h('button', { class: 'btn btn-primary', onclick: who, disabled: busy, 'data-testid': 'chats-import-continue' }, busy ? t('Checking…') : t('Continue')),
        cancel,
      ];
    }
    if (step === 'pw') {
      focusSoon(pw);
      return [
        h('h2', { text: t('Bring chats from a file') }),
        h('p', { class: 'lead', text: t('Enter the password the file was saved with.') }),
        h('label', { class: 'field' }, t('Password of the file'), pw),
        message,
        h('button', { class: 'btn btn-primary', onclick: open, disabled: busy, 'data-testid': 'chats-open' }, busy ? t('Opening…') : t('Open the file')),
        cancel,
      ];
    }
    if (step === 'preview') {
      // Who it adds to, by name: history from a file sits among a real chat's messages, so the person decides
      // knowing whose chats change (each imported message also keeps a file mark in the chat).
      const names = overlap.map((o) => (o.name ? `@${o.name}` : t('someone without a name'))).join(', ');
      return [
        h('h2', { text: t('Bring chats from a file') }),
        h('div', { class: 'card file-card' }, h('span', { class: 'ico' }, icon('chat')), h('span', { class: 'main' }, h('div', { class: 't', text: f.name }), h('div', { class: 's', 'data-testid': 'chats-preview', text: counts(opened.summary) }))),
        // A file can hold messages in anyone's name: the caution is always there, and names the people here.
        overlap.length
          ? notice('warn', h('span', { 'data-testid': 'chats-overlap', text: t('It adds messages to your chats with {names}. Add them only if this file is your own.', { names }) }))
          : notice('warn', h('span', { 'data-testid': 'chats-caution', text: t('Add chats only from a file you saved yourself: a file can hold messages in anyone\'s name.') })),
        space && space.fresh > 0 && space.fresh >= space.room - 20
          ? notice('warn', h('span', { 'data-testid': 'chats-room', text: t('This fills the room for chats on this device: when new chats arrive, the oldest are let go.') }))
          : null,
        h('p', { class: 'small', text: t('Messages already here stay as they are; nothing is removed. Messages from the file are marked with a file sign.') }),
        message,
        h('button', { class: 'btn btn-primary', onclick: add, disabled: busy, 'data-testid': 'chats-add' }, busy ? t('Adding…') : t('Add these chats')),
        cancel,
      ];
    }
    const added = result.messages ? `${t('Added.')} ${counts(result)}` : t('Everything in this file is already here.');
    return [
      h('h2', { text: t('Bring chats from a file') }),
      notice('info', h('span', { 'data-testid': 'chats-added', text: added })),
      result.left ? notice('warn', h('span', { 'data-testid': 'chats-left', text: t('Not added, no room: {n}. A chat keeps at most 1,000 messages, and there is room for 500 chats.', { n: result.left }) })) : null,
      h('button', { class: 'btn btn-primary', 'data-testid': 'chats-open-messages', onclick: () => { close(); app.go('messages'); } }, t('Open Messages')),
    ];
  }, { label: t('Bring chats from a file') });
}
