// Incremental newline-delimited JSON parser (Ollama streams this).

export function createNdjsonParser() {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  const parseLine = (line: string, out: unknown[]) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // ignore non-JSON lines (keep-alives, partial garbage)
    }
  };

  return {
    push(chunk: Uint8Array): unknown[] {
      buffer += decoder.decode(chunk, { stream: true });
      const out: unknown[] = [];
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        parseLine(buffer.slice(0, nl), out);
        buffer = buffer.slice(nl + 1);
      }
      return out;
    },
    flush(): unknown[] {
      buffer += decoder.decode();
      const out: unknown[] = [];
      if (buffer.trim()) parseLine(buffer, out);
      buffer = "";
      return out;
    },
  };
}
