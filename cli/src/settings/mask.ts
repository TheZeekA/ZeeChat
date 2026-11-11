// Masking known secrets (API keys, header and env values, and the `{env:}`/`{file:}` pieces in
// them) in any text shown or printed. Values shorter than 4 characters are left alone: masking
// them would garble ordinary text and they are not worth hiding.

export const MASK = "••••";

/** `text` with every secret of 4+ characters replaced by `••••` (longest first, so overlaps mask whole). */
export function maskSecrets(text: string, secrets: Iterable<string>): string {
  const longestFirst = [...secrets].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
  let out = text;
  for (const s of longestFirst) out = out.split(s).join(MASK);
  return out;
}
