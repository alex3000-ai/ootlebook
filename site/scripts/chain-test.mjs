// The game's mirror and community sources against local `wrangler dev`, with a simulated Ootle indexer and forum
// and registry on 127.0.0.1:5198 (no tTARI; link checks still reach the internet). Needs in .dev.vars:
// SYNC_TOKEN=local-dev-sync-token, OOTLEBOOK_COMPONENT=component_ followed by c0 32 times, and INDEXER_URL, FORUM_URL
// and REGISTRY_URL all http://127.0.0.1:5198.
// It empties the local mirror tables first. NETWORK=mainnet tests a `wrangler dev --env mainnet` instead.
//   BASE=http://localhost:8787 npm run test:chain

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const BASE = process.env.BASE || "http://localhost:8787";
const SYNC = { "x-sync-token": process.env.SYNC_TOKEN || "local-dev-sync-token" };
const HUB = `component_${"c0".repeat(32)}`;
const RES = { players: "c1", rounds: "c2" };
let failures = 0;

function check(cond, label, extra) {
  console.log(`${cond ? "✅" : "❌"} ${label}`);
  if (!cond) {
    failures++;
    if (extra !== undefined) console.log("   ", JSON.stringify(extra).slice(0, 700));
  }
}

const DB = process.env.NETWORK === "mainnet" ? ["ootlebook-mainnet-cache", "--env", "mainnet"] : ["ootlebook-cache"];
const sql = (command) => JSON.parse(execFileSync("npx", ["wrangler", "d1", "execute", ...DB, "--local", "--json", "--command", command], { encoding: "utf8" }))[0].results;

async function call(method, path, { headers = {}, body } = {}) {
  const res = await fetch(`${BASE}${path}`, { method, headers: body ? { ...headers, "content-type": "application/json" } : headers, body: body && JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => null) };
}
const sync = async () => (await call("POST", "/api/v1/chain/sync", { headers: SYNC })).data.result;

// ---- the simulated game: rounds 100-147 settled and claimed (alice alone, guessing 0), 148 finished but unsettled,
// 149 taking reveals, 150 taking guesses. 51 rounds: more than one sync's read budget. ----
const bytes = (hex) => ({ "@cbor": "bytes", hex });
const tag = (t, hex) => ({ "@cbor": "tag", tag: t, value: bytes(hex) });
const key = (c) => bytes(c.repeat(32));
const entry = (name, guess, won = false, claimed = false) => ({ name, guess, won, claimed });
const chain = { epoch: 150, jackpot: 0, forfeited: 200000, rounds: {}, players: { alice: "a1", bob: "b1", carol: "c3" }, forumOk: true };
for (let n = 100; n <= 147; n++) chain.rounds[n] = { entries: [entry("alice", 0, true, true)], prize: 100000 };
chain.rounds[148] = { entries: [entry("alice", 30), entry("bob", 60), entry("carol", null)] };
chain.rounds[149] = { entries: [entry("alice", 10), entry("bob", null)] };
chain.rounds[150] = { entries: [entry("alice", null), entry("bob", null)] };
// The chain leaves trailing empty fields out: no `previous` on the first round, no prize until settled.
const trim = (a) => { while (a.length && a[a.length - 1] === null) a.pop(); return a; };
const nft = (data, mutable_data) => ({ state: { up: { substate: { NonFungible: { data, mutable_data } } } } });
const roundNft = (n) => {
  const r = chain.rounds[n];
  return r && nft(trim([n, n > 100 ? n - 1 : null]), trim([r.entries.map((e) => [e.name, key("5e"), e.guess, e.won, e.claimed]), r.prize ?? null]));
};
const sha = (text) => createHash("sha256").update(text).digest("hex");
const pkg = (id, download, sha256) => ({ id, kind: "skill", name: id, version: "1.0.0", license: "MIT", maintainers: ["someone"], permissions: [], network_hosts: [], risk: "low", download, sha256 });
const CATALOG = { schema_version: 1, revision: "abc", publisher: "test", packages: [pkg("good", "downloads/good.zip", sha("good package")), pkg("swapped", "downloads/swapped.zip", sha("good package"))] };
const FORUM_POST = `<h2>Quick Navigation</h2><ol>
<li><a href="https://caravellabs.net/?utm_source=x" rel="nofollow">Caravel Labs</a> — Communication / Private Messages</li>
<li><a href="https://community.example/t/1">Forum-only app</a> — Games</li>
</ol><h2>Current apps</h2>`;

