import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_THEMES } from "../theme/builtin";
import { ThemeProvider } from "../theme/context";
import type { RiskyPart } from "../trust/risky";
import { tick } from "./testkit";
import { TrustScreen } from "./TrustScreen";

const parts: RiskyPart[] = [
  { kind: "allow-rule", label: 'permissions: shell allow "npm test*"', key: "a" },
  { kind: "mcp-server", label: 'MCP server "playwright": npx @playwright/mcp@latest', key: "b" },
];
const FILE = "C:\\repo\\.zeechat\\settings.json";

describe("TrustScreen", () => {
  it("lists the parts, the file and the three options", () => {
    const frame = render(<TrustScreen parts={parts} file={FILE} width={100} onChoice={() => {}} />).lastFrame() ?? "";
    expect(frame).toContain("This folder has ZeeChat settings that can run programs:");
    expect(frame).toContain('permissions: shell allow "npm test*"');
    expect(frame).toContain('MCP server "playwright": npx @playwright/mcp@latest');
    expect(frame).toContain(FILE);
    expect(frame).toContain("Trust this folder?");
    expect(frame).toContain("1. Trust");
    expect(frame).toContain("2. Use safe settings only");
    expect(frame).toContain("3. Show the file");
  });

  it("default is safe", async () => {
    const onChoice = vi.fn();
    const { stdin, lastFrame } = render(<TrustScreen parts={parts} file={FILE} width={100} onChoice={onChoice} guardMs={0} />);
    expect(lastFrame()).toMatch(/▸ 2\. Use safe settings only|> 2\. Use safe settings only/);
    await tick(10);
    stdin.write("\r");
    await tick();
    expect(onChoice).toHaveBeenCalledWith("safe");
  });

  it("Up then Enter trusts", async () => {
    const onChoice = vi.fn();
    const { stdin } = render(<TrustScreen parts={parts} file={FILE} width={100} onChoice={onChoice} guardMs={0} />);
    await tick(150);
    stdin.write("\x1b[A");
    await tick(10);
    stdin.write("\r");
    await tick();
    expect(onChoice).toHaveBeenLastCalledWith("trust");
  });

  it("a digit only moves the selection; a lone Enter answers", async () => {
    const onChoice = vi.fn();
    const { stdin, lastFrame } = render(<TrustScreen parts={parts} file={FILE} width={100} onChoice={onChoice} guardMs={0} />);
    await tick(150);
    for (const [d, label] of [["1", "1. Trust"], ["3", "3. Show the file"], ["2", "2. Use safe settings only"], ["1", "1. Trust"]]) {
      stdin.write(d);
      await tick();
      expect(lastFrame()).toContain(`> ${label}`);
    }
    expect(onChoice).not.toHaveBeenCalled();
    stdin.write("\r");
    await tick();
    expect(onChoice).toHaveBeenCalledWith("trust");
  });

  it("after slow type-ahead like \"1. fix the build\", Enter answers nothing until the selection moves", async () => {
    const onChoice = vi.fn();
    const { stdin, lastFrame } = render(<TrustScreen parts={parts} file={FILE} width={100} onChoice={onChoice} guardMs={0} />);
    await tick(150);
    for (const ch of "1. fix the build") {
      stdin.write(ch);
      await tick(15);
    }
    expect(lastFrame()).toContain("> 2. Use safe settings only");
    await tick(150);
    stdin.write("\r");
    await tick();
    expect(onChoice).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("Your typing went to this prompt. Choose with ↑/↓, then Enter.");
    // Moving the selection ends the typed state; then Enter answers with what is highlighted.
    stdin.write("\x1b[B");
    await tick();
    stdin.write("\x1b[A");
    await tick(150);
    expect(lastFrame()).not.toContain("Your typing went to this prompt");
    stdin.write("\r");
    await tick();
    expect(onChoice).toHaveBeenCalledWith("safe");
  });

  it("the typed hint uses ASCII arrows in the ASCII glyph set", async () => {
    const { stdin, lastFrame } = render(
      <ThemeProvider theme={BUILTIN_THEMES[0]} depth={16} background="dark" ascii>
        <TrustScreen parts={parts} file={FILE} width={100} onChoice={() => {}} guardMs={0} />
      </ThemeProvider>,
    );
    await tick(150);
    stdin.write("x");
    await tick();
    expect(lastFrame()).toContain("Choose with ^/v, then Enter.");
  });

  it("pasted or chunked text also goes back to safe; only an arrow then makes Enter answer", async () => {
    const onChoice = vi.fn();
    const { stdin, lastFrame } = render(<TrustScreen parts={parts} file={FILE} width={100} onChoice={onChoice} guardMs={0} />);
    await tick(150);
    stdin.write("1");
    await tick();
    stdin.write("\x1b[200~x\x1b[201~");
    await tick();
    expect(lastFrame()).toContain("> 2. Use safe settings only");
    stdin.write("1");
    await tick();
    stdin.write("fix\r");
    await tick();
    expect(lastFrame()).toContain("> 2. Use safe settings only");
    expect(onChoice).not.toHaveBeenCalled();
    // A digit while typed is more typing (ruling R18): it does not pick "1. Trust".
    stdin.write("1");
    await tick(150);
    stdin.write("\r");
    await tick();
    expect(onChoice).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("> 2. Use safe settings only");
    stdin.write("\x1b[A");
    await tick(150);
    stdin.write("\r");
    await tick();
    expect(onChoice).toHaveBeenCalledWith("trust");
  });

  it('slow type-ahead ending in a digit ("step 1") then Enter answers nothing; an arrow then Enter answers', async () => {
    const onChoice = vi.fn();
    const { stdin, lastFrame } = render(<TrustScreen parts={parts} file={FILE} width={100} onChoice={onChoice} guardMs={0} />);
    await tick(150);
    for (const ch of "step 1") {
      stdin.write(ch);
      await tick(150);
    }
    expect(lastFrame()).toContain("> 2. Use safe settings only");
    stdin.write("\r");
    await tick();
    expect(onChoice).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("Your typing went to this prompt.");
    stdin.write("\x1b[B");
    await tick(150);
    expect(lastFrame()).not.toContain("Your typing went to this prompt.");
    expect(lastFrame()).toContain("> 3. Show the file");
    // Once an arrow has ended the typed state, digits move again and a lone Enter answers.
    stdin.write("1");
    await tick(150);
    stdin.write("\r");
    await tick();
    expect(onChoice).toHaveBeenCalledWith("trust");
  });

  it("Tab after typing is more typing: Enter still answers nothing", async () => {
    const onChoice = vi.fn();
    const { stdin, lastFrame } = render(<TrustScreen parts={parts} file={FILE} width={100} onChoice={onChoice} guardMs={0} />);
    await tick(150);
    stdin.write("x");
    await tick(150);
    stdin.write("\t");
    await tick(150);
    expect(lastFrame()).toContain("> 2. Use safe settings only");
    stdin.write("\r");
    await tick();
    expect(onChoice).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("Your typing went to this prompt.");
  });

  it("Enter within 400 ms ignored", async () => {
    const onChoice = vi.fn();
    const { stdin } = render(<TrustScreen parts={parts} file={FILE} width={100} onChoice={onChoice} />);
    await tick(10);
    stdin.write("\r");
    stdin.write("1");
    await tick(100);
    expect(onChoice).not.toHaveBeenCalled();
    await tick(400);
    stdin.write("\r");
    await tick(20);
    expect(onChoice).toHaveBeenCalledWith("safe");
  });

  it("pasted text and Enter at the end of a chunk are ignored", async () => {
    const onChoice = vi.fn();
    const { stdin } = render(<TrustScreen parts={parts} file={FILE} width={100} onChoice={onChoice} guardMs={0} />);
    await tick(10);
    stdin.write("\x1b[200~1\r\x1b[201~");
    await tick(20);
    stdin.write("yes\r");
    await tick(20);
    stdin.write("1\r");
    await tick(20);
    expect(onChoice).not.toHaveBeenCalled();
  });

  it("show prints the file path and opens editor callback", async () => {
    const onChoice = vi.fn();
    const { stdin, lastFrame } = render(<TrustScreen parts={parts} file={FILE} width={100} onChoice={onChoice} guardMs={0} />);
    await tick(150);
    stdin.write("3");
    await tick();
    stdin.write("\r");
    await tick();
    expect(onChoice).toHaveBeenCalledWith("show");
    const frame = lastFrame() ?? "";
    expect(frame).toContain(`Opened ${FILE} in your editor.`);
    // The screen stays up for the real answer.
    expect(frame).toContain("Trust this folder?");
    stdin.write("1");
    await tick(150);
    stdin.write("\r");
    await tick();
    expect(onChoice).toHaveBeenLastCalledWith("trust");
  });

  it("says so when the editor could not be opened", async () => {
    const onChoice = vi.fn(async () => false);
    const { stdin, lastFrame } = render(<TrustScreen parts={parts} file={FILE} width={100} onChoice={onChoice} guardMs={0} />);
    await tick(150);
    stdin.write("3");
    await tick();
    stdin.write("\r");
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("Opened");
    expect(frame).toContain(`Couldn't open an editor; open ${FILE} yourself.`);
  });

  it("a list too long for the console is cut to fit; the heading and the choices stay on screen", () => {
    const many: RiskyPart[] = Array.from({ length: 40 }, (_, i) => ({ kind: "mcp-server", label: `MCP server "s${i}": run-${i}.exe`, key: `k${i}` }));
    const frame = render(<TrustScreen parts={many} file={FILE} width={100} maxRows={20} onChoice={() => {}} />).lastFrame() ?? "";
    const rows = frame.split("\n");
    expect(rows.length).toBeLessThanOrEqual(20);
    expect(rows[1]).toContain("This folder has ZeeChat settings that can run programs:");
    expect(frame).toContain('MCP server "s0": run-0.exe');
    expect(frame).not.toContain('MCP server "s39"');
    const shown = many.filter((p) => frame.includes(`${p.label} `) || frame.includes(`${p.label}\n`) || frame.includes(`${p.label}│`)).length;
    expect(frame).toContain(`… and ${40 - shown} more (Show the file)`);
    expect(frame).toContain("Trust this folder?");
    expect(frame).toContain("3. Show the file");
    // Room enough: everything is listed, no summary line.
    const all = render(<TrustScreen parts={many.slice(0, 3)} file={FILE} width={100} maxRows={20} onChoice={() => {}} />).lastFrame() ?? "";
    expect(all).not.toContain("more (Show the file)");
  });

  it("a changed folder shows only what changed", () => {
    const frame =
      render(<TrustScreen parts={parts} changed={[parts[1]]} file={FILE} width={100} onChoice={() => {}} />).lastFrame() ?? "";
    expect(frame).toContain("changed since you trusted this folder");
    expect(frame).toContain('MCP server "playwright"');
    expect(frame).not.toContain('permissions: shell allow "npm test*"');
    expect(frame).toContain("1 already trusted");
  });

  it("Ctrl+C cancels at once", async () => {
    const onCancel = vi.fn();
    const { stdin } = render(<TrustScreen parts={parts} file={FILE} width={100} onChoice={() => {}} onCancel={onCancel} />);
    await tick(10);
    stdin.write("\x03");
    await tick();
    expect(onCancel).toHaveBeenCalled();
  });
});

