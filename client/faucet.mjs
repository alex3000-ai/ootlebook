#!/usr/bin/env node
// The Ootlebook faucet: free coins to stake, for anyone new. On the testnet it pays tTARI, enough to register and play
// about ten rounds; on mainnet it mints play chips (CHIP), worth nothing, and you pay the fees in your own TARI.
//   node client/faucet.mjs status
//   node client/faucet.mjs claim --account A [--live]
//        this account key's one claim. On the testnet the fee comes out of the claim, so A may hold nothing and need
//        not be on the chain yet; on mainnet A pays it from revealed TARI. At most a few claims are paid each epoch.
//   node client/faucet.mjs deposit --account A <µT> [--live]      top the testnet's faucet up: anyone may
//
// Environment: WALLETD_URL (default http://127.0.0.1:5100/json_rpc), WALLETD_TOKEN or WALLETD_TOKEN_FILE,
// OOTLEBOOK_NETWORK (which ../deployments/<network>.json names the faucet), OOTLEBOOK_FAUCET, OOTLE_INDEXER.
// Writes are dry runs unless --live. --max-fee raises the fee ceiling (default 15000 µT).

import { fileURLToPath } from "node:url";
import { claimFeeInstructions, currentEpoch, deployment, faucetState, hasClaimed, indexer } from "./rounds.mjs";
import { accountInfo, callMethod, callMethodWs, depositReturned, parseArgs, report, run, submitInstructions, usage, walletd, withdraw } from "./tx.mjs";

export { claimFeeInstructions, faucetState, hasClaimed };
const coin = (f) => (f.chips ? "CHIP" : "tTARI");
const coins = (µ, f) => `${µ / 1e6} ${coin(f)}`;

/** The faucet's address: OOTLEBOOK_FAUCET, or the one in this network's deployments file. */
export function faucetAddress() {
  const faucet = process.env.OOTLEBOOK_FAUCET || deployment().faucet?.component;
  if (!faucet) throw new Error("this network has no Ootlebook faucet yet (none in its deployments file, and OOTLEBOOK_FAUCET isn't set)");
  return faucet;
}

/** Claims for walletd account `name`, after checking the faucet would pay it. */
export async function claim(rpc, faucet, name, { live, ceiling }) {
  const f = await faucetState(faucet);
  const me = await accountInfo(rpc, name);
  if (await hasClaimed(f, me.key)) throw new Error(`"${name}"'s key has already claimed: the faucet pays one claim per key. Use an account with another key, or ask another player for ${coin(f)}`);
  if (f.balance < f.amount) throw new Error(`the faucet holds ${coins(f.balance, f)}, less than a claim of ${coins(f.amount, f)}: it needs a top-up (anyone may: node faucet.mjs deposit). Ask another player for tTARI meanwhile`);
  if ((await currentEpoch()) === f.epoch && f.claimsInEpoch >= f.perEpoch) throw new Error(`this epoch's ${f.perEpoch} claims are used up: try again when the next epoch starts (on the testnet in about an hour, on mainnet in about 20 minutes)`);
  const send = { signerIndex: me.index, live, ceiling, indexer: deployment().indexer };
  // Chips can't pay fees, so a chip claim is an ordinary call paid from the account's own TARI.
  if (f.chips) return submitInstructions(rpc, { ...send, feeAccount: me.component, instructions: [callMethod(faucet, "claim", []), ...depositReturned(me.component)] });
  const exists = (await indexer(`/substates/${me.component}`)) !== null;
  return submitInstructions(rpc, { ...send, instructions: [], feeInstructions: (maxFee) => claimFeeInstructions(faucet, { ...me, exists }, maxFee) });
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
    const left = `one per key; ${f.perEpoch - used} of ${f.perEpoch} left this epoch`;
    console.log(f.chips ? `mints ${coins(f.amount, f)} a claim (${f.chips}), ${left}` : `holds ${coins(f.balance, f)}: ${Math.floor(f.balance / f.amount)} claims of ${coins(f.amount, f)}, ${left}`);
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
    instructions: [...withdraw(me.component, amount), callMethodWs(faucet, "deposit", [{ ws: 0 }])],
  }), `deposit ${amount / 1e6} tTARI`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await run(main);
