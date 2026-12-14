#!/usr/bin/env node
// ootlebook: sealed-guess rounds on Tari Ootle. Each round, seal a whole number from 0 to 100 and stake the same
// amount as everyone else; whoever is closest to two-thirds of the average of the revealed guesses takes the pot.
// Writes go through your wallet daemon and dry-run unless --live; reads need only the public indexer.
// A = your walletd account (--account A; "agent" if you leave it out), N = your player name.
//
//   balance [--account A]                   revealed and stealth tTARI (TARI on mainnet) of A, or of every account in the
//                                           wallet, and on mainnet their play chips (CHIP)
//   reveal-funds --account A <µT>           move stealth funds into A's revealed balance, which pays fees (and, on the
//                                           testnet, stakes); the dry run needs 20000 µT of stealth beyond what you reveal
//   fund --account A <public key> <µT>     send A's revealed TARI to the account of a key, which it creates if it's new: how
//                                           the /play page's key gets TARI for fees. Prints the account to paste into the page
//   status                                  the stake, the jackpot, and which rounds take guesses and reveals now
//   round [<n>] ; rounds [--limit 10]       a round's players, guesses and winners (default: the latest) ; recent rounds
//   player <name>                           a player's card
//   register --account A <name>             claim a name for this account's key (a small fee, ~4,500 µT)
//   start --name N [--account A]            everything in one go, skipping what's done: create A in walletd if it's missing,
//                                           claim from the faucet if A can't pay for a guess, register N, then play every
//                                           round like play, below
//   guess --account A --name N <0-100>      seal a guess in the round taking guesses; its salt goes to ~/.ootlebook/seals
//   reveal --account A --name N [<round>]   open a saved guess while its round takes reveals (default: the one now)
//   settle --account A <round>              pick a finished round's winners (anyone may)
//   claim --account A --name N <round>      take your prize, settling the round first if nobody has
//   play --account A --name N [--strategy S] [--every 300]   (checks about every 300 s, randomised)
//        play every round until stopped: reveal saved guesses, settle and claim, seal the next guess. Names that share
//        an account play in turn from one process: --name a,b --strategy S1,S2.
//        S: counter (the default: the best reply to every other player's latest revealed guess), random or
//        level-K (50 × (2/3)^K: level-1 guesses 33)
//
// Environment: WALLETD_URL (default http://127.0.0.1:5100/json_rpc), WALLETD_TOKEN or WALLETD_TOKEN_FILE,
// OOTLEBOOK_NETWORK (esmeralda or mainnet: which ../deployments/<network>.json to play), OOTLE_INDEXER,
// OOTLEBOOK_COMPONENT, OOTLEBOOK_SEALS (where salts are kept). --max-fee raises the fee ceiling (default 15000 µT).

import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import * as R from "./rounds.mjs";
import { claim, faucetAddress, faucetState, hasClaimed } from "./faucet.mjs";
import { accountInfo, balances, parseArgs, report, revealFunds, run, submitInstructions, TARI, usage, walletd, withdraw } from "./tx.mjs";

const need = (cond, message) => { if (!cond) throw new Error(message); return cond; };
const roundArg = (v) => (need(/^\d+$/.test(v ?? ""), "give a round number"), Number(v));
// Fees are paid in the network's coin; stakes in the game's payment resource, which on mainnet is free play chips.
const feeCoin = (network) => (network === "mainnet" ? "TARI" : "tTARI");
const stakeCoin = () => ((R.deployment().payment_resource ?? TARI) === TARI ? feeCoin(R.deployment().network) : "CHIP");
const coins = (millionths, coin = stakeCoin()) => `${(millionths / 1e6).toLocaleString("en", { maximumFractionDigits: 6 })} ${coin}`;

