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
