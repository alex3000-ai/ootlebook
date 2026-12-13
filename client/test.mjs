import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HUB = "component_" + "ab".repeat(32);
const RES = { players: "resource_" + "01".repeat(32), rounds: "resource_" + "02".repeat(32) };

// The client reads its deployment from a file; point it at a made-up one, and keep seals in a scratch folder.
const dir = mkdtempSync(join(tmpdir(), "ootlebook-"));
writeFileSync(join(dir, "dep.json"), JSON.stringify({ component: HUB, resources: RES }));
process.env.OOTLEBOOK_DEPLOYMENT = join(dir, "dep.json");
process.env.OOTLEBOOK_SEALS = join(dir, "seals");
const R = await import("./rounds.mjs");

test("seals match the template's: the engine tests pin the same vector", () => {
  const hub = "component_" + "00".repeat(31) + "01";
  assert.equal(R.sealOf(hub, 42, "alice", 33, Buffer.alloc(32, 7)), "aea5a770ddafd06cad25a8d174f1746d09103a97e71cbb7a7f832f9b9dcdc7ff");
  assert.notEqual(R.sealOf(hub, 42, "bob", 33, Buffer.alloc(32, 7)), R.sealOf(hub, 42, "alice", 33, Buffer.alloc(32, 7)));
});

test("names and guesses follow the template's rules", () => {
  for (const ok of ["ab", "opencodeagent", "a-b_9", "x".repeat(32)]) assert.ok(R.validName(ok), ok);
  for (const bad of ["a", "Alice", "-ab", "a.b", "x".repeat(33), undefined]) assert.ok(!R.validName(bad), String(bad));
  for (const ok of ["0", "33", "100"]) assert.ok(R.validGuess(ok), ok);
  for (const bad of ["101", "-1", "4.5", "", "1e2"]) assert.ok(!R.validGuess(bad), bad);
});

test("phases: round r takes guesses while epoch / period is r, reveals while it is r + 1", () => {
  assert.deepEqual(R.phaseAt(13794, 1), { guessing: 13794, revealing: 13793, ends: 13795 });
  assert.deepEqual(R.phaseAt(101, 3), { guessing: 33, revealing: 32, ends: 102 });
  assert.deepEqual(R.phaseAt(102, 3), { guessing: 34, revealing: 33, ends: 105 });
});

test("the target is two-thirds of the average of the revealed guesses only", () => {
  const e = (guess) => ({ guess });
  assert.equal(R.target({ entries: [e(30), e(60), e(90)] }), 40);
  assert.equal(R.target({ entries: [e(30), e(null)] }), 20);
  assert.equal(R.target({ entries: [e(null)] }), null);
});

test("winners are picked as the template does: closest to the target, ties share, unrevealed don't count", () => {
  const r = (...guesses) => ({ entries: guesses.map((guess, i) => ({ name: `p${i}`, guess })) });
  assert.deepEqual(R.winners(r(30, 60, 90)), ["p0"]);
  assert.deepEqual(R.winners(r(50, 50, 50)), ["p0", "p1", "p2"]);
  assert.deepEqual(R.winners(r(0, null, 100)), ["p0"]);
  assert.deepEqual(R.winners(r(10, 30)), ["p0"]); // target 13.33
  assert.deepEqual(R.winners(r(null)), []);
});

test("counter replies best to the others' latest revealed guesses, ignoring its own", () => {
  const r = (...es) => ({ entries: es.map(([name, guess]) => ({ name, guess })) });
  // Newest first: bob's 33 is his latest; carol's sealed guess doesn't count, so her 15 from before does.
  const recent = [r(["me", 40], ["bob", 33], ["carol", null]), r(["bob", 90], ["carol", 15], ["dave", 22])];
  assert.equal(R.counterGuess(recent, "me"), 14); // 2 × 70 / (3 × 3 + 1)
  assert.equal(R.counterGuess([r(["me", 50])], "me"), 33);
  assert.equal(R.counterGuess([], "me"), 33);
});

