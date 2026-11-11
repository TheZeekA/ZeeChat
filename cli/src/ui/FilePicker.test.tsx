import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { FilePicker, fileCandidates, mentionText } from "./FilePicker";
import { Input } from "./Input";
import { tick } from "./testkit";

const FILES = ["src/app.ts", "docs/my notes.md", "src/map.ts", "secret/.env", "evil\x1b[31m.ts"];

function fakeHost(files = FILES) {
  const calls: Array<Record<string, unknown>> = [];
  return {
    calls,
    invoke: async <T,>(cmd: string, args: Record<string, unknown> = {}): Promise<T> => {
      calls.push({ cmd, ...args });
      return { files, truncated: false } as T;
    },
  };
}

describe("fileCandidates", () => {
  it("adds the folders, and leaves out what read rules hide", () => {
    const hidden = (abs: string) => abs.replace(/\\/g, "/").includes("/secret/");
    expect(fileCandidates("C:\\p", ["src/a.ts", "src/x/b.ts", "secret/.env"], hidden)).toEqual(["src/a.ts", "src/x/b.ts", "src/", "src/x/"]);
  });

  it("quotes paths with spaces", () => {
    expect(mentionText("src/a.ts")).toBe("@src/a.ts");
    expect(mentionText("docs/my notes.md")).toBe('@"docs/my notes.md"');
  });
});

describe("FilePicker", () => {
  it("lists up to 10 matches from one cached fs_glob, cleaned; Enter picks, Esc cancels", async () => {
    const host = fakeHost([...FILES, ...Array.from({ length: 20 }, (_, i) => `gen/f${i}.ts`)]);
    const onPick = vi.fn();
    const onCancel = vi.fn();
    const r = render(<FilePicker query="" root={"C:\\cache1"} host={host} onPick={onPick} onCancel={onCancel} />);
    await tick(30);
    const frame = r.lastFrame() ?? "";
    expect(frame).toContain("src/app.ts");
    expect(frame).not.toContain("\x1b[31m");
    expect(frame.split("\n").filter((l) => l.trim()).length).toBe(10);
    r.stdin.write("\r");
    await tick(20);
    expect(onPick).toHaveBeenCalledWith("src/app.ts");
    r.stdin.write("\x1b");
    await tick(20);
    expect(onCancel).toHaveBeenCalled();
    r.unmount();
    // Same host and folder: the list is not fetched again.
    const again = render(<FilePicker query="map" root={"C:\\cache1"} host={host} onPick={onPick} onCancel={onCancel} />);
    await tick(30);
    expect(again.lastFrame()).toContain("src/map.ts");
    expect(host.calls).toEqual([{ cmd: "fs_glob", dir: "C:\\cache1", pattern: "**/*", limit: 5000 }]);
  });
});

describe("a truncated file list", () => {
  it("says so under the matches", async () => {
    const host = { invoke: async <T,>(): Promise<T> => ({ files: ["src/app.ts"], truncated: true }) as T };
    const r = render(<FilePicker query="app" root={"C:\\trunc"} host={host} onPick={() => {}} onCancel={() => {}} />);
    await tick(30);
    expect(r.lastFrame()).toContain("src/app.ts");
    expect(r.lastFrame()).toContain("(list truncated at 5000 files)");
  });
});

describe("the picker in the input", () => {
  function setup() {
    const onSubmit = vi.fn();
    const host = fakeHost();
    const r = render(<Input active width={60} onSubmit={onSubmit} files={{ root: `C:\\p${Math.random()}`, host }} />);
    return { ...r, onSubmit };
  }

  it("opens on @, inserts on Enter, quotes spaces", async () => {
    const { stdin, lastFrame, onSubmit } = setup();
    await tick(10);
    stdin.write("see @");
    await tick(40);
    expect(lastFrame()).toContain("src/app.ts");
    stdin.write("notes");
    await tick(40);
    expect(lastFrame()).toContain("docs/my notes.md");
    expect(lastFrame()).not.toContain("src/app.ts");
    stdin.write("\r");
    await tick(60);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(lastFrame()).toContain('see @"docs/my notes.md"');
    // The picker closed; Enter now sends.
    stdin.write("\r");
    await tick(60);
    expect(onSubmit).toHaveBeenCalledWith('see @"docs/my notes.md" ');
  });

  it("Tab inserts too; Esc closes only the picker", async () => {
    const { stdin, lastFrame, onSubmit } = setup();
    await tick(10);
    stdin.write("@map");
    await tick(40);
    stdin.write("\t");
    await tick(40);
    expect(lastFrame()).toContain("@src/map.ts");
    stdin.write("x @ap");
    await tick(40);
    expect(lastFrame()).toContain("src/app.ts");
    stdin.write("\x1b");
    await tick(40);
    expect(lastFrame()).toContain("@src/map.ts x @ap");
    expect(lastFrame()).not.toContain("src/app.ts");
    stdin.write("\r");
    await tick(60);
    expect(onSubmit).toHaveBeenCalledWith("@src/map.ts x @ap");
  });

  it("not in an email or mid-word", async () => {
    const { stdin, lastFrame } = setup();
    await tick(10);
    stdin.write("mail me@src");
    await tick(40);
    expect(lastFrame()).not.toContain("src/app.ts");
  });

  it("Enter sends when the typed mention is already exact", async () => {
    const { stdin, onSubmit } = setup();
    await tick(10);
    stdin.write("read @src/app.ts");
    await tick(40);
    stdin.write("\r");
    await tick(60);
    expect(onSubmit).toHaveBeenCalledWith("read @src/app.ts");
  });
});
