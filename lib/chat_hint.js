// Whether this wallet has a messages @name, as last seen (per wallet, lib/wallet_scope.js: deleting the wallet
// deletes it). It lets Home leave the messages contract alone for a wallet that cannot have a name: a wallet made
// here whose Messages were never opened reads nothing on Home, so opening it costs the engine nothing.
//
// The rule itself is lib/chat_news.js watcherReads(); this file only keeps the hint.
import { store } from './store.js';
import { walletKey } from './wallet_scope.js';
import { chatKeys } from './chat_vault.js';

export const CHAT_HINT = 'chatHint';

// Every function takes the wallet's record as it was when the work began (never app.record read later): a
// switch to another wallet mid-way must not write one wallet's hint under the other's name.
const keyOf = (record) => walletKey({ record }, CHAT_HINT);

/** {named: true|false, at} for that wallet, or null when never decided. */
export async function chatHint(record) {
  try {
    const v = await store.get(keyOf(record));
    return v && typeof v.named === 'boolean' && Number.isFinite(v.at) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Remembers what was seen. A name, once seen, stays remembered: a registration not yet confirmed reads as no
 * name for a while, and must not stop the watcher (a name is never taken away from a wallet).
 */
export async function setChatHint(record, named) {
  try {
    const was = await chatHint(record);
    if (was && was.named && !named) return;
    await store.set(keyOf(record), { named: Boolean(named), at: Date.now() });
  } catch {
    /* no wallet open, or storage refused: a missing hint only means one more read */
  }
}

/** Whether Messages were ever opened for this wallet here (its sealed header exists). Nothing is unsealed. */
export async function hasChatRecords(record) {
  try {
    return record ? (await store.get(chatKeys(record.id).meta)) != null : false;
  } catch {
    return false;
  }
}