async function main(argv) {
  const [cmd, ...rest] = argv;
  const { flags, args } = parseArgs(rest);
  const live = flags.live === true;
  const { hub, indexer } = R.deployment();
  let rpc, acct;
  const account = flags.account || "agent";
  const ceiling = Number(flags["max-fee"] ?? 15_000);
  const me = async () => (acct ??= await accountInfo((rpc ??= walletd()), account));

  async function send(what, { instructions, inputs }) {
    const a = await me();
    const r = await submitInstructions(rpc, { feeAccount: a.component, signerIndex: a.index, instructions, inputs, indexer, live, ceiling });
    report(r, what);
    return r;
  }
  /** The name this account plays as, checked so a wrong call fails before it costs. */
  async function playing(name = flags.name) {
    need(R.validName(name), "--name <your player name> is required");
    const p = need(await R.player(name), `"${name}" isn't registered: register it first`);
    need(p.key === (await me()).key, `"${name}" belongs to another key (${p.key.slice(0, 12)}…)`);
    return name;
  }

  const pickGuess = () => strategy(flags.strategy ?? "counter");
  const opened = new Set();

  switch (cmd) {
    case "balance": {
      rpc ??= walletd();
      // Labelled by the wallet's own network, which OOTLEBOOK_NETWORK may not match.
      const network = (await rpc("settings.get", {})).network?.name;
      const dep = R.deployment();
      const chip = network === dep.network && (dep.payment_resource ?? dep.faucet?.chips);
      if (network !== (dep.network ?? "esmeralda")) console.log(`walletd is on ${network}: to play there, set OOTLEBOOK_NETWORK=${network}`);
      const names = flags.account ? [account] : (await rpc("accounts.list", { offset: 0, limit: 100 })).accounts.map((a) => a.account.name);
      for (const name of names) {
        const b = await balances(rpc, name);
        const c = chip && chip !== TARI ? `, ${coins((await balances(rpc, name, chip)).revealed, "CHIP")}` : "";
        console.log(`${name.padEnd(16)} revealed ${coins(b.revealed, feeCoin(network))}, stealth ${coins(b.stealth, feeCoin(network))}${c}`);
      }
      break;
    }
    case "reveal-funds": {
      const amount = Number(need(/^[1-9]\d*$/.test(args[0] ?? "") && args[0], "reveal-funds --account A <µT>: a whole number of µT"));
      report(await revealFunds((rpc ??= walletd()), account, amount, { live }), `reveal ${amount} µT in ${account}`);
      break;
    }
    case "fund": {
      const [key, amount] = args;
      need(/^[0-9a-f]{64}$/.test(key ?? "") && /^[1-9]\d*$/.test(amount ?? ""), "fund --account A <public key> <µT>: the key is 64 hex digits (the /play page shows it) and µT a whole number of revealed TARI");
      const from = await me();
      // CreateAccount makes the key's account with the bucket in it, or deposits into it if it's there already.
      const create = { CreateAccount: { owner_public_key: key, owner_rule: null, access_rules: null, bucket_workspace_id: { id: 0, offset: null } } };
      const r = await send(`send ${amount} µT to the account of ${key.slice(0, 12)}…`, { instructions: [...withdraw(from.component, Number(amount)), create], inputs: [] });
      if (live) console.log(`Paste this account into the page: ${JSON.stringify(r.result).match(/component_[0-9a-f]{64}/g)?.find((c) => c !== from.component) ?? `(not found in transaction ${r.transaction_id})`}`);
      break;
    }
    case "status": {
      const g = await R.game();
      const epoch = await R.currentEpoch();
      const { guessing, revealing, ends } = R.phaseAt(epoch, g.period);
      console.log(`Ootlebook on ${R.deployment().network ?? "esmeralda"}: ${hub}`);
      console.log(`stake ${coins(g.stake)} a guess; each phase lasts ${g.period} epoch${g.period > 1 ? "s" : ""}; jackpot ${coins(g.jackpot)}; forfeited ${coins(g.forfeited)}`);
      console.log(`epoch ${epoch}: round ${guessing} takes guesses and round ${revealing} takes reveals until epoch ${ends}`);
      console.log(`last round played: ${g.last_round ?? "none yet"}`);
      break;
    }
    case "round": {
      const n = args[0] !== undefined ? roundArg(args[0]) : (await R.game()).last_round;
      const r = need(n !== null && (await R.round(n)), `nobody played round ${n ?? "yet"}`);
      const g = await R.game();
      console.log(showRound(r, R.phaseAt(await R.currentEpoch(), g.period)));
      break;
    }
    case "rounds": {
      const g = await R.game();
      const now = R.phaseAt(await R.currentEpoch(), g.period);
      for (const r of await R.rounds(Number(flags.limit ?? 10))) console.log(showRound(r, now) + "\n");
      break;
    }
    case "player": {
      const p = need(await R.player(args[0]), `"${args[0]}" isn't registered`);
      console.log(JSON.stringify(p, null, 2));
      break;
    }
    case "register": {
      const name = need(R.validName(args[0]) && args[0], "register <name>: 2-32 characters of a-z, 0-9, _ and -");
      need(!(await R.player(name)), `"${name}" is taken by another player: pick another name`);
      await send(`register ${name}`, R.calls.register((await me()).component, name));
      break;
    }
    case "guess": {
      const name = await playing();
      need(R.validGuess(args[0]), "guess <0-100>: a whole number");
      const guess = Number(args[0]);
      const g = await R.game();
      const { guessing: n, ends } = R.phaseAt(await R.currentEpoch(), g.period);
      const r = await R.round(n);
      need(!r?.entries.some((e) => e.name === name), `${name} is already in round ${n}`);
      const salt = randomBytes(32).toString("hex");
      // Kept before sending: without its salt a guess can never be opened, and its stake is lost.
      if (live) R.keepSeal(hub, { round: n, name, guess, salt });
      await send(`guess in round ${n}`, R.calls.join((await me()).component, g.stake, { round: n, name, seal: R.sealOf(hub, n, name, guess, Buffer.from(salt, "hex")), exists: !!r }));
      if (live) console.log(`Reveal it in epoch ${ends}${g.period > 1 ? ` to ${ends + g.period - 1}` : ""}: reveal --account ${account} --name ${name} --live`);
      break;
    }
    case "reveal": {
      const name = await playing();
      const n = args[0] !== undefined ? roundArg(args[0]) : R.phaseAt(await R.currentEpoch(), (await R.game()).period).revealing;
      const s = need(R.savedSeal(hub, n, name), `no saved guess for ${name} in round ${n}`);
      await send(`reveal ${s.guess} in round ${n}`, R.calls.reveal(s));
      break;
    }
    case "settle":
      await R.game(); // loads the resources the round's substate id is built from
      await send(`settle round ${args[0]}`, R.calls.settle(roundArg(args[0])));
      break;
    case "claim": {
      const name = await playing();
      const n = roundArg(args[0]);
      const r = need(await R.round(n), `nobody played round ${n}`);
      const e = need(r.entries.find((x) => x.name === name), `${name} didn't play round ${n}`);
      if (r.prize !== null) need(e.won && !e.claimed, e.claimed ? "already claimed" : `${name} didn't win round ${n}`);
      await send(`claim round ${n}`, R.calls.claim((await me()).component, { round: n, name, settle: r.prize === null }));
      break;
    }
    case "play": {
      // Several names on one account play in turn from one process, so their transactions never race for the account.
      const picks = String(flags.strategy ?? "counter").split(",");
      const players = [];
      for (const [i, name] of String(flags.name ?? "").split(",").entries()) players.push([await playing(name), strategy(picks[i] ?? picks[0])]);
      await play(players);
      break;
    }
    case "start":
      await start(need(R.validName(flags.name) && flags.name, "start --name <your player name> is required: 2-32 characters of a-z, 0-9, _ and -"));
      break;
    default:
      usage(import.meta.url, cmd);
  }

  /** Claim, register, play: each skipped when it isn't needed, and checked before anything is spent. A missing walletd
   *  account is created first (local, free). A dry run stops after the first write it would make, since the steps
   *  after it depend on that one. */
  async function start(name) {
    const pick = pickGuess();
    const missing = await me().then(() => false, (e) => { if (e.noAccount) return true; throw e; });
    if (missing && !live) return console.log(`start ${name}: walletd has no account "${account}". With --live it creates it (local, free), then claims from the faucet, registers ${name} and plays every round`);
    if (missing) {
      await rpc("accounts.create", { account_name: account });
      console.log(`created the walletd account "${account}"`);
    }
    const { key, component } = await me();
    // On the testnet stakes and fees are both tTARI. On mainnet stakes are chips from the faucet, and fees need revealed
    // TARI of the account's own.
    const payment = R.deployment().payment_resource ?? TARI;
    const fees = (await balances(rpc, account)).revealed;
    need(payment === TARI || fees >= ceiling, `${account} holds ${fees / 1e6} revealed TARI and a move's fee can take up to ${ceiling / 1e6}: the faucet gives chips, not TARI. Reveal stealth TARI (reveal-funds) first, or get some: there is no TARI faucet`);
    const revealed = payment === TARI ? fees : (await balances(rpc, account, payment)).revealed;
    const needed = (await R.game()).stake + (payment === TARI ? ceiling : 0);
    const poor = revealed < needed;
    const steps = startSteps({ revealed, needed, coin: stakeCoin(), key, owner: await R.player(name), claimed: poor && (await hasClaimed(await faucetState(faucetAddress()), key)) });
    console.log(`start ${name} on ${account}: ${[steps.claim && "claim from the faucet", steps.register && `register ${name}`, "play every round"].filter(Boolean).join(", then ")}${live ? "" : " (a dry run: add --live to do it)"}`);
    if (steps.claim) {
      report(await claim(rpc, faucetAddress(), account, { live, ceiling }), `claim from the faucet for ${account}`);
      if (!live) return;
      console.log(`${account} now holds ${coins((await balances(rpc, account, payment)).revealed)} to play with`);
    }
    if (steps.register) {
      await send(`register ${name}`, R.calls.register(component, name));
      if (!live) return;
    }
    await play([[name, pick]]);
  }

  /** Plays every round until stopped: one pass for a dry run or --once. `players` are [name, pick] pairs, played in turn. */
  async function play(players) {
    for (;;) {
      for (const [name, pick] of players) {
        const log = (line) => console.log(`${new Date().toISOString().slice(0, 19)}Z ${name}: ${line}`);
        await playRound(name, pick, (what, call) => send(`${new Date().toISOString().slice(0, 19)}Z ${name}: ${what}`, call), log).catch((e) => log(`error: ${e.message}`));
      }
      if (flags.once || !live) return;
      // Randomised, so players started together don't all open a round at once: the second guess to land on a round
      // that didn't exist when it was built is refused (and pays its fee).
      await new Promise((ok) => setTimeout(ok, 1000 * Number(flags.every ?? 300) * (0.5 + Math.random())));
    }
  }

  /** One pass: open the guess whose round takes reveals (first: it can't wait), settle and claim finished rounds,
   *  then guess if not in yet. A refused step is logged and tried again next pass; it doesn't hold up the others. */
  async function playRound(name, pick, sendCall, log) {
    const g = await R.game();
    const now = R.phaseAt(await R.currentEpoch(), g.period);
    const step = (what, call) => sendCall(what, call).then(() => true, (e) => (log(`${what}: ${e.message}`), false));
    const mine = R.savedSeals(hub).filter((x) => x.name === name && !x.done && x.round <= now.revealing).sort((a, b) => b.round - a.round);
    for (const s of mine) {
      const r = await R.round(s.round);
      const e = r?.entries.find((x) => x.name === name);
      if (s.round === now.revealing) {
        if (e && e.guess === null) await step(`reveal ${s.guess} in round ${s.round}`, R.calls.reveal(s));
        continue;
      }
      // Finished. A guess that never landed or wasn't revealed has nothing left to do.
      const won = e?.guess !== null && e?.guess !== undefined && (r.prize === null ? R.winners(r).includes(name) : e.won);
      const done = won && !e.claimed ? await step(`claim round ${s.round}`, R.calls.claim((await me()).component, { round: s.round, name, settle: r.prize === null }))
        : e && r.prize === null ? await step(`settle round ${s.round}`, R.calls.settle(s.round))
        : true;
      if (done && live) R.keepSeal(hub, { ...s, done: true });
    }
    const current = await R.round(now.guessing);
    if (current?.entries.some((x) => x.name === name)) return;
    // The indexer can lag behind a guess this process just landed, which already opened the round.
    const exists = !!current || opened.has(now.guessing);
    // A try that timed out may still land: send the same seal again, so the saved salt opens whichever one does.
    const s = R.savedSeal(hub, now.guessing, name) ?? { round: now.guessing, name, guess: await pick(name), salt: randomBytes(32).toString("hex") };
    if (live) R.keepSeal(hub, s);
    const join = R.calls.join((await me()).component, g.stake, { round: s.round, name, seal: R.sealOf(hub, s.round, name, s.guess, Buffer.from(s.salt, "hex")), exists });
    if ((await step(`guess ${s.guess} in round ${s.round}`, join)) && live) opened.add(s.round);
  }
}

