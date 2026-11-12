// Minimal OpenAI-compatible mock for end-to-end smoke tests. Port 8089.
// - GET /v1/models → two models
// - POST /v1/chat/completions (stream) → streams a canned reply; if the last user message
//   mentions "search" and tools are offered, first returns a web_search tool call,
//   then (on the follow-up with a tool result) streams a summary. Mentioning "think"
//   adds reasoning_content deltas; mentioning "code" streams a python fence + table.
//   With the terminal agent's tools (read/edit/shell) and "agent-smoke" in the last user message:
//   read hello.txt, edit world → ZeeChat, shell `Get-Content hello.txt`, then "Done." (one per round).
//   "round2-smoke" (same tools): shell `Get-Content hello.txt`, then "Done." plus whether the system
//   prompt holds the AGENTS.md written by `cli-smoke.ps1 -Round2` ("round2-agents-marker").
//   "undo-smoke" (same tools, build agent): read hello.txt, edit world -> ZeeChat, then "Edited." (for /undo).
//   "plan-smoke" (plan agent: no edit tool offered): tries `edit` and `Remove-Item hello.txt` anyway, then
//   says what the tool results were and "Switch to build (Shift+Tab) when you're happy". If an edit tool IS
//   offered (not in plan mode) it does nothing. Both are for the phase 2 steps of `cli-smoke.ps1 -Phase2`.
//   "report" with the create_file tool offered: a create_file call for "Mock Report" (pdf), then "Done.".
//   "long-smoke" in the user's message streams a long markdown reply (≈ 14 s) for flicker checks.
// With MOCK_BODY_LOG=<file> set, every chat request body is appended to that file (one JSON per line)
// so a smoke test can check what the app sent (e.g. the project context block).
import { appendFileSync } from "node:fs";
import http from "node:http";

const BODY_LOG = process.env.MOCK_BODY_LOG;

const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

