import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { clipBytes, copyToClipboard, type ClipChild, type ClipSpawn } from "./clipboard";

interface Rec {
  file: string;
  args: string[];
  written: Buffer[];
  killed: boolean;
}

/** A fake clip.exe: `behaviour` runs when its stdin is closed. */
function fake(behaviour: (c: EventEmitter) => void) {
  const calls: Rec[] = [];
  const children: EventEmitter[] = [];
  const spawn: ClipSpawn = (file, args) => {
    const rec: Rec = { file, args, written: [], killed: false };
    calls.push(rec);
    const c = new EventEmitter();
    children.push(c);
    return Object.assign(c, {
      stdin: Object.assign(new EventEmitter(), {
        write: (b: Buffer) => rec.written.push(b),
        end: () => behaviour(c),
      }),
      kill: () => {
        rec.killed = true;
      },
    }) as unknown as ClipChild;
  };
  return { spawn, calls, children };
}

describe("clipboard writer", () => {
  it("encodes a BOM and UTF-16LE", () => {
    expect([...clipBytes("héllo ✓")]).toEqual([0xff, 0xfe, 0x68, 0, 0xe9, 0, 0x6c, 0, 0x6c, 0, 0x6f, 0, 0x20, 0, 0x13, 0x27]);
  });

  it("starts clip.exe by absolute path, no arguments, and writes the bytes", async () => {
    const { spawn, calls } = fake((c) => c.emit("close", 0));
    await copyToClipboard("héllo ✓", { spawn, env: { SystemRoot: "C:\\Windows" } });
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe("C:\\Windows\\System32\\clip.exe");
    expect(calls[0].args).toEqual([]);
    expect(Buffer.concat(calls[0].written).equals(clipBytes("héllo ✓"))).toBe(true);
  });

  it("rejects with a readable message when clip.exe fails", async () => {
    const { spawn } = fake((c) => c.emit("close", 1));
    await expect(copyToClipboard("x", { spawn })).rejects.toThrow("Couldn't copy to the clipboard: clip.exe exited with code 1.");
  });

  it("rejects when clip.exe can't be started", async () => {
    const { spawn } = fake((c) => c.emit("error", Object.assign(new Error("spawn clip.exe ENOENT"), { code: "ENOENT" })));
    await expect(copyToClipboard("x", { spawn })).rejects.toThrow(/Couldn't copy to the clipboard: .*clip\.exe wasn't found/);
  });

  it("times out, killing the child", async () => {
    const { spawn, calls } = fake(() => {});
    await expect(copyToClipboard("x", { spawn, timeoutMs: 20 })).rejects.toThrow(/Couldn't copy to the clipboard: clip\.exe didn't finish within/);
    expect(calls[0].killed).toBe(true);
  });

  it("rejects when the spawner throws", async () => {
    await expect(
      copyToClipboard("x", {
        spawn: () => {
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("Couldn't copy to the clipboard: boom");
  });
});
