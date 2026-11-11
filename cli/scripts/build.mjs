// Builds cli/dist/zeechat.exe: esbuild bundle -> Node single executable application (SEA).
// Recipe from the packaging spike (plan Task 1, "Packaging decision"): SEA blob with code cache,
// copy of node.exe with its signature removed, blob injected with postject. The exe is unsigned
// here; signing is part of the release build.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { bundle, cliDir, repoDir } from "./bundle.mjs";
import { buildGuide } from "./guide.mjs";

const dist = path.join(cliDir, "dist");
const bundleFile = path.join(dist, "zeechat.cjs");
const seaConfig = path.join(dist, "sea-config.json");
const blob = path.join(dist, "sea-prep.blob");
const exe = path.join(dist, "zeechat.exe");
const FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

/** SIGNTOOL if set, else the newest Windows SDK x64 signtool.exe, else null. */
function findSignTool() {
  if (process.env.SIGNTOOL && fs.existsSync(process.env.SIGNTOOL)) return process.env.SIGNTOOL;
  const bin = path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Windows Kits", "10", "bin");
  if (!fs.existsSync(bin)) return null;
  const versions = fs
    .readdirSync(bin)
    .filter((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const v of versions) {
    const p = path.join(bin, v, "x64", "signtool.exe");
    if (fs.existsSync(p)) return p;
  }
  return null;
}

fs.mkdirSync(dist, { recursive: true });

console.log("bundling…");
await bundle({ outfile: bundleFile, minify: true });

console.log("preparing the SEA blob…");
fs.writeFileSync(
  seaConfig,
  JSON.stringify({ main: bundleFile, output: blob, disableExperimentalSEAWarning: true, useCodeCache: true }, null, 2),
);
execFileSync(process.execPath, ["--experimental-sea-config", seaConfig], { stdio: "inherit", cwd: dist });

console.log(`copying node ${process.version}…`);
fs.rmSync(exe, { force: true });
fs.copyFileSync(process.execPath, exe);

const signtool = findSignTool();
if (signtool) execFileSync(signtool, ["remove", "/s", exe], { stdio: "inherit" });
else console.warn("warning: signtool not found; node's signature is left in place (now invalid after injection)");

console.log("injecting…");
execFileSync(
  process.execPath,
  [path.join(repoDir, "node_modules", "postject", "dist", "cli.js"), exe, "NODE_SEA_BLOB", blob, "--sentinel-fuse", FUSE],
  { stdio: "inherit" },
);

// The settings schema sits next to the exe: `zeechat config init` points `$schema` at it.
const schemaName = "zeechat-terminal-settings.schema.json";
fs.copyFileSync(path.join(cliDir, "schema", schemaName), path.join(dist, schemaName));

// The user guide as one HTML page (`/guide`, `zeechat --guide`, the installers' shortcut).
const guide = buildGuide();

const mb = (fs.statSync(exe).size / 1024 / 1024).toFixed(1);
console.log(`built ${path.relative(repoDir, exe)} (${mb} MB, unsigned), ${schemaName} and ${path.basename(guide)}`);
