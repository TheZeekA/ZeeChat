import { vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));
vi.mock("shiki", () => ({
  codeToHtml: vi.fn(async (code: string, opts: { lang: string }) => `<pre class="shiki"><code data-lang="${opts.lang}">${code}</code></pre>`),
}));

import { Markdown } from "./Markdown";
import { openUrl } from "@tauri-apps/plugin-opener";

test("renders GFM tables, inline code and math", () => {
  render(<Markdown source={"| a | b |\n|---|---|\n| 1 | 2 |\n\nUse `foo()` and $x^2$."} />);
  expect(screen.getByRole("table")).toBeInTheDocument();
  expect(screen.getByText("foo()").tagName).toBe("CODE");
  expect(document.querySelector(".katex")).not.toBeNull();
});

test("dollar amounts stay plain text instead of becoming math", () => {
  const { container } = render(<Markdown source={"You paid **$391.45 GST** on purchases worth **$3,001.16**. That is $2,609.71 ex GST."} />);
  expect(container.querySelector(".katex")).toBeNull();
  expect(container.textContent).toBe("You paid $391.45 GST on purchases worth $3,001.16. That is $2,609.71 ex GST.");
});

test("dollar amounts next to real math: the amounts stay text, the math renders", () => {
  const { container } = render(<Markdown source={"Costs $5 and $10, where $x^2$ grows."} />);
  expect(container.querySelectorAll(".katex")).toHaveLength(1);
  expect(container.textContent).toContain("Costs $5 and $10, where");
});

test("dollar signs inside code are left alone", () => {
  render(<Markdown source={"Run `echo $5 $6` then:\n\n```sh\necho $1 $2\n```"} />);
  expect(screen.getByText("echo $5 $6").tagName).toBe("CODE");
});

test("fenced code renders a CodeBlock with language label and a working Copy button", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.assign(navigator, { clipboard: { writeText } });
  render(<Markdown source={"```python\nprint(1)\n```"} />);
  expect(await screen.findByText("python")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /copy code/i }));
  expect(writeText).toHaveBeenCalledWith("print(1)");
  expect(await screen.findByText(/copied/i)).toBeInTheDocument();
});

test("links open externally through the opener plugin", () => {
  render(<Markdown source={"[site](https://example.com)"} />);
  const a = screen.getByRole("link", { name: "site" });
  fireEvent.click(a);
  expect(openUrl).toHaveBeenCalledWith("https://example.com");
});

test("raw html is not rendered as markup", () => {
  render(<Markdown source={"<img src=x onerror=alert(1)> plain"} />);
  expect(document.querySelector("img")).toBeNull();
  expect(screen.getByText(/plain/)).toBeInTheDocument();
});