http
  .createServer(async (req, res) => {
    if (req.method === "GET" && req.url.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-gpt-vision" }, { id: "mock-embedding-3" }] }));
      return;
    }
    if (req.method === "POST" && req.url.startsWith("/v1/chat/completions")) {
      let body = "";
      for await (const c of req) body += c;
      const json = JSON.parse(body);
      if (BODY_LOG) appendFileSync(BODY_LOG, JSON.stringify(json) + "\n");
      const msgs = json.messages ?? [];
      const last = msgs[msgs.length - 1];
      const lastUser = [...msgs].reverse().find((m) => m.role === "user");
      const text = typeof lastUser?.content === "string" ? lastUser.content : (lastUser?.content ?? []).map((p) => p.text ?? "").join(" ");
      const hasImage = Array.isArray(lastUser?.content) && lastUser.content.some((p) => p.type === "image_url");
      const hasTools = Array.isArray(json.tools) && json.tools.length > 0;
      const auth = req.headers.authorization ?? "";
      console.log(new Date().toISOString(), "chat", "last=" + last?.role, "tools=" + hasTools, "n=" + msgs.length, "max_tokens=" + json.max_tokens);
      if (auth === "Bearer bad") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Incorrect API key provided: bad" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const say = async (s, chunk = 6) => {
        for (let i = 0; i < s.length; i += chunk) {
          sse(res, { choices: [{ index: 0, delta: { content: s.slice(i, i + chunk) } }] });
          await sleep(15);
        }
      };
      if (json.stream === false || !json.stream) {
        // non-streaming (unused by app) — still respond in SSE-less JSON
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }));
        return;
      }
      const toolNames = hasTools ? json.tools.map((t) => t.function?.name) : [];
      const agentTools = ["read", "edit", "shell"].every((n) => toolNames.includes(n));
      if (agentTools && /round2-smoke/i.test(text)) {
        // Round 2 settings smoke (cli-smoke.ps1 -Round2): one shell call, then the answer.
        const system = msgs.filter((m) => m.role === "system").map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
        const agentsMd = /round2-agents-marker/.test(system) ? "yes" : "no";
        const lastUserIdx = msgs.lastIndexOf(lastUser);
        const results = msgs.slice(lastUserIdx + 1).filter((m) => m.role === "tool");
        if (results.length === 0) {
          sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_r2smoke1", type: "function", function: { name: "shell", arguments: "" } }] } }] });
          sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ command: "Get-Content hello.txt" }) } }] } }] });
          sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        const lastResult = typeof last?.content === "string" ? last.content : "";
        await say(`Done. Shell result: ${lastResult.slice(0, 60).replace(/\s+/g, " ")}\n\nAGENTS.md in the system prompt: ${agentsMd}`);
      } else if (agentTools && /undo-smoke/i.test(text)) {
        // Phase 2 smoke (cli-smoke.ps1 -Phase2): an edit to undo with /undo.
        const lastUserIdx = msgs.lastIndexOf(lastUser);
        const results = msgs.slice(lastUserIdx + 1).filter((m) => m.role === "tool");
        const script = [
          ["read", { path: "hello.txt" }],
          ["edit", { path: "hello.txt", old_string: "world", new_string: "ZeeChat" }],
        ];
        if (last?.role === "tool" && /^The user declined/.test(typeof last.content === "string" ? last.content : "")) {
          await say("Understood, I will not edit it.");
        } else if (results.length < script.length) {
          const [name, args] = script[results.length];
          sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_undo${results.length + 1}`, type: "function", function: { name, arguments: "" } }] } }] });
          sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } }] });
          sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        } else {
          await say("Edited hello.txt: world is now ZeeChat.");
        }
      } else if (/plan-smoke/i.test(text) && toolNames.includes("read") && toolNames.includes("shell")) {
        // Phase 2 smoke: in the plan agent (no edit tool) the model tries to change things anyway.
        const lastUserIdx = msgs.lastIndexOf(lastUser);
        const results = msgs.slice(lastUserIdx + 1).filter((m) => m.role === "tool");
        const script = [
          ["edit", { path: "hello.txt", old_string: "world", new_string: "ZeeChat" }],
          ["shell", { command: "Remove-Item hello.txt" }],
        ];
        if (toolNames.includes("edit")) {
          await say("plan-smoke: not in plan mode (an edit tool is offered); I did nothing. Press Shift+Tab to switch to plan.");
        } else if (results.length < script.length) {
          const [name, args] = script[results.length];
          sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_plan${results.length + 1}`, type: "function", function: { name, arguments: "" } }] } }] });
          sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } }] });
          sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        } else {
          const shown = results.map((m) => String(m.content).slice(0, 70).replace(/\s+/g, " "));
          await say(`Plan: I could not change anything. edit -> ${shown[0]} | shell -> ${shown[1]}\n\nSwitch to build (Shift+Tab) when you're happy`);
        }
      } else if (agentTools && /agent-smoke/i.test(text)) {
        // Terminal agent smoke (scripts/dev/cli-smoke.ps1): one tool call per round, chosen by how
        // many tool results follow the last user message; a declined call ends the turn.
        const lastUserIdx = msgs.lastIndexOf(lastUser);
        const results = msgs.slice(lastUserIdx + 1).filter((m) => m.role === "tool");
        const lastResult = typeof last?.content === "string" ? last.content : "";
        const script = [
          ["read", { path: "hello.txt" }],
          ["edit", { path: "hello.txt", old_string: "world", new_string: "ZeeChat" }],
          ["shell", { command: "Get-Content hello.txt" }],
        ];
        if (last?.role === "tool" && /^The user declined/.test(lastResult)) {
          await say("Understood, I will not do that. Your answer was: " + lastResult);
        } else if (results.length < script.length) {
          const [name, args] = script[results.length];
          const id = `call_smoke${results.length + 1}`;
          sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: "" } }] } }] });
          sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } }] });
          sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        } else {
          await say("Done.");
        }
      } else if (toolNames.includes("create_file") && /report/i.test(text)) {
        // Workspace smoke: one create_file call (a PDF with a macron), then "Done." after the tool result.
        const lastUserIdx = msgs.lastIndexOf(lastUser);
        const results = msgs.slice(lastUserIdx + 1).filter((m) => m.role === "tool");
        if (results.length === 0) {
          const args = { name: "Mock Report", format: "pdf", content: "# Mock Report\n\nHello **Māori** world." };
          sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_report1", type: "function", function: { name: "create_file", arguments: "" } }] } }] });
          sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } }] });
          sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        await say("Done.");
      } else if (/title/i.test(text) && json.max_tokens && json.max_tokens <= 64) {
        await say("Mock Chat Title");
      } else if (last?.role === "user" && /long-smoke/i.test(text)) {
        // A long reply (≈ 14 s of streaming, far taller than a terminal) for flicker checks.
        const lines = Array.from({ length: 120 }, (_, i) =>
          i % 15 === 0 ? `\n## Section ${i / 15 + 1}\n` : `- Line ${i + 1}: the quick brown fox jumps over the lazy dog, **steadily**.`,
        );
        await say(lines.join("\n"), 10);
      } else if (last?.role === "tool") {
        await say("Based on the search results, here is a summary: **the tool loop works**. Sources: " + (last.content ?? "").slice(0, 80));
      } else if (hasTools && /search/i.test(text)) {
        sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_mock1", type: "function", function: { name: "web_search", arguments: "" } }] } }] });
        sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"query":"' } }] } }] });
        sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'rust programming language","max_results":3}' } }] } }] });
        sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      } else {
        if (/think/i.test(text)) {
          for (const d of ["Let me ", "reason about ", "this carefully."]) {
            sse(res, { choices: [{ index: 0, delta: { reasoning_content: d } }] });
            await sleep(60);
          }
        }
        if (hasImage) await say("I can see the attached image (" + lastUser.content.filter((p) => p.type === "image_url").length + " image part received). ");
        if (/code/i.test(text)) {
          await say("Here is an example:\n\n```python\ndef greet(name: str) -> str:\n    return f\"Hello, {name}!\"\n\nprint(greet(\"ZeeChat\"))\n```\n\n| Feature | Status |\n|---|---|\n| Streaming | ✅ |\n| Tables | ✅ |\n\nAnd inline math: $E = mc^2$.");
        } else {
          await say("Hello from the **mock server**! You said: _" + text.slice(0, 60) + "_.\n\n- streaming works\n- markdown works");
        }
      }
      sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 42, completion_tokens: 17 } });
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end("not found");
  })
  .listen(8089, "127.0.0.1", () => console.log("mock openai on http://127.0.0.1:8089/v1"));
