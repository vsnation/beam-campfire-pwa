// App shaders: the WebAssembly programs the engine runs to build a contract
// call. A substituted shader could make the engine sign something other than
// what the screen shows, so each one is pinned by SHA-256 and size - the same
// pins the desktop app uses (lib/wallets/beam/contracts/*/..._constants.dart).
//
// - The build (tools/build.mjs) copies them from assets/beam/shaders/ into
//   shaders/, refuses any file whose bytes differ from these pins, and checks
//   that each pin here is the one the desktop's Dart file carries. They are in
//   the signed manifest like every other file.
// - The page loads a shader only when a feature first needs it (never on first
//   paint) and checks its hash again before handing it to the engine.
import { t } from './i18n.js';

export const SHADERS = Object.freeze({
  amm: Object.freeze({
    file: 'amm_app.wasm',
    sha256: '42d0f6f20237dd4a2e9fbcd912e82110a0602d3e147140fb179c3dc6bdab01ba',
    size: 38914,
    dart: 'lib/wallets/beam/contracts/dex/dex_constants.dart',
  }),
  bans: Object.freeze({
    file: 'bans_app.wasm',
    sha256: '99eb1dfb023d30c338e3c4a4c536b7695b48ca25e27f9ce5f659b6567241736d',
    size: 34666,
    dart: 'lib/wallets/beam/contracts/bans/bans_constants.dart',
  }),
  // BEAM's Anon-Vault app (bvm/Shaders/vault_anon/app.wasm at tag beam-7.5.14493, git blob
  // 3befada9, the same bytes on master): builds a payment to a name from the owner key the
  // wallet checked (user send_anon), where BANS's own pay re-reads it from the node (audit D-1).
  vaultAnon: Object.freeze({
    file: 'vault_anon_app.wasm',
    sha256: '25eb5a8d6156c02810f6bf2eae31c43d5ed25a83a029dd714204b687d92a9422',
    size: 15969,
    dart: 'lib/wallets/beam/contracts/bans/bans_constants.dart',
  }),
  airdrop: Object.freeze({
    file: 'airdrop_app.wasm',
    sha256: 'cddf4a6301f01f2045312f90e977951feaba04d1174744d768dde1c214e55c20',
    size: 12821,
    dart: 'lib/wallets/beam/contracts/airdrop/airdrop_constants.dart',
  }),
  // Airdrop v3 (contracts/v3/app.wasm, shader ID 3ed14be8…): every new batch, and claims and
  // take-backs of v3 codes. It checks the contract at the cid it is given was made from exactly
  // its contract shader. The live contract above keeps its own shader for the codes it holds.
  airdropV3: Object.freeze({
    file: 'airdrop_v3_app.wasm',
    sha256: 'a61a8577bd450e33d01f1f0a788bea943b95836cb2b3e899353bc3b2c5ee69b8',
    size: 20019,
    dart: 'lib/wallets/beam/contracts/airdrop/airdrop_v3_constants.dart',
  }),
  // Fuddle v9, the Wordle tournament (Fuddle repo v9/app.wasm at 8e86b3140, the contract shader's
  // ID 1d49c1e9…c400). Views and the player's transactions; the contract is not deployed yet
  // (lib/fuddle_id.js), so nothing loads it until then.
  fuddle: Object.freeze({
    file: 'fuddle_app.wasm',
    sha256: '52067c773a6f91b8eaadd892b133ccbf131f6df4a1c7d12b7305ff725f724e62',
    size: 59518,
    dart: 'lib/wallets/beam/contracts/fuddle/fuddle_constants.dart',
  }),
  // The Beam PWA chat (contracts/chat/app.wasm; contract e556bf67…c5fc, shader ID c015e3e5…): @names,
  // groups, the registration fee turned into BEAM/NPH liquidity. Loaded when Messages is first opened.
  chat: Object.freeze({
    file: 'chat_app.wasm',
    sha256: 'a2614a343e9ba5129c4ab83d3c8b8fd316b9ca085ff5216a71e574faff354838',
    size: 45043,
    dart: 'lib/wallets/beam/contracts/chat/chat_constants.dart',
  }),
  minter: Object.freeze({
    file: 'minter_app.wasm',
    sha256: '95b37fc5708fbad7b323d52ef32e02c40d572433251d8ab6d1e88c80ba4b0fe1',
    size: 7430,
    dart: 'lib/wallets/beam/contracts/minter/minter_constants.dart',
  }),
  // Burn: BEAM's BlackHole, which locks what it is sent where nothing can unlock it.
  blackhole: Object.freeze({
    file: 'blackhole_app.wasm',
    sha256: '98ee89c899026b1481be4202da1a26636925ffdcef8068ce18ba58eedc927e31',
    size: 3271,
    dart: 'lib/wallets/beam/contracts/burn/blackhole_constants.dart',
  }),
  // The bridge: one shader drives the four wrapped assets' pipes, the other
  // BEAM's own (reverse) pipe. Both pins live in one Dart file.
  pipe: Object.freeze({
    file: 'pipe_app.wasm',
    sha256: '6a2ca541ac14e20cdeb55f432bf3d5ee273547844bc92853f1d1282fa6f9a9c3',
    size: 7840,
    dart: 'lib/wallets/beam/contracts/bridge/pipe_constants.dart',
  }),
  pipeReverse: Object.freeze({
    file: 'pipe_reverse_app.wasm',
    sha256: '6310f8af645dc85e093ab975209a60ca1b71197d92841c78fdac70088341415e',
    size: 5876,
    dart: 'lib/wallets/beam/contracts/bridge/pipe_constants.dart',
  }),
  // BEAM's DApp Store: publishers and their dApps (BeamMW/beam-ui ui/dapps_store_app.wasm at the
  // tag the bundled dApps come from). Views only in this app; publishing is not offered.
  dappsStore: Object.freeze({
    file: 'dapps_store_app.wasm',
    sha256: '14d9d11bb0f6f66d290e7fd3d2949599867b3446e1bf3432544d87109476b95b',
    size: 9788,
    dart: 'lib/wallets/beam/contracts/dapps_store/dapps_store_constants.dart',
  }),
});

