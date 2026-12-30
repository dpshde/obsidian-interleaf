import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import esbuild from "esbuild";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const wasmSrcPath = path.join(DIR, "node_modules/interleaf/interleaf_wasm.wasm");
if (!fs.existsSync(wasmSrcPath)) {
  throw new Error("Missing node_modules/interleaf/interleaf_wasm.wasm — run npm ci first.");
}
const wasmGz = zlib.gzipSync(fs.readFileSync(wasmSrcPath), { level: 9 });
// Zero gzip mtime (bytes 4..7) & OS byte (byte 9) for cross-OS byte-for-byte reproducibility
wasmGz[4] = 0;
wasmGz[5] = 0;
wasmGz[6] = 0;
wasmGz[7] = 0;
wasmGz[9] = 0xff;
const wasmGzB64 = wasmGz.toString("base64");

const bsbUsfmPath = path.join(DIR, "bsb-usfm.dat.gz");
if (!fs.existsSync(bsbUsfmPath)) {
  throw new Error("Missing bsb-usfm.dat.gz in standalone Obsidian plugin repo.");
}
const bsbUsfmGzB64 = fs.readFileSync(bsbUsfmPath).toString("base64");

const outFile = path.join(DIR, "main.js");
await esbuild.build({
  entryPoints: [path.join(DIR, "src/main.ts")],
  bundle: true,
  platform: "browser",
  format: "cjs",
  target: "es2022",
  minify: true,
  external: [
    "obsidian",
    "@codemirror/autocomplete",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
  ],
  outfile: outFile,
});

const rawBundle = fs.readFileSync(outFile, "utf8").replace(/\bimport\.meta\?\.\s*env\b/g, "undefined");
if (/\bimport\.meta\b/.test(rawBundle)) {
  throw new Error(`Unexpected import.meta remaining in CJS bundle ${outFile}`);
}
const finalBundle = `const __INTERLEAF_WASM_GZ_B64__=${JSON.stringify(wasmGzB64)};\nconst __INTERLEAF_BSB_USFM_GZ_B64__=${JSON.stringify(bsbUsfmGzB64)};\n${rawBundle}`;
fs.writeFileSync(outFile, finalBundle, "utf8");
console.log(
  `Built Interleaf for Obsidian -> main.js (${(Buffer.byteLength(finalBundle) / 1024).toFixed(0)} KB incl. embedded WASM + BSB USFM)`,
);
