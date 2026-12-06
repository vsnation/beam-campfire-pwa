/* Home
 * Spec: ONE job: see what I have and start a payment.
 *       Primary CTA: "Send" (when there is nothing to send yet: "Receive"); "Swap" and "Buy" sit beside them.
 *       Taps from app open: 0 after unlock.
 * Exit-intent reasons and answers:
 *   - "Is this number real / up to date?" -> sync line says Synced (and whether a second source
 *     confirmed the height), or exactly how far behind it is.
 *   - "Why can't I send?" -> the reason is written under the button, never a silent grey button.
 *   - "Where did my payment go?" -> recent payments with plain status right below.
 *   - "Empty wallet, now what?" -> the primary button becomes Receive; Buy is beside it.
 *   - "How do I get BEAM?" -> Buy opens a choice: BEAM in this wallet (buybeam.my) or WBEAM on Ethereum.
 *   - "What is this BEAM/FOMO LP?" -> a pool share's row opens its pool: your share, what it is worth, take it out.
 *   - "Can I get a short name, or claim a code I was given?" -> BEAM names and Airdrop codes, on one line with
 *     dApps under the buttons, one tap each.
 *   - "Can I make my own token?" -> Tokens, at the end of that line: create one, mint more, burn.
 *   - "Why can't I spend what I was sent privately?" -> a line under the balance says it arrived privately and
 *     in how many hours it can be spent; "Coins" beside the balance lists each coin and splits them (screens/coins.js).
 *   - "My own node is down" -> the sync line says so, with "Use BEAM's public nodes" right under it (never automatic).
 *   - "Is it connected? Which node?" -> the signal bars in the top bar; one tap opens the BEAM node screen
 *     (every public node, its newest block, "Use this one"). A public node that is down or behind gets
 *     "Choose another BEAM node" under the sync line.
 *   - "What is all this worth?" -> BEAM in dollars once allowed (asked once: CoinGecko sees the IP), a total
 *     with the tokens valued from BEAM's DEX; a token row opens its page; spam can be hidden (screens/token_ui.js).
 *   - "What if this phone or this app's web address is gone?" -> a wallet imported from wallet.db has
 *     no 12 words: until it is exported once, a banner asks for a copy outside this device (one tap
 *     to Backup; "Later" for a week).
 *   - "Can Safari delete my wallet?" -> in a Safari tab whose storage is not kept, a card under the
 *     balance says Safari can delete it after 7 days without a visit, and that the Home Screen app
 *     keeps its data ("Later" for a week).
 */
import { h, fmtDate, put } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { screen, notice, primary, secondary } from '../lib/ui.js';
import { formatAmount } from '../lib/amount.js';
import { wallet, txStatusText, isPendingTx, isContractTx, contractMoves, contractLabel, contractStatusText, shownAppName } from '../lib/wallet.js';
import { needsBackupPrompt } from '../lib/session.js';
import { copyHost, finishUpdate } from '../lib/update.js';
import { applyUpdate } from '../lib/update_ui.js';
import { news } from '../lib/chat_news.js';
import { countBadge, unreadLabel } from './chat_news_ui.js';
import { chainSwitch } from './eth_screens.js';
import { openBuyChooser } from './buy_screens.js';
import { loaderBehind } from '../lib/loader.js';
import { switchToRandom } from './node.js';
import { VERIFIED, metadataOf } from '../lib/meta.js';
import { needsPoolCheck, checkPools } from '../lib/dex_pools.js';
import { homeTokens } from './token_ui.js';
import { rowExtra } from './payment_extras.js';
import { loadContacts } from '../lib/contacts.js';
import { openTokensMenu } from './minter.js';
import { walletChip } from './wallets.js';
import { coinsLink, privateLine, maturingParts, splitRow } from './coins_ui.js';
import { isSplitTx } from '../lib/coins.js';
import { namesHomeLine } from './names_claim.js';
import { awayNow, dismissAway } from '../lib/notify.js';
import { evictionNotice } from './storage_warning.js';
import { evictionRisk } from '../lib/storage.js';
import { syncReason } from '../lib/sync.js';
import { t } from '../lib/i18n.js';

const syncClass = (sync) => (sync.state === 'synced' ? 'ok' : sync.state === 'offline' || sync.state === 'stalled' || sync.state === 'behind' ? 'bad' : 'wait');

