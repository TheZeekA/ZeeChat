// Misbehaving MCP server for the robustness tests (tests/mcp_robustness.rs).
// Usage: node mcp-faulty.mjs <mode>. Writes its pid to $PID_FILE when set.
//   exit          prints an error to stderr and exits 1 before reading anything
//   hang          reads stdin but never replies
//   garbage       answers every request with a line that is not JSON
//   crash-on-call normal handshake; tools/call prints to stderr and exits 3
//   huge          normal handshake; tools/call returns ~10 MB of text in one line
//   noisy         prints plain log lines to stdout before every JSON reply
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";

const mode = process.argv[2] ?? "hang";
if (process.env.PID_FILE) writeFileSync(process.env.PID_FILE, String(process.pid));

if (mode === "exit") {
  process.stderr.write("Error: Cannot find module '@acme/mcp-server'\n");
  process.exit(1);
}

const send = (obj) => {
  if (mode === "noisy") process.stdout.write("[info] handling request\nServer listening on stdio\n");
  process.stdout.write(JSON.stringify(obj) + "\n");
};

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim() || mode === "hang") return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (id === undefined) return; // notification
  if (mode === "garbage") {
    process.stdout.write("this is {not json\n");
    return;
  }
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "faulty", version: "1.0" } } });
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: [{ name: "go", description: "Does the thing", inputSchema: { type: "object", properties: {} } }] } });
  } else if (method === "tools/call") {
    if (mode === "crash-on-call") {
      process.stderr.write("fatal: database connection lost\n");
      process.exit(3);
    }
    const text = mode === "huge" ? "x".repeat(10 * 1024 * 1024) : "done";
    send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
  } else {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
