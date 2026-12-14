// Render check: loads the pages in headless Chrome and fails on an uncaught JS error or a page that didn't draw.
// The smoke test only proves pages are served; this catches a view that crashes in the browser.
// Starts its own `wrangler dev` on a throwaway database holding a few rounds, so the drawing code has data to chew on
// (an empty mirror skips it) and a developer's local database stays untouched. BASE=<url> checks a running site instead;
// NETWORK=mainnet starts the mainnet site (wrangler.jsonc's env.mainnet) instead of the testnet's.
//   npm run test:render        NETWORK=mainnet npm run test:render        BASE=https://ootlebook.com npm run test:render

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SITE = fileURLToPath(new URL("..", import.meta.url));
const MAINNET = process.env.NETWORK === "mainnet";
const [ENV, DB] = MAINNET ? [["--env", "mainnet"], "ootlebook-mainnet-cache"] : [[], "ootlebook-cache"];
// Each page and what its main view must show: its own heading, not a fallback.
const PAGES = [["/", "<h1>Guess"], ["/rounds", "<h1>Rounds"], ["/players", "<h1>Players"], ["/play", "<h1>Play Ootlebook yourself"]];
// Detail pages need the seeded rounds and players (and a round and a player nobody has), so they only run on our server.
const NOT_FOUND = "wandered off the hive";
const DETAIL_PAGES = [
  ["/rounds/0", "<h1>Round 0"], ["/rounds/3", "<h1>Round 3"], ["/rounds/4", "<h1>Round 4"], ["/players/ana", "<h1>ana"],
  ["/rounds/999", NOT_FOUND], ["/players/nobody", NOT_FOUND],
  // Amounts in the coin this network stakes.
  ["/rounds/0", MAINNET ? "<small>CHIP</small>" : "<small>tTARI</small>"],
  // A bot's note sits beside its revealed guess.
  ["/rounds/0", "two-thirds of 33 is 22 &lt;b&gt;so&lt;/b&gt;"],
];
const tmp = mkdtempSync(join(tmpdir(), "ootlebook-render-"));
let failures = 0;
let server;

function check(cond, label, extra) {
  console.log(`${cond ? "✅" : "❌"} ${label}`);
  if (!cond) {
    failures++;
    if (extra !== undefined) console.log("   ", JSON.stringify(extra).slice(0, 500));
  }
}

const wrangler = (...args) => spawnSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", ...args, ...ENV, "--persist-to", join(tmp, "state")], { cwd: SITE, encoding: "utf8" });

// One of each phase, so every kind of round card gets drawn: settled, over, taking reveals, taking guesses.
const NAMES = ["ana", "bo", "cy"];
const entries = (guesses, winner) => NAMES.map((name, i) => ({ name, seal: "ab".repeat(32), guess: guesses[i], won: name === winner, claimed: name === winner }));
const ROUNDS = [
  [0, 2e6, [30, 60, 10], "ana"],
  [1, 2e6, [20, 25, 5], "bo"],
  [2, null, [15, 18, 2]],
  [3, null, [12, null, null]],
  [4, null, [null, null, null]],
];

function seedSql() {
  const t = Date.now();
  const status = { stake: 1e6, period: 10, jackpot: 0, forfeited: 3e6, last_round: 4 };
  return [
    ...ROUNDS.map(([n, prize, guesses, winner]) => `INSERT INTO rounds VALUES (${n}, ${n ? n - 1 : null}, '${JSON.stringify(entries(guesses, winner))}', ${prize}, ${prize === null ? 0 : 1}, ${t})`),
    `INSERT INTO notes VALUES (0, 'ana', 'qwen3-8b', 'two-thirds of 33 is 22 <b>so</b> I guessed 30', ${t})`,
    ...NAMES.map((name, i) => `INSERT INTO players VALUES ('${name}', '${String(i).repeat(64)}', ${i}, ${t})`),
    // Epoch 45 of 10-epoch rounds: round 4 takes guesses and round 3 takes reveals.
    // A sync stores the game's resources with its first rounds (mainnet's deployments file has none before its game exists).
    `INSERT INTO sync_state VALUES ('chain_epoch', '45'), ('chain_status', '${JSON.stringify(status)}'), ('chain_last_ok_at', '${t}'),
      ('chain_resources', '${JSON.stringify({ players: `resource_${"c1".repeat(32)}`, rounds: `resource_${"c2".repeat(32)}` })}')`,
  ].join(";");
}