const reads = { rounds: [] };
const server = createServer((req, res) => {
  const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const url = new URL(req.url, "http://x"), p = url.pathname;
  if (p === `/substates/${HUB}`) {
    return send(200, { state: { up: { substate: { Component: { header: { template_address: "00".repeat(32) }, body: { state: [
      tag(131, RES.players.repeat(32)), tag(131, RES.rounds.repeat(32)), [tag(132, "dd".repeat(32))], Math.max(...Object.keys(chain.rounds).map(Number)),
      tag(132, "de".repeat(32)), chain.jackpot, 100000, 1, chain.forfeited,
    ] } } } } } });
  }
  if (p === "/epoch-manager/stats") return send(200, { current_epoch: chain.epoch });
  const round = new RegExp(`^/substates/nft_${RES.rounds.repeat(32)}_u64_(\\d+)$`).exec(p);
  if (round) { reads.rounds.push(Number(round[1])); return roundNft(Number(round[1])) ? send(200, roundNft(Number(round[1]))) : send(404, {}); }
  const player = new RegExp(`^/substates/nft_${RES.players.repeat(32)}_str_(.+)$`).exec(p);
  if (player) return chain.players[player[1]] ? send(200, nft([key(chain.players[player[1]]), 90], [])) : send(404, {});
  if (p === "/catalog.json") return send(200, CATALOG);
  if (p === "/downloads/good.zip") { res.writeHead(200); return res.end("good package"); }
  if (p === "/downloads/swapped.zip") { res.writeHead(200); return res.end("not what the catalog says"); }
  if (p === "/t/281.json") return chain.forumOk ? send(200, { title: "Community Apps Directory", posts_count: 10, post_stream: { posts: [{ cooked: FORUM_POST }] } }) : send(503, {});
  send(404, {});
});
await new Promise((r) => server.listen(5198, "127.0.0.1", r));

