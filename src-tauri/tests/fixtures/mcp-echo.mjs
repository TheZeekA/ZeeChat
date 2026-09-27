// Minimal MCP server over stdio (newline-delimited JSON-RPC) used by the Rust tests.
// Tools: echo {text} → "echo: <text>", fail {} → isError result. Logs to stderr only.
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1.0" } } });
  } else if (method === "notifications/initialized") {
    // no response to notifications
  } else if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          { name: "echo", description: "Echoes text back", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
          { name: "fail", description: "Always fails", inputSchema: { type: "object", properties: {} } },
          { name: "sleep", description: "Waits ms milliseconds", inputSchema: { type: "object", properties: { ms: { type: "number" } } } },
        ],
      },
    });
  } else if (method === "tools/call") {
    const name = params?.name;
    if (name === "echo") send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `echo: ${params?.arguments?.text ?? ""}` }] } });
    else if (name === "sleep") setTimeout(() => send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "slept" }] } }), Number(params?.arguments?.ms ?? 100));
    else if (name === "fail") send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "it broke" }], isError: true } });
    else send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${name}` } });
  } else if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
process.stderr.write("mcp-echo ready\n");
