// Ootlebook's game, as pure JavaScript: reads from any public Ootle indexer, seals, and the instructions and inputs
// for every call. No Node APIs, so a browser runs it too. rounds.mjs (Node) and /play (browser) each say where the
// deployment comes from and how the indexer's CBOR is decoded, through `setup`.

import { blake2b } from "@noble/hashes/blake2.js";
import { callMethod, callMethodWs, cbor, depositReturned, hex, toWorkspace, unhex, withdraw } from "./encode.mjs";

let chain;
/** `deployment()` names the component, indexer and resources; `plainBody` turns an indexer's CBOR answer into JSON. */
export const setup = (c) => { chain = c; };

export const MAX_GUESS = 100;
export const validName = (name) => /^[a-z0-9][a-z0-9_-]{1,31}$/.test(name ?? "");
export const validGuess = (g) => /^\d{1,3}$/.test(String(g)) && Number(g) <= MAX_GUESS;

export async function indexer(path) {
  const res = await fetch(`${chain.deployment().indexer}${path}`, { headers: { accept: "application/json" } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`indexer ${res.status} on ${path.slice(0, 80)}`);
  return chain.plainBody(await res.json());
}

export const hexOf = (v) => (v?.["@cbor"] === "bytes" ? v.hex : v?.["@cbor"] === "tag" ? hexOf(v.value) : null);
const num = (v) => Number(v?.["@cbor"] === "tag" ? v.value : v);
const orNull = (v, f) => (v === null || v === undefined ? null : f(v));
export const strip = (address) => address.replace(/^[a-z]+_/, "");

export async function currentEpoch() {
  return Number((await indexer("/epoch-manager/stats")).current_epoch);
}

/** Where the game is at `epoch`: the round taking guesses, the one taking reveals, and the epoch both phases end. */
export function phaseAt(epoch, period) {
  const guessing = Math.floor(epoch / period);
  return { guessing, revealing: guessing - 1, ends: (guessing + 1) * period };
}

let resources = null;
/** The game's settings and status, after checking its resources are the ones the deployment names (or a
 *  look-alike could pass off its own rounds). State: [players, rounds, pages, last round, pot, jackpot, stake, period,
 *  forfeited]; the first Esmeralda deployment predates forfeits and has no ninth field. */
export async function game() {
  const { hub, network, resources: named } = chain.deployment();
  if (!hub) throw new Error(`Ootlebook isn't on ${network ?? "this network"} yet (no component in its deployments file, and OOTLEBOOK_COMPONENT isn't set)`);
  const s = (await indexer(`/substates/${hub}`))?.state?.up?.substate?.Component?.body?.state;
  if (!Array.isArray(s) || ![8, 9].includes(s.length)) throw new Error(`${hub} is not an Ootlebook rounds component`);
  const own = { players: `resource_${hexOf(s[0])}`, rounds: `resource_${hexOf(s[1])}` };
  for (const k of Object.keys(own)) if (named?.[k] && named[k] !== own[k]) throw new Error(`the ${k} resource isn't the one ${hub} created`);
  resources = own;
  return { resources: own, last_round: orNull(s[3], num), jackpot: num(s[5]), stake: num(s[6]), period: num(s[7]), forfeited: num(s[8] ?? 0) };
}

/** The substate ids of a round card and a player card, from the game's resource addresses (prefix or not). */
export const roundId = (rounds, n) => `nft_${strip(rounds)}_u64_${n}`;
export const playerId = (players, name) => `nft_${strip(players)}_str_${name}`;
const roundSubstate = (n) => roundId(resources.rounds, n);
const playerSubstate = (name) => playerId(resources.players, name);

const card = async (id) => (await indexer(`/substates/${id}`))?.state?.up?.substate?.NonFungible ?? null;
const resourcesOnChain = async () => resources ?? (await game()).resources;

/** A player's card, or null if the name is free. */
export async function player(name) {
  if (!validName(name)) throw new Error("names are 2-32 characters of a-z, 0-9, _ and -, starting with a letter or digit");
  const c = await card(playerId((await resourcesOnChain()).players, name));
  return c && { name, key: hexOf(c.data[0]), registered_epoch: num(c.data[1]) };
}

/** A round, or null if nobody played it. Entries are in the order they joined. */
export async function round(n) {
  const c = await card(roundId((await resourcesOnChain()).rounds, n));
  if (!c) return null;
  const [number, previous] = c.data;
  const [entries, prize] = c.mutable_data;
  return {
    number: num(number), previous: orNull(previous, num), prize: orNull(prize, num),
    entries: entries.map(([name, seal, guess, won, claimed]) => ({ name, seal: hexOf(seal), guess: orNull(guess, num), won: won === true, claimed: claimed === true })),
  };
}

/** Rounds newest first, walking back from the last one played. */
export async function rounds(limit = 10) {
  const out = [];
  for (let n = (await game()).last_round; n !== null && out.length < limit; ) {
    const r = await round(n);
    if (!r) break;
    out.push(r);
    n = r.previous;
  }
  return out;
}

/** Two-thirds of the average of the revealed guesses, or null if none are revealed. */
export function target(r) {
  const guesses = r.entries.map((e) => e.guess).filter((g) => g !== null);
  return guesses.length ? (2 * guesses.reduce((a, b) => a + b, 0)) / (3 * guesses.length) : null;
}

/** Who the template will pick: the revealed guesses closest to the target, compared in whole numbers as it does. */
export function winners(r) {
  const revealed = r.entries.filter((e) => e.guess !== null);
  const sum = revealed.reduce((a, e) => a + e.guess, 0);
  const distance = (g) => Math.abs(3 * revealed.length * g - 2 * sum);
  const best = Math.min(...revealed.map((e) => distance(e.guess)));
  return revealed.filter((e) => distance(e.guess) === best).map((e) => e.name);
}

/** The best reply to the other players doing what they last did: with their latest revealed guesses summing to S over
 *  k players, guess g = ⅔ (S + g) / (k + 1), so g = 2S / (3k + 1). 33 when nobody else has revealed yet. */
export function counterGuess(recent, me) {
  const last = new Map();
  for (const r of recent) for (const e of r.entries) if (e.name !== me && e.guess !== null && !last.has(e.name)) last.set(e.name, e.guess);
  const sum = [...last.values()].reduce((a, b) => a + b, 0);
  return last.size ? Math.round((2 * sum) / (3 * last.size + 1)) : 33;
}

/** The seal the template checks a reveal against: Blake2b-256 of `seal_preimage` (template/src/lib.rs). */
export function sealOf(hub, roundNumber, name, guess, salt) {
  const text = new TextEncoder().encode(`ootlebook-seal-v1|${hub}|${roundNumber}|${name}|${guess}|`);
  return hex(blake2b(Uint8Array.from([...text, ...salt]), { dkLen: 32 }));
}

const hubCall = (method, args) => callMethod(chain.deployment().hub, method, args);
const writes = (id) => ({ id, write: true });
const bytes32 = (h) => cbor.bytes([...unhex(h)]);

export const calls = {
  register: (account, name) => ({ instructions: [hubCall("register", [cbor.text(name)]), ...depositReturned(account)], inputs: [] }),
  /** `exists`: whether the round already has players (if not, this guess creates it). */
  join: (account, stake, { round: n, name, seal, exists }) => ({
    instructions: [...withdraw(account, stake, chain.deployment().payment_resource), callMethodWs(chain.deployment().hub, "join", [cbor.uint(n), cbor.text(name), bytes32(seal), { ws: 0 }])],
    inputs: [playerSubstate(name), ...(exists ? [writes(roundSubstate(n))] : [])],
  }),
  reveal: ({ round: n, name, guess, salt }) => ({
    instructions: [hubCall("reveal", [cbor.uint(n), cbor.text(name), cbor.uint(guess), bytes32(salt)])],
    inputs: [playerSubstate(name), writes(roundSubstate(n))],
  }),
  settle: (n) => ({ instructions: [hubCall("settle", [cbor.uint(n)])], inputs: [writes(roundSubstate(n))] }),
  /** Settles first when `settle` is set, so a winner needs one transaction. */
  claim: (account, { round: n, name, settle }) => ({
    instructions: [...(settle ? [hubCall("settle", [cbor.uint(n)])] : []), hubCall("claim", [cbor.uint(n), cbor.text(name)]), ...depositReturned(account)],
    inputs: [playerSubstate(name), writes(roundSubstate(n))],
  }),
};

/** A faucet's state, read from the indexer: [vault or CHIP, receipts, amount, per_epoch, epoch, claims_in_epoch]. The
 *  testnet's faucet pays tTARI from a vault; mainnet's mints play chips (`chips`, its CHIP resource), so it never runs dry. */
export async function faucetState(faucet) {
  const s = (await indexer(`/substates/${faucet}`))?.state?.up?.substate?.Component?.body?.state;
  if (!Array.isArray(s) || s.length !== 6) throw new Error(`${faucet} is not an Ootlebook faucet`);
  const chips = s[0]?.tag === 131 ? `resource_${hexOf(s[0])}` : null;
  const vault = chips ? null : (await indexer(`/substates/vault_${hexOf(s[0])}`))?.state?.up?.substate?.Vault;
  return {
    chips, receipts: hexOf(s[1]), amount: Number(s[2]), perEpoch: Number(s[3]), epoch: Number(s[4]), claimsInEpoch: Number(s[5]),
    balance: chips ? Infinity : Number(vault?.resource_container?.Stealth?.revealed_amount ?? 0),
  };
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

