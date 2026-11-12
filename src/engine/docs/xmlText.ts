// Model text goes into Office XML, which cannot hold most control characters: Word, Excel and
// PowerPoint refuse (or offer to repair) a file containing them.

/** C0 controls other than tab, newline and carriage return, plus U+FFFE / U+FFFF: invalid in XML 1.0. */
const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

/** `s` without characters XML cannot carry. */
export function stripXmlInvalid(s: string): string {
  return s.replace(XML_INVALID, "");
}

/** A copy of `v` with every string in it (array items, object values) passed through stripXmlInvalid. */
export function stripXmlInvalidDeep<T>(v: T): T {
  if (typeof v === "string") return stripXmlInvalid(v) as T;
  if (Array.isArray(v)) return v.map(stripXmlInvalidDeep) as T;
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, stripXmlInvalidDeep(x)])) as T;
  }
  return v;
}
