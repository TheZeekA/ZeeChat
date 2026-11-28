<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/zeechat-logo-horizontal-light.svg">
    <img src="assets/logo/zeechat-logo-horizontal-dark.svg" alt="ZeeChat" width="360">
  </picture>
</p>

<h3 align="center">Your models. One conversation.</h3>

<p align="center">
  A private, local-first ChatGPT-style desktop app for Windows.<br>
  Chat with the models running on <b>your own PC</b>, and bring in OpenAI, Claude or Gemini only when you choose to.
</p>

<p align="center">
  <img alt="Platform: Windows 10/11" src="https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078D4">
  <img alt="Version 2.5.2" src="https://img.shields.io/badge/version-2.5.2-FF1744">
  <img alt="No telemetry, no account" src="https://img.shields.io/badge/privacy-no%20telemetry%20%C2%B7%20no%20account-2EA043">
  <img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-blue">
  <img alt="Built with Tauri 2" src="https://img.shields.io/badge/built%20with-Tauri%202-24C8DB">
</p>

<p align="center">
  <a href="https://github.com/TheZeekA/ZeeChat/releases"><b>Download for Windows</b></a> ·
  <a href="#privacy-is-the-point">Privacy</a> ·
  <a href="#features">Features</a> ·
  <a href="#zeechat-terminal-a-coding-agent-in-your-shell">Terminal agent</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#build-from-source">Build from source</a>
</p>

<p align="center">
  <img src="docs/screenshots/hero.png" alt="ZeeChat in light mode: a local model writing a Python retry decorator with syntax-highlighted code, the chat history in the sidebar" width="900">
</p>

---

## What is ZeeChat?

