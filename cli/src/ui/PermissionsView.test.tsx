import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { SAVED_SOURCE, type ListedRule } from "../permissions/gate";
import { PermissionsView } from "./PermissionsView";
import { tick } from "./testkit";

const G = "C:\\Users\\me\\zeechat-terminal-settings.json";
const rules: ListedRule[] = [
  { tool: "shell", pattern: "npm test*", effect: "allow", source: G, saved: false },
  { tool: "fetch_url", pattern: "fetch_url", effect: "ask", source: G, saved: false },
  { tool: "shell", pattern: "git status", effect: "allow", source: SAVED_SOURCE, saved: true },
];

describe("PermissionsView", () => {
  it("lists every rule with effect, pattern, tool and source", () => {
    const frame = render(<PermissionsView rules={rules} onRemove={() => {}} width={100} />).lastFrame() ?? "";
    expect(frame).toContain("Permissions");
    expect(frame).toMatch(/allow\s+shell\s+npm test\*/);
    expect(frame).toMatch(/ask\s+fetch_url\s+fetch_url/);
    expect(frame).toContain(G);
    expect(frame).toContain("saved in permissions.json");
  });

  it("says when there are no rules", () => {
    const frame = render(<PermissionsView rules={[]} onRemove={() => {}} width={80} />).lastFrame() ?? "";
    expect(frame).toContain("No permission rules");
  });

  it("d removes a saved rule", async () => {
    const onRemove = vi.fn();
    const { stdin } = render(<PermissionsView rules={rules} onRemove={onRemove} width={100} />);
    await tick(10);
    stdin.write("\x1b[B");
    await tick(10);
    stdin.write("\x1b[B");
    await tick(10);
    stdin.write("d");
    await tick();
    expect(onRemove).toHaveBeenCalledWith(rules[2]);
  });

  it("d on a settings-file rule says to edit the file", async () => {
    const onRemove = vi.fn();
    const { stdin, lastFrame } = render(<PermissionsView rules={rules} onRemove={onRemove} width={100} />);
    await tick(10);
    stdin.write("d");
    await tick();
    expect(onRemove).not.toHaveBeenCalled();
    expect(lastFrame()).toContain(`edit ${G} to change this`);
  });

  it("Esc closes", async () => {
    const onClose = vi.fn();
    const { stdin } = render(<PermissionsView rules={rules} onRemove={() => {}} onClose={onClose} width={100} />);
    await tick(10);
    stdin.write("\x1b");
    await tick();
    expect(onClose).toHaveBeenCalled();
  });
});
