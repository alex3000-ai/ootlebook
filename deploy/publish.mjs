#!/usr/bin/env node
// Publishes the Ootlebook template and creates its component through a local wallet daemon on the same network,
// recording both in deployments/<network>.json. Dry-runs by default; --live spends. Every setting is fixed forever.
//   PATH="$HOME/.cargo/bin:$PATH" cargo build --release --target wasm32-unknown-unknown -p ootlebook
//   node deploy/publish.mjs --account A [--network esmeralda|mainnet] [--stake µ] [--period E] [--live]
//   --stake is what every guess stakes; --period is how many epochs each phase of a round lasts. On the testnet stakes
//   are tTARI (default 0.1) and a phase one epoch (about an hour). On mainnet stakes are the play chips of its faucet,
//   never TARI (create the faucet first: publish-faucet.mjs); by default 10 CHIP, and three ~20-minute epochs a phase.
//   --create-only skips publishing and creates from the template already recorded.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { accountInfo, callFunction, cbor, parseArgs, publishTemplate, submitInstructions, TARI, usage, walletd } from "../client/tx.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INDEXERS = { esmeralda: "https://ootle-indexer-a.tari.com", mainnet: "https://indexer-a.ootle.tari.com" };
const WASM = join(ROOT, "target/wasm32-unknown-unknown/release/ootlebook.wasm");
const { flags } = parseArgs(process.argv.slice(2));
if (!flags.account) usage(import.meta.url, "missing");
const network = flags.network ?? "esmeralda";
const indexer = INDEXERS[network] ?? usage(import.meta.url, "network");
const PATH = join(ROOT, "deployments", `${network}.json`);
const rpc = walletd();
// The wallet must be on the network the deployment is for: a publish goes wherever the wallet is.
const walletNetwork = (await rpc("settings.get", {})).network?.name;
if (walletNetwork !== network) throw new Error(`the wallet daemon is on ${walletNetwork}, not ${network}: set WALLETD_URL to the ${network} wallet`);
const live = flags.live === true;
const mainnet = network === "mainnet";
const settings = { stake: BigInt(flags.stake ?? (mainnet ? 10_000_000 : 100_000)), period: BigInt(flags.period ?? (mainnet ? 3 : 1)) };

const dep = existsSync(PATH) ? JSON.parse(readFileSync(PATH, "utf8")) : {};
const payment = mainnet ? dep.faucet?.chips : TARI;
if (!payment) throw new Error("mainnet stakes play chips, never TARI: create the chip faucet first (deploy/publish-faucet.mjs --network mainnet)");
function save() {
  mkdirSync(dirname(PATH), { recursive: true });
  writeFileSync(PATH, JSON.stringify(dep, (_, v) => (typeof v === "bigint" ? String(v) : v), 2) + "\n");
}

if (!flags["create-only"]) {
  const p = await publishTemplate(rpc, { wasm: WASM, account: flags.account, live });
  if (!live) {
    console.log(`publish: dry run fee ${p.dry_run_fee} µT for a ${(readFileSync(WASM).length / 1024).toFixed(0)} KiB template. Add --live to publish and create.`);
    process.exit(0);
  }
  Object.assign(dep, { network, indexer, template: p.template, transactions: { publish: p.transaction_id } });
  save();
  console.log(`published ${p.template} in ${p.transaction_id} (fee ${p.fee} µT)`);
}

const acct = await accountInfo(rpc, flags.account);
const r = await submitInstructions(rpc, {
  feeAccount: acct.component, signerIndex: acct.index, live, indexer, ceiling: Number(flags["max-fee"] ?? 30_000),
  instructions: [callFunction(dep.template, "new", [cbor.resource(payment), ...Object.values(settings).map(cbor.uint)])],
});
if (!live) {
  console.log(`create: dry run fee ${r.required_fee} µT`);
  process.exit(0);
}
// The new component is the one in the result that isn't the fee account.
const text = JSON.stringify(r.result);
const component = text.match(/component_[0-9a-f]{64}/g)?.find((c) => c !== acct.component);
Object.assign(dep, { deployed: new Date().toISOString().slice(0, 10), component, payment_resource: payment, settings });
dep.transactions.create = r.transaction_id;
// A redeploy's old resources would fail the client's check against the new component, so drop them first.
delete dep.resources;
save();
// Record the resources the component created, read back from the indexer.
process.env.OOTLEBOOK_NETWORK = network;
const { game } = await import("../client/rounds.mjs");
for (let i = 0; i < 30 && !dep.resources; i++) {
  dep.resources = await game().then((g) => g.resources, () => new Promise((ok) => setTimeout(ok, 2000)));
}
save();
console.log(`created ${component} in ${r.transaction_id} (fee ${r.fee} µT); resources ${JSON.stringify(dep.resources)}`);
