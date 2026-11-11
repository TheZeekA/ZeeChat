import { describe, expect, it } from "vitest";
import { GUIDE_FILE, GUIDE_URL, findGuide, guideNotice, guideSpec, openUserGuide } from "./guide";

describe("findGuide", () => {
  const exe = "C:\\Program Files\\ZeeChat\\cli\\zeechat.exe";
  const installed = `C:\\Program Files\\ZeeChat\\cli\\${GUIDE_FILE}`;
  const devScript = "G:\\ZeeChat\\cli\\dist\\dev\\zeechat.cjs";
  const devHtml = `G:\\ZeeChat\\cli\\dist\\${GUIDE_FILE}`;

  it("prefers the copy next to the running exe", () => {
    const exists = (p: string) => p === installed || p === devHtml;
    expect(findGuide({ execPath: exe, script: devScript, exists })).toEqual({ kind: "file", path: installed });
  });

  it("then the repo's cli/dist copy (a dev run of the bundle)", () => {
    const exists = (p: string) => p === devHtml;
    expect(findGuide({ execPath: "C:\\node\\node.exe", script: devScript, exists })).toEqual({ kind: "file", path: devHtml });
  });

  it("then the online copy", () => {
    expect(findGuide({ execPath: exe, script: exe, exists: () => false })).toEqual({ kind: "url", url: GUIDE_URL });
    expect(findGuide({ execPath: exe, exists: () => false })).toEqual({ kind: "url", url: GUIDE_URL });
    expect(GUIDE_URL).toBe("https://github.com/TheZeekA/ZeeChat/blob/feat/app/docs/zeechat-terminal-guide.md");
  });
});

describe("guideSpec", () => {
  it("opens the file or URL with explorer.exe by full path, from System32", () => {
    expect(guideSpec("C:\\Program Files\\ZeeChat\\cli\\zeechat-guide.html", { SystemRoot: "D:\\Win" })).toEqual({
      cmd: "D:\\Win\\explorer.exe",
      args: ["C:\\Program Files\\ZeeChat\\cli\\zeechat-guide.html"],
      cwd: "D:\\Win\\System32",
      anyExit: true,
    });
    // A relative or missing SystemRoot is never used.
    expect(guideSpec(GUIDE_URL, { SystemRoot: "Windows" }).cmd).toBe("C:\\Windows\\explorer.exe");
    expect(guideSpec(GUIDE_URL, {}).args).toEqual([GUIDE_URL]);
  });

  it("quotes a path that explorer would split (comma, ;=&^) and passes it verbatim", () => {
    const spec = guideSpec("D:\\a,b\\zeechat-guide.html", { SystemRoot: "D:\\Win" });
    expect(spec).toEqual({ cmd: "D:\\Win\\explorer.exe", args: ['"D:\\a,b\\zeechat-guide.html"'], cwd: "D:\\Win\\System32", verbatim: true, anyExit: true });
    for (const odd of ["a;b", "a=b", "a&b", "a^b"]) expect(guideSpec(`D:\\${odd}\\g.html`, {}).verbatim).toBe(true);
    expect(guideSpec("D:\\plain dir\\g.html", {}).verbatim).toBeUndefined();
  });
});

describe("openUserGuide", () => {
  it("starts the browser and says where the guide is", async () => {
    const started: unknown[] = [];
    const r = await openUserGuide({
      env: { SystemRoot: "C:\\Windows" },
      locate: () => ({ kind: "file", path: "C:\\z\\cli\\zeechat-guide.html" }),
      starter: async (spec) => {
        started.push(spec);
        return true;
      },
    });
    expect(r).toEqual({ opened: true, where: "C:\\z\\cli\\zeechat-guide.html" });
    expect(started).toEqual([{ cmd: "C:\\Windows\\explorer.exe", args: ["C:\\z\\cli\\zeechat-guide.html"], cwd: "C:\\Windows\\System32", anyExit: true }]);
    expect(guideNotice(r)).toBe("Opened the user guide: C:\\z\\cli\\zeechat-guide.html");
  });

  it("says where it is when no browser starts", async () => {
    const r = await openUserGuide({ env: {}, locate: () => ({ kind: "url", url: GUIDE_URL }), starter: async () => false });
    expect(r).toEqual({ opened: false, where: GUIDE_URL });
    expect(guideNotice(r)).toBe(`Couldn't open a browser; the guide is at ${GUIDE_URL}`);
  });
});
