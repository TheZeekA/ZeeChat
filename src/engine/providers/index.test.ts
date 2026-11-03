import { canContinue, isLocalProvider, isLocalUrl, isOllamaCloud, needsFlavorDetection, shouldDetectFlavor } from "./index";

test("isLocalUrl: loopback, private LAN and .local hosts", () => {
  for (const u of ["http://localhost:8080/v1", "http://127.0.0.1:1234/v1", "http://[::1]:8080", "http://10.0.0.5/v1", "http://192.168.1.20:8080", "http://172.20.1.1", "http://gpu-box.local:8080/v1"]) {
    expect(isLocalUrl(u)).toBe(true);
  }
  for (const u of ["https://api.openai.com/v1", "http://172.32.0.1", "http://8.8.8.8", "not a url", "https://openrouter.ai/api/v1"]) {
    expect(isLocalUrl(u)).toBe(false);
  }
});

test("needsFlavorDetection: only OpenAI-compatible, flavorless or generic, local", () => {
  expect(needsFlavorDetection({ kind: "openai", baseUrl: "http://localhost:8080/v1" })).toBe(true);
  // stored as generic before llama-swap was recognised: detect again
  expect(needsFlavorDetection({ kind: "openai", baseUrl: "http://127.0.0.1:9931/v1", flavor: "generic" })).toBe(true);
  expect(needsFlavorDetection({ kind: "openai", baseUrl: "http://localhost:8080/v1", flavor: "llamaswap" })).toBe(false);
  expect(needsFlavorDetection({ kind: "openai", baseUrl: "https://api.openai.com/v1", flavor: "generic" })).toBe(false);
  expect(needsFlavorDetection({ kind: "ollama", baseUrl: "http://localhost:11434" })).toBe(false);
  expect(needsFlavorDetection({ kind: "openai", baseUrl: "https://api.groq.com/openai/v1" })).toBe(false);
});

test("shouldDetectFlavor: unknown, or any local URL (re-detected on Refresh / Test); never a known hosted one", () => {
  expect(shouldDetectFlavor({ kind: "openai", baseUrl: "http://localhost:8080/v1", flavor: "llamacpp" })).toBe(true);
  expect(shouldDetectFlavor({ kind: "openai", baseUrl: "http://192.168.1.5:9931/v1", flavor: "generic" })).toBe(true);
  expect(shouldDetectFlavor({ kind: "openai", baseUrl: "https://api.groq.com/openai/v1", flavor: "generic" })).toBe(false);
  expect(shouldDetectFlavor({ kind: "ollama", baseUrl: "http://localhost:11434" })).toBe(false);
});

test("llama-swap continues a prefill and counts as local like llama.cpp", () => {
  expect(canContinue({ kind: "openai", flavor: "llamaswap" }, "qwen")).toBe(true);
  expect(canContinue({ kind: "openai", flavor: "generic" }, "qwen")).toBe(false);
  expect(isLocalProvider({ kind: "openai", flavor: "llamaswap", baseUrl: "http://gpu.example.com:8080/v1" })).toBe(true);
});

test("Ollama Cloud is the Ollama API but not a local server", () => {
  expect(isOllamaCloud({ kind: "ollama", baseUrl: "https://ollama.com" })).toBe(true);
  expect(isOllamaCloud({ kind: "ollama", baseUrl: "https://ollama.com/" })).toBe(true);
  expect(isOllamaCloud({ kind: "ollama", baseUrl: "http://localhost:11434" })).toBe(false);
  expect(isOllamaCloud({ kind: "openai", baseUrl: "https://ollama.com/v1" })).toBe(false);
  expect(isLocalProvider({ kind: "ollama", baseUrl: "https://ollama.com" })).toBe(false);
  expect(isLocalProvider({ kind: "ollama", baseUrl: "http://gpu-box:11434" })).toBe(true);
});
