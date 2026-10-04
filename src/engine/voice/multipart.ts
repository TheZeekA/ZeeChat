// multipart/form-data bodies, built by hand: uploads go through the Rust HTTP command (no fetch/FormData),
// which takes the finished body as base64.

export type MultipartField =
  | { name: string; value: string }
  | { name: string; filename: string; contentType: string; data: Uint8Array };

export interface MultipartBody {
  body: Uint8Array;
  contentType: string;
}

const randomBoundary = () => `----ZeeChatBoundary${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

/** Field names and filenames are quoted; quotes and line breaks in them are escaped (WHATWG form encoding). */
const quote = (s: string) => s.replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/"/g, "%22");

export function buildMultipart(fields: MultipartField[], boundary: string = randomBoundary()): MultipartBody {
  const enc = new TextEncoder();
  const pieces: Uint8Array[] = [];
  for (const f of fields) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${quote(f.name)}"`;
    if ("data" in f) head += `; filename="${quote(f.filename)}"\r\nContent-Type: ${f.contentType}`;
    head += "\r\n\r\n";
    pieces.push(enc.encode(head));
    pieces.push("data" in f ? f.data : enc.encode(f.value));
    pieces.push(enc.encode("\r\n"));
  }
  pieces.push(enc.encode(`--${boundary}--\r\n`));
  const total = pieces.reduce((n, p) => n + p.length, 0);
  const body = new Uint8Array(total);
  let off = 0;
  for (const p of pieces) {
    body.set(p, off);
    off += p.length;
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Base64 of raw bytes (chunked so large recordings don't overflow the argument limit). */
export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(bin);
}
