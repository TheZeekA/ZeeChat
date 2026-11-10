// Placeholder entry for the terminal program until the real UI lands: `--version` prints the
// version; anything else renders one line with Ink (which also proves the bundle's Ink/Yoga
// patches work) and exits.

import { render, Text } from "ink";
import { ready as yogaReady } from "yoga-layout";

async function main(argv: string[]): Promise<number> {
  if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write(`zeechat ${__ZEECHAT_VERSION__}\n`);
    return 0;
  }
  await yogaReady;
  const app = render(<Text>ZeeChat in the terminal: not implemented yet.</Text>);
  app.unmount();
  await app.waitUntilExit();
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`zeechat: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