export const SHADER_DIR = 'shaders';

export class ShaderError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');

/** Throws unless `bytes` are exactly the pinned shader `key`. */
export async function verifyShader(key, bytes) {
  const pin = SHADERS[key];
  if (!pin) throw new ShaderError('unknown', `No pinned shader called ${key}.`); // i18n-ignore: an internal invariant (the keys are this module's)
  if (bytes.length !== pin.size) throw new ShaderError('mismatch', t('{file}: {size} bytes, pinned {pinned}.', { file: pin.file, size: bytes.length, pinned: pin.size }));
  const digest = hex(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  if (digest !== pin.sha256) throw new ShaderError('mismatch', t('{file} does not match its pinned hash.', { file: pin.file }));
  return bytes;
}

const cache = new Map();

/**
 * The verified bytes of shader `key` ("amm", "bans", "vaultAnon", "airdrop", "airdropV3", "fuddle", "minter",
 * "blackhole", "pipe", "pipeReverse", "dappsStore"),
 * fetched from this release on first use. Concurrent calls share one fetch;
 * a failure is not cached.
 * @returns {Promise<Uint8Array>}
 */
export function loadShader(key, { fetchImpl = globalThis.fetch } = {}) {
  if (cache.has(key)) return cache.get(key);
  const pin = SHADERS[key];
  if (!pin) return Promise.reject(new ShaderError('unknown', `No pinned shader called ${key}.`)); // i18n-ignore: an internal invariant (the keys are this module's)
  const p = (async () => {
    let r;
    try {
      r = await fetchImpl(`${SHADER_DIR}/${pin.file}`, { cache: 'no-store', credentials: 'same-origin' });
    } catch {
      throw new ShaderError('load', t('A part of the app could not be loaded. Check your connection and try again.'));
    }
    if (!r.ok) throw new ShaderError('load', t('A part of the app is missing ({file}). Reload Beam PWA.', { file: pin.file }));
    const bytes = new Uint8Array(await r.arrayBuffer());
    return verifyShader(key, bytes);
  })();
  cache.set(key, p);
  p.catch(() => cache.delete(key));
  return p;
}
