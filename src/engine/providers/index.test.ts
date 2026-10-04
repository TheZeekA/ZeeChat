import { isLocalUrl, needsFlavorDetection } from "./index";

test("isLocalUrl: loopback, private LAN and .local hosts", () => {
  for (const u of ["http://localhost:8080/v1", "http://127.0.0.1:1234/v1", "http://[::1]:8080", "http://10.0.0.5/v1", "http://192.168.1.20:8080", "http://172.20.1.1", "http://gpu-box.local:8080/v1"]) {
    expect(isLocalUrl(u)).toBe(true);
  }
  for (const u of ["https://api.openai.com/v1", "http://172.32.0.1", "http://8.8.8.8", "not a url", "https://openrouter.ai/api/v1"]) {
    expect(isLocalUrl(u)).toBe(false);
  }
});

test("needsFlavorDetection: only OpenAI-compatible, flavorless, local", () => {
  expect(needsFlavorDetection({ kind: "openai", baseUrl: "http://localhost:8080/v1" })).toBe(true);
  expect(needsFlavorDetection({ kind: "openai", baseUrl: "http://localhost:8080/v1", flavor: "generic" })).toBe(false);
  expect(needsFlavorDetection({ kind: "ollama", baseUrl: "http://localhost:11434" })).toBe(false);
  expect(needsFlavorDetection({ kind: "openai", baseUrl: "https://api.groq.com/openai/v1" })).toBe(false);
});
