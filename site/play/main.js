// The /play page: someone with no terminal plays Ootlebook with a key kept in this browser. On the testnet the key is a
// throwaway that the faucet funds. On mainnet stakes are free chips but fees are real TARI, which the key's owner sends
// it. The chain work is chain.js; this file is what they see and the steps it takes for them.

import { TARI } from "../../client/encode.mjs";
import { R, account, amountIn, checkNetwork, chips, claimChips, claimCoins, dep, faucet, keepSeal, newSecret, play, publicKeyOf, savedSeals, sealGuess, walletOf } from "./chain.js";
import { versus, working } from "./record.js";

const app = document.getElementById("app");
const store = localStorage;
const CHIPS = !!chips;
const ASK = 300_000, NEEDED = 20_000; // µT of TARI to ask the owner for, and the least a move needs on hand
const STAKE = Number(dep.settings.stake);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const num = (µ) => +(µ / 1e6).toFixed(4);
const stake = (µ) => `${num(µ)} ${CHIPS ? "chips" : "tTARI"}`;
const fees = (µ) => `${num(µ)} ${CHIPS ? "TARI" : "tTARI"}`;
const roundsFor = (µ) => Math.max(0, Math.floor((µ - NEEDED) / 10_000)); // a round costs about 0.01 in fees
const away = (n) => +n.toFixed(1);

// What this browser keeps: { secret, key, account, name, saved } (saved: the key file was downloaded).
let me = JSON.parse(store.getItem("ob_play") ?? "null");
const keep = () => store.setItem("ob_play", JSON.stringify(me));
let busy = "", problem = "", draft = { name: "", guess: "", account: "" }, bots = [];
let live = { rows: [], tari: null, chips: null, claimed: false, round: 0, closes: "", sealed: [], joined: false, record: null, error: "" };

const say = (e) => {
  const m = String(e?.message ?? e);
  if (/insufficient revealed funds/.test(m)) return CHIPS ? "Your key is short of TARI for the network's fee. Send it a little more." : "You don't have enough free coins left for that.";
  if (/is not taking (guesses|reveals)/.test(m)) return "That round has closed. The next one opens within the hour.";
  if (/Failed to fetch|NetworkError|Load failed/.test(m)) return "Couldn't reach the network. Check your connection and try again.";
  return m;
};

/** Runs one step with a message on screen, and shows what went wrong if it did. */
async function step(label, fn) {
  [busy, problem] = [label, ""];
  render();
  try { await fn(); } catch (e) { problem = say(e); }
  busy = "";
  render();
  scrollTo(0, 0);
  tick();
}

const wallet = () => walletOf(me.secret);
const send = (call, options) => play(wallet(), me.account, call, options);

async function start() {
  me = { secret: newSecret() };
  me.key = await publicKeyOf(wallet());
  keep();
  if (!CHIPS) await getCoins();
}

async function getCoins() {
  me.account = (await claimCoins(wallet())).account;
  keep();
}

/** Takes the account the owner's `fund` command printed, once it's on the network and belongs to this key. */
async function adopt(address) {
  if (!/^component_[0-9a-f]{64}$/.test(address)) throw new Error("That isn't an account address. It starts with component_ and the command prints it when it finishes.");
  const found = await account(address);
  if (!found) throw new Error("That account isn't on the network yet. If the command is still running, wait a minute and try again.");
  if (found.owner !== me.key) throw new Error("That account belongs to another key, so this page can't spend from it.");
  me.account = address;
  keep();
}

async function pickName(name) {
  const card = await R.player(name);
  if (card && card.key !== me.key) throw new Error(`The name ${name} is taken. Pick another.`);
  if (!card) await send(R.calls.register(me.account, name));
  me.name = name;
  keep();
}

async function sealNumber(wanted) {
  if (!R.validGuess(wanted)) throw new Error("Pick a whole number from 0 to 100.");
  const g = await R.game(), round = R.phaseAt(await R.currentEpoch(), g.period).guessing, card = await R.round(round);
  if (card?.entries.some((e) => e.name === me.name)) throw new Error("You've already guessed in this round. The next one opens within the hour.");
  await sealGuess(store, send, { payer: me.account, name: me.name, guess: wanted, round, stake: g.stake, exists: !!card });
}

function download() {
  const file = {
    about: `Your Ootlebook key. Keep it private: anyone with this file can play as you${CHIPS ? " and spend the TARI it holds" : ""}, and it is the only way back in if this browser forgets you.`,
    network: dep.network, secret: me.secret, account: me.account ?? null, name: me.name ?? null, guesses: me.name ? savedSeals(store, me.name) : [],
  };
  const link = Object.assign(document.createElement("a"), { download: "ootlebook-key.json", href: URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: "application/json" })) });
  link.click();
  URL.revokeObjectURL(link.href);
  me.saved = true;
  keep();
  render();
}

