import { vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ProviderConfig } from "../../engine/types";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: { upsertProvider: vi.fn().mockResolvedValue(undefined), setSettings: vi.fn().mockResolvedValue(undefined) },
  secrets: { get: vi.fn().mockResolvedValue(null), set: vi.fn(), delete: vi.fn() },
  system: { gpuInfo: vi.fn().mockResolvedValue({ adapters: [], totalRam: 32e9, availableRam: 20e9 }) },
}));

import { ModelsTab, kvCacheLabel, launchSummary, unrecognisedLocal } from "./ModelsTab";
import { useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import { __resetLlamaSwap } from "../../engine/llamaswap";
import { fakeHttpRoutes, jsonBody } from "../../test/routes";

const ROOT = "http://127.0.0.1:9931";
const swap: ProviderConfig = {
  id: "swap",
  kind: "openai",
  name: "My llama-swap",
  baseUrl: `${ROOT}/v1`,
  hasApiKey: false,
  enabled: true,
  models: [],
  flavor: "llamaswap",
};
const hosted: ProviderConfig = { ...swap, id: "h", flavor: "generic", name: "OpenAI", baseUrl: "https://api.openai.com/v1" };

const CMD = "C:\\llama\\llama-server.exe\n--port 6103\n--model C:\\m\\Qwen3-8B-Q4_K_M.gguf\n--ctx-size 65536\n--n-gpu-layers 999\n--cache-type-k q8_0\n--cache-type-v q8_0\n--jinja";

function serveSwap(running: Record<string, string>) {
  return fakeHttpRoutes((r) => {
    const path = r.url.replace(ROOT, "");
    if (path === "/v1/models" || path === "/models")
      return jsonBody({
        data: [
          { id: "gemma4", owned_by: "llama-swap", name: "Gemma 4", meta: { llamaswap: { type: "model" } }, status: { value: running.gemma4 ? "loaded" : "unloaded" } },
          { id: "qwen38", owned_by: "llama-swap", name: "Qwen 3.8", meta: { llamaswap: { type: "model" }, n_ctx: 65536 }, status: { value: running.qwen38 ? "loaded" : "unloaded" } },
        ],
      });
    if (path === "/running") return jsonBody({ running: Object.entries(running).map(([model, state]) => ({ model, state, cmd: CMD })) });
    const un = /^\/api\/models\/unload(?:\/(.+))?$/.exec(path);
    if (un && r.method === "POST") {
      if (un[1]) delete running[un[1]];
      else for (const k of Object.keys(running)) delete running[k];
      return { body: "OK" };
    }
    if (path === "/props") return { status: 404, body: '{"src":"llama-swap","error":{"message":"no model id could be identified"}}' };
    return undefined;
  });
}

beforeEach(() => {
  __resetLlamaSwap();
  useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true });
  useProviders.setState({ providers: [structuredClone(swap), hosted], loaded: true });
});

test("helpers", () => {
  expect(launchSummary({ cmd: "", flags: [], ctxSize: 65536, cacheTypeK: "q8_0", cacheTypeV: "q8_0", gpuLayers: "999", port: 6103 })).toBe("ctx 65,536 · KV q8_0 · ngl 999 · port 6103");
  expect(launchSummary({ cmd: "", flags: [], cacheTypeV: "q4_0" })).toBe("KV f16/q4_0");
  expect(kvCacheLabel({ cmd: "", flags: [] })).toBeUndefined();
  expect(kvCacheLabel({ cmd: "", flags: [], cacheTypeK: "q8_0", cacheTypeV: "q8_0" })).toBe("q8_0");
  expect(unrecognisedLocal([swap, hosted, { ...swap, id: "g", flavor: "generic" }, { ...swap, id: "u", flavor: undefined }, { ...swap, id: "off", flavor: "generic", enabled: false }]).map((p) => p.id)).toEqual(["g", "u"]);
});