ZeeChat is a native Windows chat app that feels like ChatGPT but is built for **models you run yourself**: [Ollama](https://ollama.com), [llama.cpp](https://github.com/ggml-org/llama.cpp), [llama-swap](https://github.com/mostlygeek/llama-swap) and [LM Studio](https://lmstudio.ai). You get streaming replies, reasoning blocks, web search, tool calling, document chat, searchable history, and a model manager, with no account and no subscription.

When a local model isn't enough, add an API key for **OpenAI, Anthropic (Claude), Google Gemini, OpenRouter, Groq, Mistral, DeepSeek, xAI or Together**. Hosted and local models share one picker, so you can switch mid-conversation.

> **Two apps, one install.** ZeeChat also ships **ZeeChat Terminal** (`zeechat`), a permission-first **coding agent for your shell**, an alternative to OpenCode, Claude Code and Codex that works with any local or hosted model and reuses your desktop providers. [Jump to the terminal agent.](#zeechat-terminal-a-coding-agent-in-your-shell)

**Who it's for**

- **Anyone who cares where their data goes.** Chat with contracts, notes, client files or source code without uploading them.
- **Local LLM users** who want a polished desktop app instead of a browser tab, with the controls (samplers, context, quants, VRAM) that local models need.
- **Developers** who want a coding agent in the terminal that runs on local models (or any hosted one), plus tools for comparing models, tuning settings and reading tokens per second.
- **Writers and office workers** who want the model to hand back real Word, Excel, PowerPoint and PDF files.

---

## Privacy is the point

Most chat apps work by sending everything you type, and everything you attach, to someone else's servers. ZeeChat is designed the other way round.

| | ZeeChat with a local model | Typical cloud chat app |
|---|---|---|
| Where your prompts go | Your own machine (`localhost`) | A third-party server |
| Account required | **No** | Yes |
| Telemetry and analytics | **None** | Usually |
| Works offline | **Yes** (chat, documents, knowledge bases, history) | No |
| Your documents | Read on your PC, never uploaded | Uploaded to the provider |
| Chat history | A local SQLite file you own | Stored by the provider |
| Cost per message | Nothing, just your own hardware | Subscription or per-token billing |

<p align="center"><img src="docs/screenshots/privacy.png" alt="Settings page showing local data controls: where chats are stored, export and delete options, and API keys held in Windows Credential Manager" width="820"></p>

- **No telemetry, no analytics, no crash reporting, no account.** ZeeChat doesn't phone home.
- **Local in, local out.** With a local provider, prompts, replies, attachments and knowledge bases stay on your PC. Requests go to `localhost` or the server you point it at.
- **The network is opt-in.** Traffic only happens when you use a hosted provider, or when a model calls the web search or read-page tools. Both can be switched off per chat or globally.
- **Your files stay yours.** Document text is extracted on your machine by ZeeChat's Rust core. Files the model creates are ordinary files in `Documents\ZeeChat Workspace`.
- **The model has to ask before reading your files.** General chats can only see top-level Workspace files, and the first time a model wants to read an existing one, ZeeChat asks you ([details](#you-decide-what-the-model-can-see)).
- **Secrets in Windows Credential Manager.** API keys, extra provider headers and MCP server environment variables are never written to the database or a config file.
- **Hardened by default.** A strict content-security policy, a web-fetch guard that blocks requests to private network addresses, and a database that deletes securely.
- **Your data is a file you own:** `%APPDATA%\com.zeechat.app\zeechat.db`. Back it up, move it, export it as Markdown or JSON, or delete it.

---

## Features

Every feature below says what it does and why it matters.

### One window for every model

<p align="center"><img src="docs/screenshots/model-picker.png" alt="Model picker listing Ollama and llama.cpp models first, then OpenAI and Anthropic models, with Vision and Tools badges" width="820"></p>

**What it does.** Every provider you add appears in a single picker, with local models at the top and hosted ones below. Each model is tagged with what it can do (**Tools**, **Vision**, thinking), read from the server where it reports them and overridable per model.

**Why it matters.** You don't juggle apps. Use a small local model for everyday questions, a bigger one for hard problems, and switch mid-chat.

### A proper chat experience

<p align="center"><img src="docs/screenshots/branches.png" alt="A reply with a 1 / 3 version switcher and message actions: copy, read aloud, keep in context, regenerate, continue, token confidence, delete version" width="820"></p>

**What it does.** Replies stream in as Markdown with syntax-highlighted code (one-click copy), tables and LaTeX. Regenerating or editing keeps every version as a **branch** you can flip through (`‹ 1 / 3 ›`), each with its own follow-ups. **Continue** resumes a reply cut off by the token limit, and **Start reply with…** lets you write the first words of the answer to steer tone or format. Light and dark themes follow Windows.

**Why it matters.** Try a different answer without losing the one you had, and recover cut-off replies without copy and paste.

### Context meter and overflow policies

<p align="center"><img src="docs/screenshots/context-meter.png" alt="Context meter tooltip in the composer showing tokens used, broken down into system prompt, tools, history, attachments, draft and reserved reply space" width="820"></p>

**What it does.** A ring beside the send button shows how full the context window is. Hover for a breakdown: system prompt, tools, history, attachments, knowledge excerpts, your draft and the reply reserve. On llama.cpp the count is exact. When a chat outgrows the window, your policy decides what happens: **leave out the oldest messages** (keeping the server's prompt cache warm), **summarise** them, or **stop and ask**. Pin a message with **Keep in context** and it is never dropped.

**Why it matters.** Local models have small windows. Instead of a vague error or silently forgetting the start of the chat, you see the limit coming and control what gets dropped.

### Model presets, per-model and per-chat settings

<p align="center"><img src="docs/screenshots/model-settings.png" alt="Model settings dialog showing the recommended preset, thinking level, context length with a Fits on GPU badge, keep-loaded time and sampler fields" width="820"></p>

**What it does.** ZeeChat knows the recommended sampler settings for Qwen, Llama, Gemma, Mistral, DeepSeek, gpt-oss, GLM, Phi and more, and applies them automatically. Override anything globally, **per model**, or **per chat**: context length, keep-alive, thinking level, temperature, top-p/top-k/min-p, penalties, seed, stop sequences, max tokens, and on llama.cpp DRY, XTC and top-n-sigma. Force **JSON mode** or a **JSON schema** for structured output.

**Why it matters.** Wrong sampler settings make a good model ramble or repeat, and that's easy to blame on the model. Presets give you the author's recommended settings from the first message.

<p align="center"><img src="docs/screenshots/chat-settings.png" alt="Chat settings dialog with a system prompt, thinking override, context-full policy, token confidence toggle and response format" width="720"></p>

### Reasoning controls and live stats

<p align="center"><img src="docs/screenshots/reasoning-stats.png" alt="An expanded Thought for 2s reasoning block above an answer, with a stats tooltip showing prompt tokens, cache, prompt speed, generation speed, first token and model load time" width="820"></p>

**What it does.** For thinking models, the **Think** button sets thinking off, on, or low/medium/high. Reasoning streams into a collapsible *Thought for Ns* block, and **Answer now** cuts a long think short. While you wait, a progress bar shows *Loading model…* and *Reading prompt 3,200 / 12,000 tokens (2,800 cached)*. Every reply ends with tokens, tokens/sec and time, with prompt speed, cache hits and load time on hover.

<p align="center"><img src="docs/screenshots/think-picker.png" alt="Thinking menu in the composer with Default, Off, On, Low, Medium and High options" width="380"> <img src="docs/screenshots/prompt-progress.png" alt="Progress bar under a pending reply reading Reading prompt 93 / 129 tokens (43 cached)" width="440"></p>

**Why it matters.** Thinking helps with maths and code but slows simple questions, so you choose per message. And a long silence on a local GPU looks like a hang until the progress bar tells you it isn't.

### Token confidence

<p align="center"><img src="docs/screenshots/token-confidence.png" alt="A reply with each word shaded by probability and a popover listing alternatives for one word with their percentages" width="820"></p>

**What it does.** Turn on **Show token confidence** and every word is shaded by how likely the model thought it was. Click a word to see the alternatives it considered, and pick one to **branch the reply from there**.

**Why it matters.** Low-confidence words are often where a model is guessing: an invented fact, a shaky number. You can see them, and steer around them.

### Model manager and GPU fit

<p align="center"><img src="docs/screenshots/model-manager.png" alt="Models tab with the detected GPU, VRAM and RAM, KV cache picker, a pull box and a list of installed models with Fits on GPU badges" width="820"></p>

**What it does.** **Settings → Models** lists what is installed and loaded on each Ollama, llama.cpp, llama-swap or LM Studio server, with context size, memory use and GPU share. Load, unload, pull (including `hf.co/...` GGUFs), copy and delete models. ZeeChat detects your GPU and estimates whether a model will **fit on the GPU** at a given context length and KV-cache type before you load it. llama-swap is detected automatically.

**Why it matters.** "Will this fit?" normally means trial and error and a model spilling into system RAM at a fraction of the speed. Here you know in advance, without a terminal.

### Knowledge bases (private RAG)

<p align="center"><img src="docs/screenshots/knowledge-chat.png" alt="A question answered from an attached Staff handbook knowledge base, with numbered citations and a Sources list" width="820"></p>

**What it does.** Add PDFs, Word documents, Markdown, text or code to a knowledge base and ZeeChat indexes them **on your PC** with a local embedding model. Attach one or more to a chat; for each message, hybrid search (vectors plus keywords, optionally reranked) puts the best passages in the prompt. Replies cite **[1]**, **[2]** with a **Sources** list.

<p align="center"><img src="docs/screenshots/knowledge-tab.png" alt="Knowledge settings: a Staff handbook knowledge base with indexed documents, excerpts-per-message and reranker settings" width="820"></p>

**Why it matters.** Ask questions across a whole folder of documents without any of them leaving your machine, and check every answer against its source.

### Compare models side by side

<p align="center"><img src="docs/screenshots/compare.png" alt="Compare view with three columns answering the same prompt from different models, each with stats and a Keep this one button" width="900"></p>

**What it does.** Add up to two extra models with **Compare** and every message is answered by all of them in columns, with stats. Local models on one server take turns so they don't fight over VRAM; hosted ones run in parallel. **Keep this one** continues the chat with the reply you like.

**Why it matters.** The quickest way to pick a model for a task: your local 8B against a 27B, a new quant against the old one, or a local model against a frontier API.

### Tools and web search, even on local models

<p align="center"><img src="docs/screenshots/web-search.png" alt="A local model searching the web with an expandable tool call card and answering with sources" width="820"></p>

**What it does.** Tool-capable models (local or hosted) can use **web search** (DuckDuckGo with no key, or Brave, Tavily, or your own SearXNG), **read web pages**, a **calculator**, **date and time**, **Workspace files** and any **MCP server**. Every call appears as a compact card you can expand to see what was asked and what came back. Switch tools on or off per chat from the composer.

<p align="center"><img src="docs/screenshots/tools-popover.png" alt="Tools popover listing web search, read web pages, date and time and calculator toggles for this chat" width="520"></p>

**Why it matters.** Small local models often produce *almost* valid tool calls. ZeeChat repairs the common mistakes, validates the result against the tool's schema and sends real errors back so the model can retry, and you stay in control of what goes online.

### Chat with your documents

<p align="center"><img src="docs/screenshots/documents.png" alt="Summarising an attached Markdown file into a table of action items" width="820"></p>

**What it does.** Attach files by picking, dragging or pasting: **PDF, DOCX**, text, Markdown, CSV/JSON/XML/YAML/HTML, logs and source code in 20+ languages. **Images** go to vision-capable models. Text is extracted on your machine; big files can be indexed into a knowledge base instead of pasted whole.

**Why it matters.** With a local model, a confidential document is summarised, searched and quoted without ever leaving your PC.

### Workspace: real files, made for you

<p align="center"><img src="docs/screenshots/workspace.png" alt="Workspace page listing generated files, a PDF, Word documents, an Excel workbook, a PowerPoint deck and a PNG chart, with project, date and size" width="820"></p>

**What it does.** Ask for a report, letter, spreadsheet, slide deck or chart and a tool-capable model saves a real file to `Documents\ZeeChat Workspace`: **PDF** and **Word** from Markdown, **Excel** with real sheets, **PowerPoint** with several slide layouts, **PNG/SVG** images and plain text or code files. The model never writes binary; ZeeChat builds the file on your PC. A new file never overwrites an old one, and if you edited a file yourself, the model's changes are saved beside it rather than over it.

**Why it matters.** You get a document you can open in Word, not text to copy and paste, and the files are ordinary files you can back up or sync however you like.

### Projects

<p align="center"><img src="docs/screenshots/project.png" alt="Project page with its chat and four files: an Excel workbook, a Word document, a PDF report and a Markdown brief" width="820"></p>

**What it does.** A **project** is a Workspace folder plus the chats that work in it. The model knows the project's files, small ones are included in full, larger ones are read on demand, and anything it creates is saved in the project. Project chats can only touch their own project's files.

**Why it matters.** Long-running work (a report, a client, a codebase of notes) stays together, and the model's access is limited to what that work needs.

### You decide what the model can see

<p align="center"><img src="docs/screenshots/file-access.png" alt="An approval card reading The model wants to look at your existing files, naming the file, with Allow this time, Allow for this chat and Deny buttons" width="820"></p>

**What it does.** In a general chat, the model can only read top-level files in your Workspace, and the first time it wants to read an existing file, ZeeChat pauses and shows a card naming the file. Choose **Allow this time**, **Allow for this chat** or **Deny**. The setting is under **Settings → Tools → Workspace files**, and each chat can be reset.

**Why it matters.** Giving a model tools shouldn't mean giving it a free run of your disk. Nothing is read until you say so.

### Extend it with MCP servers

<p align="center"><img src="docs/screenshots/mcp.png" alt="Settings, MCP servers: a list of configured Model Context Protocol servers with their status and tool counts" width="820"></p>

**What it does.** **Settings → MCP servers** launches any [Model Context Protocol](https://modelcontextprotocol.io) server over stdio and gives its tools to your model. They appear in the same tool cards as the built-in ones, and you can see each server's tool list. Environment variables (keys) are kept in Credential Manager.

**Why it matters.** Connect your model to files, databases, Git or any service with an MCP server, without waiting for the app to support it.

### Voice in and out

<p align="center"><img src="docs/screenshots/voice.png" alt="Voice settings with a Whisper server URL, endpoint style, model and language, plus a read-aloud section" width="720"></p>

**What it does.** Dictate with the microphone button using a Whisper server (local **whisper.cpp** or **speaches**, or OpenAI), and have replies **read aloud** by built-in Windows voices or an endpoint such as **Kokoro**.

**Why it matters.** Hands-free use, and with local servers the audio stays on your PC too.

### History you own, and can search

<p align="center"><img src="docs/screenshots/search.png" alt="Ctrl+K search palette finding chats by their content" width="820"></p>

**What it does.** Every chat is saved locally with **full-text search** (Ctrl+K). Pin, archive, rename and delete chats; export any chat as Markdown or JSON, or your whole history as JSON from **Settings → Data**.

**Why it matters.** Your conversations are an archive you control, not a feed on someone else's server.

### Also included

- **Utility model:** send background jobs (chat titles, summaries) to a small, fast model so your main model isn't interrupted.
- **Custom instructions** for every chat, plus per-chat system prompts.
- **llama.cpp slot persistence:** each chat keeps its own prompt cache, saved and restored when you switch chats.
- **Enter or Ctrl+Enter to send**, whichever you prefer.
- **A small native app** (Tauri 2 and WebView2), not a bundled Chromium.

---

## ZeeChat Terminal: a coding agent in your shell

**ZeeChat comes with a second app.** Install ZeeChat and you also get `zeechat`, a full **terminal coding agent** in the same family as OpenCode, Claude Code and Codex. Run it in any project folder and it reads your code, edits files, runs your tests and commits, while you approve each step. It shares the desktop app's providers and keys, so there is nothing to set up twice.

<p align="center"><img src="docs/screenshots/terminal-agent.png" alt="ZeeChat Terminal: the agent reads and searches files, edits one, runs the tests, and summarises what it changed" width="900"></p>

```powershell
cd C:\Projects\my-app
zeechat                                   # start in this folder
zeechat --model "My Ollama/qwen3:8b"      # or pick a model: <provider>/<model>
zeechat -c                                # carry on the last session in this folder
```

### Why use it

- **Bring any model, local or hosted.** Point it at Ollama, llama.cpp, LM Studio, OpenAI, Claude, Gemini, OpenRouter or any OpenAI-compatible server. Run a coding agent entirely on your own GPU, with your code never leaving the machine.
- **No second setup.** It reads the providers, API keys (from Windows Credential Manager) and models you already configured in the desktop app. No account, no login, no telemetry.
- **You stay in control.** Every edit is shown as a diff and every command is shown *before* it runs. Nothing outside the project folder is touched without asking.
- **Native on Windows.** PowerShell is the default shell, paths and line endings are handled properly, and the installer puts `zeechat` on your PATH.

### See it work

<table>
<tr>
<td width="50%"><img src="docs/screenshots/terminal-diff.png" alt="An edit permission prompt showing a coloured diff with Allow once, Allow all edits this session and Deny choices"></td>
<td width="50%"><img src="docs/screenshots/terminal-command.png" alt="A shell command permission prompt showing the full PowerShell command before it runs"></td>
</tr>
<tr>
<td valign="top"><b>Review every change.</b> Edits arrive as a diff. Allow once, allow all edits for the session, deny with a reason, or choose <i>Always allow</i> for a project you trust. Long diffs scroll, and approval is only offered once you have read to the end.</td>
<td valign="top"><b>See every command first.</b> The full command is shown before it runs, with rules to always allow safe ones (<code>npm test*</code>), always ask for risky ones (<code>git push*</code>) or deny them outright (<code>Remove-Item*</code>). A <code>deny</code> always wins.</td>
</tr>
<tr>
<td><img src="docs/screenshots/terminal-git.png" alt="The /git panel showing branch, remote, changed files and the last commit"></td>
<td><img src="docs/screenshots/terminal-commands.png" alt="Typing a slash in the input box shows a filterable list of slash commands"></td>
</tr>
<tr>
<td valign="top"><b>Git built in.</b> <code>/git</code> shows the branch, remotes, changes and last commit, and can commit (the agent writes the message), push, pull and check your connection. Every change asks first, and tokens in remote URLs are hidden.</td>
<td valign="top"><b>Everything a slash away.</b> <code>/model</code>, <code>/new</code>, <code>/undo</code>, <code>/compact</code>, <code>/sessions</code>, <code>/theme</code>, <code>/skills</code>, <code>/mcp</code>, your own custom commands, and more, in a filterable palette.</td>
</tr>
<tr>
<td><img src="docs/screenshots/terminal-plan.png" alt="The read-only plan agent exploring the project and writing a plan before any changes are made"></td>
<td><img src="docs/screenshots/terminal-skills.png" alt="The /skills view listing installed skills with on/off toggles and update, remove and browse keys"></td>
</tr>
<tr>
<td valign="top"><b>Plan before you build.</b> Press Shift+Tab to switch to the <code>plan</code> agent, which only has read-only tools. It explores the code and writes a plan first, then you switch back to <code>build</code> to carry it out.</td>
<td valign="top"><b>Skills and MCP.</b> <code>/skills</code> manages installed skills and browses public GitHub repositories, and <code>/mcp</code> manages MCP servers, with a safety warning before anything is installed.</td>
</tr>
</table>

### What it can do

| | |
|---|---|
| **Read and search** | `read`, `list`, `glob` and `grep` across the project, respecting `.gitignore`. Type `@` to attach a file to your message. |
| **Edit with diffs** | Precise edits and new files, preserving line endings and encoding. `/undo` and `/redo` put back everything the agent changed in its last turn. |
| **Run commands** | PowerShell by default, one fresh process per command, with timeouts. Stopping a reply stops every program it started. |
| **Two agents** | `build` does the work; `plan` is read-only and writes a plan first. Shift+Tab switches. Define your own agents with their own tools, model and permissions. |
| **Sessions** | Every conversation is saved per folder. Resume with `zeechat -c` or `/sessions`, and export to Markdown. |
| **Long tasks** | Older messages are summarised automatically as the context fills (`/compact` does it on demand), so long sessions keep going. |
| **Project memory** | `AGENTS.md` (or `ZEECHAT.md`/`CLAUDE.md`) instructions are read from the repository down to the folder, and `/init` has the agent write one for you. |
| **Skills** | Browse and install skills from public GitHub repositories, with a safety warning before every install. Nothing runs on install. |
| **MCP servers** | Use the desktop app's MCP servers or add your own. Browse the official MCP Registry, install pinned npm or PyPI servers, with secrets stored in Credential Manager. |
| **Web and desktop tools** | Web search, page reading, calculator and date/time, if you switched them on in the desktop app. |
| **Custom commands and keys** | Slash commands from Markdown files or settings, a settings file with editor completion, themes (including light ones), and rebindable keys. |

<p align="center"><img src="docs/screenshots/terminal-start.png" alt="The ZeeChat Terminal start screen showing the logo, the project folder, the model, the instruction files found and a few tips" width="820"></p>

### Safe by default

- **Folder trust.** The first time you start `zeechat` in a folder it asks whether you trust its files. A project settings file that can run programs (allow rules, MCP servers, shell settings) is listed and needs your explicit OK, and "Use safe settings only" is the default.
- **Permissions you can read.** Rules are `allow`, `ask` or `deny` per pattern. A `deny` in any file always wins, and a rule never allows a whole program that runs code (`"node*"`), so you name the exact command.
- **Keys never live in project files.** Settings may only reference keys as `{env:NAME}` or `{file:path}`, because project files get committed.
- **Hardened git and paths.** The header's git status uses a locked-down git, and crafted repositories or UNC and device paths are refused.
- **Auto-approve is opt-in**, per project, only in trusted folders, and `deny` and `ask` rules still win.

### Get started

The `.exe` installer adds `zeechat` to your PATH; open a **new** terminal window after installing. Add a provider in the desktop app first, then run `zeechat --version` to check. Inside the terminal, `/guide` opens the offline, searchable user guide (also in the Start menu), and the full text is in [docs/zeechat-terminal-guide.md](docs/zeechat-terminal-guide.md).

A tiny settings file (JSON with comments) sets the model, permission rules, commands and theme per user or per project. `zeechat config init` writes a commented starter:

```jsonc
{
  "model": "My Ollama/qwen3:8b",            // <provider>/<model>
  "theme": "auto",                           // default: scarlet on dark consoles, paper on light; also ember, ocean, forest, graphite, high-contrast
  "permissions": {
    "shell": { "npm test*": "allow", "git push*": "ask", "Remove-Item*": "deny" },
    "edit": { "*.lock": "deny" }
  },
  "commands": {
    "review": { "description": "Review my changes", "template": "Review the output of `git diff` for bugs. $ARGUMENTS" }
  }
}
```

---

## Quick start

### 1. Install ZeeChat

Download the latest `ZeeChat_<version>_x64-setup.exe` from [GitHub Releases](https://github.com/TheZeekA/ZeeChat/releases), run it, and launch ZeeChat from the Start menu. Requires Windows 10/11 x64 with the WebView2 runtime (pre-installed on Windows 11).

### 2. Run a local model server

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
`--jinja` enables the chat template's tool-calling and reasoning support. For a faster setup with a long context, add `-fa on -ctk q8_0 -ctv q8_0 -c 16384 --slot-save-path C:\llama\slots`.
</details>

<details>
<summary><b>llama-swap</b> and <b>LM Studio</b></summary>

Point ZeeChat at llama-swap's port (for example `http://localhost:8080/v1`) with the **llama.cpp server** preset and it lists every model in the config. For LM Studio, load a model, open the **Developer** tab and start the server (default `http://localhost:1234`).
</details>

### 3. Connect it

1. Open **Settings → Providers → Add provider** and choose the **Ollama**, **llama.cpp server** or **LM Studio** preset. No API key is needed.
2. Click **Test connection**, then **Refresh models**.
3. Save, pick the model from the picker at the top left, and start chatting.

<p align="center"><img src="docs/screenshots/add-provider.png" alt="Add provider form with the Ollama preset selected and the localhost base URL filled in" width="720"></p>

### Adding hosted models (optional)

<p align="center"><img src="docs/screenshots/providers.png" alt="Providers list with local Ollama and llama.cpp servers alongside OpenAI and Anthropic" width="820"></p>

| Preset | API type | Default base URL | Key |
|---|---|---|---|
| **Ollama** | Ollama native | `http://localhost:11434` | no |
| **llama.cpp server** (also llama-swap) | OpenAI-compatible | `http://localhost:8080/v1` | no |
| **LM Studio** | OpenAI-compatible | `http://localhost:1234/v1` | no |
| OpenAI | OpenAI | `https://api.openai.com/v1` | yes |
| Anthropic (Claude) | Anthropic | `https://api.anthropic.com` | yes |
| Google Gemini | Gemini | `https://generativelanguage.googleapis.com` | yes |
| OpenRouter, Groq, Mistral, DeepSeek, xAI, Together | OpenAI-compatible | preset | yes |
| Custom (vLLM, TGI, Jan, LocalAI, ...) | OpenAI-compatible | any | optional |

Keys go straight into **Windows Credential Manager**. Local-only extras (samplers like min-p and DRY, prompt progress, slots) are only ever sent to local servers, never to hosted APIs.

### Tips for local models

- **Ollama:** ZeeChat pins a context length per model so Ollama doesn't reload it between requests. Set `OLLAMA_FLASH_ATTENTION=1` and `OLLAMA_KV_CACHE_TYPE=q8_0` to roughly halve the memory a long context needs, and tell ZeeChat your KV-cache type in the Models tab so its fit estimates match.
- **llama.cpp router mode:** start `llama-server --models-dir C:\models` without `-m` and load or unload models from the Models tab.
- **Knowledge bases** need an embedding model such as `embeddinggemma`, `qwen3-embedding` or `nomic-embed-text`. A reranker (for example `bge-reranker-v2-m3`) improves results further.
- **Voice:** [whisper.cpp](https://github.com/ggml-org/whisper.cpp) or [speaches](https://github.com/speaches-ai/speaches) for speech-to-text, [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) for read-aloud. Set them in **Settings → Voice**. The Models tab also has a **Server tips** panel with copy buttons.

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

## Build from source

Requires Windows 10/11, Node.js, the Rust toolchain and the WebView2 runtime.

```powershell
npm install
npm run tauri dev        # run the app with hot reload
npm test                 # TypeScript tests (Vitest)
cargo test --manifest-path src-tauri/Cargo.toml   # Rust tests
npm run tauri build      # unsigned NSIS installer in src-tauri/target/release/bundle/nsis/
```

**Architecture.** A Rust core (Tauri 2) owns networking (one streaming HTTP command with cancellation), SQLite with full-text search, Credential Manager secrets, file text extraction, GPU detection, web search and MCP server processes. The React/TypeScript front end owns the provider adapters (OpenAI-compatible, Ollama, Anthropic, Gemini), the tool-calling loop, context management, retrieval and the UI. [`scripts/dev/README.md`](scripts/dev/README.md) describes the mock model servers used to smoke-test the app without a model or API key.

<sub>Desktop screenshots show the app in light mode, and the terminal screenshots use its standard dark theme, all with demonstration data and scripted replies from the development mock servers, so token counts and speeds are illustrative. The GPU in the Models tab is real detected hardware.</sub>

---

## Security

Found a vulnerability? Please report it privately; see [SECURITY.md](SECURITY.md).

## Licence

ZeeChat is open source under the [MIT License](LICENSE.txt). You are free to use, modify and distribute it, including commercially, as long as you keep the copyright notice and licence text (**credit to Zeeka Limited**) in every copy or substantial portion. It is provided as is, without warranty.
