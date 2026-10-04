import { utilityTarget } from "./utility";
import type { ProviderConfig } from "./types";

const prov = (id: string, models: string[], enabled = true): ProviderConfig => ({
  id,
  kind: "ollama",
  name: id,
  baseUrl: "http://localhost:11434",
  hasApiKey: false,
  enabled,
  models: models.map((m) => ({ id: m })),
});

const big = prov("p1", ["big", "small"]);
const other = prov("p2", ["tiny"]);
const chat = { cfg: big, modelId: "big" };

test("defaults to the chat's own model", () => {
  expect(utilityTarget({}, [big, other], chat)).toEqual({ cfg: big, modelId: "big", same: true });
});

test("uses the configured utility model", () => {
  const t = utilityTarget({ utilityModel: { providerId: "p2", modelId: "tiny" } }, [big, other], chat);
  expect(t.cfg.id).toBe("p2");
  expect(t.modelId).toBe("tiny");
  expect(t.same).toBe(false);
});

test("same provider, other model", () => {
  const t = utilityTarget({ utilityModel: { providerId: "p1", modelId: "small" } }, [big, other], chat);
  expect(t).toMatchObject({ modelId: "small", same: false });
});

test("falls back when the utility provider is gone, disabled or lost the model", () => {
  expect(utilityTarget({ utilityModel: { providerId: "gone", modelId: "x" } }, [big], chat).modelId).toBe("big");
  expect(utilityTarget({ utilityModel: { providerId: "p2", modelId: "tiny" } }, [big, prov("p2", ["tiny"], false)], chat).modelId).toBe("big");
  expect(utilityTarget({ utilityModel: { providerId: "p2", modelId: "removed" } }, [big, other], chat).modelId).toBe("big");
});
