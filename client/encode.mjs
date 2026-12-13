// The pure half of the client: the CBOR the chain speaks, both ways. Arguments, instruction builders, the unsigned
// transaction and what a refusal means; and the decoders for what an indexer sends back.
// No Node APIs, so a browser runs it too (the /play page). tx.mjs re-exports it and adds the walletd connection.

export const TARI = "resource_" + "01".repeat(32);
export const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const unhex = (h) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const be64 = (n) => Array.from({ length: 8 }, (_, i) => Number((BigInt(n) >> BigInt(56 - 8 * i)) & 0xffn));

function head(major, n) {
  if (n < 24) return [(major << 5) | n];
  if (n < 0x100) return [(major << 5) | 24, n];
  if (n < 0x10000) return [(major << 5) | 25, n >> 8, n & 0xff];
  if (n < 0x100000000) return [(major << 5) | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  return [(major << 5) | 27, ...be64(n)];
}

/** CBOR values for instruction arguments. */
export const cbor = {
  uint: (n) => {
    const v = BigInt(n);
    if (v < 0n || v > 0xffffffffffffffffn) throw new Error("uint out of range");
    return v > BigInt(Number.MAX_SAFE_INTEGER) ? [27, ...be64(v)] : head(0, Number(v));
  },
  text: (s) => { const b = new TextEncoder().encode(String(s)); return [...head(3, b.length), ...b]; },
  bytes: (b) => [...head(2, b.length), ...b],
  array: (items) => [...head(4, items.length), ...items.flat()],
  null: () => [0xf6],
  tag: (t, v) => [...head(6, t), ...v],
  component: (addr) => {
    const m = /^component_([0-9a-f]{64})$/.exec(addr);
    if (!m) throw new Error(`not a component address: ${addr}`);
    return cbor.tag(128, cbor.bytes(unhex(m[1])));
  },
  resource: (addr) => {
    const m = /^resource_([0-9a-f]{64})$/.exec(addr);
    if (!m) throw new Error(`not a resource address: ${addr}`);
    return cbor.tag(131, cbor.bytes(unhex(m[1])));
  },
};
const lit = (bytes) => ({ Literal: hex(bytes) });

export const callMethod = (component, method, args) => ({ CallMethod: { call: { Address: component }, method, args: args.map(lit) } });
export const callFunction = (template, fn, args) => ({ CallFunction: { address: template.replace("template_", ""), function: fn, args: args.map(lit) } });
export const toWorkspace = (key) => ({ PutLastInstructionOutputOnWorkspace: { key } });
const workspaceArg = (id) => ({ Workspace: { id, offset: null } });
/** callMethod with some arguments taken from the workspace: pass {ws: id} for those. */
export const callMethodWs = (component, method, args) => ({
  CallMethod: { call: { Address: component }, method, args: args.map((a) => (a && a.ws !== undefined ? workspaceArg(a.ws) : lit(a))) },
});
/** Withdraws `amount` (in millionths) of `resource` from the account into workspace 0, for a call that takes a bucket ({ws: 0}). */
export const withdraw = (account, amount, resource = TARI) => [callMethod(account, "withdraw", [cbor.resource(resource), cbor.uint(amount)]), toWorkspace(0)];
/** Deposits the bucket the previous instruction returned into the account. */
export const depositReturned = (account) => [toWorkspace(1), callMethodWs(account, "deposit", [{ ws: 1 }])];

export function unsigned({ feeInstructions, maxFee, instructions, inputs, dryRun, network, maxEpoch }) {
  return {
    V1: {
      network,
      fee_instructions: feeInstructions(maxFee),
      instructions,
      // A string is a read-only input; {id, write: true} is one the transaction writes.
      inputs: inputs.map((i) => (typeof i === "string" ? { substate_id: i, is_write: false, version: null } : { substate_id: i.id, is_write: i.write === true, version: null })),
      min_epoch: null,
      max_epoch: maxEpoch,
      // Ootle ≥ 0.48: the seal signer acts as the transaction's signer; no blobs.
      main_signer: "SealSigner",
      dry_run: dryRun,
      blobs: [],
      nonce: Number(BigInt.asUintN(53, BigInt("0x" + hex(crypto.getRandomValues(new Uint8Array(8)))))),
    },
  };
}

/** Why a transaction result would fail, or null: the reason of a Reject or AcceptFeeRejectRest outcome. */
export function rejection(result) {
  let reason = null;
  const walk = (o) => {
    if (reason !== null || !o || typeof o !== "object") return;
    if ("Reject" in o) reason = o.Reject;
    else if (Array.isArray(o.AcceptFeeRejectRest)) reason = o.AcceptFeeRejectRest[1] ?? "rejected";
    else Object.values(o).forEach(walk);
  };
  walk(result);
  if (reason === null) return null;
  const inner = reason && typeof reason === "object" ? Object.values(reason)[0] : reason;
  return (typeof inner === "string" ? inner : inner?.message ?? JSON.stringify(reason)).slice(0, 400);
}

/** What a refusal means and what to do about it, for the few the game causes in practice; null for any other.
 *  `account` is the paying account's component: a new one has nothing on the chain until it is funded. */
export function explain(reason, account) {
  // On mainnet the faucet gives play chips for stakes, and fees need revealed TARI.
  const topUp = "claim from the faucet (node faucet.mjs claim --account A --live) or move stealth funds in (node cli.mjs reveal-funds --account A <µT> --live)";
  const short = /insufficient revealed funds\. Required: (\d+), Available: (\d+)/.exec(reason);
  if (short) return `not enough revealed funds: this needs ${short[1] / 1e6} and the account has ${short[2] / 1e6}. Either ${topUp}`;
  if (account && reason.includes(`Substate ${account} does not exist`)) return `not enough revealed funds: this account holds nothing on the chain yet. Either ${topUp}`;
  const closed = /round (\d+) is not taking (guesses|reveals)/.exec(reason);
  if (closed) return `round ${closed[1]} is closed to ${closed[2]}: it has ended or hasn't started. Run status to see which round takes guesses and which takes reveals now`;
  return null;
}

// Indexers from Tari Ootle v0.48 send substate values, events and UTXOs as base64 CBOR; older ones send JSON. Tari's own
// decoder (`bg`: the ootle-wasm-bor module, loaded however the caller can) turns the CBOR back into exactly that JSON,
// so every reader accepts both.
const plain = (v, decode) => (typeof v === "string" ? JSON.parse(decode(v)) : v);

export const decoders = (bg) => ({
  /** An indexer response body with its substate value and events as JSON. */
  plainBody(body) {
    const up = body?.state?.up;
    if (up) up.substate = plain(up.substate, bg.decodeSubstateValue);
    if (Array.isArray(body?.events)) body.events = body.events.map(([id, e]) => [id, plain(e, bg.decodeEvent)]);
    return body;
  },
  plainUtxo: (v) => plain(v, bg.decodeUtxo),
});

/** The max_fee to send for a dry run's fee: dry runs have come in up to ~12% under what the network then charged. */
export const feeWithMargin = (fee) => Math.ceil(fee * 1.25) + 500;

