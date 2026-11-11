import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const pkg = JSON.parse(readFileSync(here("../package.json"), "utf8")) as { version: string };

// The terminal program's tests: Node environment, with the Tauri modules aliased to the shim
// exactly as cli/scripts/build.mjs does for the real bundle.
export default defineConfig({
  root: here("."),
  define: { __ZEECHAT_VERSION__: JSON.stringify(pkg.version) },
  resolve: {
    alias: {
      "@tauri-apps/api/core": here("./src/shim/core.ts"),
      "@tauri-apps/api/event": here("./src/shim/event.ts"),
    },
  },
  test: {
    name: "cli",
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}", "scripts/**/*.test.ts"],
  },
});
