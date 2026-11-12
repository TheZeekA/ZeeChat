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
  <img alt="Version 2.4.0" src="https://img.shields.io/badge/version-2.4.0-FF1744">
  <img alt="Local first" src="https://img.shields.io/badge/local--first-Ollama%20%C2%B7%20llama.cpp%20%C2%B7%20LM%20Studio-2EA043">
  <img alt="Built with Tauri 2" src="https://img.shields.io/badge/built%20with-Tauri%202-24C8DB">
</p>

<p align="center">
  <a href="https://github.com/TheZeekA/ZeeChat/releases"><b>Download for Windows</b></a> ·
  <a href="#whats-new-in-20">What's new in 2.0</a> ·
  <a href="#quick-start-with-a-local-model">Quick start</a> ·
  <a href="#everyday-features">Features</a> ·
  <a href="#getting-the-most-out-of-local-models">Local model tips</a> ·
  <a href="#privacy">Privacy</a>
</p>

<p align="center">
  <img src="docs/screenshots/hero-dark.png" alt="ZeeChat in dark mode: a Gemma 3 27B model on a local llama.cpp server writing a Python retry decorator with syntax-highlighted code" width="900">
</p>

---

## What is ZeeChat?

ZeeChat gives you a ChatGPT-style experience on your own models. Point it at **Ollama**, a **llama.cpp** server, **llama-swap** or **LM Studio** on your PC and you get a native Windows chat app with streaming replies, reasoning blocks, web search, tool calling, document chat and searchable history. No account, no subscription, and nothing leaves your machine unless you choose to use a tool that goes online.

When a local model isn't enough, add an API key for **OpenAI, Anthropic (Claude), Google Gemini, OpenRouter, Groq, Mistral, DeepSeek, xAI or Together**. Those models appear in the same model picker as your local ones, so you can switch mid-conversation.

> **Local models come first; the cloud is an option.** ZeeChat works fully without an internet connection or an API key. Hosted providers are optional add-ons.

Version 2.0 goes further than a chat window. It adds the tools people who run local models actually need: a context meter, model-card presets, a model manager with GPU fit estimates, knowledge bases, side-by-side comparison, token confidence, branching and voice.

### Who it's for

- **Local LLM enthusiasts** who run Ollama, llama.cpp or LM Studio and want a polished desktop app instead of a browser tab or terminal.
- **Privacy-conscious users and teams** who want to chat with sensitive documents (contracts, notes, code) without uploading them anywhere.
- **Developers and tinkerers** who compare models and quants, tune samplers and want to see tokens/sec, prompt speed and cache hits on every reply.
- **Writers and office workers** who want the model to hand back real files (Word, Excel, PowerPoint, PDF) instead of text to copy and paste.
- **Anyone who's tired of juggling apps**, since one window covers every backend, local and hosted.

---

## Why local-first?

| | ZeeChat with a local model | Typical cloud chat app |
|---|---|---|
| Where your prompts go | Your own machine (`localhost`) | A third-party server |
| Account required | No | Yes |
| Works offline | Yes (chat, documents, knowledge bases, history) | No |
| Cost per message | Nothing, just your own hardware | Subscription or per-token billing |
| Chat history | Local SQLite file you own | Stored by the provider |
| Model choice | Any GGUF / Ollama model you like | Whatever the vendor offers |
| Sampler control | Every setting your server supports | Temperature, if you're lucky |

---

## What's new in 2.0

2.0 is the "built for local models" release. Each feature below says what it does and why it helps.

### Context meter and overflow policies

<p align="center"><img src="docs/screenshots/context-meter.png" alt="Context meter tooltip in the composer showing 808 of 1,152 tokens used, broken down into system prompt, tools, history, attachments, draft and reserved reply space" width="820"></p>

**What it does.** A ring next to the send button shows how full the model's context window is. Hover it for a breakdown: system prompt, tool definitions, history, attachments, knowledge excerpts, your draft and the space reserved for the reply. On llama.cpp the count is exact (it asks the server's own tokenizer); elsewhere it's a close estimate. It turns amber, then red, as the chat fills up.

When a chat outgrows the window, ZeeChat follows the policy you pick, globally or per chat:

- **Leave out oldest messages** (default). Drops old turns in large chunks, so the start of the prompt stays the same and the server's prompt cache keeps working.
- **Summarise.** Has a model write a short summary of what's being left out and keeps that instead.
- **Stop and ask.** Refuses to send until you decide.

