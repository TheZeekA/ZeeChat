// Defined at bundle time (cli/scripts/bundle.mjs) and in cli/vitest.config.ts.
declare global {
  const __ZEECHAT_VERSION__: string;
}

// cli/scripts/bundle.mjs replaces yoga-layout's top-level await with this promise.
declare module "yoga-layout" {
  export const ready: Promise<void> | undefined;
}

export {};
