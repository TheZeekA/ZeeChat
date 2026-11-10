import { vi } from "vitest";

vi.mock("./ipc", async (orig) => ({
  ...(await orig<typeof import("./ipc")>()),
  files: { extractFile: vi.fn(), extractBytes: vi.fn() },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

import { files } from "./ipc";
import { open } from "@tauri-apps/plugin-dialog";
import { partFromExtracted, partsFromFiles, partsFromPaths, pickFiles, ACCEPTED_EXTENSIONS, MAX_ATTACHMENT_BYTES } from "./attachments";

beforeEach(() => {
  vi.mocked(files.extractFile).mockReset();
  vi.mocked(files.extractBytes).mockReset();
  vi.mocked(open).mockReset();
});

test("partFromExtracted maps image and file variants", () => {
  expect(partFromExtracted({ type: "image", mime: "image/png", data: "AAA", name: "a.png", size: 3 })).toEqual({
    type: "image",
    mime: "image/png",
    data: "AAA",
    name: "a.png",
  });
  expect(partFromExtracted({ type: "file", name: "a.txt", mime: "text/plain", text: "hi", size: 2 })).toEqual({
    type: "file",
    name: "a.txt",
    mime: "text/plain",
    text: "hi",
    size: 2,
  });
});

test("partsFromPaths extracts each path and collects failures", async () => {
  vi.mocked(files.extractFile).mockImplementation(async (p: string) => {
    if (p.endsWith(".bin")) throw Object.assign(new Error("Unsupported binary file: x.bin"), { kind: "io" });
    return { type: "file", name: "a.txt", mime: "text/plain", text: "hi", size: 2 };
  });
  const r = await partsFromPaths(["C:\\a.txt", "C:\\x.bin"]);
  expect(r.parts).toHaveLength(1);
  expect(r.errors).toEqual(["Unsupported binary file: x.bin"]);
});

test("pickFiles opens a multi-select dialog with document and image filters", async () => {
  vi.mocked(open).mockResolvedValue(["C:\\a.txt"]);
  vi.mocked(files.extractFile).mockResolvedValue({ type: "file", name: "a.txt", mime: "text/plain", text: "hi", size: 2 });
  const r = await pickFiles();
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ multiple: true, filters: expect.any(Array) }));
  expect(r.parts[0]).toMatchObject({ type: "file", name: "a.txt" });
  expect(ACCEPTED_EXTENSIONS).toContain("pdf");
  vi.mocked(open).mockResolvedValue(null);
  expect(await pickFiles()).toEqual({ parts: [], errors: [] });
});

test("an oversized pasted file is rejected without being read", async () => {
  const file = {
    name: "huge.bin",
    type: "application/octet-stream",
    size: MAX_ATTACHMENT_BYTES + 1,
    arrayBuffer: vi.fn(),
  } as unknown as File;
  const r = await partsFromFiles([file]);
  expect(files.extractBytes).not.toHaveBeenCalled();
  expect(file.arrayBuffer).not.toHaveBeenCalled();
  expect(r.parts).toHaveLength(0);
  expect(r.errors[0]).toMatch(/too large/i);
});

test("partsFromFiles reads browser File objects as base64 and sends them for extraction", async () => {
  vi.mocked(files.extractBytes).mockResolvedValue({ type: "image", mime: "image/png", data: "AQID", name: "paste.png", size: 3 });
  const file = new File([new Uint8Array([1, 2, 3])], "paste.png", { type: "image/png" });
  const r = await partsFromFiles([file]);
  expect(files.extractBytes).toHaveBeenCalledWith("paste.png", "image/png", "AQID");
  expect(r.parts[0]).toMatchObject({ type: "image", mime: "image/png", data: "AQID" });
});