**Keep in context** (the pin on any message) marks a message as never to be dropped.

**Why it helps.** Local models have small context windows, and when they overflow most apps either fail with a vague error or silently forget the start of the chat. With the meter you can see the limit coming, and the policy decides what gets dropped.

### Model-card presets, per-model and per-chat settings

<p align="center"><img src="docs/screenshots/model-settings.png" alt="Model settings dialog for qwen3:8b showing the recommended Qwen3 preset, thinking level, context length with a 'Fits on GPU' badge, keep-loaded time and sampler fields" width="820"></p>

**What it does.** ZeeChat knows the recommended sampler settings for Qwen, Llama, Gemma, Mistral, DeepSeek, gpt-oss, GLM, Phi and more, and applies them automatically, including separate values for thinking on and off where the model card has them. You can override anything at three levels: global defaults, **per model** (from the model picker → *Settings for…*) and **per chat** (the sliders icon in the header).

Available settings: context length, keep-alive, thinking level, temperature, top-p, top-k, min-p, repeat penalty and window, presence/frequency penalty, seed, stop sequences, max tokens, and on llama.cpp **DRY**, **XTC** and **top-n-sigma**. You can also force **JSON mode** or a **JSON schema** for structured output.

**Why it helps.** A model run with the wrong sampler settings can ramble, repeat itself or answer badly, and that's easy to blame on the model. Presets give you the model author's recommended settings from the first message. Context length is pinned per model, so Ollama never reloads a model because two requests asked for different sizes.

<p align="center"><img src="docs/screenshots/chat-settings.png" alt="Chat settings dialog with a system prompt, the Gemma preset note, thinking override, context-full policy, token confidence toggle and response format" width="720"></p>

### Prompt progress and detailed stats

<p align="center"><img src="docs/screenshots/prompt-progress.png" alt="Progress bar under a pending reply reading 'Reading prompt 93 / 129 tokens (43 cached)'" width="820"></p>

**What it does.** While you wait, ZeeChat says what the server is doing: *Loading model…*, then *Reading prompt 3,200 / 12,000 tokens (2,800 cached)* with a progress bar. Every reply ends with a stats line (tokens, tokens/sec, time, model); hover it for prompt size, cached tokens, prompt-processing speed, time to first token and model load time.

<p align="center"><img src="docs/screenshots/reasoning-stats.png" alt="An expanded 'Thought for 2s' reasoning block above the answer to a train puzzle, with a stats tooltip showing prompt tokens, cache, prompt processing speed, generation speed, first token and model load time" width="820"></p>

**Why it helps.** A long silence with a big prompt on a local GPU looks the same as a hang. The progress bar tells you it's working and roughly how long it will take. The stats show whether a different quant, context size or KV-cache type made things faster.

### Reasoning controls

<p align="center"><img src="docs/screenshots/think-picker.png" alt="Thinking menu in the composer with Default, Off, On, Low, Medium and High options for gpt-oss:20b" width="820"></p>

**What it does.** For models that can think (Qwen 3, gpt-oss, DeepSeek-R1-style models and others), the **Think** button sets thinking off, on, or low / medium / high effort where the model supports levels. The reasoning streams into a collapsible *Thought for Ns* block. If it's taking too long, **Answer now** cuts the thinking short and makes the model answer straight away.

**Why it helps.** Thinking helps with maths, logic and code, but slows down simple questions. You can choose per message, and you don't have to sit through a long reasoning run you didn't want.

### Branching, Continue and "Start reply with…"

<p align="center"><img src="docs/screenshots/branches.png" alt="A haiku reply with a 1 / 3 version switcher and the message actions: copy, read aloud, keep in context, regenerate, continue, token confidence, delete version" width="820"></p>

**What it does.** Regenerating a reply or editing a message no longer throws the old version away. Every version is kept as a branch you can flip through with `‹ 1 / 3 ›`, and each branch keeps its own follow-up conversation. **Continue** resumes a reply that was cut off by the token limit. **Start reply with…** (the pen in the composer) lets you write the first words of the model's answer, which is a reliable way to steer format or tone.

**Why it helps.** You can try a different answer without losing the one you had, and recover cut-off replies without copying and pasting.

### Token confidence

<p align="center"><img src="docs/screenshots/token-confidence.png" alt="Reply with each word shaded by probability, a summary of average and lowest confidence, and a popover listing alternatives for the word 'drifting': floating 25%, spinning 15%, sailing 9%, falling 6%" width="820"></p>