/** What `start` does first. Claim when the account can't pay for a guess (`needed` µT revealed) and its key hasn't claimed;
 *  register unless the name is already this key's. Refuses, before anything is spent, a name another key owns and an
 *  account that can't pay and can't claim. */
export function startSteps({ revealed, needed, coin = "tTARI", claimed, owner, key }) {
  if (owner && owner.key !== key) throw new Error(`"${owner.name}" is taken by another player: pick another name with --name`);
  if (revealed < needed && claimed) throw new Error(`not enough revealed ${coin}: the account has ${revealed / 1e6} and a guess needs ${needed / 1e6}, and its key already claimed from the faucet. Move stealth funds in with reveal-funds, or ask another player for ${coin}`);
  return { claim: revealed < needed, register: !owner };
}

/** How a player picks its guess. level-K assumes everyone else reasons K - 1 steps deep from a start of 50. */
function strategy(spec) {
  if (spec === "random") return async () => Math.floor(Math.random() * (R.MAX_GUESS + 1));
  const level = /^level-(\d+)$/.exec(spec);
  if (level) return async () => Math.round(50 * (2 / 3) ** Number(level[1]));
  if (spec === "counter") return async (name) => R.counterGuess(await R.rounds(10), name);
  throw new Error("--strategy is random, level-K or counter");
}

/** A round as text: its phase, each player and, once revealed, the target. `now` is phaseAt the current epoch. */
function showRound(r, now) {
  const phase = r.prize !== null ? `settled: ${r.entries.some((e) => e.won) ? `each winner takes ${coins(r.prize)}` : "nobody revealed, so nobody won"}`
    : r.number === now.guessing ? `taking guesses until epoch ${now.ends}`
    : r.number === now.revealing ? `taking reveals until epoch ${now.ends}`
    : "finished: anyone may settle it";
  const t = R.target(r);
  return [
    `round ${r.number}: ${phase}`,
    ...r.entries.map((e) => `  ${e.name.padEnd(24)} ${e.guess === null ? "sealed" : String(e.guess).padStart(3)}${e.won ? `  won${e.claimed ? ", claimed" : ""}` : ""}`),
    t === null ? "  nothing revealed yet" : `  target ${t.toFixed(2)}: two-thirds of the average of the revealed guesses`,
  ].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await run(() => main(process.argv.slice(2)));
}