async function restore(file) {
  const f = JSON.parse(await file.text());
  const seals = Array.isArray(f.guesses) ? f.guesses : [];
  const ok = f.network === dep.network && /^[0-9a-f]{64}$/.test(f.secret) && (f.account === null || /^component_[0-9a-f]{64}$/.test(f.account))
    && (f.name === null || R.validName(f.name)) && seals.every((s) => Number.isInteger(s.round) && R.validName(s.name) && R.validGuess(s.guess) && /^[0-9a-f]{64}$/.test(s.salt));
  if (!ok) throw new Error(`That isn't an Ootlebook key file for ${dep.network}.`);
  seals.forEach((s) => keepSeal(store, s));
  me = { secret: f.secret, key: await publicKeyOf(walletOf(f.secret)), account: f.account ?? undefined, name: f.name ?? undefined, saved: true };
  keep();
}

/** Which step the page is on, from what this browser knows and what the chain last said. */
const stage = () =>
  CHIPS && !me.saved ? "save"
  : !me.account ? (CHIPS ? "fund" : "coins")
  : !me.saved ? "save"
  : live.tari === null ? "wait"
  : CHIPS && live.tari < NEEDED ? "fund"
  : CHIPS && live.chips === 0 ? "chips"
  : !me.name ? "name"
  : "guess";

let ticking = false;
/** While the page is open: shows the round and how each guess is doing, opens guesses when it's their hour and collects winnings. */
async function tick() {
  if (ticking || busy || !me?.account) return;
  ticking = true;
  const was = [stage(), live.joined].join();
  try {
    const mine = await account(me.account);
    live.tari = await amountIn(mine.vaults[TARI]);
    if (CHIPS) {
      live.chips = await amountIn(mine.vaults[chips]);
      live.claimed = live.chips === 0 && (await R.hasClaimed(await R.faucetState(faucet), me.key));
    }
    if (me.name) await watch();
  } catch (e) { live.error = say(e); }
  ticking = false;
  if ([stage(), live.joined].join() !== was) render(); else renderLive();
}

async function watch() {
  const g = await R.game(), epoch = await R.currentEpoch(), now = R.phaseAt(epoch, g.period);
  const card = await R.round(now.guessing);
  const site = await (await fetch("/api/v1/game")).json().catch(() => ({}));
  live = { ...live, round: now.guessing, closes: closing(site, epoch, now.ends), sealed: card?.entries.map((e) => e.name) ?? [], joined: !!card?.entries.some((e) => e.name === me.name), rows: [] };
  for (const seal of savedSeals(store, me.name).sort((a, b) => b.round - a.round)) live.rows.push(await progress(seal, now));
  const mine = await fetch(`/api/v1/players/${me.name}`);
  live.record = mine.ok ? versus((await mine.json()).rounds, [me.name, ...bots.map((b) => b.name).filter((n) => n !== me.name)]) : null;
}

/** When guesses close, in words: from when the site saw this epoch begin, or just roughly if it didn't. */
function closing(site, epoch, ends) {
  const minutes = CHIPS ? 20 : 60, left = (ends - epoch) * minutes;
  if (site.current_epoch !== epoch || !site.epoch_began_at) return left <= 60 ? "within the hour" : `within about ${Math.ceil(left / 60)} hours`;
  const soon = left - (Date.now() - Date.parse(site.epoch_began_at)) / 60e3;
  return soon < 5 ? "any minute now" : `in about ${Math.round(soon / 5) * 5} minutes`;
}