**What it does.** Turn on **Show token confidence** for a chat and every word of the reply is shaded by how likely the model thought it was, with a summary (average, lowest, how many words fell below 50%). Click any word to see the alternatives the model considered and their probabilities, then pick one to **branch the reply from that point**.

**Why it helps.** Low-confidence words are often where a model is guessing: a made-up fact, a shaky number, a word it nearly didn't choose. Seeing them helps you judge an answer, and picking an alternative lets you take the reply in a different direction from that point.

### Model manager and VRAM fit

<p align="center"><img src="docs/screenshots/model-manager.png" alt="Models tab: detected NVIDIA GPU with VRAM and RAM, KV cache picker, pull box, and a list of Ollama models with GPU-share and 'Fits on GPU' badges and load, info, copy and delete buttons" width="820"></p>

**What it does.** **Settings → Models** lists what's installed on each Ollama, llama.cpp (router mode), llama-swap or LM Studio server and what's currently loaded, with its context size, memory use and GPU share. You can load, unload, pull (with progress, including `hf.co/...` GGUFs on Ollama), copy and delete models. ZeeChat detects your GPU and free VRAM, and on Ollama estimates whether a model will **fit on the GPU** at a given context length and KV-cache type, before you load it. A **Server tips** panel lists recommended server flags with copy buttons.

**Why it helps.** "Will this fit?" usually means trial and error and a model spilling into system RAM at a fraction of the speed. The estimate shows the answer in advance, and you can manage models without a terminal.

### Knowledge bases (private RAG)

<p align="center"><img src="docs/screenshots/knowledge-chat.png" alt="A question about parental leave answered from an attached 'Staff handbook' knowledge base, with numbered citations and a Sources list of the three documents used" width="820"></p>

**What it does.** Create a knowledge base, add PDFs, Word documents, Markdown, text or code, and ZeeChat indexes them **on your PC** with a local embedding model (`embeddinggemma`, `qwen3-embedding`, `nomic-embed-text`…). Attach one or more knowledge bases to a chat from the composer's **Knowledge** button; for each message, hybrid search (vectors plus keywords, optionally reranked by a llama.cpp reranker) puts the most relevant passages into the prompt. Replies cite them as **[1]**, **[2]** with a **Sources** list underneath. Large attachments can be indexed this way instead of being pasted whole into the context.

<p align="center"><img src="docs/screenshots/knowledge-tab.png" alt="Knowledge settings: a 'Staff handbook' knowledge base with three indexed documents, excerpts-per-message and reranker settings" width="820"></p>

**Why it helps.** You can ask questions across a whole folder of documents without the files leaving your machine, and the citations make every answer easy to check against the original.

### Compare models side by side

<p align="center"><img src="docs/screenshots/compare.png" alt="Compare view with three columns answering the same prompt: qwen3:8b on Ollama, Gemma 3 27B on llama.cpp and llama3.2:3b on Ollama, each with stats and a 'Keep this one' button" width="900"></p>