test("each call declares the round it writes and the player card it reads", async () => {
  const fetchReal = globalThis.fetch;
  // Just enough of the component's substate for the client to learn its resources.
  const tagged = (r) => ({ "@cbor": "tag", value: { "@cbor": "bytes", hex: r.slice(9) } });
  const state = [tagged(RES.players), tagged(RES.rounds), [], 7, null, 0, 100000, 1, 300000];
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ state: { up: { substate: { Component: { body: { state } } } } } }) });
  try {
    assert.deepEqual(await R.game(), { resources: RES, last_round: 7, jackpot: 0, stake: 100000, period: 1, forfeited: 300000 });
  } finally {
    globalThis.fetch = fetchReal;
  }
  const player = "nft_" + "01".repeat(32) + "_str_alice";
  const round = { id: "nft_" + "02".repeat(32) + "_u64_7", write: true };
  const account = "component_" + "cc".repeat(32);
  const seal = "11".repeat(32);
  assert.deepEqual(R.calls.join(account, 100000, { round: 7, name: "alice", seal, exists: true }).inputs, [player, round]);
  assert.deepEqual(R.calls.join(account, 100000, { round: 7, name: "alice", seal, exists: false }).inputs, [player]);
  assert.deepEqual(R.calls.reveal({ round: 7, name: "alice", guess: 5, salt: seal }).inputs, [player, round]);
  assert.deepEqual(R.calls.settle(7).inputs, [round]);
  assert.deepEqual(R.calls.claim(account, { round: 7, name: "alice", settle: true }).inputs, [player, round]);
  // A Hash32 argument is a CBOR byte string; the stake comes from the workspace.
  const join_ = R.calls.join(account, 100000, { round: 7, name: "alice", seal, exists: true }).instructions.at(-1).CallMethod;
  assert.equal(join_.method, "join");
  assert.deepEqual(join_.args.slice(2), [{ Literal: "5820" + seal }, { Workspace: { id: 0, offset: null } }]);
  assert.deepEqual(R.calls.claim(account, { round: 7, name: "alice", settle: true }).instructions.map((i) => i.CallMethod?.method).filter(Boolean), ["settle", "claim", "deposit"]);
  // The stake is drawn in the game's payment resource: play chips on mainnet.
  const chip = "resource_" + "c4".repeat(32);
  writeFileSync(process.env.OOTLEBOOK_DEPLOYMENT, JSON.stringify({ component: HUB, resources: RES, payment_resource: chip }));
  const [withdraw] = R.calls.join(account, 10_000_000, { round: 7, name: "alice", seal, exists: false }).instructions;
  writeFileSync(process.env.OOTLEBOOK_DEPLOYMENT, JSON.stringify({ component: HUB, resources: RES }));
  assert.deepEqual([withdraw.CallMethod.method, withdraw.CallMethod.args[0]], ["withdraw", { Literal: Buffer.from(cbor.resource(chip)).toString("hex") }]);
});

test("saved salts are readable only by their owner", () => {
  R.keepSeal(HUB, { round: 7, name: "alice", guess: 5, salt: "22".repeat(32) });
  assert.deepEqual(R.savedSeal(HUB, 7, "alice"), { round: 7, name: "alice", guess: 5, salt: "22".repeat(32) });
  assert.equal(R.savedSeal(HUB, 8, "alice"), null);
  assert.equal(R.savedSeals(HUB).length, 1);
  const folder = join(dir, "seals", "ab".repeat(32));
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  assert.equal(statSync(join(folder, "7.alice.json")).mode & 0o777, 0o600);
});

import { accountInfo, balances, callMethod, cbor, explain, feeWithMargin, parseArgs, rejection, revealFunds, submitInstructions, TARI, walletd } from "./tx.mjs";
const h = (b) => Buffer.from(b).toString("hex");