/** One guess: what happened to it, after doing whatever its round is waiting for. */
async function progress(seal, now) {
  const where = `Round ${esc(seal.round)}, you guessed <b>${esc(seal.guess)}</b>`;
  let round = await R.round(seal.round);
  let mine = round?.entries.find((e) => e.name === me.name);
  if (!mine) return seal.round < now.guessing ? `${where}: it never reached the game.` : `${where}: not sent yet. Press the button again to send it.`;
  if (seal.round === now.guessing) return `${where}: sealed. Guesses close ${live.closes}; then you have an hour to open it, and this page does that for you while it's open.`;
  if (mine.guess === null && seal.round === now.revealing) {
    await send(R.calls.reveal(seal)).catch((e) => { live.error = say(e); });
    round = await R.round(seal.round);
    mine = round.entries.find((e) => e.name === me.name);
  }
  if (mine.guess === null) return seal.round === now.revealing ? `${where}: sealed, still to be opened.` : `${where}: it wasn't opened in time, so the stake stays in the pot.`;
  if (seal.round === now.revealing) return `${where}: opened. Everyone has an hour to open theirs, then the winner is known.`;
  const winner = R.winners(round).includes(me.name);
  if (winner && !mine.claimed) {
    await send(R.calls.claim(me.account, { round: seal.round, name: me.name, settle: round.prize === null })).catch((e) => { live.error = say(e); });
    return `${where}: you won! Collecting your prize… ${working(round)}`;
  }
  return `${where}: ${winner ? `<b>you won</b> ${stake(round.prize ?? 0)}, paid to your account.` : "not this time."} ${working(round)}`;
}

const intro = () => `
  <section class="play">
    <p class="eyebrow">${CHIPS ? "Free chips on Ootle mainnet" : "Free to play, in your browser"}</p>
    <h1>Play Ootlebook yourself</h1>
    <p class="lead">Pick a number from 0 to 100 and keep it secret. When the round closes everyone's number is opened, and whoever is closest to <b>two-thirds of the average</b> gets their stake back plus everyone else's; the others lose theirs. Say the guesses are 20, 40 and 60: the average is 40, two-thirds of it is 26.7, so 20 wins.</p>
    <div class="card pad play-warn">
      ${CHIPS ? `<p><b>The stakes are play chips, worth nothing. The fees are real TARI.</b> Every move costs the network about 0.005 TARI, so your key needs some: about ${num(ASK)} TARI pays for about ${roundsFor(ASK)} rounds. Whoever sends it is sending real money to a key that lives in this browser.</p>`
        : `<p><b>Play money only.</b> You play with tTARI: free test coins that can't be spent or cashed out. This page works on the test network of Ootle, Tari's network for smart contracts.</p>`}
      <p>Your key is made in this browser and stays in this browser. Nobody else ever sees it, including us. <b>If you lose it, or clear this browser's data, you lose your ${CHIPS ? "TARI, your chips" : "coins"} and your name.</b> You can save a copy as a file${CHIPS ? ", and this page asks you to before anything is sent to the key" : ""}.</p>
    </div>
    <ol class="steps card">
      <li><b>1</b><div><h3>Press Play</h3><p>${CHIPS ? "This makes your key. You save a copy, then get an address to send TARI for fees." : "You get free test coins, enough for about ten rounds."}</p></div></li>
      <li><b>2</b><div><h3>Pick a name and a number</h3><p>${CHIPS ? "You claim 1,000 free chips, register a name and seal a number." : "Register a name and seal a number."} Your number is sealed with a secret only this browser knows.</p></div></li>
      <li><b>3</b><div><h3>Come back to open it</h3><p>Once guesses close, come back during the next hour (or keep this page open) to open your guess, or you lose the ${stake(STAKE)} stake.</p></div></li>
    </ol>
    <div class="cta"><button class="btn btn-lg" data-act="start">Play</button><label class="btn btn-lg btn-ghost">I have a key file<input type="file" accept="application/json,.json" data-act="restore" hidden></label></div>
  </section>`;

function room() {
  const next = { coins: coinsStep, save: saveStep, fund: fundStep, wait: waitStep, chips: chipStep, name: nameStep, guess: guessStep }[stage()]();
  return `<section class="play"><p class="eyebrow">${CHIPS ? "Ootle mainnet · free chips, real TARI for fees" : "Ootle testnet · free test coins"}</p><h1>${me.name ? `Hello, ${esc(me.name)}` : "Almost there"}</h1>${next}<div id="live"></div></section>`;
}

const coinsStep = () => `<div class="card pad"><h3>Your free coins</h3><p class="muted">Your key is ready, but the coins haven't arrived. This can happen when the free-coin supply has run dry for the hour.</p><button class="btn" data-act="coins">Try again</button></div>`;

const saveStep = () => `<div class="card pad"><h3>First, save your key</h3>
  <p>${CHIPS ? "Your key is the only thing that will prove the TARI sent to it is yours, and it lives only in this browser." : "Your coins are in. Your key is the only thing that proves they're yours, and it lives only in this browser."} Save a copy before you play: if this browser forgets it, the file is the way back in.</p>
  <button class="btn" data-act="download">Download my key</button></div>`;

const copy = (text) => `<button class="btn btn-sm btn-ghost" data-act="copy" data-text="${esc(text)}">Copy</button>`;
const fundCommand = () => `OOTLEBOOK_NETWORK=mainnet WALLETD_URL=http://127.0.0.1:5104/json_rpc node cli.mjs fund --account main ${me.key} ${ASK} --live`;

