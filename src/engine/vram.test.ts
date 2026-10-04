import { describe, expect, it } from "vitest";
import { GIB, archFromModelInfo, estimateFit, fitLabel, formatBytes, kvCacheBytes, primaryAdapter, usableVram } from "./vram";

// Llama-3.1-8B as reported by Ollama /api/show.
const LLAMA31_8B = {
  "general.architecture": "llama",
  "llama.block_count": 32,
  "llama.attention.head_count": 32,
  "llama.attention.head_count_kv": 8,
  "llama.embedding_length": 4096,
  "llama.context_length": 131072,
};

describe("archFromModelInfo", () => {
  it("reads layers, KV heads and head dim (embedding_length / head_count fallback)", () => {
    expect(archFromModelInfo(LLAMA31_8B)).toEqual({ arch: "llama", layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128 });
  });

  it("prefers key_length/value_length and notes sliding window", () => {
    const a = archFromModelInfo({
      "general.architecture": "gemma3",
      "gemma3.block_count": 34,
      "gemma3.attention.head_count": 8,
      "gemma3.attention.head_count_kv": 4,
      "gemma3.attention.key_length": 256,
      "gemma3.attention.value_length": 256,
      "gemma3.embedding_length": 2560,
      "gemma3.attention.sliding_window": 1024,
    });
    expect(a).toMatchObject({ layers: 34, kvHeads: 4, keyLength: 256, valueLength: 256, slidingWindow: 1024 });
  });

  it("averages per-layer KV head arrays and falls back to head_count", () => {
    expect(archFromModelInfo({ "general.architecture": "x", "x.block_count": 4, "x.attention.head_count_kv": [8, 0, 8, 0], "x.attention.head_count": 16, "x.embedding_length": 2048 }))
      .toMatchObject({ kvHeads: 4, keyLength: 128 });
    expect(archFromModelInfo({ "general.architecture": "x", "x.block_count": 2, "x.attention.head_count": 4, "x.embedding_length": 256 })).toMatchObject({ kvHeads: 4, keyLength: 64 });
  });

  it("is undefined without the needed keys", () => {
    expect(archFromModelInfo(undefined)).toBeUndefined();
    expect(archFromModelInfo({ "general.architecture": "llama" })).toBeUndefined();
    expect(archFromModelInfo({ "llama.block_count": 32 })).toBeUndefined();
  });
});

describe("kvCacheBytes", () => {
  const arch = archFromModelInfo(LLAMA31_8B)!;
  it("is 128 KiB per token at f16 for Llama-3.1-8B, i.e. 1 GiB at 8k", () => {
    expect(kvCacheBytes(arch, 1, "f16")).toBe(128 * 1024);
    expect(kvCacheBytes(arch, 8192, "f16")).toBe(GIB);
  });
  it("scales with the cache type", () => {
    expect(kvCacheBytes(arch, 8192, "q8_0")).toBe(1.0625 * GIB / 2);
    expect(kvCacheBytes(arch, 8192, "q4_0")).toBe(0.5625 * GIB / 2);
  });
});

describe("estimateFit", () => {
  const arch = archFromModelInfo(LLAMA31_8B)!;
  const weights = 4.9e9;

  it("fits when weights + KV + 1 GiB overhead are within free VRAM", () => {
    const f = estimateFit({ weightsBytes: weights, arch, nCtx: 8192, freeVram: 16 * GIB });
    expect(f.totalBytes).toBe(weights + GIB + GIB);
    expect(f.verdict).toBe("gpu");
    expect(fitLabel(f)).toBe("Fits on GPU");
    expect(f.upperBound).toBe(false);
  });

  it("reports partial offload with a rounded GPU share", () => {
    const f = estimateFit({ weightsBytes: weights, arch, nCtx: 8192, freeVram: 4 * GIB });
    expect(f.verdict).toBe("partial");
    // (4 - 1) GiB of room for 4.9 GB + 1 GiB → ~53 % → 50 %
    expect(f.gpuPercent).toBe(50);
    expect(fitLabel(f)).toBe("Partial offload (~50% on GPU)");
  });

  it("is CPU only when no room is left after overheads", () => {
    expect(estimateFit({ weightsBytes: weights, arch, nCtx: 8192, freeVram: GIB }).verdict).toBe("cpu");
    expect(estimateFit({ weightsBytes: weights, arch, nCtx: 8192, freeVram: 0 }).verdict).toBe("cpu");
  });

  it("is unknown without free VRAM, and an upper bound with sliding window", () => {
    expect(estimateFit({ weightsBytes: weights, arch, nCtx: 8192 }).verdict).toBe("unknown");
    expect(estimateFit({ weightsBytes: weights, arch: { ...arch, slidingWindow: 4096 }, nCtx: 8192, freeVram: 16 * GIB }).upperBound).toBe(true);
  });

  it("counts only weights + overhead without architecture info", () => {
    expect(estimateFit({ weightsBytes: weights, nCtx: 8192, freeVram: 16 * GIB }).kvBytes).toBe(0);
  });
});

describe("GPU helpers", () => {
  const nvidia = { name: "RTX", vendorId: 0x10de, dedicatedVram: 16 * GIB, sharedMemory: 16 * GIB, budget: 15 * GIB, currentUsage: 0 };
  const igpu = { name: "iGPU", vendorId: 0x1002, dedicatedVram: 512 * 1024 ** 2, sharedMemory: 16 * GIB, budget: 15.5 * GIB, currentUsage: 0 };

  it("picks the adapter with the most dedicated VRAM", () => {
    expect(primaryAdapter({ adapters: [igpu, nvidia] })?.name).toBe("RTX");
    expect(primaryAdapter({ adapters: [] })).toBeUndefined();
  });

  it("usable VRAM = budget − usage + loaded models, capped at dedicated; integrated GPUs count as none", () => {
    expect(usableVram(nvidia)).toBe(15 * GIB);
    expect(usableVram(nvidia, 4 * GIB)).toBe(16 * GIB);
    expect(usableVram({ ...nvidia, budget: null })).toBe(16 * GIB);
    expect(usableVram(igpu)).toBe(0);
    expect(usableVram(undefined)).toBeUndefined();
  });

  it("formats sizes", () => {
    expect(formatBytes(4.92e9)).toBe("4.9 GB");
    expect(formatBytes(640e6)).toBe("640 MB");
    expect(formatBytes(undefined)).toBe("—");
  });
});
