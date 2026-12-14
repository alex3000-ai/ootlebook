// The /play page's chain code, run in Node (it is plain modules: the same source the bundle is made of).
// Offline: the seal vector shared with the contract, a guess refused when its salt can't be kept, and the plain-words
// working and "you vs the bots" tallies.
// Online (dry runs only, sends nothing; the network is OOTLEBOOK_NETWORK, esmeralda unless mainnet): on the testnet a
// fresh throwaway key's faucet claim, then each of the game's calls from that key, which the contract itself should
// refuse ("not the key that registered this name"). Mainnet has no TARI faucet, so a fresh key can't pay for a dry run there.
// With OOTLEBOOK_PLAY_KEY, OOTLEBOOK_PLAY_ACCOUNT and OOTLEBOOK_PLAY_NAME (a registered player's key), the five calls
// (and on mainnet the chip claim, if the key hasn't made it) are dry-run as that player, which checks every declared write.
//   node scripts/play-test.mjs        OOTLEBOOK_NETWORK=mainnet node scripts/play-test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";
import { R, account, chips, claimChips, claimCoins, dep, faucet, newSecret, play, publicKeyOf, savedSeal, sealGuess, send, walletOf } from "../play/chain.js";
import { versus, working } from "../play/record.js";
import { unhex } from "../../client/encode.mjs";

const SEAL_VECTOR = "aea5a770ddafd06cad25a8d174f1746d09103a97e71cbb7a7f832f9b9dcdc7ff"; // template tests/rounds.rs
const online = !process.env.OFFLINE;
const memory = () => { const m = new Map(); return { get length() { return m.size; }, key: (i) => [...m.keys()][i], getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) }; };

test("a seal is the contract's seal", () => {
  const hub = "component_" + "00".repeat(31) + "01";
  assert.equal(R.sealOf(hub, 42, "alice", 33, new Uint8Array(32).fill(7)), SEAL_VECTOR);
});