export function syncLine(sync) {
  const cls = syncClass(sync);
  const pct = sync.state === 'syncing' && sync.percent != null ? ` (${sync.percent}%)` : '';
  return h('div', { class: 'syncline', 'data-testid': 'sync', 'data-state': sync.state, 'data-verified': String(Boolean(sync.verified)) }, h('span', { class: `dot ${cls}` }), h('span', { text: `${sync.title}${pct}` }));
}

/**
 * The four signal bars of the top bar (as Campfire's, and the Firo web wallet's): green when synced,
 * amber while connecting or catching up, red when no node answers. A tap opens the BEAM node screen.
 */
export function syncBars(sync, onclick) {
  const cls = syncClass(sync);
  const lit = sync.state === 'synced' ? 4 : sync.state === 'syncing' ? 1 + Math.min(3, Math.floor((sync.percent || 0) / 34)) : sync.state === 'offline' ? 0 : 1;
  return h(
    'button',
    { class: `icon-btn sync-bars ${cls}`, type: 'button', 'aria-label': t('{status}. BEAM node', { status: sync.title }), title: sync.title, 'data-testid': 'sync-bars', 'data-state': sync.state, onclick },
    ...[1, 2, 3, 4].map((i) => h('span', { class: `bar b${i}${i <= lit ? ' lit' : ''}` })),
  );
}

function contractRow(app, tx, onclick) {
  const m = contractMoves(tx);
  const failed = Number(tx.status) === 4 || Number(tx.status) === 2;
  const get = m.receives[0];
  const pay = m.spends[0];
  // A pool share is "LP" here, as in the token list: the title already names the pool move.
  const amt = (a, sign) => {
    const l = app.wallet.label(a.assetId);
    return `${sign}${formatAmount(a.amount)} ${l.pool ? 'LP' : l.unit}`;
  };
  const title = contractLabel(tx);
  const shown = shownAppName(tx);
  const app2 = shown && shown !== 'Beam PWA' && shown !== title ? ` · ${shown}` : ''; // i18n-ignore: the app's name
  const state = Number(tx.status) === 3 ? '' : `${contractStatusText(tx)} · `;
  return h(
    'button',
    { class: 'row', onclick, 'data-txid': tx.txId },
    h('span', { class: `ico ${failed ? 'fail' : 'swap'}` }, icon(isPendingTx(tx) ? 'clock' : 'swap')),
    h('span', { class: 'main' }, h('div', { class: 't', text: title }), h('div', { class: 's', text: `${state}${fmtDate(tx.create_time)}${app2}` })),
    h(
      'span',
      { class: 'end' },
      get ? h('div', { class: failed ? '' : 'in', text: amt(get, '+') }) : pay ? h('div', { text: amt(pay, '−') }) : h('div', { text: `−${formatAmount(BigInt(tx.fee || 0))} BEAM` }), // i18n-ignore: an amount and its ticker
      get && pay ? h('div', { class: 'small', text: amt(pay, '−') }) : null,
    ),
  );
}

let allAssetsTried = { session: null, at: 0 };

/**
 * What a token row's name still needs from the chain, asked once in a while and
 * only on a synced wallet: the DEX's pool list when an asset may be the LP token
 * of a pool newer than the bundled list, and every asset's metadata (one call)
 * when an asset, or a side of an LP token, has not been named yet. Each answer
 * re-renders the rows through the wallet's change event.
 */
function nameTokens(app, ids, s) {
  const w = app.wallet;
  if (!w.session || s.sync.state !== 'synced' || !ids.length) return;
  if (needsPoolCheck(ids)) checkPools(ids).then((named) => named && w.emit());
  const sides = ids.flatMap((id) => {
    const p = w.label(id).pool;
    return p ? [p.aid1, p.aid2] : [id];
  });
  const unnamed = sides.some((id) => id > 0 && !VERIFIED[id] && !w.label(id).pool && metadataOf(id) == null);
  if (!unnamed) return;
  if (allAssetsTried.session === w.session && Date.now() - allAssetsTried.at < 5 * 60000) return;
  allAssetsTried = { session: w.session, at: Date.now() };
  w.loadAllAssets();
}

export function txRow(app, tx, onclick) {
  if (isContractTx(tx)) return contractRow(app, tx, onclick);
  if (isSplitTx(tx)) return splitRow(app, tx, onclick);
  const label = app.wallet.label(tx.asset_id || 0);
  const income = Boolean(tx.income);
  const failed = Number(tx.status) === 4 || Number(tx.status) === 2;
  const value = BigInt(tx.value || 0);
  return h(
    'button',
    { class: 'row', onclick, 'data-txid': tx.txId },
    h('span', { class: `ico ${failed ? 'fail' : income ? 'in' : 'out'}` }, icon(isPendingTx(tx) ? 'clock' : income ? 'receive' : 'send')),
    h('span', { class: 'main' }, h('div', { class: 't', text: txStatusText(tx) }), h('div', { class: 's', text: [fmtDate(tx.create_time), rowExtra(tx)].filter(Boolean).join(' · ') })),
    h('span', { class: `end${failed ? '' : income ? ' in' : ' out'}`, text: `${income ? '+' : '−'}${formatAmount(value)} ${label.unit}` }),
  );
}

