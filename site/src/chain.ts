// The Ootlebook mirror. One admin-free component on Ootle runs sealed-guess rounds (template/ in this repo); the cron
// copies its rounds and players from the public indexer. The chain is the source of truth: when the indexer can't be
// read, the site keeps the last copy and says how old it is.

import { coinsOf, Ctx, deploymentOf, Env, getState, HttpError, indexerReader, iso, json, now, requireSyncToken, Route, setState, syncHealth, tari } from "./util";
// @ts-expect-error plain JavaScript shared with the client and the /play page: the game's reading rules
import * as R from "../../client/game.mjs";

const hubOf = (env: Env) => env.OOTLEBOOK_COMPONENT || deploymentOf(env).component;
const hex = (v: unknown): string => R.hexOf(v) ?? (() => { throw new Error("expected CBOR bytes"); })();
const num = (v: any) => {
  const n = Number(v?.["@cbor"] === "tag" ? v.value : v);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("expected a non-negative integer");
  return n;
};
// The chain leaves trailing empty fields out, so a missing one is none.
const opt = (v: unknown) => (v === null || v === undefined ? null : num(v));

interface Entry { name: string; seal: string; guess: number | null; won: boolean; claimed: boolean }

function roundRow(env: Env, nft: any, t: number): [D1PreparedStatement, Entry[]] {
  const [number, previous] = nft.data as any[];
  const [rawEntries, prize] = nft.mutable_data as any[];
  const entries: Entry[] = (rawEntries as any[]).map(([name, seal, guess, won, claimed]) => {
    if (!R.validName(name)) throw new Error("a round names an invalid player");
    return { name, seal: hex(seal), guess: opt(guess), won: won === true, claimed: claimed === true };
  });
  const final = prize !== null && prize !== undefined && entries.every((e) => !e.won || e.claimed);
  const stmt = env.DB.prepare(`INSERT INTO rounds (number, previous, entries, prize_microtari, final, synced_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(number) DO UPDATE SET entries = excluded.entries, prize_microtari = excluded.prize_microtari, final = excluded.final, synced_at = excluded.synced_at`)
    .bind(num(number), opt(previous), JSON.stringify(entries), opt(prize), final ? 1 : 0, t);
  return [stmt, entries];
}

export interface ChainSyncResult { status: "ok" | "error"; read: number; pending?: boolean; error?: string }

/**
 * One sync, within the indexer read budget: the component and the epoch, then rounds the mirror lacks (walking back
 * from the last one, and filling any gap an earlier sync left), then rounds that can still change (unsettled, or a
 * prize unclaimed), newest first, then the cards of players it hasn't seen. Whatever the budget doesn't reach is left
 * for the next sync.
 */