test("a guess whose salt can't be kept is not sent", async () => {
  const full = { ...memory(), setItem() { throw new Error("quota"); } };
  let sent = 0;
  await assert.rejects(sealGuess(full, () => sent++, { payer: "component_" + "11".repeat(32), name: "ana", guess: 33, round: 5, stake: 100000, exists: true }), /won't keep the secret/);
  assert.equal(sent, 0);
});

test("a guess is sent only after its salt is kept, and a retry reuses that salt", { skip: !online }, async () => {
  await R.game();
  const storage = memory(), calls = [];
  const args = { payer: "component_" + "11".repeat(32), name: "ana", guess: 33, round: 5, stake: 100000, exists: true };
  await sealGuess(storage, (call) => { calls.push(call); assert.ok(savedSeal(storage, 5, "ana")); }, args);
  const first = savedSeal(storage, 5, "ana");
  await sealGuess(storage, (call) => calls.push(call), { ...args, guess: 60 });
  assert.deepEqual(savedSeal(storage, 5, "ana"), first);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(first.guess, 33);
});

const outcome = async (promise) => { try { return { ok: true, ...(await promise) }; } catch (e) { return { ok: false, error: e.message }; } };

test("a fresh key's faucet claim is accepted by the network", { skip: !online || !!chips }, async () => {
  const done = await claimCoins(walletOf(newSecret()), { dry: true });
  console.log(`   claim dry run: fee ${done.fee} µT`);
});

test("each game call from a fresh key reaches the contract, which refuses it", { skip: !online || !!chips }, async () => {
  const wallet = walletOf(newSecret()), key = await publicKeyOf(wallet);
  const g = await R.game(), now = R.phaseAt(await R.currentEpoch(), g.period);
  const recent = await R.rounds(4), settled = recent.find((r) => r.prize !== null);
  const name = recent.flatMap((r) => r.entries)[0].name;
  const claimFee = (maxFee) => R.claimFeeInstructions(faucet, { component: null, key, exists: false }, maxFee);
  const s = (await R.indexer(`/substates/${dep.hub}`)).state.up.substate.Component.body.state, f = await R.faucetState(faucet);
  const fs = (await R.indexer(`/substates/${faucet}`)).state.up.substate.Component.body.state;
  const vault = (v) => `vault_${R.hexOf(v)}`;
  const inputs = [{ id: faucet, write: true }, { id: vault(fs[0]), write: true }, { id: `resource_${f.receipts}`, write: true }, "resource_" + "01".repeat(32),
    { id: dep.hub, write: true }, { id: g.resources.players, write: true }, { id: g.resources.rounds, write: true }, { id: vault(s[4]), write: true }, { id: vault(s[2].at(-1)), write: true }];
  // the account the claim will create is the one named in its own dry run
  const probe = await send(wallet, { feeInstructions: claimFee, instructions: [], inputs: inputs.slice(0, 4) }, { dry: true });
  const created = probe.events.find((e) => e.topic === "std.component.created" && e.substate_id !== faucet).substate_id;
  const exists = !!(await R.round(now.guessing));
  const expected = [
    ["join", R.calls.join(created, g.stake, { round: now.guessing, name, seal: "07".repeat(32), exists }), /only the key that registered this name/],
    ["reveal", R.calls.reveal({ round: now.revealing, name, guess: 50, salt: "07".repeat(32) }), /only the key that registered this name|not in this round|no such/],
    ["settle", R.calls.settle(settled.number), /already settled/],
    ["claim", R.calls.claim(created, { round: settled.number, name, settle: false }), /only the key that registered this name/],
  ];
  for (const [what, call, refusal] of expected) {
    const r = await outcome(send(wallet, { feeInstructions: claimFee, instructions: call.instructions, inputs: [...inputs, ...call.inputs] }, { dry: true }));
    console.log(`   ${what}: ${r.ok ? "accepted?!" : r.error.slice(0, 110)}`);
    assert.match(r.error ?? "", refusal, `${what} should be refused by the contract itself`);
  }
});

test("the five calls dry-run as a registered player (every declared write)", { skip: !online || !process.env.OOTLEBOOK_PLAY_KEY }, async () => {
  const wallet = walletOf(process.env.OOTLEBOOK_PLAY_KEY), mineAccount = process.env.OOTLEBOOK_PLAY_ACCOUNT, name = process.env.OOTLEBOOK_PLAY_NAME;
  const owned = await account(mineAccount);
  assert.equal(owned?.owner, await publicKeyOf(wallet), "the account is the key's own");
  if (chips && !(await R.hasClaimed(await R.faucetState(faucet), await publicKeyOf(wallet)))) {
    const r = await outcome(claimChips(wallet, mineAccount, { dry: true }));
    console.log(`   chip claim: ${r.ok ? `accepted, fee ${r.fee} µT` : r.error.slice(0, 140)}`);
  }
  const g = await R.game(), now = R.phaseAt(await R.currentEpoch(), g.period);
  const salt = "07".repeat(32), seal = R.sealOf(dep.hub, now.guessing, name, 50, unhex(salt));
  const exists = !!(await R.round(now.guessing));
  const mine = (await R.rounds(30)).filter((r) => r.entries.some((e) => e.name === name));
  const calls = { register: R.calls.register(mineAccount, name), join: R.calls.join(mineAccount, g.stake, { round: now.guessing, name, seal, exists }),
    reveal: R.calls.reveal({ round: now.revealing, name, guess: 50, salt }), settle: R.calls.settle(mine[0]?.number ?? now.revealing - 5),
    claim: R.calls.claim(mineAccount, { round: mine[0]?.number ?? now.revealing - 5, name, settle: true }) };
  for (const [what, call] of Object.entries(calls)) {
    const r = await outcome(play(wallet, mineAccount, call, { dry: true }));
    console.log(`   ${what}: ${r.ok ? `accepted, fee ${r.fee} µT` : r.error.slice(0, 140)}`);
  }
});

const entry = (name, guess) => ({ name, guess });
const round = (number, phase, entries) => ({ number, phase, entries });
const near = (a, b) => Math.abs(a - b) < 1e-9;

test("a finished round is explained in plain words, with the two-thirds working", () => {
  const finished = round(1, "finished", [entry("a", 20), entry("b", 40), entry("c", 60), entry("d", null)]);
  assert.equal(working(finished), "The opened guesses were 20, 40 and 60. Their average is 40 and two-thirds of that is 26.7, so 20 was closest (6.7 away).");
  assert.match(working(round(1, "finished", [entry("a", null)])), /Nobody opened a guess/);
  assert.match(working(round(1, "finished", [entry("a", 30), entry("b", 30)])), /so 30 were closest/);
});

test("you vs the bots counts the rounds a player opened a guess in once reveals are over, and works out the winner from the guesses", () => {
  const rounds = [
    round(4, "settled", [entry("me", 30), entry("bot", 60)]), // target 30: me
    round(3, "finished", [entry("me", 10), entry("bot", 6), entry("lone", 0)]), // target 3.56: bot
    round(2, "settled", [entry("me", null), entry("bot", 20), entry("lone", 20)]), // a tie: both
    round(1, "revealing", [entry("me", 33), entry("bot", 30)]), // reveals not over: not counted
  ];
  const [me, bot, none] = versus(rounds, ["me", "bot", "nobody"]);
  assert.deepEqual([me.played, me.wins], [2, 1]);
  assert.ok(near(me.away, (0 + (10 - 32 / 9)) / 2), me.away);
  assert.deepEqual([bot.played, bot.wins], [3, 2]);
  assert.ok(near(bot.away, (30 + (6 - 32 / 9) + (20 - 40 / 3)) / 3), bot.away);
  assert.deepEqual(none, { name: "nobody", played: 0, wins: 0, away: null });
});
