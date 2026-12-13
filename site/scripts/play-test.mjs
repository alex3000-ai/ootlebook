// The /play page's chain code, run in Node (it is plain modules: the same source the bundle is made of).
// Offline: the seal vector shared with the contract, and a guess refused when its salt can't be kept.
// Online (Esmeralda, dry runs only, sends nothing): a fresh throwaway key's faucet claim, then each of the game's
// calls from that key, which the contract itself should refuse ("not the key that registered this name").
// With OOTLEBOOK_PLAY_KEY, OOTLEBOOK_PLAY_ACCOUNT and OOTLEBOOK_PLAY_NAME (a registered player's key), the five calls
// are dry-run as that player, which checks every declared write.
//   node scripts/play-test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";
import { R, claimCoins, dep, faucet, keepSeal, newSecret, play, publicKeyOf, savedSeal, sealGuess, send, walletOf } from "../play/chain.js";
import { callMethod, cbor, unhex } from "../../client/encode.mjs";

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
  await assert.rejects(sealGuess(full, () => sent++, { account: "component_" + "11".repeat(32), name: "ana", guess: 33, round: 5, stake: 100000, exists: true }), /won't keep the secret/);
  assert.equal(sent, 0);
});

test("a guess is sent only after its salt is kept, and a retry reuses that salt", { skip: !online }, async () => {
  await R.game();
  const storage = memory(), calls = [];
  const args = { account: "component_" + "11".repeat(32), name: "ana", guess: 33, round: 5, stake: 100000, exists: true };
  await sealGuess(storage, (call) => { calls.push(call); assert.ok(savedSeal(storage, 5, "ana")); }, args);
  const first = savedSeal(storage, 5, "ana");
  await sealGuess(storage, (call) => calls.push(call), { ...args, guess: 60 });
  assert.deepEqual(savedSeal(storage, 5, "ana"), first);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(first.guess, 33);
});

const outcome = async (promise) => { try { return { ok: true, ...(await promise) }; } catch (e) { return { ok: false, error: e.message }; } };

test("a fresh key's faucet claim is accepted by the network", { skip: !online }, async () => {
  const done = await claimCoins(walletOf(newSecret()), { dry: true });
  console.log(`   claim dry run: fee ${done.fee} µT`);
});

test("each game call from a fresh key reaches the contract, which refuses it", { skip: !online }, async () => {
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
  const wallet = walletOf(process.env.OOTLEBOOK_PLAY_KEY), account = process.env.OOTLEBOOK_PLAY_ACCOUNT, name = process.env.OOTLEBOOK_PLAY_NAME;
  const g = await R.game(), now = R.phaseAt(await R.currentEpoch(), g.period);
  const salt = "07".repeat(32), seal = R.sealOf(dep.hub, now.guessing, name, 50, unhex(salt));
  const exists = !!(await R.round(now.guessing));
  const mine = (await R.rounds(30)).filter((r) => r.entries.some((e) => e.name === name));
  const calls = { register: R.calls.register(account, name), join: R.calls.join(account, g.stake, { round: now.guessing, name, seal, exists }),
    reveal: R.calls.reveal({ round: now.revealing, name, guess: 50, salt }), settle: R.calls.settle(mine[0]?.number ?? now.revealing - 5),
    claim: R.calls.claim(account, { round: mine[0]?.number ?? now.revealing - 5, name, settle: true }) };
  for (const [what, call] of Object.entries(calls)) {
    const r = await outcome(play(wallet, account, call, { dry: true }));
    console.log(`   ${what}: ${r.ok ? `accepted, fee ${r.fee} µT` : r.error.slice(0, 140)}`);
  }
});
