/* Unlock
 * Spec: ONE job: open the wallet.
 *       Primary CTA: "Unlock with Face ID" when this wallet has a passkey, else "Unlock" (password).
 *       Taps from app open: 1. With several wallets, the one last opened is shown; its name opens
 *       the list (1) and a tap picks another (2), which then unlocks with its own password or Face ID.
 * Exit-intent reasons and answers:
 *   - "Face ID failed" -> says it was cancelled; the password is one tap away.
 *   - "Wrong password?" -> says so without blaming, and keeps the field.
 *   - "I forgot my password" -> the way back with the 12 words (or, for an imported wallet, its
 *     wallet.db file and password), stated plainly.
 *   - "Which wallet is this?" -> with several, its name is in the title and on the picker, which
 *     shows names only: a locked phone shows no amounts.
 *   - "Why doesn't the browser fill my password?" -> one line under the field: a password kept in the
 *     browser sits next to the wallet it opens; Face ID / Touch ID saves the typing instead.
 *   - "Did the update arrive / which version is this?" -> "Version 0.2.x" in small print at the bottom
 *     (issue #82).
 */
import { h, put } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { screen, primary, textButton, notice, focusSoon, versionLine } from '../lib/ui.js';
import { hasPasskey, openWithPasswordFor, openWithPasskeyFor, scanEnabled } from '../lib/session.js';
import { wallet } from '../lib/wallet.js';
import { resumeBridgeIfAny } from './eth_screens.js';
import { takeSwitchNote } from '../lib/own_node.js';
import { nameOf, rememberOpened } from '../lib/wallets.js';
import { unlockPicker } from './wallets.js';
import { resealAirdropCodes } from './airdrop.js';
import { notSavedNote } from '../lib/auth_ui.js';
import { walletNode } from '../lib/nodes.js';
import { t, tn } from '../lib/i18n.js';
import { logoMark } from '../lib/logo.js';
import { sealResume } from '../lib/session_resume.js';

/**
 * Opens the wallet whose database password `dbPass` is (from the password, a passkey, or a reload's resume):
 * the engine started, then where the person goes next. Throws, with the wallet left closed, if it can not open.
 */
export async function enterWallet(app, dbPass, next = null) {
  app.dbPass = dbPass;
  rememberOpened(app);
  if (!app.record.setupDone) return app.go('fastStart', { first: true });
  try {
    // Kept running behind the lock for a payment under way: carry on with it.
    if (!wallet.unlockedAgain(dbPass)) {
      if (wallet.session) await wallet.stop();
      await wallet.start({ dbPass, node: walletNode(app.prefs), bodyRequests: scanEnabled(app) });
    }
  } catch (e) {
    app.dbPass = null;
    await wallet.stop().catch(() => {});
    throw e;
  }
  // A reload of this tab opens it again, within the auto-lock time (lib/session_resume.js).
  // Only while it is still open with this password: a lock or a hand-over meanwhile wins, and an engine that
  // finished starting after a lock is stopped again.
  if (app.dbPass !== dbPass) {
    if (!app.dbPass && !wallet.paymentUnderWay()) await wallet.stop().catch(() => {});
    return;
  }
  await sealResume(app.record.id, dbPass, { still: () => app.dbPass === dbPass }).catch(() => {});
  // Moves through the bridge are followed again from where they were (only when there are any).
  resumeBridgeIfAny(app);
  // An imported wallet's airdrop codes kept under the old, fast key derivation: sealed again now.
  resealAirdropCodes(app);
  const go = next || app.afterUnlock;
  app.afterUnlock = null;
  app.go(go ? go.name : 'home', go ? go.params : {});
}