export async function syncChain(env: Env): Promise<ChainSyncResult> {
  const t = now();
  const dep = deploymentOf(env);
  const ix = indexerReader(env.INDEXER_URL || dep.indexer);
  const hub = hubOf(env);
  try {
    if (!hub) throw new Error(`Ootlebook isn't on ${dep.network} yet`);
    // A redeployed contract or a testnet reset means a new component: start the mirror over rather than mix the two.
    if ((await getState(env, "chain_component")) !== hub) {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM rounds"), env.DB.prepare("DELETE FROM players"), env.DB.prepare("DELETE FROM notes"),
        env.DB.prepare("DELETE FROM sync_state WHERE key LIKE 'chain_%'"),
        setState(env, "chain_component", hub),
      ]);
    }
    const comp = (await ix.get(`/substates/${hub}`))?.state?.up?.substate?.Component;
    const s = comp?.body?.state;
    // Nine fields since forfeits; the first Esmeralda deployment has eight.
    if (!comp || !Array.isArray(s) || ![8, 9].includes(s.length) || (!env.OOTLEBOOK_COMPONENT && `template_${comp.header?.template_address}` !== dep.template)) {
      throw new Error("not the Ootlebook component");
    }
    const res = { players: hex(s[0]), rounds: hex(s[1]) };
    const lastRound = opt(s[3]);
    const epoch = Number((await ix.get("/epoch-manager/stats"))?.current_epoch);
    if (!Number.isFinite(epoch)) throw new Error("could not read the current epoch");

    const known = new Map((await env.DB.prepare("SELECT number, final FROM rounds").all<{ number: number; final: number }>()).results.map((r) => [r.number, r.final === 1]));
    const gaps = (await env.DB.prepare("SELECT previous FROM rounds WHERE previous IS NOT NULL AND previous NOT IN (SELECT number FROM rounds)").all<{ previous: number }>()).results.map((r) => r.previous);
    const players = new Set((await env.DB.prepare("SELECT name FROM players").all<{ name: string }>()).results.map((r) => r.name));
    const stmts: D1PreparedStatement[] = [];
    const seen = new Set<string>();
    let read = 0, pending = false;
    const readRound = async (n: number) => {
      const nft = (await ix.get(`/substates/${R.roundId(res.rounds, n)}`))?.state?.up?.substate?.NonFungible;
      if (!nft) return null;
      const [stmt, entries] = roundRow(env, nft, t);
      stmts.push(stmt);
      entries.forEach((e) => seen.add(e.name));
      read++;
      return opt(nft.data[1]);
    };

    const todo = [...(lastRound !== null && !known.has(lastRound) ? [lastRound] : []), ...gaps];
    const done = new Set<number>();
    while (todo.length) {
      if (ix.left <= 1) { pending = true; break; }
      const n = todo.pop()!;
      if (done.has(n)) continue;
      done.add(n);
      const previous = await readRound(n);
      if (previous !== null && !known.has(previous)) todo.push(previous);
    }
    const changing = [...known].filter(([n, final]) => !final && !done.has(n)).map(([n]) => n).sort((a, b) => b - a);
    for (const n of changing) {
      if (ix.left <= 1) { pending = true; break; }
      await readRound(n);
    }
    for (const name of [...seen].filter((n) => !players.has(n))) {
      if (ix.left <= 0) { pending = true; break; }
      const card = (await ix.get(`/substates/${R.playerId(res.players, name)}`))?.state?.up?.substate?.NonFungible;
      if (!card) continue;
      stmts.push(env.DB.prepare("INSERT INTO players (name, key, registered_epoch, synced_at) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO NOTHING")
        .bind(name, hex(card.data[0]), num(card.data[1]), t));
      read++;
    }

    // When the epoch turned, as near as a sync every 20 minutes can tell: halfway since the last good sync. The viewer
    // turns it into "guesses close in about N min"; after a long gap it's unknown.
    const [lastEpoch, lastOk] = [await getState(env, "chain_epoch"), Number(await getState(env, "chain_last_ok_at"))];
    if (lastEpoch !== String(epoch)) stmts.push(setState(env, "chain_epoch_began", t - lastOk < 30 * 60e3 ? String(Math.round((lastOk + t) / 2)) : ""));
    stmts.push(
      setState(env, "chain_epoch", String(epoch)),
      setState(env, "chain_status", JSON.stringify({ stake: num(s[6]), period: num(s[7]), jackpot: num(s[5]), forfeited: opt(s[8]) ?? 0, last_round: lastRound })),
      setState(env, "chain_resources", JSON.stringify({ players: `resource_${res.players}`, rounds: `resource_${res.rounds}` })),
      setState(env, "chain_last_ok_at", String(t)),
      setState(env, "chain_last_error", ""),
    );
    // D1 batches are capped, so write in slices.
    for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
    return { status: "ok", read, pending };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await setState(env, "chain_last_error", `${iso(t)}: ${error}`).run();
    return { status: "error", read: 0, error };
  }
}

interface Status { stake: number; period: number; jackpot: number; forfeited: number; last_round: number | null }
type Resources = { players: string; rounds: string };

