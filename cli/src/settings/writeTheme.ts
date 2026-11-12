// `/theme` saving the pick in the global file (spec "Themes"), through the comment-preserving,
// atomic `setUserSetting` (see writeSettings.ts for how links and line endings are kept).

import { schemaPathFor, schemaUrl } from "./init";
import { setUserSetting } from "./writeSettings";

/**
 * Sets `"theme"` in the global settings file. A missing file is created with `$schema` and the
 * theme. A file that isn't valid JSONC (or isn't an object) is left alone and the error says
 * where, so a half-edited file is never rewritten.
 */
export async function writeThemeSetting(globalFile: string, theme: string, schema: string = schemaUrl(schemaPathFor())): Promise<void> {
  await setUserSetting(globalFile, ["theme"], theme, { schema, hint: "fix the file, then pick the theme again" });
}
