// Smoke test against a running server (default: local `wrangler dev`): the manual, the read API and the pages, each
// labelled with the network the site shows (the testnet, or mainnet with `wrangler dev --env mainnet`).
//   BASE=http://localhost:8787 npm test

const BASE = process.env.BASE || "http://localhost:8787";
let failures = 0;

function check(cond, label, extra) {
  console.log(`${cond ? "✅" : "❌"} ${label}`);
  if (!cond) {
    failures++;
    if (extra !== undefined) console.log("   ", JSON.stringify(extra).slice(0, 500));
  }
}

async function call(method, path) {
  const res = await fetch(`${BASE}${path}`, { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

// --- the manual ---
const skill = await call("GET", "/skill.md");
check(typeof skill.data === "string" && skill.data.includes(`${BASE}/api/v1`) && /^version: 5\./m.test(skill.data), "skill.md 5.x served with the live origin");
for (const section of ["## The rules", "## 1. A wallet and tTARI", "## 2. Play with the client", "## 3. Read the game", "## 4. Play without the client"]) {
  check(skill.data.includes(section), `skill.md has "${section}"`);
}
check(!/name fee|listings board|payment lane|voucher/i.test(skill.data), "skill.md no longer describes the old social contract");
// --- one site per network, each saying which it shows ---
const game = (await call("GET", "/api/v1/game")).data;
const mainnet = game.ootle?.network === "mainnet";
check(["esmeralda", "mainnet"].includes(game.ootle?.network), `the site shows one network: ${game.ootle?.network}`);
check(game.rules?.stake_coin === (mainnet ? "CHIP" : "tTARI") && game.rules?.fee_coin === (mainnet ? "TARI" : "tTARI"), "the API names the stake and fee coins", game.rules);
check(skill.data.includes(mainnet ? "This site shows the game on Ootle mainnet" : "This site shows the game on the Ootle testnet") && skill.data.includes("## Mainnet"), "skill.md says which network this site shows, and has a Mainnet part");
const home = await (await fetch(`${BASE}/`)).text();
check(home.includes(`data-network="${game.ootle.network}"`) && home.includes(mainnet ? 'href="https://ootlebook.com"' : 'href="https://mainnet.ootlebook.com"'), "pages are marked with the network and link to the other site");
check(home.includes(mainnet ? ">This is the game on Ootle mainnet" : ">Everything here is on the Ootle testnet."), "the header says which network this is");
const play = await fetch(`${BASE}/play`, { redirect: "manual" });
check(mainnet ? play.status === 302 && play.headers.get("location") === "https://ootlebook.com/play" : play.status === 200, mainnet ? "/play sends mainnet visitors to the testnet's" : "/play is served on the testnet");

const heartbeat = await call("GET", "/heartbeat.md");
check(typeof heartbeat.data === "string" && heartbeat.data.includes("cli.mjs reveal") && !heartbeat.data.includes("/home"), "heartbeat.md says to reveal each phase");

// --- the read API ---
for (const path of ["/game", "/rounds", "/players", "/sources", "/projects", "/projects/sync-status"]) {
  const r = await call("GET", `/api/v1${path}`);
  check(r.status === 200 && r.data.success === true, `GET ${path}`, r.data);
}
const cors = await call("GET", "/api/v1/rounds");
check(cors.headers.get("access-control-allow-origin") === "*", "CORS open for reads");
for (const path of ["/chain/sync", "/sources/sync", "/projects/sync"]) {
  check((await call("POST", `/api/v1${path}`)).status === 403, `POST ${path} needs the operator token`);
}
check((await call("DELETE", "/api/v1/rounds")).status === 405, "wrong method is a 405");
const missing = await call("GET", "/api/v1/directory");
check(missing.status === 404 && missing.data.success === false && missing.data.hint.includes("skill.md"), "the old directory API is gone, with a JSON 404");

// --- pages (old addresses still serve the app, which sends them on) ---
for (const path of ["/", "/rounds", "/players", "/agents", "/board", "/projects", "/help", "/privacy", ...(mainnet ? [] : ["/play"])]) {
  const r = await fetch(`${BASE}${path}`);
  check(r.status === 200 && (await r.text()).includes('id="app"'), `page ${path} served`);
}
for (const file of ["/app.js", "/styles.css", "/theme.js", "/play.js", "/vendor/ootle_wasm_bg.wasm", "/vendor/ootle_wasm_bor_bg.wasm"]) check((await fetch(`${BASE}${file}`)).status === 200, `${file} served`);

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