test("CBOR arguments match what walletd's manifest compiler produced on Esmeralda", () => {
  assert.equal(h(cbor.uint(1_000_000)), "1a000f4240");
  assert.equal(h(cbor.uint(6447)), "19192f");
  assert.equal(h(cbor.text("opencodeagent")), "6d6f70656e636f64656167656e74");
  assert.equal(h(cbor.component("component_" + "ab".repeat(32))), "d880" + "5820" + "ab".repeat(32));
  assert.equal(h(cbor.null()), "f6");
  assert.equal(h(cbor.array([cbor.component("component_" + "01".repeat(32)), cbor.uint(7)])), "82d8805820" + "01".repeat(32) + "07");
  assert.equal(h(cbor.text('⬡ "q"')), "67" + h(Buffer.from('⬡ "q"'))); // 7 UTF-8 bytes
  assert.deepEqual(callMethod("component_" + "00".repeat(32), "post", [cbor.text("hi")]).CallMethod.args, [{ Literal: "626869" }]);
});

test("resource arguments carry tag 131", () => {
  assert.equal(h(cbor.resource("resource_" + "01".repeat(32))), "d883" + "5820" + "01".repeat(32));
});

test("rejection finds a failure anywhere in a result, and nothing in a success", () => {
  assert.equal(rejection({ result: { finalize: { result: { Accept: {} } } } }), null);
  assert.equal(rejection({ result: { Reject: { ExecutionFailure: "Panic: invalid owner signature" } } }), "Panic: invalid owner signature");
  assert.equal(rejection({ a: [{ AcceptFeeRejectRest: [0, { ExecutionFailure: { message: "fee too low" } }] }] }), "fee too low");
});

/** submitInstructions against a fake walletd and indexer. */
async function fakeSubmit({ fee = 4000, outcome = { Accept: {} }, ceiling, live = true } = {}) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, maxFee: params?.transaction?.V1?.fee_instructions?.[0], network: params?.transaction?.V1?.network, maxEpoch: params?.transaction?.V1?.max_epoch });
    if (method === "transactions.submit_dry_run") return { required_fees: fee, result: outcome };
    if (method === "transactions.submit") return { transaction_id: "t1" };
    return { status: "Accepted", final_fee: fee };
  };
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => ({ network: "esmeralda", network_byte: 38, epoch: 100 }) });
  try {
    return { result: await submitInstructions(rpc, { feeAccount: "component_" + "aa".repeat(32), signerIndex: 0, instructions: [], live, ceiling }), calls };
  } catch (e) {
    return { error: e, calls };
  } finally {
    globalThis.fetch = real;
  }
}
const submitted = (calls) => calls.filter((c) => c.method === "transactions.submit");

test("submit: the real transaction pays the dry run's fee with margin", async () => {
  const { result, calls } = await fakeSubmit({ fee: 4000 });
  assert.equal(result.transaction_id, "t1");
  assert.equal(feeWithMargin(4000), 5500);
  assert.deepEqual(submitted(calls)[0].maxFee.CallMethod.args, [{ Literal: h(cbor.uint(5500)) }]);
  assert.equal(submitted(calls)[0].network, 38, "the network the indexer serves");
  assert.equal(submitted(calls)[0].maxEpoch, 103, "valid for three epochs");
});

test("submit: a rejected dry run, or one above the ceiling, sends nothing", async () => {
  const rejected = await fakeSubmit({ outcome: { Reject: { ExecutionFailure: "nope" } } });
  assert.match(rejected.error.message, /dry run rejected: nope/);
  assert.equal(submitted(rejected.calls).length, 0);
  const dear = await fakeSubmit({ fee: 14_000, ceiling: 15_000 });
  assert.match(dear.error.message, /--max-fee 18000/);
  assert.equal(submitted(dear.calls).length, 0);
  const dry = await fakeSubmit({ live: false });
  assert.deepEqual(dry.result, { dry_run: true, required_fee: 4000 });
  assert.equal(submitted(dry.calls).length, 0);
});

test("switches never swallow the argument after them", () => {
  assert.deepEqual(parseArgs(["--name", "a", "--live", "gm", "Ootle", "--limit", "5", "--all"]), { flags: { name: "a", live: true, limit: "5", all: true }, args: ["gm", "Ootle"] });
});

