// The wallet core: the chain's own FN-DSA-512 implementation, compiled to
// WebAssembly (vendor/). The faucet signs with it and with nothing else.

import { type Core, loadCore } from "../vendor/core.mjs";
import coreModule from "../vendor/stein_wallet_core.wasm";

let core: Promise<Core> | undefined;

/** The wallet core, instantiated once. */
export function walletCore(): Promise<Core> {
  return (core ??= loadCore(coreModule));
}
