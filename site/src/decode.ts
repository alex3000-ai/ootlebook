// Indexers from Tari Ootle v0.48 send substate values and events as base64 CBOR; older ones send JSON. The client's
// decoders turn the CBOR back into exactly that JSON, so the sync accepts both.

// @ts-expect-error wasm-bindgen glue, untyped
import * as bg from "@tari-project/ootle-wasm-bor/ootle_wasm_bor_bg.js";
// @ts-expect-error Workers import .wasm files as compiled modules
import wasm from "@tari-project/ootle-wasm-bor/ootle_wasm_bor_bg.wasm";
// @ts-expect-error plain JavaScript shared with the client and the /play page
import { decoders } from "../../client/encode.mjs";

const instance = new WebAssembly.Instance(wasm, { "./ootle_wasm_bor_bg.js": bg });
bg.__wbg_set_wasm(instance.exports);
(instance.exports.__wbindgen_start as () => void)();

export const { plainBody } = decoders(bg);
