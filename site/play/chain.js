// The browser's half of a play: build each transaction with the client's call builders, sign it with a key kept in this
// page, and send it straight to the indexer (which allows any origin). On the testnet a key is a throwaway; on mainnet
// (stakes are free chips) it holds real TARI for fees, so the page makes the owner of that TARI save it first.

import { Network, decodeExecuteResult, sealTransaction, signTransaction } from "@tari-project/ootle";
import { SecretKeyWallet } from "@tari-project/ootle-secret-key-wallet";
import { generateKeypair } from "@tari-project/ootle-wasm";
import * as bor from "@tari-project/ootle-wasm-bor";
import esmeralda from "../../deployments/esmeralda.json" with { type: "json" };
import mainnet from "../../deployments/mainnet.json" with { type: "json" };
import { TARI, callMethod, cbor, decoders, depositReturned, feeWithMargin, hex, rejection, unhex, unsigned } from "../../client/encode.mjs";
import * as R from "../../client/game.mjs";

export { R };
// The site says which network it shows (<html data-network>, set by the Worker); Node tests say it in the environment.
const shown = globalThis.document?.documentElement.dataset.network ?? globalThis.process?.env.OOTLEBOOK_NETWORK;
const deployment = shown === "mainnet" ? mainnet : esmeralda;
export const dep = { ...deployment, hub: deployment.component };
export const faucet = dep.faucet.component;
/** The play chips of mainnet's faucet, which stake there; null on the testnet, whose faucet pays tTARI. */
export const chips = dep.faucet.chips ?? null;
R.setup({ deployment: () => dep, ...decoders(bor) });

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const w = (id) => ({ id, write: true });

/** Throws unless the indexer is the network this page shows: it never signs for another one. */
export async function checkNetwork() {
  const n = await (await fetch(`${dep.indexer}/network`)).json();
  if (n.network !== dep.network) throw new Error(`this page plays on ${dep.network}, and ${dep.indexer} says ${n.network}`);
  return n;
}

export const newSecret = () => hex(generateKeypair().secret_key);
export const walletOf = (secret) => SecretKeyWallet.fromSecretKey(unhex(secret), dep.network === "mainnet" ? Network.MainNet : Network.Esmeralda);
export const publicKeyOf = async (wallet) => hex(await wallet.getPublicKey());

