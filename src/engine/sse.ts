// Incremental Server-Sent Events parser. Feed raw bytes; get complete messages.

export interface SseMessage {
  event?: string;
  data: string;
}

export function createSseParser() {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let event: string | undefined;
  let dataLines: string[] = [];

  const finishMessage = (out: SseMessage[]) => {
    if (dataLines.length === 0 && event === undefined) return;
    if (dataLines.length > 0) {
      const msg: SseMessage = { data: dataLines.join("\n") };
      if (event !== undefined) msg.event = event;
      out.push(msg);
    }
    event = undefined;
    dataLines = [];
  };

  const handleLine = (line: string, out: SseMessage[]) => {
    if (line === "") {
      finishMessage(out);
      return;
    }
    if (line.startsWith(":")) return; // comment / keep-alive
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") dataLines.push(value);
    else if (field === "event") event = value;
    // id / retry are ignored
  };

  const drain = (out: SseMessage[]) => {
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      let line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      handleLine(line, out);
    }
  };

  return {
    push(chunk: Uint8Array): SseMessage[] {
      buffer += decoder.decode(chunk, { stream: true });
      const out: SseMessage[] = [];
      drain(out);
      return out;
    },
    flush(): SseMessage[] {
      buffer += decoder.decode();
      const out: SseMessage[] = [];
      drain(out);
      if (buffer.length > 0) {
        handleLine(buffer.replace(/\r$/, ""), out);
        buffer = "";
      }
      finishMessage(out);
      return out;
    },
  };
}
