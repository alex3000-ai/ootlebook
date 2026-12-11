#!/usr/bin/env node
// Publishes the Ootlebook template and creates its component through a local wallet daemon, recording both in
// deployments/esmeralda.json. Dry-runs by default; --live spends. Every setting is fixed forever once created.
//   PATH="$HOME/.cargo/bin:$PATH" cargo build --release --target wasm32-unknown-unknown -p ootlebook
//   node deploy/publish.mjs --account A [--stake µT] [--period E] [--live]
//   --stake is what every guess stakes (default 100000 µT, 0.1 tTARI); --period is how many epochs each phase of a
//   round lasts (default 1: on Esmeralda an epoch is about an hour and a half).
//   --create-only skips publishing and creates from the template already recorded.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { accountInfo, callFunction, cbor, parseArgs, publishTemplate, submitInstructions, TARI, usage, walletd } from "../client/tx.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PATH = join(ROOT, "deployments", "esmeralda.json");
const WASM = join(ROOT, "target/wasm32-unknown-unknown/release/ootlebook.wasm");
const { flags } = parseArgs(process.argv.slice(2));
if (!flags.account) usage(import.meta.url, "missing");
const live = flags.live === true;
const settings = { stake: BigInt(flags.stake ?? 100_000), period: BigInt(flags.period ?? 1) };

const dep = existsSync(PATH) ? JSON.parse(readFileSync(PATH, "utf8")) : {};
function save() {
  mkdirSync(dirname(PATH), { recursive: true });
  writeFileSync(PATH, JSON.stringify(dep, (_, v) => (typeof v === "bigint" ? String(v) : v), 2) + "\n");
}
const rpc = walletd();

if (!flags["create-only"]) {
  const p = await publishTemplate(rpc, { wasm: WASM, account: flags.account, live });
  if (!live) {
    console.log(`publish: dry run fee ${p.dry_run_fee} µT for a ${(readFileSync(WASM).length / 1024).toFixed(0)} KiB template. Add --live to publish and create.`);
    process.exit(0);
  }
  Object.assign(dep, { network: "esmeralda", indexer: "https://ootle-indexer-a.tari.com", template: p.template, transactions: { publish: p.transaction_id } });
  save();
  console.log(`published ${p.template} in ${p.transaction_id} (fee ${p.fee} µT)`);
}

const acct = await accountInfo(rpc, flags.account);
const r = await submitInstructions(rpc, {
  feeAccount: acct.component, signerIndex: acct.index, live, ceiling: Number(flags["max-fee"] ?? 30_000),
  instructions: [callFunction(dep.template, "new", [cbor.resource(TARI), ...Object.values(settings).map(cbor.uint)])],
});
if (!live) {
  console.log(`create: dry run fee ${r.required_fee} µT`);
  process.exit(0);
}
// The new component is the one in the result that isn't the fee account.
const text = JSON.stringify(r.result);
const component = text.match(/component_[0-9a-f]{64}/g)?.find((c) => c !== acct.component);
Object.assign(dep, { deployed: new Date().toISOString().slice(0, 10), component, payment_resource: TARI, settings });
dep.transactions.create = r.transaction_id;
save();
// Record the resources the component created, read back from the indexer.
const { game } = await import("../client/rounds.mjs");
delete dep.resources;
for (let i = 0; i < 30 && !dep.resources; i++) {
  dep.resources = await game().then((g) => g.resources, () => new Promise((ok) => setTimeout(ok, 2000)));
}
save();
console.log(`created ${component} in ${r.transaction_id} (fee ${r.fee} µT); resources ${JSON.stringify(dep.resources)}`);
