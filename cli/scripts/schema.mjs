// Writes cli/schema/zeechat-terminal-settings.schema.json from the zod schema in
// cli/src/settings/schema.ts (`npm run build:schema`). The TypeScript module is bundled in memory
// with esbuild and imported from a data: URL, so the JSON Schema and the loader never drift.
// schema.test.ts fails if the committed file is out of date.

import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(cliDir, "schema", "zeechat-terminal-settings.schema.json");

const built = await esbuild.build({
  entryPoints: [path.join(cliDir, "src", "settings", "schema.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  write: false,
  logLevel: "warning",
});
const code = built.outputFiles[0].text;
const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(mod.settingsJsonSchema(), null, 2) + "\n", "utf8");
console.log(`wrote ${path.relative(process.cwd(), out)}`);