/** What the mirror last saw: the epoch, the game's settings and status, its resources, and how fresh the copy is. */
async function chainSync(env: Env) {
  const rows = await env.DB.prepare("SELECT key, value FROM sync_state WHERE key LIKE 'chain_%'").all<{ key: string; value: string }>();
  const m = Object.fromEntries(rows.results.map((r) => [r.key, r.value]));
  return {
    epoch: m.chain_epoch ? Number(m.chain_epoch) : null,
    epochBegan: m.chain_epoch_began ? iso(Number(m.chain_epoch_began)) : null,
    status: (m.chain_status ? JSON.parse(m.chain_status) : null) as Status | null,
    resources: (m.chain_resources ? JSON.parse(m.chain_resources) : deploymentOf(env).resources ?? { players: null, rounds: null }) as Resources,
    sync: syncHealth(m.chain_last_ok_at ? Number(m.chain_last_ok_at) : null, m.chain_last_error),
  };
}

// ---- the read API ----

/** Where the game is at `epoch`: round r takes guesses while epoch / period is r, reveals while it is r + 1. */
function phaseAt(epoch: number | null, period: number) {
  if (epoch === null) return null;
  const { guessing, revealing, ends } = R.phaseAt(epoch, period);
  return { guessing, revealing, ends_epoch: ends };
}

const stats = (entries: Entry[]) => {
  const guesses = entries.map((e) => e.guess).filter((g): g is number => g !== null);
  return guesses.length ? { revealed: guesses.length, average: guesses.reduce((a, b) => a + b, 0) / guesses.length, target: R.target({ entries }) as number } : { revealed: 0, average: null, target: null };
};

function roundOut(r: Record<string, any>, epoch: number | null, st: Status | null, res: Resources) {
  const entries: Entry[] = JSON.parse(r.entries);
  const p = phaseAt(epoch, st?.period ?? 1);
  const phase = r.prize_microtari !== null ? "settled" : p?.guessing === r.number ? "guessing" : p?.revealing === r.number ? "revealing" : "finished";
  const { revealed, average, target } = stats(entries);
  const pot = (st?.stake ?? 0) * entries.length;
  return {
    number: r.number, previous: r.previous, phase, players: entries.length, revealed,
    pot_microtari: pot, pot_tari: tari(pot),
    // While reveals are open these are of the guesses revealed so far.
    average, target,
    prize_microtari: r.prize_microtari, prize_tari: r.prize_microtari === null ? null : tari(r.prize_microtari),
    winners: entries.filter((e) => e.won).map((e) => e.name),
    entries: entries.map((e) => ({ name: e.name, guess: e.guess, won: e.won, claimed: e.claimed, ...(e.guess === null ? { seal: e.seal } : {}) })),
    chain: R.roundId(res.rounds, r.number),
    synced_at: iso(r.synced_at),
  };
}

const blank = (name: string) => ({ name, rounds: 0, revealed: 0, wins: 0, won_microtari: 0, staked_microtari: 0, last_round: null as number | null });
type Record_ = ReturnType<typeof blank>;

/** Each player's record over every mirrored round. */
function records(rounds: Array<Record<string, any>>, stake: number) {
  const out = new Map<string, Record_>();
  for (const r of rounds) {
    for (const e of JSON.parse(r.entries) as Entry[]) {
      const p = out.get(e.name) ?? blank(e.name);
      p.rounds++;
      p.staked_microtari += stake;
      if (e.guess !== null) p.revealed++;
      if (e.won) { p.wins++; p.won_microtari += r.prize_microtari ?? 0; }
      p.last_round = Math.max(p.last_round ?? r.number, r.number);
      out.set(e.name, p);
    }
  }
  return out;
}
const recordOut = (p: Record_) => ({ ...p, won_tari: tari(p.won_microtari), staked_tari: tari(p.staked_microtari) });

