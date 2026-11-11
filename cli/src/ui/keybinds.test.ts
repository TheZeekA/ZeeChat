import { describe, expect, it } from "vitest";
import { createKeyDecoder, type Key } from "./keys";
import { ACTIONS, DEFAULT_KEYBINDS, mouseEnabled, parseKey, resolveKeybinds, wheelLines } from "./keybinds";

const key = (raw: string): Key => {
  const ks = createKeyDecoder().decode(raw);
  expect(ks).toHaveLength(1);
  return ks[0];
};

describe("keybinds", () => {
  it("keybind parse and invalid spec warning", () => {
    expect(parseKey("enter")!.matches(key("\r"))).toBe(true);
    expect(parseKey(" Enter ")!.matches(key("\r"))).toBe(true);
    expect(parseKey("escape")!.matches(key("\x1b"))).toBe(true);
    expect(parseKey("tab")!.matches(key("\t"))).toBe(true);
    expect(parseKey("shift+tab")!.matches(key("\x1b[Z"))).toBe(true);
    expect(parseKey("tab")!.matches(key("\x1b[Z"))).toBe(false);
    expect(parseKey("ctrl+s")!.matches(key("\x13"))).toBe(true);
    expect(parseKey("ctrl+r")!.matches(key("\x12"))).toBe(true);
    expect(parseKey("ctrl+r")!.matches(key("\x13"))).toBe(false);
    expect(parseKey("ctrl+j")!.matches(key("\n"))).toBe(true);
    expect(parseKey("ctrl+j")!.matches(key("\x1b\r"))).toBe(false);
    expect(parseKey("alt+enter")!.matches(key("\x1b\r"))).toBe(true);
    expect(parseKey("alt+enter")!.matches(key("\n"))).toBe(false);
    expect(parseKey("enter")!.matches(key("\x1b\r"))).toBe(false);
    expect(parseKey("pageup")!.matches(key("\x1b[5~"))).toBe(true);
    expect(parseKey("pagedown")!.matches(key("\x1b[6~"))).toBe(true);
    expect(parseKey("up")!.matches(key("\x1b[A"))).toBe(true);
    expect(parseKey("down")!.matches(key("\x1b[B"))).toBe(true);
    // Nothing matches typed or pasted text.
    expect(parseKey("enter")!.matches({ kind: "text", text: "\n", paste: true })).toBe(false);
    for (const bad of ["", "ctrl+", "hyper+x", "ctrl+shift+x", "ctrl+1", "f13", "shift+enter"]) expect(parseKey(bad)).toBeUndefined();

    const warnings: string[] = [];
    const kb = resolveKeybinds({ submit: "bogus", newline: "alt+enter", sessions: "ctrl+r" }, (w) => warnings.push(w));
    expect(kb.submit.spec).toBe("enter");
    expect(kb.newline.spec).toBe("alt+enter");
    expect(kb.sessions.spec).toBe("ctrl+r");
    expect(warnings).toEqual(['keybinds.submit: "bogus" is not a key ZeeChat knows; keeping "enter".']);
    expect(Object.keys(kb).sort()).toEqual([...ACTIONS].sort());
  });

  it("defaults with no settings", () => {
    const warnings: string[] = [];
    const kb = resolveKeybinds(undefined, (w) => warnings.push(w));
    for (const a of ACTIONS) expect(kb[a].spec).toBe(DEFAULT_KEYBINDS[a]);
    expect(warnings).toEqual([]);
    expect(kb.submit.matches(key("\r"))).toBe(true);
    expect(kb.stop.matches(key("\x1b"))).toBe(true);
    expect(kb.details.matches(key("\t"))).toBe(true);
    expect(kb.newline.matches(key("\n"))).toBe(true);
  });

  it("ctrl+c not rebindable", () => {
    const warnings: string[] = [];
    const kb = resolveKeybinds({ stop: "ctrl+c", submit: "Ctrl+C" }, (w) => warnings.push(w));
    expect(kb.stop.spec).toBe("escape");
    expect(kb.submit.spec).toBe("enter");
    expect(warnings).toEqual([
      'keybinds.submit: Ctrl+C can\'t be rebound (it always stops and quits); keeping "enter".',
      'keybinds.stop: Ctrl+C can\'t be rebound (it always stops and quits); keeping "escape".',
    ]);
    // No matcher ever takes Ctrl+C.
    for (const a of ACTIONS) expect(kb[a].matches(key("\x03"))).toBe(false);
  });

  it("editing keys and clashes keep the default", () => {
    const warnings: string[] = [];
    const kb = resolveKeybinds({ submit: "tab", undo: "ctrl+a" }, (w) => warnings.push(w));
    expect(kb.submit.spec).toBe("enter");
    expect(kb.undo.spec).toBe("ctrl+z");
    expect(warnings).toEqual([
      'keybinds.submit: "tab" is already used by details; keeping "enter".',
      'keybinds.undo: "ctrl+a" is an editing key in the message box; keeping "ctrl+z".',
    ]);
    // Swapping two keys is fine.
    const swapped = resolveKeybinds({ submit: "ctrl+j", newline: "enter" }, (w) => warnings.push(w));
    expect([swapped.submit.spec, swapped.newline.spec]).toEqual(["ctrl+j", "enter"]);
    expect(warnings).toHaveLength(2);
  });

  it("scroll_speed applied, clamped to 1-20", () => {
    expect(wheelLines(undefined)).toBe(3);
    expect(wheelLines(7)).toBe(7);
    expect(wheelLines(0.2)).toBe(1);
    expect(wheelLines(2.6)).toBe(3);
    expect(wheelLines(500)).toBe(20);
  });

  it("tui.mouse, with ZEECHAT_MOUSE still overriding", () => {
    expect(mouseEnabled(undefined, {})).toBe(true);
    expect(mouseEnabled(false, {})).toBe(false);
    expect(mouseEnabled(true, { ZEECHAT_MOUSE: "0" })).toBe(false);
    expect(mouseEnabled(false, { ZEECHAT_MOUSE: "1" })).toBe(true);
    expect(mouseEnabled(false, { ZEECHAT_MOUSE: "" })).toBe(false);
  });
});
