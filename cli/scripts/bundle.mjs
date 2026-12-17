// Bundles the terminal program into one CommonJS file (shared by build.mjs and dev.mjs).
//
// - `@tauri-apps/api/core` and `@tauri-apps/api/event` are aliased to cli/src/shim, so the engine in
//   ../src/engine runs unchanged against `zeechat-host`.
// - A Node 22 SEA main must be CommonJS and esbuild cannot emit top-level await in CJS, so two
//   ESM top-level-await sites are patched (the plugin throws if a patch no longer applies, so an
//   Ink or Yoga upgrade fails loudly):
//   1. yoga-layout/dist/src/index.js: `await loadYoga()` becomes a live binding filled by an
//      exported `ready` promise; the entry awaits it before rendering.
//   2. ink/build/reconciler.js: drop the dev-only `await import('./devtools.js')` and
//      `await loadPackageJson()`.
// - Everything is bundled: in a SEA, a runtime `require` only resolves Node built-ins.

import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const repoDir = path.resolve(cliDir, "..");

const YOGA_ORIGINAL = "const Yoga = wrapAssembly(await loadYoga());";

const patchTopLevelAwait = {
  name: "patch-top-level-await",
  setup(b) {
    b.onLoad({ filter: /yoga-layout[\\/]dist[\\/]src[\\/]index\.js$/ }, async (a) => {
      const src = await fs.promises.readFile(a.path, "utf8");
      if (!src.includes(YOGA_ORIGINAL)) throw new Error(`yoga-layout patch did not apply (${a.path} changed)`);
      return {
        loader: "js",
        resolveDir: path.dirname(a.path),
        contents: `
import loadYoga from '../binaries/yoga-wasm-base64-esm.js';
import wrapAssembly from './wrapAssembly.js';
let Yoga;
export const ready = loadYoga().then((m) => { Yoga = wrapAssembly(m); });
export { Yoga as default };
export * from './generated/YGEnums.js';
`,
      };
    });
    b.onLoad({ filter: /ink[\\/]build[\\/]reconciler\.js$/ }, async (a) => {
      const before = await fs.promises.readFile(a.path, "utf8");
      const src = before
        .replace("await import('./devtools.js');", "void 0;")
        .replace("? await loadPackageJson()", "? { name: undefined, version: undefined }");
      if (src === before || src.includes("await import('./devtools.js')") || src.includes("? await loadPackageJson()")) {
        throw new Error(`ink reconciler patch did not apply (${a.path} changed)`);
      }
      return { loader: "js", contents: src };
    });
  },
};

/** Bundles cli/src/main.tsx to `outfile`. */
export async function bundle({ outfile, minify = true }) {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, "package.json"), "utf8"));
  await esbuild.build({
    entryPoints: [path.join(cliDir, "src", "main.tsx")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    outfile,
    jsx: "automatic",
    minify,
    legalComments: "none",
    alias: {
      "@tauri-apps/api/core": path.join(cliDir, "src", "shim", "core.ts"),
      "@tauri-apps/api/event": path.join(cliDir, "src", "shim", "event.ts"),
      // jsonc-parser's "main" is a UMD build whose internal requires esbuild cannot follow
      // (they fail at run time in the SEA); its ESM build bundles cleanly.
      "jsonc-parser": path.join(repoDir, "node_modules", "jsonc-parser", "lib", "esm", "main.js"),
    },
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.url": "undefined",
      __ZEECHAT_VERSION__: JSON.stringify(pkg.version),
    },
    external: ["react-devtools-core"],
    plugins: [
      {
        name: "unzipper-local-only",
        setup(b) {
          // ExcelJS only uses local XLSX archives. The optional S3 adapter is not
          // supported by the self-contained SEA; fail explicitly if ever invoked.
          b.onResolve({ filter: /^@aws-sdk\/client-s3$/ }, (a) => {
            if (!/[\\\\/]unzipper[\\\\/]lib[\\\\/]Open[\\\\/]index\.js$/.test(a.importer)) return;
            return { path: a.path, namespace: "unsupported-s3" };
          });
          b.onLoad({ filter: /.*/, namespace: "unsupported-s3" }, () => ({
            loader: "js",
            contents: 'throw new Error("S3 archive access is not supported in ZeeChat");',
          }));
        },
      },
      patchTopLevelAwait,
    ],
    logLevel: "warning",
  });
}
