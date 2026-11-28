# The wallet core, vendored

A build of the Stein wallet core, the Rust crate in the
[stein-wallet](https://github.com/steinchain/stein-wallet) repository (`wasm/`),
and its JavaScript caller:

- `stein_wallet_core.wasm`: `public/stein_wallet_core.wasm` from stein-wallet
  `09cc3e0`. sha256
  `d7b6e7c56f771c0a3352d1d3cf3fa78846b66a40fd1e16e675a6b93d25696480`.
- `core.mjs`, `core.d.mts`: `lib/stein/` from the same commit.

The faucet signs with it and with nothing else. The chain's rule is one FN-DSA
implementation, `fn-dsa` 0.4.0; the wallet core is that implementation,
compiled to WebAssembly. Do not add another signature library here.

To update: copy the three files from stein-wallet and change the commit and
hash above.