test("lists llama-swap models with status, names and launch flags; the info drawer shows flags and the command", async () => {
  const reqs = serveSwap({ qwen38: "ready" });
  render(<ModelsTab />);
  const list = await screen.findByRole("list", { name: "Models" });
  await within(list).findByText("Qwen 3.8");
  expect(screen.getByText("llama-swap")).toBeInTheDocument();
  const [gemma, qwen] = within(list).getAllByRole("listitem");
  expect(gemma).toHaveTextContent("Gemma 4");
  expect(within(gemma).queryByText("Loaded")).toBeNull();
  expect(within(gemma).queryByRole("button", { name: "Info for gemma4" })).toBeNull();
  expect(qwen).toHaveTextContent("Loaded");
  expect(qwen).toHaveTextContent("ctx 65,536 · KV q8_0 · ngl 999 · port 6103");
  expect(qwen).toHaveTextContent("Q4_K_M");
  // KV-cache type comes read-only from the running model's launch flags; the Ollama-only picker is hidden
  expect(screen.queryByRole("combobox", { name: "KV cache type" })).toBeNull();
  expect(screen.getByText("from launch flags").parentElement).toHaveTextContent("KV cacheq8_0from launch flags");

  fireEvent.click(within(qwen).getByRole("button", { name: "Info for qwen38" }));
  expect(await within(qwen).findByText("--cache-type-k")).toBeInTheDocument();
  expect(within(qwen).getByText("Model file: Qwen3-8B-Q4_K_M.gguf")).toBeInTheDocument();
  expect(within(qwen).getByText("--jinja", { selector: "td" })).toBeInTheDocument();
  expect(within(qwen).getByText(/--n-gpu-layers 999/, { selector: "pre" })).toBeInTheDocument();
  // read-only requests only: nothing was loaded
  expect(reqs.some((r) => r.url.includes("/upstream/"))).toBe(false);
});

test("unloads one model and unloads all", async () => {
  const reqs = serveSwap({ qwen38: "ready", gemma4: "ready" });
  render(<ModelsTab />);
  await screen.findByRole("button", { name: "Unload qwen38" });
  fireEvent.click(screen.getByRole("button", { name: "Unload qwen38" }));
  await waitFor(() => expect(reqs.some((r) => r.method === "POST" && r.url === `${ROOT}/api/models/unload/qwen38`)).toBe(true));
  fireEvent.click(await screen.findByRole("button", { name: /Unload all/ }));
  await waitFor(() => expect(reqs.some((r) => r.method === "POST" && r.url === `${ROOT}/api/models/unload`)).toBe(true));
});

test("empty state lists unrecognised local providers with a Detect button that re-runs detection", async () => {
  const stale: ProviderConfig = { ...swap, flavor: "generic", name: "Local server" };
  useProviders.setState({ providers: [stale, hosted], loaded: true });
  const reqs = serveSwap({});
  render(<ModelsTab />);
  const list = screen.getByRole("list", { name: "Unrecognised local providers" });
  expect(within(list).getByText("Local server")).toBeInTheDocument();
  expect(within(list).queryByText("OpenAI")).toBeNull();
  expect(screen.getByText(/set/i, { selector: "p" })).toHaveTextContent(/Server type/);
  fireEvent.click(within(list).getByRole("button", { name: /Detect server type/ }));
  // detected as llama-swap: the provider is managed now and its models are listed
  await screen.findByRole("list", { name: "Models" });
  expect(useProviders.getState().find("swap")?.flavor).toBe("llamaswap");
  expect(reqs.some((r) => r.url.includes("/upstream/"))).toBe(false);
});

test("empty state: a server that still isn't recognised says so", async () => {
  useProviders.setState({ providers: [{ ...swap, flavor: undefined, name: "Mystery" }], loaded: true });
  fakeHttpRoutes((r) => (r.url.endsWith("/v1/models") ? jsonBody({ data: [{ id: "m", owned_by: "someone" }] }) : undefined));
  render(<ModelsTab />);
  fireEvent.click(screen.getByRole("button", { name: /Detect server type/ }));
  expect(await screen.findByText(/Still not recognised/)).toBeInTheDocument();
  expect(useProviders.getState().find("swap")?.flavor).toBe("generic");
});