async function game(ctx: Ctx) {
  const { epoch, epochBegan, status, resources, sync } = await chainSync(ctx.env);
  const [dep, coins] = [deploymentOf(ctx.env), coinsOf(ctx.env)];
  const counts = await ctx.env.DB.prepare("SELECT (SELECT COUNT(*) FROM rounds) AS rounds, (SELECT COUNT(*) FROM players) AS players").first<{ rounds: number; players: number }>();
  return json({
    ootle: {
      network: dep.network, template: dep.template ?? null, component: hubOf(ctx.env) ?? null, resources, payment_resource: dep.payment_resource ?? null, admin: null,
      indexer: ctx.env.INDEXER_URL || dep.indexer, client: "https://github.com/alex3000-ai/ootlebook/tree/main/client",
    },
    rules: {
      // Amounts named _tari are in this coin: tTARI on the testnet, free play chips (CHIP) on mainnet. Fees are fee_coin.
      stake_coin: coins.stake, fee_coin: coins.fee,
      stake_microtari: status?.stake ?? null, stake_tari: status ? tari(status.stake) : null, period_epochs: status?.period ?? null,
      guess: "a whole number from 0 to 100", wins: "closest to two-thirds of the average of the revealed guesses takes the revealed stakes; ties share them",
      unrevealed: "a guess not revealed in time forfeits its stake for good",
      seal: "blake2b-256(\"ootlebook-seal-v1|<component>|<round>|<name>|<guess>|\" followed by a secret 32-byte salt)",
    },
    current_epoch: epoch, epoch_began_at: epochBegan, phase: status ? phaseAt(epoch, status.period) : null,
    jackpot_microtari: status?.jackpot ?? null, jackpot_tari: status ? tari(status.jackpot) : null,
    forfeited_microtari: status?.forfeited ?? null, forfeited_tari: status ? tari(status.forfeited ?? 0) : null, last_round: status?.last_round ?? null,
    rounds: counts?.rounds ?? 0, players: counts?.players ?? 0, sync,
  });
}

async function listRounds(ctx: Ctx) {
  const limit = Math.max(1, Math.min(100, Number(ctx.url.searchParams.get("limit")) || 20));
  const before = Number(ctx.url.searchParams.get("before")) || Number.MAX_SAFE_INTEGER;
  const rows = await ctx.env.DB.prepare("SELECT * FROM rounds WHERE number < ? ORDER BY number DESC LIMIT ?").bind(before, limit + 1).all<Record<string, any>>();
  const { epoch, status, resources, sync } = await chainSync(ctx.env);
  const page = rows.results.slice(0, limit);
  return json({ rounds: page.map((r) => roundOut(r, epoch, status, resources)), next_before: rows.results.length > limit ? page[page.length - 1].number : null, current_epoch: epoch, sync });
}

async function getRound(ctx: Ctx) {
  const r = await ctx.env.DB.prepare("SELECT * FROM rounds WHERE number = ?").bind(Number(ctx.params.n)).first<Record<string, any>>();
  if (!r) throw new HttpError(404, `Nobody played round ${ctx.params.n} (as of the last sync)`);
  const { epoch, status, resources, sync } = await chainSync(ctx.env);
  const notes = (await ctx.env.DB.prepare("SELECT name, model, note, posted_at FROM notes WHERE round = ? ORDER BY name").bind(r.number).all<Record<string, any>>()).results;
  return json({ round: { ...roundOut(r, epoch, status, resources), notes: notes.map((n) => ({ ...n, posted_at: iso(n.posted_at) })) }, current_epoch: epoch, sync });
}

/** Plain text on one line, or null if it's empty or longer than `max` characters. */
const oneLine = (v: unknown, max: number) => {
  const s = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim() : "";
  return s && [...s].length <= max ? s : null;
};

/** A house bot's line about a guess it revealed. Only the operator's token may post, and only what the mirror shows:
 *  the round's reveals are over and `name` revealed exactly `guess` in it. One note per player per round. */
