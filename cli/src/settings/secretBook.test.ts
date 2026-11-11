import { describe, expect, it } from "vitest";
import { SecretBook } from "./secretBook";

describe("SecretBook", () => {
  it("masks the union of every load and the providers' keys and header values", () => {
    const book = new SecretBook();
    book.add(new Set(["first-load-secret"]));
    // A /config reload brings a new set; the old secret may still sit in earlier text.
    book.add(new Set(["second-load-secret"]));
    book.addProviders([
      { apiKey: "desktop-api-key-1", cfg: { headers: { "X-Auth": "desktop-header-2", Empty: "" } } },
      { cfg: {} },
    ]);
    const text = "a first-load-secret b second-load-secret c desktop-api-key-1 d desktop-header-2";
    expect(book.mask(text)).toBe("a •••• b •••• c •••• d ••••");
    expect(book.values.has("")).toBe(false);
  });
});
