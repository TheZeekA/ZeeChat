<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/zeechat-logo-horizontal-light.svg">
    <img src="assets/logo/zeechat-logo-horizontal-dark.svg" alt="ZeeChat" width="360">
  </picture>
</p>

<h3 align="center">Your models. One conversation.</h3>

<p align="center">
  A local-first desktop chat app for the LLMs running on <b>your own machine</b>,<br>
  with hosted APIs like OpenAI, Claude and Gemini there when you want them.
</p>

<p align="center">
  <img alt="Platform: Windows 10/11" src="https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078D4">
  <img alt="Version 2.0.1" src="https://img.shields.io/badge/version-2.0.1-FF1744">
  <img alt="Local first" src="https://img.shields.io/badge/local--first-Ollama%20%C2%B7%20llama.cpp%20%C2%B7%20LM%20Studio-2EA043">
  <img alt="Built with Tauri 2" src="https://img.shields.io/badge/built%20with-Tauri%202-24C8DB">
</p>

<p align="center">
  <a href="https://github.com/TheZeekA/ZeeChat/releases"><b>Download for Windows</b></a> ·
  <a href="#quick-start-with-a-local-model">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#getting-the-most-out-of-local-models">Local model tips</a> ·
  <a href="#privacy">Privacy</a>
</p>

<p align="center">
  <img src="docs/screenshots/web-search.png" alt="ZeeChat running Gemma 4 locally through llama.cpp, searching the web with a tool call and answering with sources" width="900">
</p>

---

## What is ZeeChat?

ZeeChat gives you a ChatGPT-style experience on your own models. Point it at **Ollama**, a **llama.cpp** server or **LM Studio** on your PC and you get a native Windows chat app with streaming replies, reasoning blocks, web search, tool calling, document chat and searchable history. No account, no subscription, and nothing leaves your machine unless you choose to use a tool that goes online.

When a local model isn't enough, add an API key for **OpenAI, Anthropic (Claude), Google Gemini, OpenRouter, Groq, Mistral, DeepSeek, xAI or Together**. Those models appear in the same model picker as your local ones, so you can switch mid-conversation.

> **Local models come first; the cloud is an option.** ZeeChat works fully without an internet connection or an API key. Hosted providers are optional add-ons.

### Who it's for

- **Local LLM enthusiasts** who run Ollama, llama.cpp or LM Studio and want a polished desktop app instead of a browser tab or terminal.
- **Privacy-conscious users and teams** who want to chat with sensitive documents (contracts, notes, code) without uploading them anywhere.
- **Developers** comparing models side by side: a local quant against a hosted frontier model, with tokens/sec shown on every reply.
- **Anyone who's tired of juggling apps**, since one window covers every backend, local and hosted.

---

## Why local-first?

| | ZeeChat with a local model | Typical cloud chat app |
|---|---|---|
| Where your prompts go | Your own machine (`localhost`) | A third-party server |
| Account required | No | Yes |
| Works offline | Yes (chat, documents, history) | No |
| Cost per message | Nothing, just your own hardware | Subscription or per-token billing |
| Chat history | Local SQLite file you own | Stored by the provider |
| Model choice | Any GGUF / Ollama model you like | Whatever the vendor offers |

---

## Features

### New in 2.0: built for local models

