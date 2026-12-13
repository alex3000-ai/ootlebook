#!/usr/bin/env node
// The Ootlebook faucet: free tTARI for anyone new, enough to register and play about ten Ootlebook rounds.
//   node client/faucet.mjs status
//   node client/faucet.mjs claim --account A [--live]
//        this account key's one claim. The fee comes out of the claim, so A may hold nothing and need not be on
//        the chain yet. At most a few claims are paid each epoch (about an hour).
//   node client/faucet.mjs deposit --account A <µT> [--live]      top the faucet up: anyone may
//
// Environment: WALLETD_URL (default http://127.0.0.1:5100/json_rpc), WALLETD_TOKEN or WALLETD_TOKEN_FILE,
// OOTLEBOOK_NETWORK (which ../deployments/<network>.json names the faucet), OOTLEBOOK_FAUCET, OOTLE_INDEXER.
// Writes are dry runs unless --live. --max-fee raises the fee ceiling (default 15000 µT).

import { fileURLToPath } from "node:url";
import { currentEpoch, deployment, indexer } from "./rounds.mjs";
import { accountInfo, callMethod, callMethodWs, cbor, parseArgs, report, run, submitInstructions, toWorkspace, usage, walletd, withdrawTari } from "./tx.mjs";

const hexOf = (v) => (v?.["@cbor"] === "bytes" ? v.hex : v?.["@cbor"] === "tag" ? hexOf(v.value) : null);
const tari = (µT) => `${µT / 1e6} tTARI`;

/** The faucet's state, read from the indexer: [vault, receipts, amount, per_epoch, epoch, claims_in_epoch]. */
export async function faucetState(faucet) {
  const s = (await indexer(`/substates/${faucet}`))?.state?.up?.substate?.Component?.body?.state;
  if (!Array.isArray(s) || s.length !== 6) throw new Error(`${faucet} is not an Ootlebook faucet`);
  const vault = (await indexer(`/substates/vault_${hexOf(s[0])}`))?.state?.up?.substate?.Vault;
  return {
    receipts: hexOf(s[1]), amount: Number(s[2]), perEpoch: Number(s[3]), epoch: Number(s[4]), claimsInEpoch: Number(s[5]),
    balance: Number(vault?.resource_container?.Stealth?.revealed_amount ?? 0),
  };
}

/** The faucet's address: OOTLEBOOK_FAUCET, or the one in this network's deployments file. */
export function faucetAddress() {
  const faucet = process.env.OOTLEBOOK_FAUCET || deployment().faucet?.component;
  if (!faucet) throw new Error("this network has no Ootlebook faucet yet (none in its deployments file, and OOTLEBOOK_FAUCET isn't set)");
  return faucet;
}

/** Whether `key` has used its one claim. `f` is faucetState's answer. */
export const hasClaimed = async (f, key) => !!(await indexer(`/substates/nft_${f.receipts}_uuid_${key}`));

/**
 * A claim happens wholly in the fee phase: claim, put the coins in the account (creating it if new), pay the fee
 * from them. walletd looks up every component a call names and fails on one not on the chain yet, so a new account
 * is reached through the workspace.
 */
export function claimFeeInstructions(faucet, { component, key, exists }, maxFee) {
  const payFee = callMethod(component, "pay_fee", [cbor.uint(maxFee)]);
  if (!exists) payFee.CallMethod.call = { Workspace: 1 };
  return [
    callMethod(faucet, "claim", []),
    toWorkspace(0),
    { CreateAccount: { owner_public_key: key, owner_rule: null, access_rules: null, bucket_workspace_id: { id: 0, offset: null } } },
    toWorkspace(1),
    payFee,
  ];
}

/** Claims for walletd account `name`, after checking the faucet would pay it. */
export async function claim(rpc, faucet, name, { live, ceiling }) {
  const f = await faucetState(faucet);
  const me = await accountInfo(rpc, name);
  if (await hasClaimed(f, me.key)) throw new Error(`"${name}"'s key has already claimed: the faucet pays one claim per key. Use an account with another key, or ask another player for tTARI`);
  if (f.balance < f.amount) throw new Error(`the faucet holds ${tari(f.balance)}, less than a claim of ${tari(f.amount)}: it needs a top-up (anyone may: node faucet.mjs deposit). Ask another player for tTARI meanwhile`);
  if ((await currentEpoch()) === f.epoch && f.claimsInEpoch >= f.perEpoch) throw new Error(`this epoch's ${f.perEpoch} claims are used up: try again in about an hour, when the next epoch starts`);
  const exists = (await indexer(`/substates/${me.component}`)) !== null;
  return submitInstructions(rpc, {
    signerIndex: me.index, instructions: [], live, ceiling, indexer: deployment().indexer,
    feeInstructions: (maxFee) => claimFeeInstructions(faucet, { ...me, exists }, maxFee),
  });
}

async function main() {
  const { flags, args } = parseArgs(process.argv.slice(2));
  const cmd = args.shift();
  if (!["status", "claim", "deposit"].includes(cmd)) usage(import.meta.url, cmd);
  const faucet = faucetAddress();
  const live = flags.live === true, ceiling = Number(flags["max-fee"] ?? 15_000);
  if (cmd === "status") {
    const f = await faucetState(faucet);
    const used = (await currentEpoch()) === f.epoch ? f.claimsInEpoch : 0;
    console.log(`Ootlebook faucet ${faucet}`);
    console.log(`holds ${tari(f.balance)}: ${Math.floor(f.balance / f.amount)} claims of ${tari(f.amount)}, one per key; ${f.perEpoch - used} of ${f.perEpoch} left this epoch`);
    return;
  }
  if (typeof flags.account !== "string") throw new Error(`${cmd} needs --account A (a walletd account)`);
  const rpc = walletd();
  if (cmd === "claim") {
    const r = await claim(rpc, faucet, flags.account, { live, ceiling });
    report(r, `claim for ${flags.account}`);
    if (!r.dry_run) console.log(`Next: node client/cli.mjs register --account ${flags.account} <name>`);
    return;
  }
  const amount = /^\d+$/.test(args[0] ?? "") ? Number(args[0]) : 0;
  if (!amount) throw new Error("deposit <µT>: a whole number of µT, from the account's revealed tTARI");
  const me = await accountInfo(rpc, flags.account);
  report(await submitInstructions(rpc, {
    feeAccount: me.component, signerIndex: me.index, live, ceiling, indexer: deployment().indexer,
    instructions: [...withdrawTari(me.component, amount), callMethodWs(faucet, "deposit", [{ ws: 0 }])],
  }), `deposit ${tari(amount)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await run(main);
