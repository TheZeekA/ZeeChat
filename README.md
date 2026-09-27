# ZeeChat

**Your models. One conversation.**

A native Windows desktop chat client that looks and feels like ChatGPT, but talks to **your** models: Ollama, llama.cpp, LM Studio, OpenAI, Anthropic (Claude), Google Gemini, OpenRouter, Groq, Mistral, DeepSeek, xAI, Together, or any OpenAI-compatible server.

- Streaming Markdown replies with syntax-highlighted code blocks, tables and math
- Web search, page reading, calculator and date/time tools (function calling) for any model that supports tools
- Attach images (vision models) and documents (PDF, DOCX, text, code) by picking, dragging or pasting
- Reasoning/"thinking" blocks for models that stream them
- Chat history with full-text search, pin/archive/rename, Markdown and JSON export
- API keys are stored in **Windows Credential Manager**, never in plain text
- Light and dark themes matching ChatGPT's palette

## Install

Download the latest `ZeeChat_<version>_x64-setup.exe` from [GitHub Releases](https://github.com/TheZeekA/ZeeChat/releases), run it, and launch ZeeChat from the Start menu. Requires Windows 10/11 x64 with the WebView2 runtime (pre-installed on Windows 11).

## First run

1. Open **Settings → Providers → Add provider**.
2. Pick a preset. Local servers need no key:

   | Preset | API type | Default base URL | Key |
   |---|---|---|---|
   | Ollama | Ollama native | `http://localhost:11434` | no |
   | llama.cpp server | OpenAI-compatible | `http://localhost:8080/v1` | no |
   | LM Studio | OpenAI-compatible | `http://localhost:1234/v1` | no |
   | OpenAI | OpenAI | `https://api.openai.com/v1` | yes |
   | Anthropic (Claude) | Anthropic | `https://api.anthropic.com` | yes |
   | Google Gemini | Gemini | `https://generativelanguage.googleapis.com` | yes |
   | OpenRouter / Groq / Mistral / DeepSeek / xAI / Together | OpenAI-compatible | preset | yes |
   | Custom | OpenAI-compatible | any | optional |

3. Click **Test connection**, then **Refresh models**. Untick *vision* or *tools* for models that don't support them (Ollama reports this automatically). If a server doesn't list models, type a model id by hand.
4. Save, pick the model from the top-left picker, and chat.

## Tools and web search

Open **Tools** in the composer (or **Settings → Tools**) to toggle web search, page reading, calculator and date/time. Web search uses DuckDuckGo with no key by default; Brave, Tavily or a self-hosted SearXNG can be configured instead. Tools are only sent to models flagged as supporting function calling.

## MCP servers

**Settings → MCP servers → Add server** launches any [Model Context Protocol](https://modelcontextprotocol.io) server over stdio and exposes its tools to the model, e.g. `npx -y @modelcontextprotocol/server-filesystem C:\Users\me\Documents`. Tools appear as `mcp__<server>__<tool>` and are called like the built-in ones; results show in the same tool cards. Enabled servers start with the app.

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| Enter / Shift+Enter | Send / newline (configurable) |
| Ctrl+N | New chat |
| Ctrl+K | Search chats |
| Ctrl+Shift+S | Toggle sidebar |
| Ctrl+, | Settings |
| Esc | Stop generating |
| Ctrl+Shift+C | Copy the last reply |

## Development

```
npm install
npm run tauri dev        # run the app with hot reload
npm test                 # TypeScript tests (Vitest)
cargo test --manifest-path src-tauri/Cargo.toml   # Rust tests
npm run tauri build      # NSIS installer in src-tauri/target/release/bundle/nsis/
```

Architecture: a Rust core (Tauri 2) owns networking (one streaming HTTP command), SQLite persistence, Credential Manager secrets, file text extraction and web search. The React/TypeScript front end owns the provider adapters, the tool-calling loop and the UI. See `docs/superpowers/specs/` for the design.

Data lives in `%APPDATA%\com.zeechat.app\zeechat.db`.

See `scripts/dev/README.md` for a mock OpenAI server and DevTools-protocol helpers used to smoke-test the app without real API keys.

## Licence

Copyright (c) 2026 Zeeka Limited. All rights reserved. This software and its source code are proprietary and confidential; see [LICENSE.txt](LICENSE.txt) for the End User Licence Agreement shown by the installer.