describe("TrustScreen, first visit", () => {
  it("shows the folder and the two options only", () => {
    const frame = render(<TrustScreen parts={[]} firstVisit file="C:\repo" width={100} onChoice={() => {}} />).lastFrame() ?? "";
    expect(frame).toContain("Do you trust the files in this folder?");
    expect(frame).toContain("C:\\repo");
    expect(frame).toContain("ZeeChat will read files here, and can edit them and run commands after asking you.");
    expect(frame).toContain("1. Yes, trust this folder");
    expect(frame).toContain("2. No, exit");
    expect(frame).not.toContain("safe settings");
    expect(frame).not.toContain("Show the file");
  });

  it("Up then Enter trusts (No is the default)", async () => {
    const onChoice = vi.fn();
    const { stdin } = render(<TrustScreen parts={[]} firstVisit file="C:\repo" width={100} onChoice={onChoice} guardMs={0} />);
    await tick(150);
    stdin.write("\x1b[A");
    await tick(10);
    stdin.write("\r");
    await tick();
    expect(onChoice).toHaveBeenLastCalledWith("trust");
  });

  it("Esc answers No", async () => {
    const onChoice = vi.fn();
    const onCancel = vi.fn();
    const { stdin } = render(<TrustScreen parts={[]} firstVisit file="C:\repo" width={100} onChoice={onChoice} onCancel={onCancel} guardMs={0} />);
    await tick(150);
    stdin.write("\x1b");
    await tick(150);
    expect(onCancel).toHaveBeenCalled();
    expect(onChoice).not.toHaveBeenCalled();
  });
});