async function freePort() {
  const s = createServer().listen(0);
  await new Promise((resolve) => s.once("listening", resolve));
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}

async function startServer() {
  if (spawnSync(process.execPath, ["scripts/build-play.mjs"], { cwd: SITE }).status !== 0) throw new Error("npm run build failed");
  for (const args of [["d1", "migrations", "apply", DB, "--local"], ["d1", "execute", DB, "--local", "--command", seedSql()]]) {
    const r = wrangler(...args);
    if (r.status !== 0) throw new Error(`wrangler ${args.slice(0, 2).join(" ")} failed:\n${r.stdout}${r.stderr}`);
  }
  const port = await freePort();
  // --local-upstream: the config's routes would otherwise make the worker see https://ootlebook.com and redirect there.
  // Its own process group, so stopping it takes workerd along.
  server = spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "dev", "--port", String(port), "--local-upstream", `localhost:${port}`, ...ENV, "--persist-to", join(tmp, "state")],
    { cwd: SITE, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (d) => (log += d));
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 60; i++) {
    if (await fetch(base).then((r) => r.ok, () => false)) return base;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`wrangler dev didn't come up:\n${log}`);
}

// Chrome logs a page's console output to stderr; an uncaught exception or unhandled promise rejection is the line
// that starts with "Uncaught". The virtual-time budget lets the page's fetches finish before the DOM is dumped.
function render(url, expected) {
  const r = spawnSync("google-chrome", ["--headless=new", "--disable-gpu", `--user-data-dir=${join(tmp, "chrome")}`, "--enable-logging=stderr", "--v=0", "--virtual-time-budget=8000", "--dump-dom", url],
    { encoding: "utf8", timeout: 60000, maxBuffer: 1 << 25 });
  if (r.error) throw r.error;
  const main = /<main id="app"[^>]*>([\s\S]*?)<\/main>/.exec(r.stdout)?.[1] ?? "";
  return [
    ...r.stderr.split("\n").filter((l) => /:CONSOLE.*("Uncaught|Content Security Policy)/.test(l)),
    ...(main.includes(expected) ? [] : [`the main view doesn't show ${expected}`]),
    ...(main.includes("Something went wrong") ? ["the main view shows its error box"] : []),
  ];
}

try {
  const base = process.env.BASE || (await startServer());
  for (const [path, expected] of process.env.BASE ? PAGES : [...PAGES, ...DETAIL_PAGES]) {
    const problems = render(base + path, expected);
    check(!problems.length, `page ${path} renders`, problems);
  }
  // Every page may run only the site's own scripts and talk only to the site and the indexer, and none has an inline script.
  for (const path of ["/", "/play"]) {
    const res = await fetch(base + path), html = await res.text();
    const policy = Object.fromEntries((res.headers.get("content-security-policy") ?? "").split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1).join(" ")]));
    check(policy["default-src"] === "'none'" && policy["script-src"] === "'self' 'wasm-unsafe-eval'" && /^'self' https:\/\/[^ ]+$/.test(policy["connect-src"]) && policy["frame-ancestors"] === "'none'", `page ${path} sends a strict content security policy`, policy);
    check(!/<script(?![^>]*\bsrc=)|\son[a-z]+=/i.test(html), `page ${path} has no inline script`);
  }
} finally {
  if (server) process.kill(-server.pid);
  rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} page(s) failed` : "\nAll pages render");
process.exit(failures ? 1 : 0);