export default function home(app) {
  const balanceBox = h('div');
  const barsBox = h('span', { class: 'bars-box' });
  const tokens = homeTokens(app);
  const assetsBox = tokens.el;
  const txBox = h('div');
  const bannerBox = h('div');
  const actionsBox = h('div', { class: 'actions' });

  function render(s) {
    const beam = s.totals.get(0) || { available: 0n, receiving: 0n, sending: 0n, maturing: 0n };
    const pend = [];
    if (beam.receiving > 0n) pend.push(t('+{amount} incoming', { amount: formatAmount(beam.receiving) }));
    if (beam.sending > 0n) pend.push(t('−{amount} outgoing', { amount: formatAmount(beam.sending) }));
    // Private (max-privacy) coins BEAM still holds back get their own line, with when they can be spent.
    pend.push(...maturingParts(beam, { withPrivate: false }));
    const known = Boolean(s.status) && !s.importing;
    put(balanceBox, 
      h(
        'div',
        { class: 'card balance' },
        h('div', { class: 'label', text: t('Available') }),
        coinsLink(app),
        h('div', { class: 'amount', 'data-testid': 'balance' }, known ? formatAmount(beam.available) : '—', h('span', { class: 'unit', text: 'BEAM' })), // i18n-ignore: the ticker
        tokens.fiatLine(s),
        pend.length ? h('div', { class: 'pending', text: pend.join(' · ') }) : null,
        privateLine(app, s, 0, 'BEAM'),
        ...tokens.totalLines(s),
        syncLine(s.sync),
        h('p', { class: 'small', 'data-testid': 'sync-detail', text: s.sync.detail }),
        s.sync.state === 'offline' && s.sync.ownNode
          ? h('button', { class: 'btn btn-secondary btn-small sync-action', 'data-testid': 'home-use-random', onclick: () => switchToRandom(app) }, t("Use BEAM's public nodes"))
          : // A public node that is down, behind or being left: the way to another one, right here.
            s.nodeMode === 'random' && (['offline', 'stalled', 'behind'].includes(s.sync.state) || s.sync.reconnecting)
            ? h('button', { class: 'btn btn-text btn-small sync-action', type: 'button', 'data-testid': 'sync-choose-node', onclick: () => app.go('nodeSettings') }, t('Choose another BEAM node'))
            : null,
      ),
    );
    put(barsBox, syncBars(s.sync, () => app.go('nodeSettings')));

    // Every other asset this wallet has anything of, named and drawn as the desktop app's asset
    // list does (lib/meta.js), valued from the DEX; each opens its page (screens/token_ui.js).
    tokens.render(s);
    const others = [...s.totals.entries()].filter(([id, tot]) => id !== 0 && (tot.available > 0n || tot.receiving > 0n || tot.sending > 0n || tot.maturing > 0n));
    nameTokens(app, others.map(([id]) => id), s);

    const recent = s.txs.slice(0, 5);
    put(txBox, 
      h('p', { class: 'section-title', text: t('Recent payments') }),
      recent.length
        ? h('div', { class: 'card list', 'data-testid': 'recent' }, ...recent.map((tx) => txRow(app, tx, () => app.go('activity', { txId: tx.txId }))), s.txs.length > 5 ? h('button', { class: 'btn btn-text', onclick: () => app.go('activity') }, t('See all')) : null)
        : h('div', { class: 'card empty' }, icon('activity'), h('p', { text: known ? t('No payments yet.') : t('Payments show up here once the wallet is up to date.') })),
    );

    const hasFunds = [...s.totals.values()].some((tot) => tot.available > 0n);
    const canSend = s.sync.canSend;
    const sendBtn = (hasFunds ? primary : secondary)(h('span', {}, t('Send')), () => app.go('send'), { disabled: !canSend || !hasFunds, 'data-testid': 'send' });
    sendBtn.prepend(icon('send'));
    const recvBtn = (hasFunds ? secondary : primary)(h('span', {}, t('Receive')), () => app.go('receive'), { 'data-testid': 'receive' });
    recvBtn.prepend(icon('receive'));
    const swapBtn = secondary(h('span', {}, t('Swap')), () => app.go('swap'), { disabled: !canSend, 'data-testid': 'swap' });
    swapBtn.prepend(icon('swap'));
    const buyBtn = secondary(h('span', {}, t('Buy')), () => openBuyChooser(app), { 'data-testid': 'buy' });
    buyBtn.prepend(icon('buy'));
    const paused = () => syncReason(s.sync.title);
    const why = !canSend && s.sync.state !== 'synced' ? h('p', { class: 'small center', text: hasFunds ? t('Sending and swaps are paused: {reason}.', { reason: paused() }) : t('Swaps are paused: {reason}.', { reason: paused() }) }) : null;
    put(actionsBox, h('div', { class: 'btn-row three four' }, ...(hasFunds ? [sendBtn, recvBtn, swapBtn, buyBtn] : [recvBtn, sendBtn, swapBtn, buyBtn])), why);
  }

  function renderBanner() {
    const parts = [];
    if (app.updates.available) {
      parts.push(
        h('div', { class: 'notice info', 'data-testid': 'update-banner' }, icon('download'), h('div', { class: 'grow', text: copyHost(app.updates.available.from) ? t('Beam PWA {version} is ready. It came from a copy at {host} and was checked against the release signature.', { version: app.updates.available.version, host: copyHost(app.updates.available.from) }) : t('Beam PWA {version} is ready. It was checked against the release signature.', { version: app.updates.available.version }) }), h('button', { class: 'btn btn-primary btn-small', onclick: () => applyUpdate(app), 'data-testid': 'update-apply' }, t('Update'))),
      );
    }
    if (needsBackupPrompt(app)) {
      parts.push(
        h(
          'div',
          { class: 'notice warn', 'data-testid': 'backup-prompt' },
          icon('alert'),
          h(
            'div',
            { class: 'grow' },
            h('strong', { text: `${t('Keep a copy of this wallet outside this phone.')} ` }),
            t("It has no 12 words: if this phone is lost or this app's web address stops working, only a wallet.db copy brings it back."),
            // A Safari tab has its own card about this (screens/storage_warning.js); elsewhere, one clause here.
            evictionRisk(app) === 'mayClear' ? ` ${t('This browser may also clear its storage.')}` : null,
            h(
              'div',
              { class: 'btn-row prompt-actions' },
              h('button', { class: 'btn btn-primary btn-small', onclick: () => app.go('backup'), 'data-testid': 'backup-prompt-export' }, t('Export wallet.db')),
              h('button', { class: 'btn btn-text btn-small', 'data-testid': 'backup-prompt-later', onclick: async () => {
                await app.setPrefs({ backupPromptSnoozedUntil: Date.now() + 7 * 86400000 });
                renderBanner();
              } }, t('Later')),
            ),
          ),
        ),
      );
    }
    if (app.updates.refused) parts.push(notice('error', t('An update was refused: {reason} You are still on the version you had.', { reason: app.updates.refused.reason })));
    // Normally the move to a new loader takes seconds after an Update; only a
    // move still pending after that is worth a word.
    if (loaderBehind() && performance.now() > 10000) {
      parts.push(
        h(
          'div',
          { class: 'notice warn', 'data-testid': 'update-finishing' },
          icon('alert'),
          h(
            'div',
            { class: 'grow' },
            h('strong', { text: `${t('One step left to finish the update.')} ` }),
            t('Until then Buy, Ethereum and dApps cannot connect. You unlock again after it.'),
            h('div', { class: 'btn-row prompt-actions' }, h('button', { class: 'btn btn-primary btn-small', 'data-testid': 'update-finish', onclick: () => finishUpdate() }, t('Finish now'))),
          ),
        ),
      );
    }
    put(bannerBox, ...parts);
  }
  const bannerLater = setTimeout(() => renderBanner(), 11000);
  const onController = () => renderBanner();
  if (navigator.serviceWorker) navigator.serviceWorker.addEventListener('controllerchange', onController);

  const off = wallet.onChange(render);
  const offU = app.updates.onChange(renderBanner);
  // Buys still on their way are followed while the wallet is open (one store read when there are none).
  import('../lib/buy/wiring.js').then((m) => m.followBuys(app)).catch(() => {});
  render(wallet.state);
  renderBanner();
  // Contact names on the payment rows (sealed per wallet; read once per unlock).
  loadContacts(app).then(() => render(wallet.state), () => {});

  // dApps, BEAM names, airdrop codes, Messages and Tokens share one line, no taller than the dApps row it took over:
  // Home scrolls no further than before. Each is one tap away.
  const tile = (testid, ico, text, to, label = null) =>
    h('button', { class: 'tile', type: 'button', onclick: () => app.go(to), 'data-testid': testid, 'aria-label': label }, h('span', { class: 'ico' }, icon(ico)), h('span', { class: 't', text }));
  // Chats carries the red count of messages waiting unread (screens/chat_news_ui.js), gone at none.
  const unread = countBadge('chats-unread');
  const chatsTile = tile('messages', 'chat', t('Chats'), 'messages', unreadLabel(t('Messages'), news.total));
  chatsTile.querySelector('.ico').appendChild(unread.el);
  const offUnread = news.onChange((n) => chatsTile.setAttribute('aria-label', unreadLabel(t('Messages'), n)));
  const moreRow = h(
    'div',
    { class: 'card more-entry' },
    tile('open-dapps', 'apps', t('dApps'), 'dapps', t('dApps: Beam DEX, NFT Gallery and more')),
    tile('names', 'at', t('BEAM names'), 'names'),
    tile('airdrop', 'gift', t('Airdrop'), 'airdrop', t('Airdrop codes')),
    // "Chats" on the tile (a short word in every language: "Messages" was cut on a 360 px phone in English, at
    // 375 in German, Russian, Portuguese); the screen it opens is called Messages, and so is the tile to a reader.
    chatsTile,
    h('button', { class: 'tile', type: 'button', onclick: () => openTokensMenu(app), 'data-testid': 'tokens-entry', 'aria-label': t('Tokens: create your own, mint more, burn') }, h('span', { class: 'ico' }, icon('coins')), h('span', { class: 't', text: t('Tokens') })),
  );

  // Money waiting for this wallet's names: a line under the balance, only when something waits.
  const namesLine = namesHomeLine(app);

  // What happened while the person was away (lib/notify.js): one line until it is closed or seen.
  const awayBox = h('div', { class: 'hidden' });
  let awayShown = null;
  function renderAway() {
    const line = awayNow();
    if (line === awayShown) return;
    awayShown = line;
    // Empty, it takes no room (the screen's gap included).
    awayBox.classList.toggle('hidden', !line);
    if (!line) return put(awayBox);
    const close = () => {
      dismissAway();
      renderAway();
    };
    put(
      awayBox,
      h(
        'div',
        { class: 'notice info away-line', 'data-testid': 'home-away' },
        icon('clock'),
        h('div', { class: 'grow' }, h('span', { 'data-testid': 'home-away-text', text: line }), ' ', h('button', { class: 'btn btn-text btn-small inline', type: 'button', 'data-testid': 'home-away-open', onclick: () => (dismissAway(), app.go('activity')) }, t('See Activity'))),
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('Close'), onclick: close, 'data-testid': 'home-away-close' }, icon('close')),
      ),
    );
  }
  const offAway = wallet.onChange(renderAway);
  renderAway();

  // A Safari tab may delete this wallet after 7 days without a visit (audit A-7): said under the balance.
  const evictBox = h('div');
  const renderEvict = () => {
    const n = evictionNotice(app, renderEvict);
    evictBox.classList.toggle('hidden', !n);
    put(evictBox, n);
  };
  renderEvict();

  const el = screen(
    // The title is the open wallet's name: a tap opens the switcher (screens/wallets.js).
    {
      brand: walletChip(app),
      tabs: 'home',
      app,
      right: h(
        'div',
        { class: 'top-actions' },
        barsBox,
        // Scan: any QR code, recognized, then the screen for it (screens/scan_go.js, loaded on the tap).
        h('button', { class: 'icon-btn', 'aria-label': t('Scan a QR code'), 'data-testid': 'home-scan', onclick: () => import('./scan_go.js').then((m) => m.scanAndGo(app)) }, icon('scan')),
        h('button', { class: 'icon-btn', 'aria-label': t('Lock'), onclick: () => app.lock('manual'), 'data-testid': 'lock' }, icon('lock')),
      ),
    },
    chainSwitch(app, 'beam'),
    bannerBox,
    balanceBox,
    evictBox,
    awayBox,
    namesLine.el,
    actionsBox,
    moreRow,
    assetsBox,
    txBox,
  );
  return {
    el,
    destroy() {
      off();
      offU();
      namesLine.destroy();
      offAway();
      unread.off();
      offUnread();
      clearTimeout(bannerLater);
      if (navigator.serviceWorker) navigator.serviceWorker.removeEventListener('controllerchange', onController);
    },
  };
}