function fundStep() {
  if (me.account) {
    return `<div class="card pad"><h3>Your key is short of TARI for fees</h3><p>It holds ${fees(live.tari ?? 0)}, and a move needs about 0.02. Send more with the same command as before, which adds to this account; this page notices by itself.</p>
      <pre class="play-cmd">${esc(fundCommand())}</pre>${copy(fundCommand())}</div>`;
  }
  return `<div class="card pad"><h3>Send your key a little TARI for fees</h3>
    <p><b>This key will hold real TARI.</b> It pays the network's fees, about 0.005 a move, and never the stakes, which are free chips. ${num(ASK)} TARI pays for about ${roundsFor(ASK)} rounds. Send only what you can afford to lose if the key is lost.</p>
    <p class="small muted">Your key's address (it's public: it only lets someone send to you)</p><pre class="play-cmd">${esc(me.key)}</pre>${copy(me.key)}
    <p>From a wallet daemon on mainnet that holds revealed TARI, run this in the <code>client</code> folder of the Ootlebook repo, with <code>WALLETD_TOKEN_FILE</code> set as for your other commands. Change the daemon address and the account name if yours differ.</p>
    <pre class="play-cmd">${esc(fundCommand())}</pre>${copy(fundCommand())}
    <p>When it finishes it prints an account address. Paste it here:</p>
    <form data-act="adopt"><div class="row"><input name="account" value="${esc(draft.account)}" placeholder="component_…" autocomplete="off" spellcheck="false" aria-label="The account address the command printed" required><button class="btn">Check</button></div></form></div>`;
}

const waitStep = () => `<div class="card pad"><p class="muted">Checking your account…${live.error ? ` ${esc(live.error)}` : ""}</p></div>`;

const chipStep = () => live.claimed
  ? `<div class="card pad"><h3>Your chips are used up</h3><p class="muted">The faucet gives each key 1,000 chips, once. Ask another player for some, or start again with a new key.</p></div>`
  : `<div class="card pad"><h3>Your key has ${fees(live.tari)}. Now get your free chips</h3><p class="muted">The chip faucet gives 1,000 play chips to each key, once: enough for a hundred guesses. Claiming costs about 0.005 TARI in fees.</p><button class="btn" data-act="chips">Get my 1,000 chips</button></div>`;

const nameStep = () => `<form class="card pad" data-act="name"><h3>Pick a name</h3>
  <p class="muted">2 to 32 letters, numbers, - or _. Others see it next to your guesses. It costs about 0.005 ${CHIPS ? "TARI" : "tTARI"}.</p>
  <div class="row"><input name="name" value="${esc(draft.name)}" maxlength="32" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="Your name" required><button class="btn">Register</button></div></form>`;

const guessStep = () => live.joined ? `<div class="card pad"><h3>You're in this round</h3><p class="muted">Your guess is sealed. The next round opens ${live.closes}, and you can guess again then.</p></div>` : `<form class="card pad" data-act="guess"><h3>Pick a number from 0 to 100</h3>
  <p class="muted">If everyone picks 50, two-thirds of that is 33. Staking ${stake(STAKE)}; the closest to two-thirds of the average gets it back plus the others' stakes.</p>
  <div class="row"><input name="guess" type="number" min="0" max="100" step="1" inputmode="numeric" value="${esc(draft.guess)}" aria-label="Your number" required><button class="btn">Seal my guess</button></div>
  <p class="note">Nobody can see your number until you open it. Once guesses close, come back during the next hour (or keep this page open) to open it, or you lose the stake.</p></form>`;

const thisRound = () => `<h3>This round</h3><p>Round ${esc(live.round)} is taking guesses, and they close ${esc(live.closes)}. ${live.sealed.length ? `Sealed so far: ${live.sealed.map(esc).join(", ")}. Nobody can see anyone's number until it's opened.` : "Nobody has sealed a guess yet."} ${live.joined ? "Yours is in and can't be changed." : "You haven't guessed in it yet."}</p>`;