- **Context meter and overflow policies.** A meter in the composer shows how full the context window is (system prompt, history, attachments, knowledge, draft). When a chat outgrows it, ZeeChat drops the oldest turns in large chunks (so the server's prompt cache survives), summarises them, or stops and asks. **Keep in context** pins a message so it is never left out.
- **Model-card presets.** Recommended sampler settings for Qwen, Llama, Gemma, Mistral, DeepSeek, gpt-oss, GLM, Phi and more are applied automatically.
- **Per-model and per-chat settings.** Context length, keep-alive, think level, samplers (top-k, min-p, repeat penalty, DRY, XTC on llama.cpp), JSON mode and JSON schema output, system prompt. The context length is pinned per model so Ollama never reloads it between requests.
- **Prompt progress and stats.** "Loading model…" and "Reading prompt 3,200 / 12,000 tokens" while you wait; generation and prompt tokens/sec, time to first token, cached tokens and load time on every reply.
- **Reasoning controls.** Off / on / low / medium / high from the composer, and **Answer now** to cut the thinking short.
- **Branching, continue and prefill.** Regenerate and edit keep every version (`‹ 2 / 3 ›`), **Continue** picks up a cut-off reply, and **Start reply with…** puts words in the model's mouth.
- **Token confidence.** Colour each token by probability, see the top alternatives, and branch the reply from any of them.
- **Model manager and VRAM fit.** See what's on your Ollama, llama.cpp (router mode) or LM Studio server and what's loaded (with its GPU share); load, unload, pull and delete; on Ollama a fit estimate tells you whether a model and context size will fit on your GPU.
- **Knowledge bases.** Index your documents with a local embedding model; hybrid search (vectors + keywords) puts the relevant passages into the prompt, with sources under the reply. Large attachments can be indexed instead of pasted.
- **Tool reliability.** Per-chat tool selection, argument repair and schema validation with retries, and a lower temperature for tool-call rounds.
- **llama.cpp slot cache.** Each chat keeps its own server slot; its KV cache is saved and restored when you switch chats, so long chats don't re-read the whole prompt.
- **Compare.** Ask up to three models at once and read the replies side by side; local models on the same server take turns, hosted ones run in parallel. **Keep this one** continues with the reply you like.
- **Notebook.** A raw-completion writing pad (no chat template) for base models and prompt experiments.
- **Voice.** Dictate with a Whisper server and have replies read aloud by Windows voices or a speech endpoint such as Kokoro.

### Pick local models first, cloud models second

Every provider you configure shows up in one model picker, grouped by source. Your local llama.cpp / Ollama / LM Studio models sit at the top, with hosted models underneath. Each model is tagged with what it can do: **Tools** for function calling and **Vision** for images.

<p align="center"><img src="docs/screenshots/model-picker.png" alt="Model picker listing local llama.cpp models first, then OpenAI and Anthropic models" width="820"></p>

### A proper chat experience, on your own GPU

Replies stream in as Markdown with syntax-highlighted code blocks (one-click copy), tables, lists and LaTeX math. Each reply ends with a stats line: **tokens, tokens/sec, total time and model**. That makes it easy to see how a quant or context size is performing on your hardware.

<p align="center"><img src="docs/screenshots/chat-code.png" alt="A local Gemma model writing a Python function with a highlighted code block and a comparison table" width="820"></p>

<p align="center"><img src="docs/screenshots/stats.png" alt="Per-message stats line: 536 tokens, 91.4 tok/s, 6.0s, gemma4-26b-a4b" width="820"></p>

### Reasoning ("thinking") models

For models that stream their chain of thought (Qwen, Gemma, DeepSeek-R1-style models and more), ZeeChat shows the thinking in a collapsible **"Thought for Ns"** block, keeping the answer clean. Turn off **Show reasoning** in Settings to hide it; for Ollama, this also tells the model not to think.

<p align="center"><img src="docs/screenshots/dark-reasoning.png" alt="Dark theme with an expanded reasoning block above the answer" width="820"></p>

### Tools and web search, even on local models

Give any tool-capable model (local or hosted) access to built-in tools:

- **Web search** (DuckDuckGo out of the box with no key; Brave, Tavily or a self-hosted **SearXNG** also supported)
- **Read web pages** (fetches a URL and hands the model the readable text)
- **Calculator** and **date & time**

Tool calls show as compact cards you can expand to see exactly what the model asked for and what came back. Toggle tools (and MCP servers) per chat from the composer's Tools button; Settings → Tools sets the defaults for new chats. Arguments that small local models get slightly wrong (code fences, trailing commas, single quotes, Python `True`/`None`) are repaired, and calls that still don't match the tool's schema are sent back to the model with the error so it can retry.

<p align="center"><img src="docs/screenshots/tools-popover.png" alt="Tools popover with web search, read web pages, date and time, and calculator toggles" width="820"></p>

### Chat with your documents, privately

Attach files by picking, **dragging and dropping**, or **pasting**. Text is extracted **on your machine** (by ZeeChat's Rust core) and passed to the model. With a local model, your documents never leave your PC.

Supported: **PDF, DOCX**, plain text and Markdown, CSV/JSON/XML/YAML/HTML, logs, and source code in 20+ languages. **Images** (PNG, JPG, GIF, WebP) go to vision-capable models.

<p align="center"><img src="docs/screenshots/documents.png" alt="Summarising an attached Markdown file into a table of action items with a local model" width="820"></p>

### Extend it with MCP servers

**Settings → MCP servers** launches any [Model Context Protocol](https://modelcontextprotocol.io) server over stdio and exposes its tools to your model. For example, `npx -y @modelcontextprotocol/server-filesystem C:\Users\me\Documents` lets a local model read your files. MCP tools appear as `mcp__<server>__<tool>` and show in the same tool cards as the built-in ones. Enabled servers start with the app.

### History you own, and can search

Every conversation is saved to a local SQLite database with **full-text search** (Ctrl+K). You can pin, archive, rename and delete chats, edit a message and resend it, or regenerate a reply. Export any chat as **Markdown or JSON**, or your whole history as JSON from **Settings → Data**.

<p align="center"><img src="docs/screenshots/search.png" alt="Ctrl+K search palette finding chats by their content" width="820"></p>

### Also included

- **Light and dark themes** (or follow Windows), with a title bar that matches
- **Custom instructions** applied to every chat, plus temperature and max-token controls
- **Enter to send** or **Ctrl+Enter to send**, whichever you prefer
- **API keys stored in Windows Credential Manager**, never in plain text
- **Auto-detected capabilities**: Ollama reports vision/tools support automatically, and you can override it per model
- A small native app (Tauri 2 + WebView2), not a bundled Chromium

---

## Quick start with a local model

### 1. Install ZeeChat

Download the latest `ZeeChat_<version>_x64-setup.exe` from [GitHub Releases](https://github.com/TheZeekA/ZeeChat/releases), run it, and launch ZeeChat from the Start menu. Requires Windows 10/11 x64 with the WebView2 runtime (pre-installed on Windows 11).

### 2. Run a local model server

Pick whichever you already use:

<details open>
<summary><b>Ollama</b> (easiest)</summary>

```powershell
winget install Ollama.Ollama
ollama pull qwen3:8b        # or llama3.2, gemma3, mistral, ...
```
Ollama listens on `http://localhost:11434`.
</details>

<details>
<summary><b>llama.cpp</b> (llama-server)</summary>

```powershell
llama-server -m C:\models\your-model.gguf --port 8080 --jinja
```
`--jinja` enables the chat template's tool-calling support. [llama-swap](https://github.com/mostlygeek/llama-swap) also works; point ZeeChat at its port and every model it serves shows up.
</details>

<details>
<summary><b>LM Studio</b></summary>

Load a model, open the **Developer** tab and start the server (default `http://localhost:1234`).
</details>

### 3. Connect it in ZeeChat

1. Open **Settings → Providers → Add provider** and choose the **Ollama**, **llama.cpp server** or **LM Studio** preset. No API key is needed.
2. Click **Test connection**, then **Refresh models**.
3. Save, choose the model from the picker in the top-left, and start chatting.

<p align="center"><img src="docs/screenshots/add-provider.png" alt="Add provider form with the Ollama preset selected and localhost base URL filled in" width="820"></p>

---

## Getting the most out of local models

**Ollama**

- ZeeChat always sends a context length (`num_ctx`), pinned per model in its settings, so Ollama doesn't reload the model between requests. Raise it in the model's settings if you need more room; the Models tab shows whether it still fits on your GPU.
- Set `OLLAMA_FLASH_ATTENTION=1` and `OLLAMA_KV_CACHE_TYPE=q8_0` (system environment variables, then restart Ollama) to roughly halve the memory a long context needs.

**llama.cpp (`llama-server`)**

```powershell
llama-server -m C:\models\your-model.gguf --jinja -fa on -ctk q8_0 -ctv q8_0 -c 16384 --slot-save-path C:\llama\slots
```

- `--jinja` uses the model's own chat template (tool calling and reasoning need it); `-fa on` with `-ctk/-ctv q8_0` halves KV-cache memory.
- `--slot-save-path` lets ZeeChat save and restore each chat's prompt cache (turn it on in **Settings → Models**).
- **Router mode:** start `llama-server --models-dir C:\models` without `-m` and load or unload models from the Models tab.

**Knowledge bases** need an embedding model: `embeddinggemma`, `qwen3-embedding` or `nomic-embed-text` (for example `ollama pull embeddinggemma`). ZeeChat adds the query/document prefixes each of them expects.

**Voice** works with local servers too: speech-to-text from a [whisper.cpp](https://github.com/ggml-org/whisper.cpp) server (`whisper-server`, e.g. `http://localhost:8080`) or [speaches](https://github.com/speaches-ai/speaches) (`http://localhost:8000/v1`), and read-aloud from [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) (`http://localhost:8880/v1`). Set them in **Settings → Voice**.

The Models tab has a **Server tips** panel with these settings and copy buttons.

---

## Adding hosted models (optional)

When you want a frontier model for a hard problem, add a hosted provider alongside your local ones. It takes a minute:

<p align="center"><img src="docs/screenshots/providers.png" alt="Providers list with a local llama.cpp server alongside OpenAI and Anthropic" width="820"></p>

| Preset | API type | Default base URL | Key |
|---|---|---|---|
| **Ollama** | Ollama native | `http://localhost:11434` | no |
| **llama.cpp server** | OpenAI-compatible | `http://localhost:8080/v1` | no |
| **LM Studio** | OpenAI-compatible | `http://localhost:1234/v1` | no |
| OpenAI | OpenAI | `https://api.openai.com/v1` | yes |
| Anthropic (Claude) | Anthropic | `https://api.anthropic.com` | yes |
| Google Gemini | Gemini | `https://generativelanguage.googleapis.com` | yes |
| OpenRouter / Groq / Mistral / DeepSeek / xAI / Together | OpenAI-compatible | preset | yes |
| Custom (vLLM, TGI, Jan, LocalAI, ...) | OpenAI-compatible | any | optional |

Keys go straight into **Windows Credential Manager**. If a server doesn't list its models, type a model id by hand. Untick *Vision* or *Tools* for models that don't support them.

---

## Privacy

- **No telemetry, no analytics, no account.** ZeeChat doesn't phone home.
- **With a local provider, your prompts, replies and attachments stay on your machine.** Requests go to `localhost` (or whatever server you point it at on your network).
- **Network traffic only happens when you ask for it**: when you use a hosted provider, or when a model calls the web search / read page tools. You can switch those tools off in the composer or in Settings.
- **Your data is a file you own**: `%APPDATA%\com.zeechat.app\zeechat.db` (SQLite). Back it up, move it, or delete it.
- **API keys** are stored in Windows Credential Manager, not in the database or config files.

---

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

---

## Development

```powershell
npm install
npm run tauri dev        # run the app with hot reload
npm test                 # TypeScript tests (Vitest)
cargo test --manifest-path src-tauri/Cargo.toml   # Rust tests
npm run tauri build      # NSIS installer in src-tauri/target/release/bundle/nsis/
```

**Architecture:** a Rust core (Tauri 2) owns networking (a single streaming HTTP command with cancellation), SQLite persistence with FTS search, Credential Manager secrets, file text extraction, web search and MCP server processes. The React/TypeScript front end owns the provider adapters (OpenAI-compatible, Ollama, Anthropic, Gemini), the tool-calling loop and the UI. See `docs/superpowers/specs/` for the design.

`scripts/dev/README.md` describes a mock OpenAI server and DevTools-protocol helpers for smoke-testing the app without a model or API key.

<sub>Screenshots show Gemma 4 26B-A4B running locally through llama.cpp on a single consumer GPU. The OpenAI and Anthropic entries were added only to show how hosted providers sit alongside local ones.</sub>

---

## Licence

Copyright (c) 2026 Zeeka Limited. All rights reserved. This software and its source code are proprietary and confidential; see [LICENSE.txt](LICENSE.txt) for the End User Licence Agreement shown by the installer.