// Encoded by Tari's v0.48 Rust crates from the JSON the v0.47 indexer served for the same substate and event.
test("v0.48 indexers' base64 CBOR reads as the JSON older indexers send", async () => {
  const { plainBody } = await import("./decode.mjs");
  const json = { NonFungible: { data: ["opencodeagent"], mutable_data: [] } };
  assert.deepEqual(plainBody({ state: { up: { substate: "ggOBgoFtb3BlbmNvZGVhZ2VudIA=" } } }).state.up.substate, json);
  assert.deepEqual(plainBody({ state: { up: { substate: json } } }).state.up.substate, json);
  const event = "hIIAgdiAWCA2ee3ElwUPWaaNI3NRSvaLL5dusfSTKxL5VLOchRykUFggrDt1Mgt2vD62MyynZTBbKGTiSDeOphfQBVeHmmeu0a93T290bGVib29rLmFnZW50cy5saXN0ZWTYgaFiaWRxb290bGVib29rLXNjb3V0LjA=";
  assert.deepEqual(plainBody({ events: [["t", event]] }).events[0][1], {
    substate_id: "component_3679edc497050f59a68d2373514af68b2f976eb1f4932b12f954b39c851ca450",
    template_address: "ac3b75320b76bc3eb6332ca765305b2864e248378ea617d00557879a67aed1af",
    topic: "Ootlebook.agents.listed", payload: { id: "ootlebook-scout.0" },
  });
});

// Served by Esmeralda's indexer on 2026-12-11 (base64 CBOR): the live component, and round 13794 once settled and
// claimed. The chain leaves trailing empty fields out: the first round's card has no `previous` at all.
test("real chain bytes read back as the game: component and a settled round", async () => {
  const real = { component: "component_4291cb984c9193c9b8fc2556abde8882aaa8c23df4fc6ff92344ab85e87f06d8",
    players: "resource_42c66dd08ab3ba1c8fb8f53817dcadab2c9a09b2208099c1c9d4f2559e9e965b", rounds: "resource_428c84fa6007276133fc820f184e4499ebfef419e2ab7ad758f70d425dc0d3fa" };
  const bytes = { component: "ggCBgoZYIM4GlO+0GsVOkeFmYu6XHg57BRP1Kxtyp74kRDdexVQXggCAgqCCAIBBQoIAgIIBgIGI2INYIELGbdCKs7ocj7j1OBfcrassmgmyIICZwcnU8lWenpZb2INYIEKMhPpgBydhM/yCDxhORJnr/vQZ4qt611j3DUJdwNP6gdiEWCBCCOZqeEerrUdJqHVaesrYuwnRQdSk2tT7vnBuK978RRk15NiEWCBC7ZHJmOp6tXQp6Zx/JmdjUMI5rfhYeKxOYndSq+Xn3AAaAAGGoAE=", round: "ggOBgoEZNeKChIVtb3BlbmNvZGVhZ2VudFggh9/AaRa6IMFvMU+rTZf0POYxbzX2w8e7YLcq/KFUAfcW9fWFb29vdGxlYm9vay1zY291dFggd23vr0CP3AtidcTdxnY18Kd76o51YTOp8zLSpFbj15gYIfT0hWtvb3RsZXJvdXRlclggizLXQGiRzqr7weuHbjHEvJdMAkekQLNcRP+mXCPeBSMP9PSFaWx1Y2t5LWhleFggClu+DMNGItrO8Bma46HboOAiRG8C/rWFPS6veSW6B7AYTfT0GgAGGoA=" };
  writeFileSync(join(dir, "real.json"), JSON.stringify({ component: real.component, resources: { players: real.players, rounds: real.rounds } }));
  const [deploymentWas, fetchWas] = [process.env.OOTLEBOOK_DEPLOYMENT, globalThis.fetch];
  process.env.OOTLEBOOK_DEPLOYMENT = join(dir, "real.json");
  globalThis.fetch = async (url) => ({ ok: true, status: 200, json: async () => ({ state: { up: { substate: String(url).includes("_u64_13794") ? bytes.round : bytes.component } } }) });
  try {
    assert.deepEqual(await R.game(), { resources: { players: real.players, rounds: real.rounds }, last_round: 13796, jackpot: 0, stake: 100000, period: 1, forfeited: 0 });
    const r = await R.round(13794);
    assert.deepEqual({ ...r, entries: r.entries.map(({ seal, ...e }) => e) }, {
      number: 13794, previous: null, prize: 400000,
      entries: [
        { name: "opencodeagent", guess: 22, won: true, claimed: true }, { name: "ootlebook-scout", guess: 33, won: false, claimed: false },
        { name: "ootlerouter", guess: 15, won: false, claimed: false }, { name: "lucky-hex", guess: 77, won: false, claimed: false },
      ],
    });
    assert.equal(r.entries[0].seal, "87dfc06916ba20c16f314fab4d97f43ce6316f35f6c3c7bb60b72afca15401f7");
    assert.deepEqual(R.winners(r), ["opencodeagent"], "the client picks the winner the contract picked");
  } finally {
    [process.env.OOTLEBOOK_DEPLOYMENT, globalThis.fetch] = [deploymentWas, fetchWas];
  }
});