**What it does.** Pick up to two extra models with **Compare** and every message is answered by all of them, shown in columns with their stats. Local models on the same server take turns (so they don't fight over VRAM); hosted ones run in parallel. **Keep this one** continues the chat with the reply you like.

**Why it helps.** It's a quick way to choose a model for a task: your local 8B against a 27B, a new quant against the old one, or a local model against a frontier API, all on the same prompt.

### Voice in and out

<p align="center"><img src="docs/screenshots/voice.png" alt="Voice settings with a Whisper server URL, endpoint style, model and language, plus a read-aloud section" width="720"></p>

**What it does.** Dictate messages with the microphone button using a Whisper server (local **whisper.cpp** or **speaches**, or OpenAI), and have replies **read aloud** by built-in Windows voices or a speech endpoint such as **Kokoro**.

**Why it helps.** You can use ZeeChat hands-free or away from the keyboard, and with local servers the audio stays on your machine too.

### Tool reliability and llama.cpp prompt-cache slots

- **Per-chat tools.** Turn web search, page reading, calculator, date/time and each MCP server on or off for the current chat from the composer's **Tools** button.
- **Argument repair and validation.** Small local models often produce *almost* valid tool calls (code fences, trailing commas, single quotes, Python `True`/`None`). ZeeChat repairs them, checks the result against the tool's schema, and sends real errors back to the model so it can retry.
- **Tool-round temperature.** Rounds after a tool result use a lower temperature on local models, so they stick to the facts the tool returned.
- **Slot persistence.** On llama.cpp, each chat keeps its own server slot and its KV cache is saved and restored when you switch chats, so going back to a long conversation doesn't mean re-reading the whole prompt.

**Why it helps.** Tool calling on small models tends to fail a few percent of the time, and repair and validation catch most of those failures. Slot caching avoids waiting tens of seconds when you switch back to a long chat.

### llama-swap support

ZeeChat recognises [llama-swap](https://github.com/mostlygeek/llama-swap) automatically. All of its models appear in the picker, the Models tab shows which one is running with its launch flags (context size, KV cache type, GPU layers), and you can load or unload models from there. While a model is running, chats get the full llama.cpp feature set (exact token counts, reasoning control, slot cache).

---

## Everyday features

### Local models first, cloud models second

Every provider you configure shows up in one model picker, grouped by source. Your local llama.cpp / Ollama / LM Studio models sit at the top, with hosted models underneath. Each model is tagged with what it can do: **Tools** for function calling and **Vision** for images. *Settings for…* at the bottom opens that model's settings.

<p align="center"><img src="docs/screenshots/model-picker.png" alt="Model picker listing Ollama and llama.cpp models first, then OpenAI and Anthropic models, with Vision and Tools badges" width="820"></p>

### A proper chat experience, on your own GPU

Replies stream in as Markdown with syntax-highlighted code blocks (one-click copy), tables, lists and LaTeX math. Models that think show their reasoning in a collapsible block, so the answer itself stays easy to read. Light and dark themes follow Windows, or pick one.

### Tools and web search, even on local models

Give any tool-capable model (local or hosted) access to built-in tools:

- **Web search** (DuckDuckGo out of the box with no key; Brave, Tavily or a self-hosted **SearXNG** also supported)
- **Read web pages** (fetches a URL and hands the model the readable text)
- **Calculator** and **date & time**
- **Workspace files** (create, edit, read and list documents in your Workspace folder; see below)

Tool calls show as compact cards you can expand to see exactly what the model asked for and what came back. Settings → Tools sets the defaults for new chats.

<p align="center"><img src="docs/screenshots/tools-popover.png" alt="Tools popover listing web search, read web pages, date and time, and calculator toggles for this chat" width="820"></p>

<p align="center"><img src="docs/screenshots/web-search.png" alt="A local Gemma model searching the web with a tool call and answering with sources" width="820"></p>

### Chat with your documents, privately

Attach files by picking, **dragging and dropping**, or **pasting**. Text is extracted **on your machine** (by ZeeChat's Rust core) and passed to the model. With a local model, your documents never leave your PC. For big files, index them into a knowledge base instead.

Supported: **PDF, DOCX**, plain text and Markdown, CSV/JSON/XML/YAML/HTML, logs, and source code in 20+ languages. **Images** (PNG, JPG, GIF, WebP) go to vision-capable models.

<p align="center"><img src="docs/screenshots/documents.png" alt="Summarising an attached Markdown file into a table of action items with a local model" width="820"></p>

### Workspace: files the model makes for you

Ask for a report, a letter, a spreadsheet, a slide deck or a chart and a tool-capable model saves a real file to your **Workspace** folder, `Documents\ZeeChat Workspace`. The chat shows a card for it: click the name to open the file in its usual Windows app, or **Show in Workspace** to find it in the list.

- **Formats:** **PDF** and **Word** (`.docx`) from Markdown, **Excel** (`.xlsx`) with real sheets and numbers, **PowerPoint** (`.pptx`) with title, bullet, two-column, table and picture slides, **PNG** and **SVG** images, and plain text files (`.md`, `.txt`, `.csv`, `.html`, `.json` or code). The model never writes binary; ZeeChat builds the file on your PC.
- **Never overwrites by surprise.** A new file with a taken name gets ` (2)`. When the model edits a file it made, it's updated in place; if you changed the file yourself (in Word, say), your version is left alone and the model's changes are saved as `<name> (edited)`.
- **The Workspace page** (top of the sidebar) lists every file with its project, date and size. Search, filter by project or type, sort, and use the **…** menu to open, show in Explorer, rename, jump to the chat that made it, or delete (to the Recycle Bin).
- The files are ordinary files on disk, so you can open, copy, back up or sync the folder however you like.

Turn it on or off under **Settings → Tools → Workspace files** (it gives the model `create_file`, `edit_file`, `read_file` and `list_files`).

<p align="center"><img src="docs/screenshots/workspace.png" alt="Workspace page listing generated files (a PDF, Word documents, an Excel workbook, a PowerPoint deck and a PNG chart) with their project, date and size, one marked as edited outside ZeeChat" width="820"></p>

### Projects

A **project** is a folder in your Workspace plus the chats that work in it. Create one with **+** next to **Projects** in the sidebar, then **Add files** (or drag files onto the project page) and start a **New chat** from there.

- **The model knows the project's files.** Each message in a project chat comes with a list of the project's files, and small text files (and documents ZeeChat made) are included in full, so you can ask "summarise the brief" without attaching anything. Larger files are read on demand with `read_file`.
- **Files land in the project.** Anything the model creates in a project chat is saved in that project's folder, and the card says *Saved to project …*. Project chats can only read and write their own project's files.
- **Tidy history.** Project chats live on the project page instead of the sidebar history; Ctrl+K search and export still include them.
- Rename a project (its folder is renamed too), open its folder, or delete it (its chats are deleted and the folder goes to the Recycle Bin). If the folder is moved or deleted outside ZeeChat, the project page says so and offers **Recreate folder**.

<p align="center"><img src="docs/screenshots/project.png" alt="Project page for 'The Report' with its chat and four files: an Excel workbook, a Word document, a PDF report and the Markdown brief that was added" width="820"></p>

### Extend it with MCP servers

**Settings → MCP servers** launches any [Model Context Protocol](https://modelcontextprotocol.io) server over stdio and exposes its tools to your model. For example, `npx -y @modelcontextprotocol/server-filesystem C:\Users\me\Documents` lets a local model read your files. MCP tools appear as `mcp__<server>__<tool>` and show in the same tool cards as the built-in ones. Enabled servers start with the app.

### History you own, and can search

Every conversation is saved to a local SQLite database with **full-text search** (Ctrl+K). You can pin, archive, rename and delete chats. Export any chat as **Markdown or JSON**, or your whole history as JSON from **Settings → Data**.

<p align="center"><img src="docs/screenshots/search.png" alt="Ctrl+K search palette finding chats by their content" width="820"></p>

### Also included

- **Utility model**: send background jobs (chat titles, context summaries) to a small fast model so your main model isn't interrupted
- **Custom instructions** applied to every chat, plus per-chat system prompts
- **Enter to send** or **Ctrl+Enter to send**, whichever you prefer
- **API keys stored in Windows Credential Manager**, never in plain text
- **Auto-detected capabilities**: vision, tools, thinking and context length are read from the server where it reports them, and you can override them per model
- **Choosable app icon** (Classic, Light or a coloured symbol)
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
ollama pull qwen3:8b        # or gemma3, llama3.2, gpt-oss, mistral, ...
```
Ollama listens on `http://localhost:11434`. You can also pull models later from ZeeChat's Models tab.
</details>

<details>
<summary><b>llama.cpp</b> (llama-server)</summary>

```powershell
llama-server -m C:\models\your-model.gguf --port 8080 --jinja
```
`--jinja` enables the chat template's tool-calling and reasoning support.
</details>

<details>
<summary><b>llama-swap</b></summary>

Point ZeeChat at llama-swap's port (for example `http://localhost:8080/v1`) with the **llama.cpp server** preset. ZeeChat detects llama-swap and lists every model in its config.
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
- Set `OLLAMA_FLASH_ATTENTION=1` and `OLLAMA_KV_CACHE_TYPE=q8_0` (system environment variables, then restart Ollama) to roughly halve the memory a long context needs. Tell ZeeChat which KV-cache type you use in the Models tab so its fit estimates match.

**llama.cpp (`llama-server`)**

```powershell
llama-server -m C:\models\your-model.gguf --jinja -fa on -ctk q8_0 -ctv q8_0 -c 16384 --slot-save-path C:\llama\slots
```

- `--jinja` uses the model's own chat template (tool calling and reasoning need it); `-fa on` with `-ctk/-ctv q8_0` halves KV-cache memory.
- `--slot-save-path` lets ZeeChat save and restore each chat's prompt cache (turn it on in **Settings → Models**).
- **Router mode:** start `llama-server --models-dir C:\models` without `-m` and load or unload models from the Models tab.

**Knowledge bases** need an embedding model: `embeddinggemma`, `qwen3-embedding` or `nomic-embed-text` (for example `ollama pull embeddinggemma`). ZeeChat adds the query/document prefixes each of them expects. A reranker (`llama-server --rerank` with e.g. `bge-reranker-v2-m3`) improves results further.

**Voice** works with local servers too: speech-to-text from a [whisper.cpp](https://github.com/ggml-org/whisper.cpp) server (`whisper-server`, e.g. `http://localhost:8080`) or [speaches](https://github.com/speaches-ai/speaches) (`http://localhost:8000/v1`), and read-aloud from [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) (`http://localhost:8880/v1`). Set them in **Settings → Voice**.

The Models tab has a **Server tips** panel with these settings and copy buttons.

---

## Adding hosted models (optional)

When you want a frontier model for a hard problem, add a hosted provider alongside your local ones. It takes a minute:

<p align="center"><img src="docs/screenshots/providers.png" alt="Providers list with local Ollama and llama.cpp servers alongside OpenAI and Anthropic" width="820"></p>

| Preset | API type | Default base URL | Key |
|---|---|---|---|
| **Ollama** | Ollama native | `http://localhost:11434` | no |
| **llama.cpp server** (also llama-swap) | OpenAI-compatible | `http://localhost:8080/v1` | no |
| **LM Studio** | OpenAI-compatible | `http://localhost:1234/v1` | no |
| OpenAI | OpenAI | `https://api.openai.com/v1` | yes |
| Anthropic (Claude) | Anthropic | `https://api.anthropic.com` | yes |
| Google Gemini | Gemini | `https://generativelanguage.googleapis.com` | yes |
| OpenRouter / Groq / Mistral / DeepSeek / xAI / Together | OpenAI-compatible | preset | yes |
| Custom (vLLM, TGI, Jan, LocalAI, ...) | OpenAI-compatible | any | optional |

Keys go straight into **Windows Credential Manager**. If a server doesn't list its models, type a model id by hand. Untick *Vision* or *Tools* for models that don't support them. Local-only extras (samplers like min-p and DRY, prompt progress, slots) are only ever sent to local servers, never to hosted APIs.

---

## Use ZeeChat in the terminal

ZeeChat also comes as a coding agent for the terminal. Open PowerShell or Windows Terminal in any project folder and run:

```powershell
zeechat                           # the settings file's model, else the one you used last
zeechat --model "My Ollama/qwen3:8b"   # or pick one: <provider>/<model>
```

**Full guide:** [docs/zeechat-terminal-guide.md](docs/zeechat-terminal-guide.md) covers every command, key and settings option. The installers also put it on your computer as a web page you can read offline (searchable, with a contents sidebar, light and dark): type `/guide` inside `zeechat`, run `zeechat --guide`, or open **ZeeChat Terminal Guide** from the Start menu. The installer's last page has a box to open it straight away.

The `.exe` installer adds `zeechat` to your PATH; open a **new** terminal window after installing so it picks that up. The terminal uses the providers, keys and models you set up in the desktop app, so add a provider there first. It works in that folder: it can read and search files, edit them and run PowerShell commands, and shows each step as it goes.

- **Permissions:** every edit shows a diff and every command is shown before it runs. Allow it once, allow all edits for the session, or deny it (optionally telling the model why). For commands you trust, *Always allow* remembers them for that project (its repository, so subfolders share them). In a folder you trusted, every prompt offers *Always allow*: all edits in the project, or a command's exact text when it can't be covered by a rule (such as `python tool.py --fix`). A long command or diff scrolls with PgUp/PgDn, and allowing it is only offered once you have read to the end.
- **Auto-approve:** in a trusted folder, `/auto on` lets the agent work without asking for that project (saved; `/auto off` turns it off). The header shows `auto` and the footer `auto-approve on`. Paths outside the folder still ask, and `deny` and `ask` rules from the settings files still win. Nothing is shown to you before it runs, so use it only in a committed repository you trust; see the guide's *Auto-approve mode* for the risks.
- **Skills:** `/skills` lists your installed skills (Space turns one on or off, `u` updates, `d` removes) and has a **Browse** tab that searches public GitHub repositories (Anthropic's `anthropics/skills`, `obra/superpowers`, `K-Dense-AI/claude-scientific-skills`, `huggingface/skills`, plus any you add in `skills.sources`) and installs from a link. Every install shows a warning first, nothing runs on install, and skill changes apply from the next `/new`.
- **MCP servers:** `/mcp` lists the desktop app's and the terminal's servers; restart, start, stop or remove the terminal ones, and press `b` to browse the official MCP Registry and install an npm or PyPI server (pinned to an exact version, offering to install Node.js or uv with winget when missing; secrets go to Windows Credential Manager, never the settings file).
- **MCP tools:** the terminal asks before each MCP tool call: allow it once, for the session, or *Always allow this tool in this project*. Session approvals (edits and MCP tools) end with `/new`.
- **Commands:** type `/` for a list you can filter. `/model` switches model, `/new` (or `/clear`) clears the chat and context for a fresh session in the same folder, `/theme` picks the colours (it previews as you move and saves your pick), `/config` shows the settings in effect, `/permissions` lists every permission rule and where it came from (and removes saved ones), `/auto` turns auto-approve on or off, `/init` asks the agent to write an `AGENTS.md` for the project, `/help` lists the commands and keys, `/exit` quits. A message like `/word …` where `word` is not a command shows *Unknown command* instead of being sent to the model (text such as a path, `/src/app.ts is broken`, is still sent).
- **`@file`:** type `@` to pick a file from the folder (Tab or Enter inserts it, `@src/` a folder listing). The file is attached to your message in full, up to 2000 lines, and shown as `hello.txt (1 line)`; images go to models that can see them. Files outside the folder ask first.
- **Project instructions:** `AGENTS.md` and `ZEECHAT.md` (`CLAUDE.md` if neither exists) from the git root down to the folder is added to what the agent is told, plus your own `AGENTS.md` in `%APPDATA%\com.zeechat.app\cli\`. The start screen lists the files it found.
- **Copy code:** click a code block in an answer to copy it to the clipboard (or `/copy`, `/copy 2`, `/copy all`); Shift+drag still selects any text, and `"tui": { "mouse": false }` gives normal selection.
- **Git:** `/git` shows the repository's branch, remotes, changes, last commit and who commits, with keys to commit (the agent writes the message), push, pull, connect a repository, set your name and email, check the connection and sign in again through Git Credential Manager. Every change asks first, and tokens in remote URLs are hidden.
- **Sessions:** every conversation is saved per folder. `zeechat -c` carries on the last one, `zeechat --session <id>` a particular one, and `/sessions` (Ctrl+R) lists them (`/` filters, `d` deletes). Titles are made automatically, `/export` saves a session as a Markdown file, and sessions unused for 90 days (`sessions.keep_days`) are cleared.
- **Undo:** `/undo` (Ctrl+Z in an empty box) puts back the files the agent changed in its last turn and removes that turn; `/redo` brings it back. A file you edited by hand since is asked about first. What shell commands did isn't undone. `"snapshots": false` turns it off.
- **Agents:** `build` does the work; `plan` is read-only and writes a plan first. Shift+Tab (or `/plan`, `/build`, `/agent`) switches. Define your own in the settings (`agents`, `default_agent`) or as Markdown files in `.zeechat\agents\`, with their own tools, permissions, model, `temperature` and `max_steps`.
- **Compaction:** when a conversation nears the model's context window, the older part is summarised automatically (`compaction` settings); `/compact` does it on request.
- **Keys:** Enter sends, Ctrl+J adds a line, Esc stops the reply, PgUp/PgDn scroll, Tab shows diffs and command output, Ctrl+R opens earlier sessions, Ctrl+Z undoes, Shift+Tab switches agent, Ctrl+C twice quits. All of these keys can be changed in the settings file (`keybinds`).

### Settings file

The terminal reads an optional settings file (JSON with comments) so you can set the model, permission rules, your own slash commands, the theme and more without command-line flags:

- **Yours, for every folder:** `%APPDATA%\com.zeechat.app\cli\zeechat-terminal-settings.json`. `zeechat config init` writes a commented starter file there.
- **The project's:** `zeechat-terminal-settings.json` or `.zeechat\settings.json` (that one wins if a folder has both) in the folder you start `zeechat` in, or the nearest parent folder that has one, up to the git root. `zeechat config init --project` writes one. The project's settings are applied on top of yours.
- `zeechat config path` prints which files are in effect; `/config` shows the merged result (keys masked as `••••`), `e`/`p` open your file or the project's in your editor and `r` reloads them. The files point at `zeechat-terminal-settings.schema.json` next to `zeechat.exe`, so VS Code completes and checks them.

```jsonc
{
  "model": "My Ollama/qwen3:8b",            // <provider>/<model>
  "theme": "ocean",                          // scarlet, ember, ocean, forest, graphite, paper (light consoles), high-contrast, terminal, auto
  "permissions": {
    "shell": { "npm test*": "allow", "git push*": "ask", "Remove-Item*": "deny" },
    "edit": { "*.lock": "deny" }
  },
  "commands": {
    "review": { "description": "Review my changes", "template": "Review the output of `git diff` for bugs. $ARGUMENTS" }
  },
  "providers": {
    "OpenRouter": {
      "kind": "openai-compatible",
      "base_url": "https://openrouter.ai/api/v1",
      "api_key": "{env:OPENROUTER_API_KEY}",  // keys only from {env:NAME} or {file:path}, never written in the file
      "models": ["qwen/qwen3-coder"]
    }
  }
}
```

- **Permission rules** are `allow`, `ask` or `deny` per pattern (or one value for every use of a tool). A `deny` in any file always wins, then `ask`, then `allow`. A rule never allows a whole program that runs code (`"node*"`, `"git *"`): name the full command instead (`"npm test*"`).
- **Custom commands** come from `commands` above or from Markdown files: `.zeechat\commands\<name>.md` in the project or `%APPDATA%\com.zeechat.app\cli\commands\<name>.md` for yours (front matter may give a `description`). In a template, `$ARGUMENTS` is what you type after the command and `$1`…`$9` its words. A custom command never replaces a built-in one.
- **API keys** in the settings file may only come from `{env:NAME}` (an environment variable) or `{file:path}`; a key written in the file is refused, because a project file may be committed to a repository. Providers set up in the desktop app keep appearing as before; `disabled_providers` hides one from the terminal.
- **Folder trust:** the first time you start `zeechat` in any folder it asks *Do you trust the files in this folder?* (Yes is remembered for that folder and its subfolders; No exits). A project's settings can also make things run (allow rules, MCP servers, shell settings, providers, commands that pick an agent). In such a folder it lists those parts and asks: *Trust* applies them; *Use safe settings only* (the default) applies the rest and skips them; *Show the file* opens it. If those parts change later, it asks again, showing only what changed. Your own settings file is always trusted.
- **Accepted, not used yet:** `lsp`, `formatter` and `plugins` are part of the file format but only arrive in a later version (language servers, formatters and plugins); setting them now does nothing.

---

## Privacy

- **No telemetry, no analytics, no account.** ZeeChat doesn't phone home.
- **With a local provider, your prompts, replies, attachments and knowledge bases stay on your machine.** Requests go to `localhost` (or whatever server you point it at on your network).
- **Network traffic only happens when you ask for it**: when you use a hosted provider, or when a model calls the web search / read page tools. You can switch those tools off per chat or in Settings.
- **Your data is a file you own**: `%APPDATA%\com.zeechat.app\zeechat.db` (SQLite). Back it up, move it, or delete it.
- **Files the model makes are ordinary files** in `Documents\ZeeChat Workspace`, one folder per project. ZeeChat's database only indexes them.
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
npm run tauri build      # unsigned NSIS installer in src-tauri/target/release/bundle/nsis/
npm run release:windows  # signed NSIS + MSI release, verified (see docs/windows-code-signing.md)
```

**Architecture:** a Rust core (Tauri 2) owns networking (a single streaming HTTP command with cancellation), SQLite persistence with FTS search, Credential Manager secrets, file text extraction, GPU detection, web search and MCP server processes. The React/TypeScript front end owns the provider adapters (OpenAI-compatible, Ollama, Anthropic, Gemini), the tool-calling loop, context management, retrieval and the UI. See `docs/superpowers/specs/` and `docs/superpowers/plans/` for the design.

`scripts/dev/README.md` describes mock OpenAI, Ollama, llama.cpp and llama-swap servers and DevTools-protocol helpers for smoke-testing the app without a model or API key.

<sub>The 2.0 screenshots were captured against ZeeChat's development mock servers with scripted replies, so the token counts and speeds shown are illustrative. The GPU shown in the Models tab is real hardware detected by the app. The web search, documents and add-provider screenshots are from 1.x with Gemma 4 26B-A4B running locally through llama.cpp.</sub>

---

## Licence

Copyright (c) 2026 Zeeka Limited. All rights reserved. This software and its source code are proprietary and confidential; see [LICENSE.txt](LICENSE.txt) for the End User Licence Agreement shown by the installer.
