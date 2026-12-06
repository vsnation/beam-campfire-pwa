/* Buy BEAM (Buy -> BEAM)
 * Spec: ONE job: pay with a coin from another chain, get BEAM in this wallet.
 *       Primary CTA: "Get a BTC deposit address" (the ticker follows the coin). Paying happens on
 *       the next screen, from any wallet.
 *       Taps from app open: Buy (1) -> BEAM (2) -> amount (and a refund address, filled in when the
 *       app has one) -> the button (3).
 * Exit-intent reasons and answers:
 *   - "What do I get?" -> about how much BEAM, as buybeam.my prices it, in which wallet, and how
 *     long it usually takes, before any address exists.
 *   - "Is there a minimum?" -> said up front ("Smallest buy right now: about $1,000"); when an
 *     amount is under it, the amount that is not is one tap away.
 *   - "Who has my money?" -> buybeam.my is named; the BEAM goes to a new address of this wallet
 *     that the app makes itself; refunds go to the person's own address on the coin's chain.
 *   - "It doesn't work" -> every refusal says what happened, that nothing was sent, and the one
 *     thing that fixes it.
 *   - "I wanted WBEAM" -> one link at the bottom.
 */
import { finishUpdate } from '../lib/update.js';
import { h, put } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { screen, primary, notice, openSheet, assetBadge } from '../lib/ui.js';
import { BuyBeamAmount, BuyBeamError, isDefaultCoin, isPopular } from '../lib/buy/buybeam.js';
import { usd, beamText, etaText, minimumAmount, problemText, whyUnreachable } from '../lib/buy/words.js';
import { compactUnits } from '../lib/compact.js';
import { buyBeam, newBuyAddress, WalletNotReady } from '../lib/buy/wiring.js';
import { hasEthWallet } from '../lib/eth/record.js';
import { coinBadge } from './buy_screens.js';
import { buySiteUrl } from '../lib/buy/hosts.js';
import { loaderBehind } from '../lib/loader.js';
import { t } from '../lib/i18n.js';

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** The person's own address on the coin's chain, when the app has a wallet there (the Ethereum wallet, for coins on Ethereum). */
async function ownAddressOn(app, coin) {
  if (coin.blockchain !== 'eth' || !(await hasEthWallet())) return null;
  const { ethWallet, forgetEthWallet } = await import('../lib/eth/wallet.js');
  app.lockHooks.add(forgetEthWallet);
  const w = await ethWallet(app);
  return w ? w.state.address : null;
}

