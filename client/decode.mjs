// The ootle-wasm-bor decoders, loaded from disk (`decoders` in encode.mjs says what they are for).

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { decoders } from "./encode.mjs";
import * as bg from "@tari-project/ootle-wasm-bor/ootle_wasm_bor_bg.js";

const wasm = createRequire(import.meta.url).resolve("@tari-project/ootle-wasm-bor/ootle_wasm_bor_bg.wasm");
const { instance } = await WebAssembly.instantiate(readFileSync(wasm), { "./ootle_wasm_bor_bg.js": bg });
bg.__wbg_set_wasm(instance.exports);
instance.exports.__wbindgen_start();

export const { plainBody, plainUtxo } = decoders(bg);