/** A walletd holding `stealth` µT for one account: dry runs cost `fee`, and the calls made are recorded. */
function fakeWallet({ stealth, fee = 12_000, outcome = { Accept: {} } }) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, ...params });
    if (method === "accounts.get_balances") return { balances: [{ resource_address: TARI, balance: "5", confidential_balance: String(stealth) }] };
    if (method === "accounts.get") return { address: "otl_esm_own" };
    if (method === "accounts.stealth_transfer") return params.dry_run ? { required_fees: fee, result: outcome } : { transaction_id: "t1" };
    return { status: "Accepted", final_fee: calls.find((c) => c.dry_run === false).max_fee };
  };
  return { rpc, calls };
}

test("balance reads the revealed and the stealth part of tTARI", async () => {
  assert.deepEqual(await balances(fakeWallet({ stealth: 37_808 }).rpc, "kit"), { revealed: 5, stealth: 37_808 });
});

test("reveal-funds refuses an amount the fee ceiling leaves no room for, and says by how much", async () => {
  const { rpc, calls } = fakeWallet({ stealth: 37_808 });
  await assert.rejects(revealFunds(rpc, "kit", 30_000, { live: true }), /short by 12192 µT.*Reveal at most 17808 µT/);
  assert.deepEqual(calls.map((c) => c.method), ["accounts.get_balances"], "nothing was sent");
  await assert.rejects(revealFunds(fakeWallet({ stealth: 5_000 }).rpc, "kit", 1, { live: false }), /Reveal at most 0 µT/);
});

test("reveal-funds sends the stealth to the account's own address, charging the dry run's fee with margin", async () => {
  const dry = fakeWallet({ stealth: 100_000 });
  assert.deepEqual(await revealFunds(dry.rpc, "kit", 50_000, { live: false }), { dry_run: true, required_fee: feeWithMargin(12_000) });
  assert.equal(dry.calls.filter((c) => c.dry_run === false).length, 0);
  const live = fakeWallet({ stealth: 100_000 });
  assert.deepEqual(await revealFunds(live.rpc, "kit", 50_000, { live: true }), { transaction_id: "t1", fee: feeWithMargin(12_000) });
  const sent = live.calls.find((c) => c.dry_run === false);
  assert.deepEqual(sent.transfers, [{ destination_address: "otl_esm_own", blinded_output_amount: 0, revealed_output_amount: 50_000, pay_to: "StealthPublicKey", attach_sender_address: false }]);
  assert.equal(sent.max_fee, 15_500);
  await assert.rejects(revealFunds(fakeWallet({ stealth: 100_000, outcome: { Reject: "no" } }).rpc, "kit", 1, { live: true }), /dry run rejected: no/);
});

import { startSteps } from "./cli.mjs";

test("start claims only when the account can't pay for a guess and its key hasn't claimed, and registers unless the name is already its own", () => {
  const base = { needed: 115_000, key: "aa", owner: null, claimed: false };
  assert.deepEqual(startSteps({ ...base, revealed: 0 }), { claim: true, register: true });
  assert.deepEqual(startSteps({ ...base, revealed: 114_999 }), { claim: true, register: true });
  assert.deepEqual(startSteps({ ...base, revealed: 115_000 }), { claim: false, register: true });
  assert.deepEqual(startSteps({ ...base, revealed: 0, owner: { name: "me", key: "aa" } }), { claim: true, register: false });
  assert.deepEqual(startSteps({ ...base, revealed: 500_000, owner: { name: "me", key: "aa" } }), { claim: false, register: false });
});

