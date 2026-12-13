// Ootlebook from Node: where the deployment comes from (a file and the environment), and the saved salts of unrevealed
// guesses. Everything else is game.mjs. `cli.mjs` is the command line over this.

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { plainBody } from "./encoded.mjs";
import { setup, strip } from "./game.mjs";

export * from "./game.mjs";
const HERE = dirname(fileURLToPath(import.meta.url));

/** The deployment: ../deployments/<OOTLEBOOK_NETWORK>.json (esmeralda unless set), or the file OOTLEBOOK_DEPLOYMENT
 *  names; OOTLEBOOK_COMPONENT and OOTLE_INDEXER override its component and indexer. */
export function deployment() {
  const path = process.env.OOTLEBOOK_DEPLOYMENT || join(HERE, "..", "deployments", `${process.env.OOTLEBOOK_NETWORK || "esmeralda"}.json`);
  const file = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const hub = process.env.OOTLEBOOK_COMPONENT || file.component;
  if (!hub) throw new Error(`no Ootlebook component configured (${path} or OOTLEBOOK_COMPONENT)`);
  return { ...file, hub, indexer: (process.env.OOTLE_INDEXER || file.indexer || "https://ootle-indexer-a.tari.com").replace(/\/+$/, "") };
}

setup({ deployment, plainBody });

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
