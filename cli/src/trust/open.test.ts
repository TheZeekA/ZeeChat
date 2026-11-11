import { describe, expect, it } from "vitest";
import { editorCommand } from "./open";

describe("editorCommand", () => {
  const file = "C:\\repo\\.zeechat\\settings.json";

  it("uses $VISUAL, then $EDITOR, then notepad", () => {
    expect(editorCommand(file, { VISUAL: "code", EDITOR: "vim" })).toEqual({ cmd: "code", args: [file] });
    expect(editorCommand(file, { EDITOR: "vim" })).toEqual({ cmd: "vim", args: [file] });
    expect(editorCommand(file, {})).toEqual({ cmd: "notepad.exe", args: [file] });
    expect(editorCommand(file, { VISUAL: "  ", EDITOR: "" })).toEqual({ cmd: "notepad.exe", args: [file] });
  });

  it("keeps the editor's own arguments and a quoted path", () => {
    expect(editorCommand(file, { EDITOR: "code --new-window" })).toEqual({ cmd: "code", args: ["--new-window", file] });
    expect(editorCommand(file, { EDITOR: '"C:\\Program Files\\Notepad++\\notepad++.exe" -multiInst' })).toEqual({
      cmd: "C:\\Program Files\\Notepad++\\notepad++.exe",
      args: ["-multiInst", file],
    });
  });
});
