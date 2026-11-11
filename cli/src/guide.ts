// The user guide (`/guide`, `zeechat --guide`): the HTML copy of docs/zeechat-terminal-guide.md
// built by cli/scripts/guide.mjs, opened in the user's default browser.
//
// Where it is, in order: next to the running exe (the installer puts it in <install>\cli\), then
// cli/dist of the repo (a dev run of cli/dist/dev/zeechat.cjs), then the online copy on GitHub.
// It opens through %SystemRoot%\explorer.exe by full path (never a bare program name), which hands
// a file or URL to its default program without a shell.

import fs from "node:fs";
import path from "node:path";
import { safeDir, start, type LaunchSpec } from "./trust/open";
import { systemRoot } from "./tools/programs";

export const GUIDE_FILE = "zeechat-guide.html";
export const GUIDE_URL = "https://github.com/TheZeekA/ZeeChat/blob/feat/app/docs/zeechat-terminal-guide.md";

export type GuideLocation = { kind: "file"; path: string } | { kind: "url"; url: string };

export interface FindGuideOptions {
  /** The running program (`process.execPath`). */
  execPath: string;
  /** The script Node runs, when it isn't the exe itself (`process.argv[1]`). */
  script?: string;
  exists?: (p: string) => boolean;
}

const isFile = (p: string) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

export function findGuide({ execPath, script, exists = isFile }: FindGuideOptions): GuideLocation {
  const candidates = [path.win32.join(path.win32.dirname(execPath), GUIDE_FILE)];
  // cli/dist/dev/zeechat.cjs -> cli/dist/zeechat-guide.html
  if (script && /\.c?js$/i.test(script)) candidates.push(path.win32.join(path.win32.dirname(script), "..", GUIDE_FILE));
  for (const c of candidates) if (exists(c)) return { kind: "file", path: c };
  return { kind: "url", url: GUIDE_URL };
}

/**
 * `%SystemRoot%\explorer.exe "<file or url>"`, from System32 (explorer exits 1 after opening).
 * Explorer splits an unquoted path at a comma (and treats `;=&^` oddly), so such a path is passed
 * as one verbatim, explicitly quoted argument (still no shell).
 */
export function guideSpec(target: string, env: NodeJS.ProcessEnv): LaunchSpec {
  const cmd = path.win32.join(systemRoot(env), "explorer.exe");
  const cwd = safeDir(env);
  if (/[,;=&^]/.test(target)) return { cmd, args: [`"${target}"`], cwd, verbatim: true, anyExit: true };
  return { cmd, args: [target], cwd, anyExit: true };
}

export interface GuideResult {
  opened: boolean;
  /** The file or URL. */
  where: string;
}

export interface OpenGuideOptions {
  env?: NodeJS.ProcessEnv;
  locate?: () => GuideLocation;
  starter?: (spec: LaunchSpec) => Promise<boolean>;
}

/** Opens the guide in the default browser. Never throws. */
export async function openUserGuide({
  env = process.env,
  locate = () => findGuide({ execPath: process.execPath, script: process.argv[1] }),
  starter = start,
}: OpenGuideOptions = {}): Promise<GuideResult> {
  const loc = locate();
  const where = loc.kind === "file" ? loc.path : loc.url;
  let opened = false;
  try {
    opened = await starter(guideSpec(where, env));
  } catch {
    opened = false;
  }
  return { opened, where };
}

export const guideNotice = (r: GuideResult) => (r.opened ? `Opened the user guide: ${r.where}` : `Couldn't open a browser; the guide is at ${r.where}`);