export default function unlock(app, params = {}) {
  if (!app.record) {
    queueMicrotask(() => app.go('welcome'));
    return { el: h('div') };
  }
  const passkey = hasPasskey(app);
  const msg = h('div', { 'aria-live': 'polite' });
  // A payment kept going behind the lock: each notice says so in the same sentence.
  const going = Boolean(params.keptRunning);
  const min = app.prefs.autoLockMin;
  if (params.reason === 'timeout')
    put(msg, h('div', { 'data-testid': 'locked-notice' }, notice('info', going
      ? tn({ one: "Locked after {n} minute without use. Your payment keeps going: leave Beam PWA open until it's done.", other: "Locked after {n} minutes without use. Your payment keeps going: leave Beam PWA open until it's done." }, min)
      : tn({ one: 'Locked after {n} minute without use.', other: 'Locked after {n} minutes without use.' }, min))));
  else if (params.reason === 'manual') put(msg, h('div', { 'data-testid': 'locked-notice' }, notice('info', going ? t("Locked. Your payment keeps going: leave Beam PWA open until it's done.") : t('Locked.'))));
  else if (params.reason === 'switch' && params.from) put(msg, h('div', { 'data-testid': 'locked-notice' }, notice('info', going ? t('{name} is locked. Its payment keeps going until you open this wallet.', { name: params.from }) : t('{name} is locked.', { name: params.from }))));
  else if (params.reason === 'deleted' && params.deleted) put(msg, h('div', { 'data-testid': 'deleted-notice' }, notice('success', t('{name} was deleted from this device. Your other wallets are here.', { name: params.deleted }))));
  else if (params.updated) put(msg, h('div', { 'data-testid': 'updated-notice' }, notice('success', params.updated)));
  const switched = takeSwitchNote();
  if (switched) put(msg, notice('info', t('Unlock to connect through your node, {node}.', { node: switched })));
  // A bridge screen was open when it locked: say where its move was, and go back to it after unlock.
  const follow = app.afterUnlock ? h('div', { 'data-testid': 'unlock-follow' }, notice('info', h('strong', { text: app.afterUnlock.lead || t('Unlock to follow your move.') + ' ' }), app.afterUnlock.note || t('Beam PWA goes back to it once the wallet is open.'))) : null;

  const pw = h('input', { class: 'input', type: 'password', autocomplete: 'off', 'aria-label': t('Password'), 'data-testid': 'unlock-pw', placeholder: t('Password') });
  const pwBtn = primary(t('Unlock'), () => withPassword(), { 'data-testid': 'unlock-submit' });
  const pwBlock = h('div', { class: passkey ? 'hidden' : '' }, h('label', { class: 'field' }, t('Password'), pw), notSavedNote(app));
  pw.addEventListener('keydown', (e) => e.key === 'Enter' && withPassword());

  let busy = false;
  async function opened(dbPass) {
    pw.value = '';
    if (app.record.setupDone) put(msg, notice('info', t('Opening your wallet…')));
    try {
      await enterWallet(app, dbPass);
    } catch (e) {
      busy = false;
      put(msg, notice('error', t('The wallet did not open: {reason}', { reason: e.message })));
    }
  }

  async function withPassword() {
    if (busy) return;
    if (!pw.value) return put(msg, notice('warn', t('Enter your password.')));
    busy = true;
    pwBtn.disabled = true;
    pwBtn.textContent = t('Checking…');
    try {
      const dbPass = await openWithPasswordFor(app, pw.value);
      await opened(dbPass);
    } catch (e) {
      busy = false;
      pwBtn.disabled = false;
      pwBtn.textContent = t('Unlock');
      if (e.code === 'wrong_secret') {
        put(msg, notice('error', t("That password didn't open the wallet. Try again.")));
        pw.select();
      } else put(msg, notice('error', e.message));
    }
  }

  async function withPasskey() {
    if (busy) return;
    busy = true;
    try {
      const dbPass = await openWithPasskeyFor(app);
      await opened(dbPass);
    } catch (e) {
      busy = false;
      const text = e.code === 'cancelled' ? t('Face ID was cancelled. Try again, or use your password.') : t("Face ID didn't unlock the wallet ({reason}). Use your password.", { reason: e.message });
      put(msg, notice(e.code === 'cancelled' ? 'info' : 'warn', text));
    }
  }

  const usePw = textButton(t('Use password instead'), () => {
    pwBlock.classList.remove('hidden');
    usePw.classList.add('hidden');
    faceBtn.classList.replace('btn-primary', 'btn-secondary');
    put(actions, pwBtn, faceBtn, forgot);
    pw.focus();
  }, { 'data-testid': 'use-password' });
  const faceBtn = passkey ? primary(t('Unlock with Face ID'), withPasskey, { 'data-testid': 'unlock-passkey' }) : null;
  if (faceBtn) faceBtn.prepend(icon('face'));
  const forgot = textButton(t('Forgot your password?'), () => app.go('deleteWallet', { forgot: true }));

  const actions = h('div', { class: 'actions' });
  put(actions, ...(passkey ? [faceBtn, usePw, forgot] : [pwBtn, forgot]));

  // Several wallets: which one this is, and the way to another (names only, no amounts).
  const lead = h('p', { 'data-testid': 'unlock-lead', text: t('Unlock your wallet') });
  const picker = h('div');
  unlockPicker(app, picker, (list) => {
    if (list.length > 1 && app.record) lead.textContent = t('Unlock {name}', { name: nameOf(app.record) });
  });

  const el = screen(
    { topbar: false },
    h('div', { class: 'hero' }, logoMark(), h('h1', { text: 'Beam PWA' }), lead), // i18n-ignore: the brand
    picker,
    follow,
    pwBlock,
    msg,
  );
  el.appendChild(actions);
  const version = versionLine();
  if (version) el.appendChild(version);
  if (!passkey) focusSoon(pw);
  return { el };
}