try {
  sql("DELETE FROM rounds");
  sql("DELETE FROM players");
  sql("DELETE FROM notes");
  sql("DELETE FROM sync_state WHERE key LIKE 'chain_%'");

  // --- the first syncs read every round, walking back, and fill the gap the read budget left ---
  check((await call("POST", "/api/v1/chain/sync")).status === 403, "chain sync needs the operator token");
  const s1 = await sync();
  check(s1?.status === "ok" && s1.pending === true && s1.read < 51, "the first sync reads what its budget allows and says more is pending", s1);
  const s2 = await sync();
  const s3 = await sync();
  check(sql("SELECT COUNT(*) AS n FROM rounds")[0].n === 51 && sql("SELECT COUNT(*) AS n FROM players")[0].n === 3 && !s3.pending, "later syncs fill the gap and read the players", [s2, s3]);
  reads.rounds = [];
  const s4 = await sync();
  check(s4.read === 3 && reads.rounds.sort().join() === "148,149,150", "a steady sync re-reads only the rounds that can still change", reads.rounds);

  // --- the API ---
  const g = (await call("GET", "/api/v1/game")).data;
  check(g.phase?.guessing === 150 && g.phase.revealing === 149 && g.phase.ends_epoch === 151 && g.rules.stake_tari === "0.1" && g.last_round === 150 && g.rounds === 51 && g.players === 3 && g.ootle.admin === null && g.forfeited_tari === "0.2",
    "the game: phase, rules, counts, forfeits and no admin", g);
  const top = (await call("GET", "/api/v1/rounds?limit=3")).data;
  check(top.rounds.map((r) => `${r.number}:${r.phase}`).join() === "150:guessing,149:revealing,148:finished" && top.next_before === 148, "rounds newest first, each with its phase", top.rounds);
  const [r150, r149, r148] = top.rounds;
  check(r150.entries[0].guess === null && r150.entries[0].seal === "5e".repeat(32) && r150.target === null, "sealed guesses show only their seal", r150.entries);
  check(r149.revealed === 1 && Math.abs(r149.target - 20 / 3) < 1e-9 && !("seal" in r149.entries[0]), "while revealing, the target is of the guesses revealed so far", r149);
  check(r148.average === 45 && r148.target === 30 && r148.pot_tari === "0.3" && r148.winners.length === 0 && r148.prize_tari === null, "a finished round shows its target before anyone settles it", r148);
  check((await call("GET", "/api/v1/rounds?before=148&limit=100")).data.rounds.length === 48 && (await call("GET", "/api/v1/rounds/99")).status === 404, "paging back, and a round nobody played is a 404");
  const alice = (await call("GET", "/api/v1/players/alice")).data.player;
  check(alice.rounds === 51 && alice.wins === 48 && alice.won_tari === "4.8" && alice.staked_tari === "5.1" && alice.key === "a1".repeat(32), "a player's record over every round", alice);
  check((await call("GET", "/api/v1/players")).data.players.map((p) => p.name).join() === "alice,bob,carol" && (await call("GET", "/api/v1/players/dave")).status === 404, "players by name; an unknown one is a 404");

  // --- a bot's line about its guess: only the operator's, only once the reveals are over and the chain shows that guess ---
  const post = (round, body, headers = SYNC) => call("POST", `/api/v1/rounds/${round}/notes`, { headers, body });
  const line = { name: "alice", guess: 30, model: "qwen3-8b", note: "two-thirds of 45 is 30" };
  check((await post(148, line, {})).status === 403, "a note needs the operator token");
  check((await post(148, line)).status === 200, "a note for a guess the chain shows revealed, after the reveals, is taken");
  check((await post(148, { ...line, guess: 31 })).status === 409 && (await post(148, { ...line, name: "carol", guess: 30 })).status === 409, "a guess other than the revealed one, or one never revealed, is a 409");
  check((await post(149, { ...line, guess: 10 })).status === 409 && (await post(999, line)).status === 409, "a round still taking reveals, or one nobody played, is a 409");
  const long = await Promise.all([{ ...line, note: "x".repeat(201) }, { ...line, model: "m".repeat(61) }, { ...line, note: "   " }, { ...line, name: "NOT A NAME" }, { ...line, guess: "30" }].map((b) => post(148, b)));
  check(long.every((r) => r.status === 400) && (await call("POST", "/api/v1/rounds/148/notes", { headers: SYNC })).status === 400, "a note over 200 characters, a model over 60, empty text, a bad name or a non-number guess is a 400");
  check((await post(148, { ...line, note: "x".repeat(200), model: "m".repeat(60) })).status === 200, "200 characters and a 60-character model are the limits");
  await post(148, { ...line, note: "  second\n\tthought  " });
  const noted = (await call("GET", "/api/v1/rounds/148")).data.round.notes;
  check(noted.length === 1 && noted[0].name === "alice" && noted[0].note === "second thought" && noted[0].model === "qwen3-8b", "one note per player and round: the later one replaces it, on one line", noted);
  check((await call("GET", "/api/v1/rounds/149")).data.round.notes.length === 0, "a round with no notes returns an empty list");

  // --- settling and claiming are picked up; then the round is final ---
  chain.epoch = 151;
  Object.assign(chain.rounds[148], { prize: 300000, entries: [entry("alice", 30, true), entry("bob", 60), entry("carol", null)] });
  await sync();
  const settled = (await call("GET", "/api/v1/rounds/148")).data.round;
  check(settled.phase === "settled" && settled.winners.join() === "alice" && settled.prize_tari === "0.3", "a settlement is picked up", settled);
  const turned = (await call("GET", "/api/v1/game")).data.epoch_began_at;
  check(g.epoch_began_at === null && Date.now() - Date.parse(turned) < 60e3, "a new epoch is dated, for the viewer's countdown", [g.epoch_began_at, turned]);
  chain.rounds[148].entries[0].claimed = true;
  await sync();
  reads.rounds = [];
  await sync();
  check(!reads.rounds.includes(148) && sql("SELECT final FROM rounds WHERE number = 148")[0].final === 1, "once every prize is claimed, the round is final and isn't read again", reads.rounds);

  // --- a new component (a redeploy or a testnet reset) starts the mirror over ---
  sql("UPDATE sync_state SET value = 'component_old' WHERE key = 'chain_component'");
  sql("INSERT INTO rounds (number, previous, entries, prize_microtari, final, synced_at) VALUES (7, NULL, '[]', NULL, 0, 0)");
  await sync();
  check(sql("SELECT number FROM rounds WHERE number = 7").length === 0 && sql("SELECT COUNT(*) AS n FROM notes")[0].n === 0, "a new component empties the old mirror, notes included");

  // --- community sources ---
  const ss = (await call("POST", "/api/v1/sources/sync", { headers: SYNC })).data.result;
  check(ss.status === "ok" && ss.items === 4, "the forum directory and the registry are read", ss);
  const registry = (await call("GET", "/api/v1/sources")).data.sources.find((x) => x.id === "tari-agent-registry");
  const [good, swapped] = registry.items;
  check(good.verified?.matches === true && good.license === "MIT" && good.permissions.join() === "" && good.url.endsWith("/packages/skills/good"),
    "a registry package whose download matches the catalog's SHA-256 says so, with what it declares", good);
  check(swapped.verified?.matches === false && swapped.verified.read === true, "a download that doesn't match the catalog is flagged", swapped);
  check((await call("POST", "/api/v1/sources/sync", { headers: SYNC })).data.links?.checked > 0, "outside links are checked");
  const src = (await call("GET", "/api/v1/sources")).data;
  const forum = src.sources.find((x) => x.id === "tari-forum-apps");
  check(forum.items[0].title === "Caravel Labs" && forum.items[0].category === "Communication / Private Messages" && forum.items[0].url === "https://caravellabs.net/",
    "forum items keep their name, category and link (tracking parameters stripped)", forum.items);
  check(src.sources.some((x) => x.id === "ootle-lobby" && x.items_endpoint === "/api/v1/projects") && src.curated.list.endsWith("sources.json"), "the Lobby is listed and the source list is public", src);
  chain.forumOk = false;
  const bad = (await call("POST", "/api/v1/sources/sync", { headers: SYNC })).data.result;
  const kept = (await call("GET", "/api/v1/sources")).data;
  check(bad.status === "error" && kept.sources.find((x) => x.id === "tari-forum-apps").items.length === 2 && kept.last_error.includes("503"), "a forum outage keeps the last copy and says so", kept.last_error);

  // --- pages ---
  for (const path of ["/rounds", "/rounds/148", "/players/alice", "/projects"]) {
    const r = await fetch(`${BASE}${path}`);
    check(r.status === 200 && (await r.text()).includes('id="app"'), `page ${path} served`);
  }
} finally {
  server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll chain checks passed");
process.exit(failures ? 1 : 0);
