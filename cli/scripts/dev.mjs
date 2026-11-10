// `npm run cli -- [args]`: bundles the terminal program (unminified) and runs it with this Node,
// against ZEECHAT_HOST or the debug host build (src-tauri/target/debug/zeechat-host.exe).

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { bundle, cliDir, repoDir } from "./bundle.mjs";

const outfile = path.join(cliDir, "dist", "dev", "zeechat.cjs");
await bundle({ outfile, minify: false });

const host = process.env.ZEECHAT_HOST || path.join(repoDir, "src-tauri", "target", "debug", "zeechat-host.exe");
if (!fs.existsSync(host)) {
  console.error(`zeechat-host not found at ${host}`);
  console.error("build it with: cargo build --manifest-path src-tauri/Cargo.toml --bin zeechat-host");
  process.exit(1);
}

// npm runs scripts in the repo root; the agent works in the folder `npm run cli` was started from
// (e.g. `npm --prefix <repo> run cli` in a scratch project folder).
const child = spawn(process.execPath, ["--enable-source-maps", outfile, ...process.argv.slice(2)], {
  cwd: process.env.INIT_CWD || process.cwd(),
  stdio: "inherit",
  env: { ...process.env, ZEECHAT_HOST: host },
});
// Ctrl+C reaches the child through the shared console; just wait for it.
process.on("SIGINT", () => {});
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