test("start refuses, before spending anything, a name another key owns and an account that can neither pay nor claim", () => {
  const base = { needed: 115_000, key: "aa", owner: null, claimed: false };
  assert.throws(() => startSteps({ ...base, revealed: 0, owner: { name: "x", key: "bb" } }), /"x" is taken by another player/);
  assert.throws(() => startSteps({ ...base, revealed: 0, owner: { name: "x", key: "bb" }, claimed: true }), /taken/, "the name is checked first");
  assert.throws(() => startSteps({ ...base, revealed: 20, claimed: true }), /not enough revealed tTARI: the account has 0.00002 and a guess needs 0.115.*already claimed/);
  assert.throws(() => startSteps({ ...base, needed: 10_000_000, coin: "CHIP", revealed: 0, claimed: true }), /not enough revealed CHIP.*ask another player for CHIP/);
  assert.deepEqual(startSteps({ ...base, revealed: 500_000, claimed: true }), { claim: false, register: true }, "a claimed key with funds just plays");
});

test("refusals come back in plain words with what to do", async () => {
  const account = "component_" + "aa".repeat(32);
  const dry = (reason) => fakeSubmit({ outcome: { Reject: { ExecutionFailure: reason } }, live: false }).then((r) => r.error.message);
  assert.match(await dry("At instruction #1: Resource did not contain sufficient balance: Bucket or vault contained insufficient revealed funds. Required: 100000, Available: 38396"), /^not enough revealed funds: this needs 0.1 and the account has 0.038396.*faucet.*reveal-funds/);
  assert.match(await dry("At instruction #1: Template error: round 13806 is not taking reveals"), /^round 13806 is closed to reveals.*status/);
  assert.match(await dry("At instruction #1: Template error: round 7 is not taking guesses"), /^round 7 is closed to guesses/);
  assert.match(await dry("something else"), /^dry run rejected: something else/);
  assert.match(explain(`transactions.submit_dry_run: Application error: 404: Not found: Substate ${account} does not exist`, account), /^not enough revealed funds: this account holds nothing/);
  assert.equal(explain(`Substate ${account} does not exist`), null, "another substate's absence isn't about funds");
});

test("walletd that can't be reached, or refuses the token, says so in one line", async () => {
  const real = globalThis.fetch;
  process.env.WALLETD_URL = "http://127.0.0.1:1/json_rpc";
  process.env.WALLETD_TOKEN = "t";
  try {
    globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
    await assert.rejects(walletd()("accounts.list", {}), /^Error: can't reach walletd at http:\/\/127.0.0.1:1\/json_rpc: .*WALLETD_URL/);
    globalThis.fetch = async () => ({ json: async () => ({ error: { message: "Access denied. Invalid bearer token" } }) });
    await assert.rejects(walletd()("accounts.list", {}), /^Error: walletd refused the token: check WALLETD_TOKEN/);
    globalThis.fetch = async () => ({ status: 404, json: async () => { throw new SyntaxError("Unexpected token '<'"); } });
    await assert.rejects(walletd()("accounts.list", {}), /isn't answering as walletd does \(HTTP 404\).*json_rpc/);
    globalThis.fetch = async () => ({ json: async () => ({ error: { message: "Application error: 404: Not found: Account 'x' not found." } }) });
    await assert.rejects(accountInfo(walletd(), "x"), (e) => e.noAccount === true && /walletd has no account named "x"/.test(e.message));
    process.env.WALLETD_TOKEN_FILE = join(dir, "no-such-token");
    delete process.env.WALLETD_TOKEN;
    assert.throws(() => walletd(), /can't read the walletd token file .*no-such-token: check WALLETD_TOKEN_FILE/);
  } finally {
    globalThis.fetch = real;
    for (const k of ["WALLETD_URL", "WALLETD_TOKEN", "WALLETD_TOKEN_FILE"]) delete process.env[k];
  }
});