async function post(path, body) {
  const res = await fetch(`${dep.indexer}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const answer = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`the network refused it (${res.status}): ${JSON.stringify(answer).slice(0, 300)}`);
  return answer;
}

async function finished(id) {
  for (let i = 0; i < 80; i++) {
    await sleep(3000);
    const done = (await (await fetch(`${dep.indexer}/transactions/${id}/result`)).json().catch(() => null))?.result?.Finalized;
    if (!done) continue;
    const result = decodeExecuteResult(done.execution_result);
    const failure = rejection(result) ?? (done.final_decision === "Commit" ? null : done.final_decision);
    if (failure) throw new Error(failure);
    return { id, fee: result.finalize.fee_receipt.total_fees_paid, events: result.finalize.events };
  }
  throw new Error(`not confirmed after four minutes: transaction ${id} may still land`);
}

/** Dry-runs, then (unless `dry`) sends with a fee ceiling from the dry run. Returns { id, fee, events }. */
export async function send(wallet, { feeInstructions, instructions, inputs }, { dry = false, ceiling = 15_000 } = {}) {
  const net = await checkNetwork();
  const build = (maxFee, dryRun) => ({ ...unsigned({ feeInstructions, maxFee, instructions, inputs, dryRun, network: net.network_byte, maxEpoch: Number(net.epoch) + 3 }).V1, main_signer: "None" });
  const sign = async (maxFee, dryRun) => ({ transaction: sealTransaction(await signTransaction([wallet], build(maxFee, dryRun))) });
  const trial = decodeExecuteResult((await post("/transactions/dry-run", await sign(ceiling, true))).result);
  const failure = rejection(trial);
  if (failure) throw new Error(failure);
  const fee = trial.finalize.fee_receipt.total_fees_paid;
  if (feeWithMargin(fee) > ceiling) throw new Error(`this needs a fee of about ${fee} µT, above the ${ceiling} µT ceiling`);
  if (dry) return { fee, events: trial.finalize.events };
  return finished((await post("/transactions", await sign(feeWithMargin(fee), false))).transaction_id);
}

const vaultOf = (v) => `vault_${R.hexOf(v)}`;
const stateOf = async (id) => (await R.indexer(`/substates/${id}`))?.state?.up?.substate?.Component?.body?.state;

/** An account: its owner's public key and its vaults (resource → vault id); null before it exists. */
export async function account(id) {
  const c = (await R.indexer(`/substates/${id}`))?.state?.up?.substate?.Component;
  if (!c) return null;
  return { owner: c.header.owner_rule?.ByPublicKey ?? null, vaults: Object.fromEntries((c.body.state?.[0]?.entries ?? []).map(([resource, vault]) => [`resource_${R.hexOf(resource)}`, vaultOf(vault)])) };
}

/** What `vault` holds, in millionths (0 for none). */
export async function amountIn(vault) {
  const v = vault && (await R.indexer(`/substates/${vault}`))?.state?.up?.substate?.Vault?.resource_container;
  return Number(v?.Stealth?.revealed_amount ?? v?.Fungible?.amount ?? 0);
}

/** Everything a call touches beyond its own cards: the game, its resources and vaults, the paying account with all its
 *  vaults, and the coins. The indexer finds none of it for us, and a write declared as a read fails on the network (and
 *  still costs the fee). */
async function around(id) {
  const g = await R.game(), s = await stateOf(dep.hub), mine = await account(id);
  return [dep.hub, g.resources.players, g.resources.rounds, vaultOf(s[4]), vaultOf(s[2].at(-1)), id, ...Object.values(mine.vaults), TARI, dep.payment_resource].map(w);
}

/** A call of the game's (the client's `calls.*`) from `payer`'s account, signed by `wallet`. */
export async function play(wallet, payer, call, options) {
  const inputs = new Map();
  for (const i of [...call.inputs, ...(await around(payer))]) {
    const { id, write = false } = typeof i === "string" ? { id: i } : i;
    inputs.set(id, write || inputs.get(id) === true);
  }
  return send(wallet, {
    feeInstructions: (maxFee) => [callMethod(payer, "pay_fee", [cbor.uint(maxFee)])],
    instructions: call.instructions,
    inputs: [...inputs].map(([id, write]) => (write ? w(id) : id)),
  }, options);
}

/** Why the faucet won't pay this key now, or null. */
async function refused(key, f) {
  if (await R.hasClaimed(f, key)) return "this key has already had its free coins";
  if (f.balance < f.amount) return "the free-coin faucet is empty right now: try again later";
  if ((await R.currentEpoch()) === f.epoch && f.claimsInEpoch >= f.perEpoch) return "the faucet has paid its claims for this period: try again in a bit";
  return null;
}

/** Mainnet's chips: an ordinary call, its fee paid in TARI from the key's own account. */
export async function claimChips(wallet, payer, options) {
  const f = await R.faucetState(faucet), why = await refused(await publicKeyOf(wallet), f);
  if (why) throw new Error(why);
  const mine = await account(payer);
  return send(wallet, {
    feeInstructions: (maxFee) => [callMethod(payer, "pay_fee", [cbor.uint(maxFee)])],
    instructions: [callMethod(faucet, "claim", []), ...depositReturned(payer)],
    inputs: [faucet, payer, ...Object.values(mine.vaults), TARI, chips, `resource_${f.receipts}`].map(w),
  }, options);
}

/** The testnet's one free claim: creates the account from the claimed coins. Returns { account, fee }. */
export async function claimCoins(wallet, options) {
  const [key, f, s] = [await publicKeyOf(wallet), await R.faucetState(faucet), await stateOf(faucet)];
  const why = await refused(key, f);
  if (why) throw new Error(why);
  const done = await send(wallet, {
    feeInstructions: (maxFee) => R.claimFeeInstructions(faucet, { component: null, key, exists: false }, maxFee),
    instructions: [],
    inputs: [w(faucet), w(vaultOf(s[0])), w(`resource_${f.receipts}`), TARI],
  }, options);
  const created = done.events.find((e) => e.topic === "std.component.created" && e.substate_id !== faucet)?.substate_id;
  if (!created) throw new Error("the claim went through but no account appeared: ask for help with transaction " + done.id);
  return { account: created, fee: done.fee };
}

const sealKey = (round, name) => `ob_seal:${dep.hub.slice(-8)}:${round}:${name}`;

/** Keeps a guess's salt where only this browser can read it, and says so if it can't: a guess without its salt can
 *  never be opened, so it must not be sent. */
export function keepSeal(storage, seal) {
  const text = JSON.stringify(seal);
  try { storage.setItem(sealKey(seal.round, seal.name), text); } catch { /* checked below */ }
  if (storage.getItem(sealKey(seal.round, seal.name)) !== text) throw new Error("this browser won't keep the secret that opens your guess, so the guess was not sent");
}

export const savedSeal = (storage, round, name) => JSON.parse(storage.getItem(sealKey(round, name)) ?? "null");

export function savedSeals(storage, name) {
  const mine = `ob_seal:${dep.hub.slice(-8)}:`;
  return Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter((k) => k?.startsWith(mine)).map((k) => JSON.parse(storage.getItem(k))).filter((s) => s.name === name);
}

/** Seals `guess` in `round`: keeps its salt first (the same one again if an earlier try may have landed), then sends. */
export async function sealGuess(storage, sendCall, { payer, name, guess, round, stake, exists }) {
  const seal = savedSeal(storage, round, name) ?? { round, name, guess, salt: hex(crypto.getRandomValues(new Uint8Array(32))) };
  keepSeal(storage, seal);
  return sendCall(R.calls.join(payer, stake, { round, name, seal: R.sealOf(dep.hub, round, name, seal.guess, unhex(seal.salt)), exists }));
}
