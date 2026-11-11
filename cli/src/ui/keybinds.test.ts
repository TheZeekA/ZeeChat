import { describe, expect, it } from "vitest";
import { createKeyDecoder, type Key } from "./keys";
import { ACTIONS, DEFAULT_KEYBINDS, keyLabel, mouseEnabled, parseKey, resolveKeybinds, wheelLines } from "./keybinds";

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

  it("the default keys of actions not built yet are free (details on Shift+Tab)", () => {
    const warnings: string[] = [];
    const kb = resolveKeybinds({ details: "shift+tab", newline: "ctrl+y" }, (w) => warnings.push(w));
    expect([kb.details.spec, kb.newline.spec]).toEqual(["shift+tab", "ctrl+y"]);
    expect(warnings).toEqual([]);
    // A key the user gave such an action is still taken.
    const w2: string[] = [];
    const kb2 = resolveKeybinds({ stop: "ctrl+y", agent_cycle: "ctrl+y" }, (w) => w2.push(w));
    expect([kb2.stop.spec, kb2.agent_cycle.spec]).toEqual(["ctrl+y", "shift+tab"]);
    expect(w2).toEqual(['keybinds.agent_cycle: "ctrl+y" is already used by stop; keeping "shift+tab".']);
  });

  it("Ctrl+Z belongs to undo now: another action can't take it by default", () => {
    const warnings: string[] = [];
    const kb = resolveKeybinds({ stop: "ctrl+z" }, (w) => warnings.push(w));
    expect([kb.stop.spec, kb.undo.spec]).toEqual(["escape", "ctrl+z"]);
    expect(warnings).toEqual(['keybinds.stop: "ctrl+z" is already used by undo; keeping "escape".']);
    // Rebinding undo frees it.
    const kb2 = resolveKeybinds({ undo: "ctrl+y", stop: "ctrl+z" });
    expect([kb2.stop.spec, kb2.undo.spec]).toEqual(["ctrl+z", "ctrl+y"]);
  });

  it("Ctrl+R belongs to sessions now: another action can't take it by default", () => {
    const warnings: string[] = [];
    const kb = resolveKeybinds({ newline: "ctrl+r" }, (w) => warnings.push(w));
    expect(kb.newline.spec).toBe("ctrl+j");
    expect(kb.sessions.spec).toBe("ctrl+r");
    expect(warnings).toEqual(['keybinds.newline: "ctrl+r" is already used by sessions; keeping "ctrl+j".']);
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

  it("a restored default never ends up sharing a key", () => {
    const distinct = (kb: ReturnType<typeof resolveKeybinds>) => new Set(ACTIONS.map((a) => kb[a].spec)).size === ACTIONS.length;
    const warnings: string[] = [];
    // details takes newline's key, so details goes back to tab, which submit had taken.
    const kb = resolveKeybinds({ submit: "tab", details: "ctrl+j" }, (w) => warnings.push(w));
    expect(distinct(kb)).toBe(true);
    expect([kb.submit.spec, kb.newline.spec, kb.details.spec]).toEqual(["enter", "ctrl+j", "tab"]);
    expect(warnings).toEqual([
      'keybinds.submit: "tab" is already used by details; keeping "enter".',
      'keybinds.details: "ctrl+j" is already used by newline; keeping "tab".',
    ]);
    // A cycle of moves is fine as a whole...
    const rot = resolveKeybinds({ submit: "tab", details: "escape", stop: "enter" }, (w) => warnings.push(w));
    expect([rot.submit.spec, rot.details.spec, rot.stop.spec]).toEqual(["tab", "escape", "enter"]);
    expect(warnings).toHaveLength(2);
    // ...and a broken cycle unwinds without leaving two actions on one key.
    const chain: string[] = [];
    const broken = resolveKeybinds({ submit: "tab", details: "escape", stop: "ctrl+j" }, (w) => chain.push(w));
    expect(distinct(broken)).toBe(true);
    expect(chain).toHaveLength(3);
    // Two user keys on one key: the earlier action keeps it.
    const two = resolveKeybinds({ submit: "ctrl+s", newline: "ctrl+s" }, () => {});
    expect([two.submit.spec, two.newline.spec]).toEqual(["ctrl+s", "ctrl+j"]);
  });

  it("cursor and scroll keys can't submit, add a line or show details", () => {
    const warnings: string[] = [];
    const kb = resolveKeybinds({ submit: "up", newline: "PageDown", details: "down", stop: "pageup" }, (w) => warnings.push(w));
    expect([kb.submit.spec, kb.newline.spec, kb.details.spec, kb.stop.spec]).toEqual(["enter", "ctrl+j", "tab", "pageup"]);
    expect(warnings).toEqual([
      'keybinds.submit: "up" moves the cursor or scrolls; keeping "enter".',
      'keybinds.newline: "pagedown" moves the cursor or scrolls; keeping "ctrl+j".',
      'keybinds.details: "down" moves the cursor or scrolls; keeping "tab".',
    ]);
    expect(keyLabel("ctrl+j")).toBe("Ctrl+J");
    expect(keyLabel("escape")).toBe("Esc");
    expect(keyLabel("shift+tab")).toBe("Shift+Tab");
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
