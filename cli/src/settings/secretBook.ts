// Every secret this process has seen, for masking anything it prints. A `/config reload` loads a
// new set of settings secrets, but text from before (an error, a notice) can still carry an old
// one, and the desktop providers' API keys and header values never come from the settings files at
// all; so the screen masks the union of everything seen, never just the latest load.

import { maskSecrets } from "./mask";

/** The parts of a loaded provider list that hold secrets (config/load.ts `LoadedConfig.providers`). */
export interface ProviderSecrets {
  apiKey?: string;
  cfg: { headers?: Record<string, string> };
}

export class SecretBook {
  /** The live set: callers may hold it (it only grows). */
  readonly values = new Set<string>();

  add(values: Iterable<string | undefined>): this {
    for (const v of values) if (v) this.values.add(v);
    return this;
  }

  /** Every provider's API key and header values (desktop and settings providers alike). */
  addProviders(providers: Iterable<ProviderSecrets>): this {
    for (const p of providers) {
      this.add([p.apiKey]);
      this.add(Object.values(p.cfg.headers ?? {}));
    }
    return this;
  }

  mask(text: string): string {
    return maskSecrets(text, this.values);
  }
}
