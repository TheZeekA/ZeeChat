// Usage: node cdp.mjs "<js expression>"  — evaluates in the ZeeChat webview via CDP (port 9222).
const expr = process.argv[2] ?? "document.title";
const port = process.env.CDP_PORT ?? "9222";
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const page = targets.find((t) => t.type === "page" && /localhost:1420|tauri/.test(t.url)) ?? targets.find((t) => t.type === "page");
if (!page) {
  console.error("no page target", targets);
  process.exit(1);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => {
  ws.onopen = r;
  ws.onerror = j;
});
let id = 0;
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const myId = ++id;
    const handler = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id === myId) {
        ws.removeEventListener("message", handler);
        resolve(msg);
      }
    };
    ws.addEventListener("message", handler);
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
const res = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
if (res.result?.exceptionDetails) console.error(JSON.stringify(res.result.exceptionDetails, null, 2));
else console.log(typeof res.result?.result?.value === "string" ? res.result.result.value : JSON.stringify(res.result?.result?.value, null, 2));
ws.close();