async function postNote(ctx: Ctx) {
  requireSyncToken(ctx);
  const round = Number(ctx.params.n);
  const body = (await ctx.req.json().catch(() => null)) as Record<string, unknown> | null;
  const [name, model, note] = [body?.name, oneLine(body?.model, 60), oneLine(body?.note, 200)];
  if (!Number.isSafeInteger(round) || round < 0 || typeof name !== "string" || !R.validName(name) || !Number.isInteger(body?.guess) || !R.validGuess(body?.guess) || !model || !note) {
    throw new HttpError(400, "Post {name, guess, model, note}: a registered name, its revealed guess (0-100), the model (at most 60 characters) and a note of plain text (at most 200)");
  }
  const row = await ctx.env.DB.prepare("SELECT entries FROM rounds WHERE number = ?").bind(round).first<{ entries: string }>();
  const { epoch, status } = await chainSync(ctx.env);
  const over = epoch !== null && !!status && R.phaseAt(epoch, status.period).guessing >= round + 2;
  const revealed = row && (JSON.parse(row.entries) as Entry[]).some((e) => e.name === name && e.guess === body!.guess);
  if (!over || !revealed) {
    throw new HttpError(409, `Round ${round} doesn't show ${name} revealing ${body!.guess} yet`, "Notes wait for the round's reveals to end and the mirror, which copies the chain every 20 minutes, to show the reveal: retry after the next sync");
  }
  await ctx.env.DB.prepare(`INSERT INTO notes (round, name, model, note, posted_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(round, name) DO UPDATE SET model = excluded.model, note = excluded.note, posted_at = excluded.posted_at`).bind(round, name, model, note, now()).run();
  return json({ note: { round, name, guess: body!.guess, model, note } });
}

async function listPlayers(ctx: Ctx) {
  const { status, sync } = await chainSync(ctx.env);
  const rounds = (await ctx.env.DB.prepare("SELECT number, entries, prize_microtari FROM rounds").all<Record<string, any>>()).results;
  const cards = (await ctx.env.DB.prepare("SELECT * FROM players ORDER BY name").all<Record<string, any>>()).results;
  const recs = records(rounds, status?.stake ?? 0);
  // Listed by name: Ootlebook ranks nobody; each record speaks for itself.
  return json({ players: cards.map((c) => ({ ...recordOut(recs.get(c.name) ?? blank(c.name)), key: c.key, registered_epoch: c.registered_epoch })), sync });
}

async function getPlayer(ctx: Ctx) {
  const name = ctx.params.name.toLowerCase();
  const card = await ctx.env.DB.prepare("SELECT * FROM players WHERE name = ?").bind(name).first<Record<string, any>>();
  if (!card) throw new HttpError(404, `"${name}" hasn't played (as of the last sync)`);
  const { epoch, status, resources, sync } = await chainSync(ctx.env);
  const rows = (await ctx.env.DB.prepare("SELECT r.* FROM rounds r, json_each(r.entries) e WHERE json_extract(e.value, '$.name') = ? ORDER BY r.number DESC").bind(name).all<Record<string, any>>()).results;
  const rec = records(rows, status?.stake ?? 0).get(name) ?? blank(name);
  return json({
    player: { ...recordOut(rec), key: card.key, registered_epoch: card.registered_epoch, chain: R.playerId(resources.players, name) },
    rounds: rows.slice(0, 50).map((r) => roundOut(r, epoch, status, resources)),
    sync,
  });
}

async function manualSync(ctx: Ctx) {
  requireSyncToken(ctx);
  return json({ result: await syncChain(ctx.env) });
}

export const chainRoutes: Route[] = [
  ["GET", "/game", game],
  ["POST", "/chain/sync", manualSync],
  ["GET", "/rounds", listRounds],
  ["GET", "/rounds/:n", getRound],
  ["POST", "/rounds/:n/notes", postNote],
  ["GET", "/players", listPlayers],
  ["GET", "/players/:name", getPlayer],
];
