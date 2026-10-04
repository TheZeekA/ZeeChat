import { vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  kb: { getChunks: vi.fn() },
}));

import { kb } from "../../engine/ipc";
import { SourcesList } from "./SourcesList";

const sources = [
  { n: 1, doc: "guide.md", heading: "Setup", kbId: "kb", chunkId: 7, score: 0.03 },
  { n: 2, doc: "faq.pdf", kbId: "kb", chunkId: 8, score: 0.02 },
];

test("collapsed by default; a source click shows its excerpt (or that it is gone)", async () => {
  vi.mocked(kb.getChunks).mockImplementation(async (ids) =>
    ids[0] === 7 ? [{ id: 7, kbId: "kb", docId: "d", docName: "guide.md", heading: "Setup", text: "Run the installer." }] : [],
  );
  render(<SourcesList sources={sources} />);
  expect(screen.queryByText(/guide\.md › Setup/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /sources \(2\)/i }));
  fireEvent.click(screen.getByRole("button", { name: /\[1\]\s*guide\.md › Setup/ }));
  expect(await screen.findByText("Run the installer.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /\[2\]\s*faq\.pdf/ }));
  expect(await screen.findByText(/no longer available/)).toBeInTheDocument();
  expect(kb.getChunks).toHaveBeenCalledWith([8]);
});
