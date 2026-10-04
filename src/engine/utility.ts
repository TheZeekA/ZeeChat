// The "background tasks" (utility) model: chat titles and context summaries run on it. Unset, or pointing
// at a provider/model that no longer exists or is disabled, means the chat's own model.

import type { ProviderConfig, Settings } from "./types";

export interface ModelTarget {
  cfg: ProviderConfig;
  modelId: string;
}

/** The provider + model for background tasks; `same` = it is the chat's own model. */
export function utilityTarget(settings: Pick<Settings, "utilityModel">, providers: ProviderConfig[], chat: ModelTarget): ModelTarget & { same: boolean } {
  const want = settings.utilityModel;
  if (want) {
    const cfg = providers.find((p) => p.id === want.providerId && p.enabled);
    if (cfg && cfg.models.some((m) => m.id === want.modelId)) {
      const same = cfg.id === chat.cfg.id && want.modelId === chat.modelId;
      return { cfg, modelId: want.modelId, same };
    }
  }
  return { ...chat, same: true };
}