export default function buyBeamScreen(app, params = {}) {
  const c = buyBeam(app);
  const draft = (app.buyDraft = app.buyDraft || { assetId: null, amount: '', refund: '', prefilled: null });
  let assets = null;
  let assetsFailed = false;
  let assetsError = null;
  let coin = null;
  let value = null;
  let amountError = null;
  let busy = false;
  let orderError = null;
  let walletProblem = null;
  let alive = true;

  const amountInput = h('input', { class: 'swap-input', type: 'text', inputmode: 'decimal', autocomplete: 'off', placeholder: '0', 'aria-label': t('Amount you pay'), 'data-testid': 'buy-amount' });
  amountInput.value = draft.amount;
  const coinBtn = h('button', { class: 'asset-pick', type: 'button', 'data-testid': 'buy-coin', onclick: () => pickCoin() });
  const paySub = h('div', { class: 'swap-sub' });
  const refundLabel = h('span', { class: 'grow' });
  const refund = h('input', { class: 'input mono', type: 'text', autocomplete: 'off', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', 'aria-label': t('Your refund address'), 'data-testid': 'buy-refund' });
  refund.value = draft.refund;
  const pasteBtn = h('button', { class: 'btn btn-secondary btn-small', type: 'button', 'data-testid': 'buy-refund-paste' }, icon('paste'), t('Paste'));
  const refundHint = h('p', { class: 'hint', 'data-testid': 'buy-refund-hint' });
  const getsBox = h('div', { class: 'card swap-box' });
  const topBox = h('div');
  const problemBox = h('div', { 'aria-live': 'polite' });
  const reason = h('p', { class: 'hint center', 'data-testid': 'buy-reason', 'aria-live': 'polite' });
  const cta = primary(t('Get a deposit address'), getAddress, { disabled: true, 'data-testid': 'buy-cta' });

  // ------------------------------------------------------------ coins
  async function load(refresh = false) {
    try {
      const list = await c.assets({ refresh });
      if (!alive) return;
      assets = list;
      assetsFailed = false;
      if (!coin && list.length) await setCoin(list.find((a) => a.assetId === draft.assetId) || list.find(isDefaultCoin) || list[0]);
    } catch (e) {
      if (!alive) return;
      assetsFailed = true;
      assetsError = e;
    }
    render();
  }

  async function setCoin(next) {
    const previous = coin;
    coin = next;
    draft.assetId = next.assetId;
    if (!previous || previous.blockchain !== next.blockchain) {
      // A refund address only works on its own chain.
      if (!refund.value.trim() || refund.value === draft.prefilled) {
        refund.value = '';
        draft.refund = '';
        draft.prefilled = null;
      }
      changed();
      const mine = await ownAddressOn(app, next).catch(() => null);
      if (alive && mine && !refund.value.trim() && coin === next) {
        refund.value = mine;
        draft.refund = mine;
        draft.prefilled = mine;
      }
    }
    changed();
  }

  function pickCoin() {
    if (!assets) return;
    openSheet((close, rerender) => {
      const search = h('input', { class: 'input', type: 'search', placeholder: t('Coin or chain (BTC, Tron, Solana…)'), 'aria-label': t('Search'), autocomplete: 'off', 'data-testid': 'buy-coin-search' });
      const list = h('div', { class: 'card list picker-list' });
      const row = (a) =>
        h(
          'button',
          { class: `row${coin && a.assetId === coin.assetId ? ' on' : ''}`, 'data-testid': 'buy-coin-row', 'data-asset-id': a.assetId, onclick: () => close(a) },
          coinBadge(a.assetId, a.symbol),
          h('span', { class: 'main' }, h('div', { class: 't', text: a.symbol }), h('div', { class: 's', text: a.isNative ? a.chainName : t('on {chain}', { chain: a.chainName }) })),
          a.priceUsd ? h('span', { class: 'end small', text: a.priceUsd >= 100 ? `$${a.priceUsd.toFixed(0)}` : a.priceUsd >= 1 ? `$${a.priceUsd.toFixed(2)}` : `$${a.priceUsd.toPrecision(3)}` }) : null,
        );
      const fill = () => {
        const q = search.value.trim().toLowerCase();
        const shown = assets.filter((a) => !q || a.symbol.toLowerCase().includes(q) || a.chainName.toLowerCase().includes(q) || a.blockchain.includes(q));
        const popular = shown.filter(isPopular);
        const rest = shown.filter((a) => !isPopular(a));
        put(
          list,
          ...(popular.length ? [h('p', { class: 'section-title', text: t('Most used') }), ...popular.map(row)] : []),
          ...(rest.length ? [h('p', { class: 'section-title', text: t('All coins ({count})', { count: assets.length }) }), ...rest.map(row)] : []),
          shown.length ? null : h('p', { class: 'small center pad', text: t('buybeam.my does not take "{query}". Try its ticker or its chain.', { query: search.value.trim() }) }),
        );
      };
      search.addEventListener('input', fill);
      fill();
      return [h('h2', { text: t('Pay with') }), search, list, h('button', { class: 'btn btn-text', onclick: () => close() }, t('Close'))];
    }, { label: t('Pay with') }).then((a) => {
      if (a && alive) setCoin(a);
    });
  }

  // ------------------------------------------------------------ input
  function refundError() {
    const r = refund.value.trim();
    if (!coin || !r || !coin.isEvm || EVM_ADDRESS.test(r)) return null;
    return t('{chain} addresses start with 0x and have 42 characters.', { chain: coin.chainName });
  }

  function changed() {
    const parsed = coin ? BuyBeamAmount.parse(amountInput.value, coin.decimals) : { amount: null, error: null };
    value = parsed.amount;
    amountError = parsed.error;
    orderError = null;
    walletProblem = null;
    const r = refund.value.trim();
    if (!coin || !value || !value.isPositive || !value.exact || !r || refundError()) c.requestQuote(null);
    else c.requestQuote({ asset: coin, amount: value, refundAddress: r });
    render();
  }

  function setAmount(text) {
    amountInput.value = text;
    draft.amount = text;
    changed();
  }

  // ------------------------------------------------------------ the order
  async function getAddress() {
    if (!coin || !value || busy) return;
    busy = true;
    orderError = null;
    walletProblem = null;
    render();
    try {
      const order = await c.placeOrder({ asset: coin, amount: value, refundAddress: refund.value.trim(), beamWalletId: app.record.id, newBeamAddress: newBuyAddress, quote: c.quote });
      if (!alive) return;
      app.buyDraft = null;
      app.go('buyOrder', { deposit: order.depositAddress, fresh: true }, { replace: true });
      return;
    } catch (e) {
      if (!alive) return;
      if (e instanceof BuyBeamError) orderError = e;
      else if (e instanceof WalletNotReady) walletProblem = t('Your BEAM wallet is still starting, so it cannot make an address for the BEAM yet. Try again in a moment.');
      else walletProblem = t("Beam PWA couldn't finish setting up this buy. Nothing was sent. Try again.");
    }
    busy = false;
    render();
  }

  function ctaState() {
    if (busy) return { off: t('Asking buybeam.my for a deposit address…') };
    if (assetsFailed) return { off: '' };
    if (!coin) return { off: assets === null ? t('Loading the coins buybeam.my takes…') : t('Pick the coin you pay with.') };
    if (amountError) return { off: amountError };
    if (!value || !value.isPositive) return { off: t('Enter how much {symbol} you pay.', { symbol: coin.symbol }) };
    if (!value.exact) return { off: '' };
    if (!refund.value.trim()) return { off: t('Add your {chain} address for a refund.', { chain: coin.chainName }) };
    if (refundError()) return { off: refundError() };
    if (c.quoteError) return { off: '' };
    if (c.quoting || !c.quote) return { off: t('Getting a price from buybeam.my…') };
    return { off: null };
  }

  // ------------------------------------------------------------ problems
  function problem() {
    if (!coin) return null;
    if (walletProblem) {
      return notice('warn', h('strong', { text: `${t('Nothing was sent.')} ` }), walletProblem, h('div', { class: 'btn-row prompt-actions' }, h('button', { class: 'btn btn-secondary btn-small', onclick: getAddress, 'data-testid': 'buy-wallet-retry' }, t('Try again'))));
    }
    if (value && value.isPositive && !value.exact) {
      const nearest = value.nearestExact();
      const n = notice(
        'warn',
        h('strong', { text: `${t("buybeam.my can't take exactly {amount} {symbol}.", { amount: value.text, symbol: coin.symbol })} ` }),
        nearest ? t('It would read it as a slightly different amount, and the payment would not match. {amount} {symbol} is read exactly.', { amount: nearest, symbol: coin.symbol }) : t("Beam PWA can't send buybeam.my an exact amount of {symbol}. Pick another coin.", { symbol: coin.symbol }),
        h('div', { class: 'btn-row prompt-actions' }, h('button', { class: 'btn btn-secondary btn-small', 'data-testid': 'buy-fix', onclick: () => (nearest ? setAmount(nearest) : pickCoin()) }, nearest ? t('Use {amount} {symbol}', { amount: nearest, symbol: coin.symbol }) : t('Pick another coin'))),
      );
      n.dataset.testid = 'buy-inexact';
      return n;
    }
    const e = orderError || c.quoteError;
    if (!e) return null;
    let minimum = null;
    if (e.belowMinimum && e.minimumUsd != null) {
      const price = coin.priceUsd ?? (e.orderValueUsd != null && value && value.value > 0 ? e.orderValueUsd / value.value : null);
      minimum = minimumAmount(e.minimumUsd, coin, { priceUsd: price });
    }
    const p = problemText(e, { coin, minimum });
    const fix = () => {
      if (p.fix === 'useMinimum' && minimum) setAmount(minimum);
      else if (p.fix === 'editAmount') {
        amountInput.focus();
        amountInput.select();
      } else if (p.fix === 'pickCoin') pickCoin();
      else if (p.fix === 'editRefund') refund.focus();
      else if (p.fix === 'tryAgain') {
        if (orderError) getAddress();
        else c.requote();
      }
    };
    const action =
      p.fix === 'contactSupport'
        ? h('a', { class: 'btn btn-secondary btn-small', href: buySiteUrl(), target: '_blank', rel: 'noopener noreferrer', 'data-testid': 'buy-support' }, p.fixLabel)
        : h('button', { class: 'btn btn-secondary btn-small', onclick: fix, 'data-testid': 'buy-fix' }, p.fixLabel);
    const n = notice(p.serious || e.unreachable ? 'error' : 'warn', h('strong', { text: `${p.title} ` }), p.detail || '', h('div', { class: 'btn-row prompt-actions' }, action));
    n.dataset.testid = 'buy-problem';
    n.dataset.code = e.code;
    return n;
  }

  // ------------------------------------------------------------ render
  function render() {
    if (!alive) return;
    const mine = c.orders(app.record.id);
    const open = mine.filter((o) => o.isOpen).length;
    put(
      topBox,
      mine.length
        ? h(
            'button',
            { class: 'card row dapps-entry', onclick: () => app.go('buyOrders'), 'data-testid': 'buy-your-buys' },
            h('span', { class: `ico${open ? ' wait' : ''}` }, icon(open ? 'clock' : 'activity')),
            h('span', { class: 'main' }, h('div', { class: 't', text: open ? t('Your buys ({count} in progress)', { count: open }) : t('Your buys') })),
            h('span', { class: 'chev' }, icon('chevron')),
          )
        : null,
      assetsFailed && loaderBehind()
        ? notice('warn', h('strong', { text: `${t('Finish the update first.')} ` }), t('Until it is finished this version cannot reach buybeam.my. Nothing was sent.'), h('div', { class: 'btn-row prompt-actions' }, h('button', { class: 'btn btn-primary btn-small', 'data-testid': 'buy-update-finish', onclick: () => finishUpdate() }, t('Finish now'))))
        : assetsFailed
          ? notice('error', h('strong', { text: `${t("Couldn't reach buybeam.my.")} ` }), t('This is not something you did. Nothing was sent.'), h('div', { class: 'hint', 'data-testid': 'buy-assets-why', text: whyUnreachable(assetsError) }), h('div', { class: 'btn-row prompt-actions' }, h('button', { class: 'btn btn-secondary btn-small', 'data-testid': 'buy-assets-retry', onclick: () => ((assetsFailed = false), render(), load(true)) }, t('Try again'))))
          : null,
    );

    put(coinBtn, ...(coin ? [coinBadge(coin.assetId, coin.symbol, 'small'), h('span', { class: 'coin-chip' }, h('span', { text: coin.symbol }), h('span', { class: 'chain', text: coin.chainName }))] : [h('span', { text: assets ? t('Choose') : '…' })]), icon('down'));
    const worth = coin && coin.priceUsd != null && value && value.isPositive ? `≈\u00a0${usd(value.value * coin.priceUsd)}` : '';
    const hint = c.minimumHintUsd;
    put(paySub, h('span', { 'data-testid': 'buy-worth', text: worth }), h('span', { class: 'grow right', 'data-testid': 'buy-minimum-hint', text: hint == null ? '' : t('Smallest buy right now: about {amount}', { amount: usd(hint) }) }));

    refundLabel.textContent = coin ? t("Your {chain} address, for a refund if the buy can't go through", { chain: coin.chainName }) : t("Your address, for a refund if the buy can't go through");
    refund.placeholder = coin ? t('Paste your {symbol} address', { symbol: coin.symbol }) : t('Address');
    const rErr = refundError();
    refundHint.textContent = rErr || (refund.value && refund.value === draft.prefilled ? t('Your Ethereum wallet’s address, filled in for you.') : '');
    refundHint.className = `hint${rErr ? ' bad' : ''}`;
    refund.classList.toggle('bad', Boolean(rErr));

    const q = c.quote;
    put(
      getsBox,
      h('div', { class: 'swap-label', text: t('You get') }),
      h(
        'div',
        { class: 'swap-line' },
        h('div', { class: `swap-out${q ? '' : ' muted'}`, 'data-testid': q ? 'buy-estimate' : c.quoting ? 'buy-estimate-loading' : 'buy-estimate-empty', 'data-groth': q ? String(q.beamGroth) : '', title: q ? t('About {amount}', { amount: beamText(q.beamGroth) }) : null, text: q ? `≈\u00a0${compactUnits(q.beamGroth, 8)}` : c.quoting ? '…' : '0' }),
        h('span', { class: 'asset-pick static' }, assetBadge({ id: 0 }, { size: 'small' }), h('span', { text: 'BEAM' })), // i18n-ignore: the coin's name
      ),
      h('div', { class: 'swap-sub stacked' }, h('span', { 'data-testid': 'buy-arrives-in', text: t('Arrives in your BEAM wallet') }), q && q.etaSeconds != null ? h('span', { 'data-testid': 'buy-eta', text: etaText(q.etaSeconds) }) : null),
    );

    put(problemBox, problem());
    const st = ctaState();
    cta.disabled = Boolean(st.off !== null);
    cta.textContent = coin ? t('Get a {symbol} deposit address', { symbol: coin.symbol }) : t('Get a deposit address');
    reason.textContent = st.off || '';
    reason.classList.toggle('hidden', !st.off);
  }

  amountInput.addEventListener('input', () => {
    draft.amount = amountInput.value;
    changed();
  });
  refund.addEventListener('input', () => {
    draft.refund = refund.value;
    changed();
  });
  pasteBtn.addEventListener('click', async () => {
    try {
      refund.value = (await navigator.clipboard.readText()).trim();
      draft.refund = refund.value;
      changed();
    } catch {
      refundHint.textContent = t('Press and hold in the box, then tap Paste.');
      refund.focus();
    }
  });

  const off = c.onChange(() => render());
  c.cancelQuote();
  c.resumeAll();
  c.refreshLimits();
  load();
  render();

  const wantWbeam = h(
    'button',
    {
      class: 'btn btn-text link-left',
      'data-testid': 'buy-want-wbeam',
      onclick: async () => {
        app.buyDraft = null;
        if (await hasEthWallet().catch(() => false)) app.go('ethSwap');
        else app.go('ethStart', { from: 'buy' });
      },
    },
    t('Want WBEAM on Ethereum instead?'),
  );

  const el = screen(
    {
      title: t('Buy BEAM'),
      back: () => {
        app.buyDraft = null;
        app.back(params.from === 'eth' ? 'ethSwap' : 'home');
      },
      actions: [reason, cta],
      cls: 'swap buy sticky-actions',
    },
    topBox,
    h('div', { class: 'card swap-box' }, h('div', { class: 'swap-label', text: t('You pay') }), h('div', { class: 'swap-line' }, amountInput, coinBtn), paySub),
    h('label', { class: 'field' }, h('span', { class: 'banner' }, refundLabel, pasteBtn), refund),
    refundHint,
    getsBox,
    problemBox,
    h('p', { class: 'small', 'data-testid': 'buy-footer', text: t('buybeam.my buys the BEAM and sends it to your wallet.') }),
    wantWbeam,
  );
  return {
    el,
    destroy() {
      alive = false;
      off();
      c.cancelQuote();
    },
  };
}
