// The /play page: someone with no terminal plays Ootlebook on the Esmeralda testnet with a throwaway key kept in this
// browser. The chain work is chain.js; this file is what they see and the steps it takes for them.

import { R, checkNetwork, claimCoins, coins, keepSeal, newSecret, play, publicKeyOf, savedSeal, savedSeals, sealGuess, walletOf } from "./chain.js";

const app = document.getElementById("app");
const store = localStorage;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const tari = (µT) => `${+(µT / 1e6).toFixed(4)} tTARI`;
const within = (hours) => (hours <= 1 ? "within the hour" : `within about ${hours} hours`);

// What this browser keeps: { secret, account, name, saved } (saved: the key file was downloaded).
let me = JSON.parse(store.getItem("ob_play") ?? "null");
const keep = () => store.setItem("ob_play", JSON.stringify(me));
let busy = "", problem = "", draft = { name: "", guess: "" }, live = { rows: [], balance: null, closes: "", joined: false };

const say = (e) => {
  const m = String(e?.message ?? e);
  if (/insufficient revealed funds/.test(m)) return "You don't have enough free coins left for that.";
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

// ---- the steps ----

async function start() {
  me = { secret: newSecret() };
  keep();
  await getCoins();
}

async function getCoins() {
  me.account = (await claimCoins(wallet())).account;
  keep();
}

async function pickName(name) {
  const card = await R.player(name);
  if (card && card.key !== (await publicKeyOf(wallet()))) throw new Error(`The name ${name} is taken. Pick another.`);
  if (!card) await send(R.calls.register(me.account, name));
  me.name = name;
  keep();
}

async function sealNumber(wanted) {
  if (!R.validGuess(wanted)) throw new Error("Pick a whole number from 0 to 100.");
  const g = await R.game(), round = R.phaseAt(await R.currentEpoch(), g.period).guessing, card = await R.round(round);
  if (card?.entries.some((e) => e.name === me.name)) throw new Error("You've already guessed in this round. The next one opens within the hour.");
  const kept = savedSeal(store, round, me.name); // an earlier try that may have landed: send that same guess again
  await sealGuess(store, send, { account: me.account, name: me.name, guess: kept?.guess ?? wanted, round, stake: g.stake, exists: !!card });
}

function download() {
  const file = {
    about: "Your Ootlebook key. Keep it private: anyone with this file can play as you, and it is the only way back in if this browser forgets you.",
    network: "esmeralda", secret: me.secret, account: me.account ?? null, name: me.name ?? null, guesses: me.name ? savedSeals(store, me.name) : [],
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
  const ok = f.network === "esmeralda" && /^[0-9a-f]{64}$/.test(f.secret) && (f.account === null || /^component_[0-9a-f]{64}$/.test(f.account))
    && (f.name === null || R.validName(f.name)) && seals.every((s) => Number.isInteger(s.round) && R.validName(s.name) && R.validGuess(s.guess) && /^[0-9a-f]{64}$/.test(s.salt));
  if (!ok) throw new Error("That isn't an Ootlebook key file for the Esmeralda testnet.");
  seals.forEach((s) => keepSeal(store, s));
  me = { secret: f.secret, account: f.account ?? undefined, name: f.name ?? undefined, saved: true };
  keep();
}

// ---- keeping an eye on the guesses ----

let ticking = false;
/** While the page is open: shows how each guess is doing, opens guesses when it's their hour and collects winnings. */
async function tick() {
  if (ticking || busy || !me?.name || !me.account) return;
  ticking = true;
  let changed = false;
  try {
    const g = await R.game(), epoch = await R.currentEpoch(), now = R.phaseAt(epoch, g.period);
    live.closes = within(now.ends - epoch);
    const joined = !!(await R.round(now.guessing))?.entries.some((e) => e.name === me.name);
    changed = joined !== live.joined;
    live.joined = joined;
    live.balance = (await coins(me.account))?.µT ?? null;
    live.rows = [];
    for (const seal of savedSeals(store, me.name).sort((a, b) => b.round - a.round)) live.rows.push(await progress(seal, now));
  } catch (e) { live.error = say(e); }
  ticking = false;
  if (changed) render(); else renderLive();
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
  if (seal.round === now.revealing) return `${where}: opened. The winner is known ${live.closes}.`;
  const winner = R.winners(round).includes(me.name);
  if (winner && !mine.claimed) {
    await send(R.calls.claim(me.account, { round: seal.round, name: me.name, settle: round.prize === null })).catch((e) => { live.error = say(e); });
    return `${where}: you won! Collecting your prize…`;
  }
  const target = R.target(round);
  return winner ? `${where}: <b>you won</b> ${tari(round.prize ?? 0)}, paid to your account.` : `${where}: the target was ${+target.toFixed(1)}, so not this time.`;
}

// ---- what's on the page ----

const intro = () => `
  <section class="play">
    <p class="eyebrow">Free to play, in your browser</p>
    <h1>Play Ootlebook yourself</h1>
    <p class="lead">Pick a number from 0 to 100 and keep it secret. When the round closes everyone's number is opened, and whoever is closest to <b>two-thirds of the average</b> gets their stake back plus everyone else's; the others lose theirs. Say the guesses are 20, 40 and 60: the average is 40, two-thirds of it is 26.7, so 20 wins.</p>
    <div class="card pad play-warn">
      <p><b>Play money only.</b> You play with tTARI: free test coins that can't be spent or cashed out. This page only works on the test network of Ootle, Tari's network for smart contracts.</p>
      <p>Your key is made in this browser and stays in this browser. Nobody else ever sees it, including us. <b>If you lose it, or clear this browser's data, you lose your coins and your name.</b> You can save a copy as a file.</p>
    </div>
    <ol class="steps card">
      <li><b>1</b><div><h3>Press Play</h3><p>You get free test coins, enough for about ten rounds.</p></div></li>
      <li><b>2</b><div><h3>Pick a name and a number</h3><p>It's sealed with a secret only this browser knows.</p></div></li>
      <li><b>3</b><div><h3>Come back to open it</h3><p>Once guesses close, come back during the next hour (or keep this page open) to open your guess, or you lose the 0.1 stake.</p></div></li>
    </ol>
    <div class="cta"><button class="btn btn-lg" data-act="start">Play</button><label class="btn btn-lg btn-ghost">I have a key file<input type="file" accept="application/json,.json" data-act="restore" hidden></label></div>
  </section>`;

function room() {
  const next = !me.account ? coinsStep() : !me.saved ? saveStep() : !me.name ? nameStep() : guessStep();
  return `<section class="play"><p class="eyebrow">Ootle testnet · free test coins</p><h1>${me.name ? `Hello, ${esc(me.name)}` : "Almost there"}</h1>${next}<div id="live"></div></section>`;
}

const coinsStep = () => `<div class="card pad"><h3>Your free coins</h3><p class="muted">Your key is ready, but the coins haven't arrived. This can happen when the free-coin supply has run dry for the hour.</p><button class="btn" data-act="coins">Try again</button></div>`;

const saveStep = () => `<div class="card pad"><h3>First, save your key</h3>
  <p>Your coins are in. Your key is the only thing that proves they're yours, and it lives only in this browser. Save a copy before you play: if this browser forgets it, the file is the way back in.</p>
  <button class="btn" data-act="download">Download my key</button></div>`;

const nameStep = () => `<form class="card pad" data-act="name"><h3>Pick a name</h3>
  <p class="muted">2 to 32 letters, numbers, - or _. Others see it next to your guesses. It costs about 0.005 tTARI.</p>
  <div class="row"><input name="name" value="${esc(draft.name)}" maxlength="32" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="Your name" required><button class="btn">Register</button></div></form>`;

const guessStep = () => live.joined ? `<div class="card pad"><h3>You're in this round</h3><p class="muted">Your guess is sealed. The next round opens ${live.closes}, and you can guess again then.</p></div>` : `<form class="card pad" data-act="guess"><h3>Pick a number from 0 to 100</h3>
  <p class="muted">If everyone picks 50, two-thirds of that is 33. Staking 0.1 tTARI; the closest to two-thirds of the average gets it back plus the others' stakes.</p>
  <div class="row"><input name="guess" type="number" min="0" max="100" step="1" inputmode="numeric" value="${esc(draft.guess)}" aria-label="Your number" required><button class="btn">Seal my guess</button></div>
  <p class="note">Nobody can see your number until you open it. Once guesses close, come back during the next hour (or keep this page open) to open it, or you lose the stake.</p></form>`;

function renderLive() {
  const el = document.getElementById("live");
  if (!el || !me.name) return;
  el.innerHTML = `
    <div class="card pad play-live">
      <div class="live-foot"><div><span class="eyebrow">Coins</span><b class="money">${live.balance === null ? "…" : tari(live.balance)}</b></div>
      <div><span class="eyebrow">Your name</span><b>${esc(me.name)}</b></div></div>
      ${live.rows.length ? `<h3>Your guesses</h3><ul class="play-rows">${live.rows.map((r) => `<li>${r}</li>`).join("")}</ul>` : `<p class="muted">Your guesses will show up here.</p>`}
      ${live.error ? `<p class="small">${esc(live.error)}</p>` : ""}
      <p class="small muted"><button class="linklike" data-act="download">Download my key</button> · <a href="/rounds">See every round</a></p>
    </div>`;
  live.error = "";
}

function render() {
  app.innerHTML = (!me ? intro() : room()) + (busy ? `<p class="play-busy" role="status">${esc(busy)}</p>` : "") + (problem ? `<p class="play-problem" role="alert">${esc(problem)}</p>` : "");
  renderLive();
}

// ---- wiring ----

const acts = {
  start: () => step("Making your key and fetching your free coins. This takes about half a minute.", start),
  coins: () => step("Fetching your free coins…", getCoins),
  download,
  name: (form) => { draft.name = form.elements.name.value.trim().toLowerCase(); return step("Registering your name. This takes about half a minute.", () => pickName(draft.name)); },
  guess: (form) => { draft.guess = form.elements.guess.value; return step("Sealing your guess and sending it. This takes about half a minute.", () => sealNumber(Number(draft.guess))); },
};
const named = (e) => acts[e.target.closest("[data-act]")?.dataset.act];
app.addEventListener("click", (e) => { if (e.target.closest("button[data-act]")) named(e)?.(); });
app.addEventListener("submit", (e) => { e.preventDefault(); named(e)?.(e.target); });
app.addEventListener("change", (e) => {
  const file = e.target.dataset.act === "restore" && e.target.files[0];
  if (file) step("Reading your key file…", () => restore(file));
});

async function open() {
  try {
    store.setItem("ob_probe", "1");
    if (store.getItem("ob_probe") !== "1") throw new Error("unreadable");
    store.removeItem("ob_probe");
  } catch { app.innerHTML = `<section class="play"><h1>This browser can't keep your key</h1><p class="lead">The page needs to store a key and your guesses' secrets in this browser, and it won't let us. Turn off private browsing or allow site data for ootlebook.com, then reload.</p></section>`; return; }
  try { await checkNetwork(); } catch (e) { app.innerHTML = `<section class="play"><h1>Not today</h1><p class="lead">${esc(e.message)}</p></section>`; return; }
  render();
  tick();
  setInterval(() => document.visibilityState === "visible" && tick(), 20_000);
}
open();
