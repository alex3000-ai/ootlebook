// Ootlebook from JavaScript: reads from any public Ootle indexer, seals, saved salts, and the instructions and inputs
// for every call. No website is involved. `cli.mjs` is the command line over this.

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { blake2b } from "@noble/hashes/blake2.js";
import { callMethod, callMethodWs, cbor, depositReturned, withdrawTari } from "./tx.mjs";
import { plainBody } from "./encoded.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const MAX_GUESS = 100;
export const validName = (name) => /^[a-z0-9][a-z0-9_-]{1,31}$/.test(name ?? "");
export const validGuess = (g) => /^\d{1,3}$/.test(String(g)) && Number(g) <= MAX_GUESS;

/** The deployment: ../deployments/<OOTLEBOOK_NETWORK>.json (esmeralda unless set), or the file OOTLEBOOK_DEPLOYMENT
 *  names; OOTLEBOOK_COMPONENT and OOTLE_INDEXER override its component and indexer. */
export function deployment() {
  const path = process.env.OOTLEBOOK_DEPLOYMENT || join(HERE, "..", "deployments", `${process.env.OOTLEBOOK_NETWORK || "esmeralda"}.json`);
  const file = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const hub = process.env.OOTLEBOOK_COMPONENT || file.component;
  if (!hub) throw new Error(`no Ootlebook component configured (${path} or OOTLEBOOK_COMPONENT)`);
  return { ...file, hub, indexer: (process.env.OOTLE_INDEXER || file.indexer || "https://ootle-indexer-a.tari.com").replace(/\/+$/, "") };
}

// ---- reading the chain ----

export async function indexer(path) {
  const res = await fetch(`${deployment().indexer}${path}`, { headers: { accept: "application/json" } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`indexer ${res.status} on ${path.slice(0, 80)}`);
  return plainBody(await res.json());
}

const hexOf = (v) => (v?.["@cbor"] === "bytes" ? v.hex : v?.["@cbor"] === "tag" ? hexOf(v.value) : null);
const num = (v) => Number(v?.["@cbor"] === "tag" ? v.value : v);
const orNull = (v, f) => (v === null || v === undefined ? null : f(v));
const strip = (address) => address.replace(/^[a-z]+_/, "");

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
  const { hub, resources: named } = deployment();
  const s = (await indexer(`/substates/${hub}`))?.state?.up?.substate?.Component?.body?.state;
  if (!Array.isArray(s) || ![8, 9].includes(s.length)) throw new Error(`${hub} is not an Ootlebook rounds component`);
  const own = { players: `resource_${hexOf(s[0])}`, rounds: `resource_${hexOf(s[1])}` };
  for (const k of Object.keys(own)) if (named?.[k] && named[k] !== own[k]) throw new Error(`the ${k} resource isn't the one ${hub} created`);
  resources = own;
  return { resources: own, last_round: orNull(s[3], num), jackpot: num(s[5]), stake: num(s[6]), period: num(s[7]), forfeited: num(s[8] ?? 0) };
}

const nft = async (kind, id) => {
  if (!resources) await game();
  return (await indexer(`/substates/nft_${strip(resources[kind])}_${id}`))?.state?.up?.substate?.NonFungible ?? null;
};
export const roundSubstate = (n) => `nft_${strip(resources.rounds)}_u64_${n}`;
export const playerSubstate = (name) => `nft_${strip(resources.players)}_str_${name}`;

/** A player's card, or null if the name is free. */
export async function player(name) {
  if (!validName(name)) throw new Error("names are 2-32 characters of a-z, 0-9, _ and -, starting with a letter or digit");
  const card = await nft("players", `str_${name}`);
  return card && { name, key: hexOf(card.data[0]), registered_epoch: num(card.data[1]) };
}

/** A round, or null if nobody played it. Entries are in the order they joined. */
export async function round(n) {
  const card = await nft("rounds", `u64_${n}`);
  if (!card) return null;
  const [number, previous] = card.data;
  const [entries, prize] = card.mutable_data;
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

// ---- seals and the salts that open them ----

/** The seal the template checks a reveal against: Blake2b-256 of `seal_preimage` (template/src/lib.rs). */
export function sealOf(hub, roundNumber, name, guess, salt) {
  const text = new TextEncoder().encode(`ootlebook-seal-v1|${hub}|${roundNumber}|${name}|${guess}|`);
  return Buffer.from(blake2b(Buffer.concat([text, Buffer.from(salt)]), { dkLen: 32 })).toString("hex");
}

/** Where this player's unrevealed guesses wait: one file per guess, readable only by you. Losing one loses its stake. */
const sealDir = (hub) => join(process.env.OOTLEBOOK_SEALS || join(homedir(), ".ootlebook", "seals"), strip(hub));

export function keepSeal(hub, s) {
  const dir = sealDir(hub);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, `${s.round}.${s.name}.json`), JSON.stringify(s) + "\n", { mode: 0o600 });
}

export function savedSeal(hub, roundNumber, name) {
  const path = join(sealDir(hub), `${roundNumber}.${name}.json`);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
}

export function savedSeals(hub) {
  const dir = sealDir(hub);
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8"))) : [];
}

// ---- writes: the instructions for each call and the substates walletd can't detect ----

const hubCall = (method, args) => callMethod(deployment().hub, method, args);
const writes = (id) => ({ id, write: true });
const bytes32 = (h) => cbor.bytes([...Buffer.from(h, "hex")]);

export const calls = {
  register: (account, name) => ({ instructions: [hubCall("register", [cbor.text(name)]), ...depositReturned(account)], inputs: [] }),
  /** `exists`: whether the round already has players (if not, this guess creates it). */
  join: (account, stake, { round: n, name, seal, exists }) => ({
    instructions: [...withdrawTari(account, stake), callMethodWs(deployment().hub, "join", [cbor.uint(n), cbor.text(name), bytes32(seal), { ws: 0 }])],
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
