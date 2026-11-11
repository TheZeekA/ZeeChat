import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { Footer, contextText, keysHint } from "./Footer";

describe("Footer", () => {
  it("shows the keys on the left", () => {
    expect(render(<Footer width={80} />).lastFrame()).toContain("/ commands · @ files · Esc stop");
  });

  it("names the stop key in use", () => {
    expect(render(<Footer width={80} stopKey="Ctrl+Q" />).lastFrame()).toContain("@ files · Ctrl+Q stop");
  });

  it("shows the percentage and the tokens when the context limit is known", () => {
    expect(render(<Footer width={80} used={18_000} limit={100_000} />).lastFrame()).toMatch(/18% · 18\.0k tokens$/);
    expect(contextText(23_400, 130_000)).toBe("18% · 23.4k tokens");
  });

  it("shows tokens when the limit is unknown", () => {
    expect(render(<Footer width={80} used={18_400} />).lastFrame()).toMatch(/18\.4k tokens$/);
    expect(contextText(1_234, undefined)).toBe("1.2k tokens");
    expect(contextText(undefined, 8192)).toBe("");
  });

  it("footer has no cost", () => {
    const frame = render(<Footer width={80} used={18_000} limit={100_000} />).lastFrame() ?? "";
    expect(frame).not.toMatch(/[$€£]|cost/i);
  });

  it("replaces the keys with a hint when given", () => {
    const frame = render(<Footer width={80} hint="Press Ctrl+C again to exit" />).lastFrame() ?? "";
    expect(frame).toContain("Press Ctrl+C again to exit");
    expect(frame).not.toContain("Esc stop");
  });
});

describe("Footer agent hint", () => {
  it("leads with the key and the next agent", () => {
    const frame = render(<Footer width={80} nextAgent="plan" cycleKey="Shift+Tab" />).lastFrame() ?? "";
    expect(frame).toContain("Shift+Tab plan · / commands · @ files · Esc stop");
  });

  it("starts with auto-approve while it is on", () => {
    const frame = render(<Footer width={100} nextAgent="plan" cycleKey="Shift+Tab" auto />).lastFrame() ?? "";
    expect(frame).toContain("auto-approve on · /auto off · Shift+Tab plan · / commands");
    expect(keysHint("Esc", undefined, true)).toBe("auto-approve on · /auto off · / commands · @ files · Esc stop");
  });

  it("a passing hint while auto-approve is on still starts with it", () => {
    const frame = render(<Footer width={80} hint="Press Ctrl+C again to exit" auto />).lastFrame() ?? "";
    expect(frame).toContain("auto-approve on · Press Ctrl+C again to exit");
    const off = render(<Footer width={80} hint="Press Ctrl+C again to exit" />).lastFrame() ?? "";
    expect(off).not.toContain("auto-approve on");
  });
});
