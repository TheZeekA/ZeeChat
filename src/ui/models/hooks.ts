// Shared data hooks for the Models tab and the fit badge in Model settings.

import { useEffect, useState } from "react";
import { secrets, system } from "../../engine/ipc";
import { ollamaManager, type LoadedState, type ModelDetails } from "../../engine/models";
import { isOllamaCloud } from "../../engine/providers";
import type { ProviderConfig } from "../../engine/types";
import { archFromModelInfo, estimateFit, primaryAdapter, usableVram, type FitEstimate, type GpuInfo } from "../../engine/vram";
import { secretKeyFor } from "../../stores/providers";
import { useSettings } from "../../stores/settings";

export const apiKeyFor = async (cfg: Pick<ProviderConfig, "id" | "hasApiKey">) =>
  cfg.hasApiKey ? ((await secrets.get(secretKeyFor(cfg.id)).catch(() => null)) ?? undefined) : undefined;

let gpuCache: Promise<GpuInfo | undefined> | undefined;

/** gpu_info, shared between callers; `fresh` re-queries (VRAM budget changes as models load). */
export function loadGpuInfo(fresh = false): Promise<GpuInfo | undefined> {
  if (!gpuCache || fresh) gpuCache = system.gpuInfo().catch(() => undefined);
  return gpuCache;
}

export function useGpuInfo(): GpuInfo | undefined {
  const [info, setInfo] = useState<GpuInfo>();
  useEffect(() => {
    let live = true;
    void loadGpuInfo().then((i) => live && setInfo(i));
    return () => {
      live = false;
    };
  }, []);
  return info;
}

/** VRAM held by loaded models (the server evicts them to make room, so it counts as available). */
export const loadedVram = (loaded: Iterable<LoadedState>) => {
  let n = 0;
  for (const l of loaded) n += l.vramBytes ?? 0;
  return n;
};

/** Fit estimate from /api/show details; undefined without a size. */
export function fitFor(
  details: ModelDetails | undefined,
  sizeBytes: number | undefined,
  nCtx: number,
  gpu: GpuInfo | undefined,
  loadedBytes: number,
  kvType: "f16" | "q8_0" | "q4_0" = "f16",
): FitEstimate | undefined {
  if (!sizeBytes) return undefined;
  return estimateFit({
    weightsBytes: sizeBytes,
    arch: archFromModelInfo(details?.modelInfo),
    nCtx,
    kvType,
    freeVram: usableVram(primaryAdapter(gpu), loadedBytes),
  });
}

/**
 * Fit estimate for one Ollama model at `nCtx` (Model settings dialog). Undefined until /api/show and
 * gpu_info answer, or when the model info lacks the architecture keys.
 */
export function useOllamaFit(provider: ProviderConfig, modelId: string, sizeBytes: number | undefined, nCtx: number): FitEstimate | undefined {
  const kvType = useSettings((s) => s.settings.kvCacheType);
  const gpu = useGpuInfo();
  const [data, setData] = useState<{ details?: ModelDetails; loaded: number }>();
  const enabled = provider.kind === "ollama" && !isOllamaCloud(provider);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    setData(undefined); // never show the previous model's fit while this one loads
    void (async () => {
      const mgr = ollamaManager(provider, await apiKeyFor(provider));
      const [details, loaded] = await Promise.all([
        mgr.show!(modelId).catch(() => undefined),
        mgr.loaded().catch(() => new Map<string, LoadedState>()),
      ]);
      if (live) setData({ details, loaded: loadedVram(loaded.values()) });
    })();
    return () => {
      live = false;
    };
  }, [enabled, provider, modelId]);
  if (!enabled || !data?.details || !archFromModelInfo(data.details.modelInfo)) return undefined;
  return fitFor(data.details, sizeBytes, nCtx, gpu, data.loaded, kvType);
}
