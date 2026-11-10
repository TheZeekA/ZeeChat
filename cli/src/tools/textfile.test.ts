import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readTextFile, writeTextFile } from "./textfile";

let tmp: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "zc-textfile-"));
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const put = async (name: string, bytes: Buffer | string) => {
  const p = path.join(tmp, name);
  await fs.writeFile(p, bytes);
  return p;
};

describe("readTextFile", () => {
  it("keeps the exact text and reports the dominant line ending", async () => {
    const f = await readTextFile(await put("m.txt", "a\r\nb\nc\r\nd\r\n"));
    expect(f.text).toBe("a\r\nb\nc\r\nd\r\n");
    expect(f.eol).toBe("\r\n");
    expect(f.bom).toBe(false);
    expect((await readTextFile(await put("l.txt", "a\nb\r\nc\n"))).eol).toBe("\n");
    expect((await readTextFile(await put("n.txt", "abc"))).eol).toBe("\n");
  });

  it("strips and reports a UTF-8 BOM", async () => {
    const f = await readTextFile(await put("b.txt", Buffer.from("﻿hé\r\n", "utf8")));
    expect(f.text).toBe("hé\r\n");
    expect(f.bom).toBe(true);
  });

  it("refuses binary (NUL in the first 8 KB)", async () => {
    await expect(readTextFile(await put("x.bin", Buffer.from([0x50, 0x4b, 0x00, 0x03])))).rejects.toThrow("binary file");
  });

  it("refuses UTF-16", async () => {
    await expect(readTextFile(await put("le.txt", Buffer.from([0xff, 0xfe, 0x61, 0x00])))).rejects.toThrow(
      "unsupported encoding (UTF-16)",
    );
    await expect(readTextFile(await put("be.txt", Buffer.from([0xfe, 0xff, 0x00, 0x61])))).rejects.toThrow(
      "unsupported encoding (UTF-16)",
    );
  });

  it("refuses invalid UTF-8 unless asked to be lenient", async () => {
    const p = await put("latin1.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9])); // "café" in Latin-1
    await expect(readTextFile(p)).rejects.toThrow("not UTF-8");
    expect((await readTextFile(p, { lenient: true })).text).toBe("caf�");
  });
});

describe("writeTextFile", () => {
  it("creates parent folders and writes the text exactly", async () => {
    const p = path.join(tmp, "a", "b", "c.txt");
    await writeTextFile(p, "x\r\ny\n", { bom: false });
    expect(await fs.readFile(p, "latin1")).toBe("x\r\ny\n");
  });

  it("writes a BOM when asked", async () => {
    const p = path.join(tmp, "bom.txt");
    await writeTextFile(p, "x", { bom: true });
    expect([...(await fs.readFile(p))]).toEqual([0xef, 0xbb, 0xbf, 0x78]);
  });
});
