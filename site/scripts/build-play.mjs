// Bundles the /play page: the client's call builders, Tari's signing libraries and their two wasm modules, into
// public/play.js and public/vendor/ (both generated, not committed). Run by `npm run dev`, `deploy` and the render test.

import { build } from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SITE = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(SITE, "package.json"));
const vendor = join(SITE, "public", "vendor");
mkdirSync(vendor, { recursive: true });

// A bundler can't import a .wasm module, so each Tari package's entry is replaced by what it does: fetch the .wasm
// and hand it to its glue.
const wasmPackages = { "@tari-project/ootle-wasm": "ootle_wasm", "@tari-project/ootle-wasm-bor": "ootle_wasm_bor" };
const wasmModules = {
  name: "wasm-modules",
  setup(b) {
    b.onResolve({ filter: /^@tari-project\/ootle-wasm(-bor)?$/ }, (a) => ({ path: a.path, namespace: "wasm" }));
    b.onLoad({ filter: /.*/, namespace: "wasm" }, (a) => {
      const base = wasmPackages[a.path];
      const dir = dirname(require.resolve(`${a.path}/package.json`));
      copyFileSync(join(dir, `${base}_bg.wasm`), join(vendor, `${base}_bg.wasm`));
      const glue = JSON.stringify(join(dir, `${base}_bg.js`));
      return { resolveDir: dir, contents: `
        import * as bg from ${glue};
        const { instance } = await WebAssembly.instantiateStreaming(fetch("/vendor/${base}_bg.wasm"), { "./${base}_bg.js": bg });
        bg.__wbg_set_wasm(instance.exports);
        instance.exports.__wbindgen_start();
        export * from ${glue};` };
    });
  },
};

await build({
  entryPoints: [join(SITE, "play", "main.js")], outfile: join(SITE, "public", "play.js"),
  bundle: true, format: "esm", target: "es2022", minify: true, legalComments: "none", plugins: [wasmModules],
});
