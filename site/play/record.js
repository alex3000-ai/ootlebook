// What the /play page says about rounds in plain words: the two-thirds working of a finished round, and how a player
// did against others. Pure, so a test can run it.

import * as R from "../../client/game.mjs";

const one = (n) => +n.toFixed(1);
const list = (xs) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

/** "The opened guesses were 20, 40 and 60. Their average is 40 and two-thirds of that is 26.7, so 20 is closest." */
export function working(round) {
  const opened = round.entries.filter((e) => e.guess !== null);
  if (!opened.length) return "Nobody opened a guess, so nobody won.";
  const target = R.target(round), winners = R.winners(round);
  const best = opened.find((e) => e.name === winners[0]);
  return `The opened guesses were ${list(opened.map((e) => e.guess))}. Their average is ${one(opened.reduce((sum, e) => sum + e.guess, 0) / opened.length)} and two-thirds of that is ${one(target)}, so ${list([...new Set(winners.map((n) => opened.find((e) => e.name === n).guess))])} ${winners.length > 1 ? "were" : "was"} closest (${one(Math.abs(best.guess - target))} away).`;
}

/** Each of `names` over the `rounds` whose reveals are over that it opened a guess in: how many, how many it won (worked
 *  out from the guesses, so a round nobody has claimed yet still counts) and how far from the target its guesses were on
 *  average. `rounds` come from the site's API (/players/<name>). */
export function versus(rounds, names) {
  const over = rounds.filter((r) => r.phase === "settled" || r.phase === "finished");
  return names.map((name) => {
    const mine = over.filter((r) => r.entries.some((e) => e.name === name && e.guess !== null));
    const off = (r) => Math.abs(r.entries.find((e) => e.name === name).guess - R.target(r));
    return { name, played: mine.length, wins: mine.filter((r) => R.winners(r).includes(name)).length, away: mine.length ? mine.reduce((sum, r) => sum + off(r), 0) / mine.length : null };
  });
}