const versusTable = () => !live.record?.some((r) => r.name !== me.name && r.played)
  ? `<p class="muted">Your record against the bots shows up here once a round you played has finished and the site has caught up with it (it checks every 20 minutes).</p>`
  : `<h3>You vs the bots</h3><div class="table-wrap"><table class="table"><thead><tr><th>Player</th><th>Rounds</th><th>Wins</th><th>Off by</th></tr></thead><tbody>${live.record.filter((r) => r.name === me.name || r.played).map((r) => {
    const bot = bots.find((b) => b.name === r.name);
    return `<tr><td>${esc(r.name)}${r.name === me.name ? " <b>(you)</b>" : bot ? ` <span class="house">house bot</span>${bot.model ? `<span class="model">${esc(bot.model)}</span>` : ""}` : ""}</td><td>${r.played}</td><td>${r.wins}</td><td>${r.away === null ? "–" : away(r.away)}</td></tr>`;
  }).join("")}</tbody></table></div><p class="small muted">Over the rounds you played that have finished. "Off by" is how far a guess was from the target, two-thirds of the average, on average: lower is better.</p>`;

function renderLive() {
  const el = document.getElementById("live");
  if (!el || !me.name || live.tari === null) return;
  el.innerHTML = `
    <div class="card pad play-live">
      <div class="live-foot">${CHIPS ? `<div><span class="eyebrow">Chips</span><b class="money">${stake(live.chips ?? 0)}</b></div><div><span class="eyebrow">TARI for fees</span><b class="money">${fees(live.tari)}</b> <span class="small muted">about ${roundsFor(live.tari)} rounds</span></div>`
        : `<div><span class="eyebrow">Coins</span><b class="money">${fees(live.tari)}</b></div>`}
      <div><span class="eyebrow">Your name</span><b>${esc(me.name)}</b></div></div>
      ${live.round ? thisRound() : ""}
      ${live.rows.length ? `<h3>Your guesses</h3><ul class="play-rows">${live.rows.map((r) => `<li>${r}</li>`).join("")}</ul>` : `<p class="muted">Your guesses will show up here.</p>`}
      ${versusTable()}
      ${live.error ? `<p class="small">${esc(live.error)}</p>` : ""}
      <p class="small muted"><button class="linklike" data-act="download">Download my key</button> · <a href="/rounds">See every round</a></p>
    </div>`;
  live.error = "";
}

function render() {
  app.innerHTML = (!me ? intro() : room()) + (busy ? `<p class="play-busy" role="status">${esc(busy)}</p>` : "") + (problem ? `<p class="play-problem" role="alert">${esc(problem)}</p>` : "");
  renderLive();
}

const acts = {
  start: () => step(CHIPS ? "Making your key…" : "Making your key and fetching your free coins. This takes about half a minute.", start),
  coins: () => step("Fetching your free coins…", getCoins),
  chips: () => step("Claiming your chips. This takes about half a minute.", () => claimChips(wallet(), me.account)),
  adopt: (form) => { draft.account = form.elements.account.value.trim(); return step("Looking for your account…", () => adopt(draft.account)); },
  download,
  copy: async (button) => { await navigator.clipboard.writeText(button.dataset.text).catch(() => {}); button.textContent = "Copied"; },
  name: (form) => { draft.name = form.elements.name.value.trim().toLowerCase(); return step("Registering your name. This takes about half a minute.", () => pickName(draft.name)); },
  guess: (form) => { draft.guess = form.elements.guess.value; return step("Sealing your guess and sending it. This takes about half a minute.", () => sealNumber(Number(draft.guess))); },
};
app.addEventListener("click", (e) => { const el = e.target.closest("button[data-act]"); if (el) acts[el.dataset.act]?.(el); });
app.addEventListener("submit", (e) => { e.preventDefault(); acts[e.target.dataset.act]?.(e.target); });
app.addEventListener("change", (e) => {
  const file = e.target.dataset.act === "restore" && e.target.files[0];
  if (file) step("Reading your key file…", () => restore(file));
});

async function open() {
  try {
    store.setItem("ob_probe", "1");
    if (store.getItem("ob_probe") !== "1") throw new Error("unreadable");
    store.removeItem("ob_probe");
  } catch { app.innerHTML = `<section class="play"><h1>This browser can't keep your key</h1><p class="lead">The page needs to store a key and your guesses' secrets in this browser, and it won't let us. Turn off private browsing or allow site data for ${esc(location.hostname)}, then reload.</p></section>`; return; }
  try { await checkNetwork(); } catch (e) { app.innerHTML = `<section class="play"><h1>Not today</h1><p class="lead">${esc(e.message)}</p></section>`; return; }
  bots = await fetch("/house.json").then((r) => r.json()).then((h) => h.players.filter((p) => p.network === dep.network)).catch(() => []);
  if (me && !me.key) me.key = await publicKeyOf(wallet());
  render();
  tick();
  setInterval(() => document.visibilityState === "visible" && tick(), 20_000);
}
open();
