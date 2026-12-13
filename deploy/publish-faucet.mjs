#!/usr/bin/env node
// Publishes the Ootlebook faucet template and creates the faucet through a local wallet daemon on the same network,
// recording both under "faucet" in deployments/<network>.json. Dry-runs by default; --live spends. The settings are
// fixed forever. On the testnet it pays tTARI and starts empty: fill it with `node client/faucet.mjs deposit`. On
// mainnet, where stakes are play chips, it mints CHIP (chips/): TARI is real money, so there is no TARI faucet.
//   PATH="$HOME/.cargo/bin:$PATH" cargo build --release --target wasm32-unknown-unknown -p ootlebook-faucet -p ootlebook-chips
//   node deploy/publish-faucet.mjs --account A [--network esmeralda|mainnet] [--amount µ] [--per-epoch N] [--live]
//   --amount is what a claim pays: by default 1.2 tTARI on the testnet (registering and about ten rounds at the 0.1
//   stake) and 1,000 CHIP on mainnet (a hundred rounds at 10); --per-epoch caps the claims paid each epoch (default 10).
//   --create-only skips publishing and creates from the template already recorded.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { accountInfo, callFunction, cbor, parseArgs, publishTemplate, submitInstructions, usage, walletd } from "../client/tx.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INDEXERS = { esmeralda: "https://ootle-indexer-a.tari.com", mainnet: "https://indexer-a.ootle.tari.com" };
const { flags } = parseArgs(process.argv.slice(2));
if (!flags.account) usage(import.meta.url, "missing");
const network = flags.network ?? "esmeralda";
const chips = network === "mainnet";
const WASM = join(ROOT, `target/wasm32-unknown-unknown/release/${chips ? "ootlebook_chips" : "ootlebook_faucet"}.wasm`);
const indexer = INDEXERS[network] ?? usage(import.meta.url, "network");
const PATH = join(ROOT, "deployments", `${network}.json`);
const rpc = walletd();
// The wallet must be on the network the deployment is for: a publish goes wherever the wallet is.
const walletNetwork = (await rpc("settings.get", {})).network?.name;
if (walletNetwork !== network) throw new Error(`the wallet daemon is on ${walletNetwork}, not ${network}: set WALLETD_URL to the ${network} wallet`);
const live = flags.live === true;
const settings = { amount: BigInt(flags.amount ?? (chips ? 1_000_000_000 : 1_200_000)), per_epoch: BigInt(flags["per-epoch"] ?? 10) };

const dep = existsSync(PATH) ? JSON.parse(readFileSync(PATH, "utf8")) : {};
const save = () => writeFileSync(PATH, JSON.stringify(dep, (_, v) => (typeof v === "bigint" ? String(v) : v), 2) + "\n");

if (!flags["create-only"]) {
  const p = await publishTemplate(rpc, { wasm: WASM, account: flags.account, live });
  if (!live) {
    console.log(`publish: dry run fee ${p.dry_run_fee} µT for a ${(readFileSync(WASM).length / 1024).toFixed(0)} KiB template. Add --live to publish and create.`);
    process.exit(0);
  }
  dep.faucet = { template: p.template, transactions: { publish: p.transaction_id } };
  save();
  console.log(`published ${p.template} in ${p.transaction_id} (fee ${p.fee} µT)`);
}

const acct = await accountInfo(rpc, flags.account);
const r = await submitInstructions(rpc, {
  feeAccount: acct.component, signerIndex: acct.index, live, indexer, ceiling: Number(flags["max-fee"] ?? 30_000),
  instructions: [callFunction(dep.faucet.template, "new", Object.values(settings).map(cbor.uint))],
});
if (!live) {
  console.log(`create: dry run fee ${r.required_fee} µT`);
  process.exit(0);
}
// The new component is the one in the result that isn't the fee account.
const component = JSON.stringify(r.result).match(/component_[0-9a-f]{64}/g)?.find((c) => c !== acct.component);
Object.assign(dep.faucet, { deployed: new Date().toISOString().slice(0, 10), component, settings });
dep.faucet.transactions.create = r.transaction_id;
save();
// The game stakes the CHIP the chip faucet created (deploy/publish.mjs reads it here), read back from the indexer.
if (chips) {
  process.env.OOTLEBOOK_NETWORK = network;
  const { faucetState } = await import("../client/rounds.mjs");
  for (let i = 0; i < 30 && !dep.faucet.chips; i++) {
    dep.faucet.chips = await faucetState(component).then((f) => f.chips, () => new Promise((ok) => setTimeout(ok, 2000)));
  }
  save();
}
console.log(`created ${component} in ${r.transaction_id} (fee ${r.fee} µT)${chips ? `; CHIP is ${dep.faucet.chips}` : ""}`);
