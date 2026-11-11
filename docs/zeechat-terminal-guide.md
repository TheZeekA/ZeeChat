# ZeeChat in the terminal: the complete guide

This guide covers `zeechat`, the coding agent that comes with ZeeChat for Windows. It explains how to start it, what you see on screen, every key and command, the settings file option by option, permissions, providers, custom commands, themes and MCP servers. It ends with troubleshooting and a one-page quick reference.

Everything here describes the version in this repository. Features that are planned but not built yet are listed only in [Coming later](#16-coming-later).

---

## Contents

1. [What it is, and getting started](#1-what-it-is-and-getting-started)
2. [Starting it: the command line](#2-starting-it-the-command-line)
3. [The screen](#3-the-screen)
4. [Keys](#4-keys)
5. [Slash commands and the command palette](#5-slash-commands-and-the-command-palette)
6. [Talking to the agent](#6-talking-to-the-agent)
7. [Project instructions (AGENTS.md)](#7-project-instructions-agentsmd)
8. [The settings file](#8-the-settings-file)
9. [Permissions in depth](#9-permissions-in-depth)
10. [Providers and models](#10-providers-and-models)
11. [Custom commands](#11-custom-commands)
12. [Themes](#12-themes)
13. [MCP servers](#13-mcp-servers)
14. [Security and privacy](#14-security-and-privacy)
15. [Troubleshooting](#15-troubleshooting)
16. [Coming later](#16-coming-later)
17. [Quick reference card](#17-quick-reference-card)

---

## 1. What it is, and getting started

### What it is

`zeechat` is a coding agent that runs in a terminal window. You start it in a project folder, tell it what you want in plain English, and it does the work in that folder. It can:

- read, list and search your files,
- edit files and create new ones (you see a diff and approve each change),
- run PowerShell commands, such as your tests or build (you approve each one),
- use the web search, web page and other tools you switched on in the desktop app,
- use MCP servers, both the desktop app's and ones you add for the terminal.

It uses the same providers, API keys and models as the ZeeChat desktop app. It only **reads** the desktop app's settings. It never changes them.

### What you need

- **Windows**, with ZeeChat installed from the `.exe` (or `.msi`) installer.
- **At least one provider set up in the desktop app** (Ollama, llama.cpp, OpenAI, Anthropic, Gemini or any OpenAI-compatible server), with at least one model. You can also add providers in the terminal's own settings file (see [Providers and models](#10-providers-and-models)), but the desktop app is the easy way.
- **A model that can use tools.** A model that can't use tools can still chat, but it can't read or change files. The terminal tells you when that is the case.
- **An interactive terminal**: Windows Terminal, PowerShell or a Command Prompt window. Windows Terminal gives the best colours.

### Installing

The installer puts the terminal program in the `cli` folder of the ZeeChat install folder (usually `C:\Program Files\ZeeChat\cli\`) and adds that folder to the machine's PATH.

After installing, **open a new terminal window**. Windows only reads the PATH when a window opens, so a window that was already open won't find `zeechat`.

To check it is installed:

```powershell
zeechat --version
```

### First run

1. Open the ZeeChat desktop app and make sure a provider with a model is set up.
2. Open Windows Terminal (or PowerShell) and go to your project:

   ```powershell
   cd C:\Projects\my-app
   zeechat
   ```

3. The first time you start `zeechat` in a folder, it asks **Do you trust the files in this folder?** (see [The trust screen](#the-trust-screen)). If the folder has a ZeeChat settings file that can run programs, you see the longer trust screen instead. After you answer *Yes*, you go straight to the main screen every time you start in that folder or any folder under it.
4. The main screen shows the ZeeChat logo, the folder, the model, and a few tips. Type a request and press **Enter**:

   ```
   What does this project do? Give me a short overview.
   ```

5. When you are done, type `/exit` or press **Ctrl+C twice**.

Tip: type `/init` in a new project and the agent writes an `AGENTS.md` file describing the project, which it then reads in every later session.

---

## 2. Starting it: the command line

```
zeechat [options]
zeechat config init [--project]
zeechat config path [--config <path>]
```

`zeechat` always works in the **current folder**: the folder your terminal is in when you start it.

### Options

| Option | What it does |
|---|---|
| *(none)* | Starts the agent in the current folder with the usual model (see [Which model is used](#which-model-is-used)). |
| `--model <provider>/<model>` | Starts with this model. `<provider>` is the provider's name or id as the desktop app shows it, or the key of a provider in the settings file. `<model>` is the model id. |
| `--theme <name>` | Uses this colour theme for this run only. It is not saved. |
| `--config <path>` | Uses this settings file instead of the project's own. A relative path is taken from the current folder. |
| `-v`, `--version` | Prints the version and exits. |
| `-h`, `--help` | Prints the usage and exits. |

Each option takes its value either after a space or after `=`:

```powershell
zeechat --model "My Ollama/qwen3:8b"
zeechat --model=OpenRouter/qwen/qwen3-coder
zeechat --theme paper
zeechat --config .\test-settings.json
```

Put the model in quotes when the provider name has spaces. A model id may contain `/` itself (as in `qwen/qwen3-coder`); ZeeChat tries every split.

If `--model` names a model that isn't set up, `zeechat` stops and lists up to five models you could use:

```
zeechat: no model "Ollama/qwen9". Use --model <provider>/<model>, for example:
  My Ollama/qwen3:8b
  ...
```

An unknown option stops it with `zeechat: Unknown option: --foo` and a pointer to `zeechat --help`.

### Settings subcommands

These print a result and exit. They don't open the full screen.

| Command | What it does |
|---|---|
| `zeechat config init` | Writes a commented starter settings file **for you** (it applies in every folder): `%APPDATA%\com.zeechat.app\cli\zeechat-terminal-settings.json`. |
| `zeechat config init --project` | Writes a starter settings file **for this folder**: `.\zeechat-terminal-settings.json` in the current folder. |
| `zeechat config path` | Prints which settings files are in effect here. |
| `zeechat config path --config <path>` | The same, with `<path>` in place of the project file. |

Neither `config init` command ever overwrites a file. If the file is already there you see `zeechat: <path> already exists; it was not changed.`

In the starter file every example line is a comment, so it changes nothing until you remove the `//` in front of a line.

`zeechat config path` prints something like:

```
global   C:\Users\you\AppData\Roaming\com.zeechat.app\cli\zeechat-terminal-settings.json
project  C:\Projects\my-app\zeechat-terminal-settings.json
```

When a file doesn't exist it says so, for example `global   (none; zeechat config init creates …)` or `project  (none)`.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Normal exit (`/exit`, or Ctrl+C twice), or you answered *No* to the first-visit question (`zeechat: not trusted; nothing was done in <folder>.`). |
| 1 | Something failed: the backend couldn't start, the shell couldn't be found, no models were found, and so on. |
| 2 | A command-line mistake, `--model` named an unknown model, or the terminal isn't interactive. |
| 130 | You pressed Ctrl+C at the trust screen, or the program was interrupted from outside. |

---

## 3. The screen

From top to bottom the screen has four parts: the **header**, the **transcript**, the **input box**, and the **footer**, separated by thin lines.

```
 ◆ ZeeChat   C:\Projects\my-app  ·  main ✓                     build · qwen3:8b
───────────────────────────────────────────────────────────────────────────────
 > add a /health endpoint  @src/server.ts
   📎 src/server.ts (142 lines)

 ▸ Thinking

 ● read   src/server.ts                                               142 lines
 ● edit   src/routes/health.ts                                           +18 −0
 ● shell  npm test                                                       exit 0

 Added GET /health in src/routes/health.ts and registered it in src/server.ts.
───────────────────────────────────────────────────────────────────────────────
 > Ask anything, or type /help
───────────────────────────────────────────────────────────────────────────────
 / commands · @ files · Esc stop                             18% · 23.4k tokens
```

(This sketch is simplified. Colours and symbols depend on your theme and console.)

### The header

`◆ ZeeChat`, then the folder, then the git branch (if the folder is in a git repository), and on the right `build · <model>`. While [auto-approve](#auto-approve-mode) is on, `auto` comes first, in the warning colour: `auto build · <model>`.

- **The folder** is cut in the middle when the window is narrow, so you still see the drive and the folder's own name.
- **The branch** is read straight from the repository's files, without running git.
- **The ✓ / ● mark** after the branch says whether the working tree is clean (✓) or has changes (●). ZeeChat runs `git status` for this only when all of these are true:
  - you didn't choose *Use safe settings only* on the trust screen,
  - you started `zeechat` in the repository's top folder (the one with `.git` in it),
  - git is found on the PATH,
  - the repository's own git settings contain only common, harmless sections (no filters, includes, partial-clone or unknown sections, which could make git run programs).

  Otherwise the branch shows without a mark. This is on purpose: running git in a copied repository can run programs that repository brings with it. See [Troubleshooting](#the-git-mark--is-missing).
- **`build`** is the name of the agent. There is only one agent in this version.
- The header is refreshed after every reply.

### The welcome view

A new session starts with the ZeeChat logo (or just `◆ ZeeChat` in windows narrower than 60 columns), then:

- **Folder** and **Model**,
- **Instructions**: the project instruction files in use (see [Project instructions](#7-project-instructions-agentsmd)),
- **MCP servers**: the MCP servers that started,
- **Settings**: how many providers came from the settings file,
- four tips: `/ commands`, `@ files`, `/theme looks`, `Ctrl+C twice to quit`.

Any warnings from your settings files appear as notices just below.

### The transcript

The conversation, newest at the bottom. It shows:

- **Your messages**, after a `>` marker. With `tui.timestamps` on, each one starts with the time (`HH:MM`).
- **Attachments** under your message, one per line, like `📎 hello.txt (1 line)` or `📎 src/ (12 entries)`.
- **Thinking**: when the model shows its reasoning, it appears as a folded `▸ Thinking` line. Open it with Tab (see [Keys](#4-keys)). The `tui.show_thinking` setting decides whether it starts folded, open, or is not shown at all.
- **Tool lines**: one line for every action the agent takes (see below).
- **The model's answers**, rendered as Markdown (see below).
- **Notices**: messages from ZeeChat itself, such as warnings, model changes and errors. Warnings start with `!`.
- **`⊘ Stopped`** when you stopped a reply with Esc.
- While a reply is running, a status line at the bottom says `Working…  Esc to stop` (or `Reading the prompt 45%` while a local model reads a long prompt).

The transcript follows the newest text. If you scroll up, the footer says `Scrolled up · PgDn to follow`.

### Tool lines

Each action is one line: a symbol, the tool, what it worked on, and a short result on the right.

| Symbol | Meaning |
|---|---|
| spinner | Running. Shell commands also show the seconds so far. |
| `●` | Done. |
| `✗` | Failed. The result shows the start of the error. |
| `⊘` | Denied or skipped. |

Typical results: `142 lines` or `200 of 1500 lines` (read), `12 entries` (list), `3 files` (glob), `9 matches` (grep), `+18 −2` (edit), `+40 new` (a new file), `no change`, `exit 0` or `exit 1` (shell), `timed out`, `declined`, `stopped`.

**Edits and shell commands can be opened.** An edit opens to show its diff; a shell command opens to show the start of its output. Use Up/Down (with the input box empty) to move the focus marker to a line, then Tab to open or close it. With nothing focused, Tab opens or closes the latest one.

### Diffs

Diffs show old and new line numbers, added lines in the theme's "added" colour (green by default) and removed lines in its "removed" colour, with the changed words inside a line highlighted. In full-colour terminals the lines also get a tinted background.

With `"tui": { "diff_style": "split" }` and a window at least 140 columns wide, diffs are shown side by side. In narrower windows they stay one above the other.

### Markdown in answers

Answers are shown as formatted text: headings, **bold**, *italic*, `inline code`, links (underlined; clickable in Windows Terminal), quotes, bullet and numbered lists, task lists (☐ / ☑), tables with lined-up columns, and code blocks in a box with the language name. Code is coloured for TypeScript, JavaScript (and JSX/TSX), JSON, YAML, Python, Rust, Go, C#, PowerShell, shell scripts, SQL, HTML, CSS and Markdown. Other languages are shown plain.

### The input box

Where you type. It starts with `>` and shows `Ask anything, or type /help` when empty. It grows as you add lines (up to about 10 rows; after that it scrolls).

- Typing `/` at the start opens the [command palette](#the-command-palette).
- Typing `@` at the start of a word opens the [file picker](#file-mentions-file).
- When the agent asks permission, a **permission prompt** takes the input box's place until you answer (see [Approvals](#approvals-permission-prompts)).
- `/model`, `/permissions`, `/theme` and `/config` also open their views in this place.

### The footer

On the left: `/ commands · @ files · Esc stop`, or a passing hint such as `Press Ctrl+C again to exit`. On the right, once the first reply has come back: how much of the model's context window is in use, like `18% · 23.4k tokens` (or just `23.4k tokens` when the window size isn't known). ZeeChat never shows a cost.

The footer names your stop key: change `keybinds.stop` and it says, for example, `Ctrl+Q stop`. `/help` shows all your keys.

While [auto-approve](#auto-approve-mode) is on, the footer starts with `auto-approve on · /auto off`.

### The trust screen

**The first time in a folder.** The first time you start `zeechat` in a folder (one that neither it nor a folder above it has an answer for), it asks before doing anything:

```
┌──────────────────────────────────────────────────────────────────────┐
│ Do you trust the files in this folder?                               │
│                                                                      │
│ C:\Projects\my-app                                                   │
│                                                                      │
│ ZeeChat will read files here, and can edit them and run commands     │
│ after asking you.                                                    │
│                                                                      │
│   1. Yes, trust this folder                                          │
│ > 2. No, exit                                                        │
└──────────────────────────────────────────────────────────────────────┘
```

*Yes* is remembered (in `trust.json`), and it covers the folder's subfolders, so you are asked once per project. *No* (or Esc) quits with `zeechat: not trusted; nothing was done in <folder>.` and exit code 0; nothing is loaded. The default is *No*, and the keys work as on the screen below (a digit only moves the selection; Enter answers). If you start in your user folder or the root of a drive, *Yes* covers only that exact folder, so trusting it doesn't trust every project under it. A folder whose settings can run programs shows the fuller screen below instead, and choosing *Trust* there also counts as this first visit.

**Settings that can run programs.** A project's settings file can contain things that **run programs or send your prompts somewhere new**. Before using any of them, `zeechat` asks you. This happens at start (before the main screen), and again on `/config reload` if needed.

It looks like this:

```
┌──────────────────────────────────────────────────────────────────────┐
│ This folder has ZeeChat settings that can run programs:              │
│                                                                      │
│   • permissions: shell allow "npm test*"                             │
│   • MCP server "github": npx -y @modelcontextprotocol/server-github  │
│   • provider "Work Proxy": https://llm.example.com/v1                │
│                                                                      │
│ From C:\Projects\my-app\zeechat-terminal-settings.json               │
│                                                                      │
│ Trust this folder?                                                   │
│   1. Trust                                                           │
│ > 2. Use safe settings only                                          │
│   3. Show the file                                                   │
└──────────────────────────────────────────────────────────────────────┘
```

The `>` marks the selected choice. It starts on **2. Use safe settings only**.

**The choices:**

| Choice | What happens |
|---|---|
| **1. Trust** | Everything in the project's settings applies. ZeeChat remembers this for the folder (in `%APPDATA%\com.zeechat.app\cli\trust.json`). |
| **2. Use safe settings only** (the default) | The parts listed are skipped; the rest of the project's settings apply. You are asked again next time. |
| **3. Show the file** | Opens the settings file in your editor (`%VISUAL%`, else `%EDITOR%`, else Notepad) and keeps the question on screen. If only command files are listed, it opens the `.zeechat\commands` folder in Explorer. |
| **Ctrl+C** | At start: quits without using anything from the folder's settings (`zeechat: stopped at the trust screen; nothing from the folder's settings was used.`). During `/config reload`: counts as *Use safe settings only*. |

**Keys:** Up/Down (or Tab) move, **Enter** answers. A number key only moves the selection to that option; you still need Enter. For the first 0.4 seconds after the screen appears, keys are ignored, so an Enter you were already pressing can't answer. If you start typing (as if into the message box), the selection jumps back to *Use safe settings only* and Enter does nothing until you move the selection with Up or Down. The screen then says *Your typing went to this prompt. Choose with ↑/↓, then Enter.*

**What counts as "can run programs"** (each is listed as one line):

- an `allow` permission rule (any tool),
- an MCP server, or hiding one of the desktop's MCP servers (`mcp.disabled`),
- `shell.program` or `shell.env`,
- a provider, or hiding one of the desktop's providers (`disabled_providers`),
- a custom command that names an `agent` (in the settings file or in a `.zeechat\commands\*.md` file's front matter),
- an `{env:NAME}` placeholder anywhere, or a `{file:path}` placeholder pointing outside the project folder,
- `plugins`, and `lsp` / `formatter` entries that name a command (these do nothing yet, but they still need trust).

**When it asks again:** if any of those parts is added or changed later (including the contents of a file inside the project that a `{file:}` placeholder reads), the screen comes back and lists only what changed, with a count of what you already trusted. Removing parts never asks again. Changing an environment variable's value never asks again.

**What "safe settings only" skips:** allow rules (deny and ask rules still apply), MCP servers and `mcp.disabled`, `shell.program` and `shell.env`, `providers` and `disabled_providers`, the `agent` of custom commands, `plugins`, and `lsp`/`formatter` entries with a command. You see the notice *Using safe settings only from <file>: its allow rules, MCP servers, shell program and env, providers and command agents are skipped.*

Your own settings file (the global one) never needs trust.

To forget that you trusted a folder, close `zeechat` and remove that folder's entry from `%APPDATA%\com.zeechat.app\cli\trust.json` (or delete the file to forget all of them).

---

## 4. Keys

### In the message box

| Key | Action |
|---|---|
| **Enter** | Send the message. *(change with `keybinds.submit`)* |
| **Ctrl+J** | New line. *(change with `keybinds.newline`)* |
| **Alt+Enter** | New line. |
| `\` then Enter | A `\` at the very end of the text, with the cursor after it, turns into a new line instead of sending. |
| **Esc** | Stop the running reply. *(change with `keybinds.stop`)* |
| **Tab** | Open or close the focused block (thinking, a diff, a command's output); with none focused, the latest one. *(change with `keybinds.details`)* |
| **Up / Down** | Move the cursor between lines. When the box is **empty**, they move the focus marker between the transcript's blocks instead. |
| **Left / Right** | Move the cursor. |
| **Home / End**, **Ctrl+A / Ctrl+E** | Start / end of the current line. |
| **Backspace**, **Delete** | Delete before / after the cursor. |
| **Ctrl+U** | Delete from the start of the line to the cursor. |
| **PgUp / PgDn** | Scroll the transcript. |
| **Mouse wheel** | Scroll the transcript (`tui.scroll_speed` lines per step). |
| **Shift + drag** | Select text with the mouse (while mouse scrolling is on, plain dragging doesn't select). |
| **Ctrl+C** | Press twice within 2 seconds to quit. The first press shows *Press Ctrl+C again to exit*. |
| **/** | At the start of the box: opens the command palette. |
| **@** | At the start of a word: opens the file picker. |

**Pasting** never sends. A pasted text with line breaks stays in the box as several lines; press Enter yourself to send it.

### In the command palette and file picker

| Key | Action |
|---|---|
| Up / Down | Move the highlight. |
| Tab | Palette: complete the command name (so you can type arguments). File picker: insert the file. |
| Enter | Palette: run the highlighted command. File picker: insert the highlighted file. |
| Esc | Close the list (the text stays). |

### In permission prompts and the trust screen

| Key | Action |
|---|---|
| Up / Down, Tab | Move the selection. |
| 1–9 | Move the selection to that option (it doesn't answer). |
| **Enter** | Answer with the selected option. |
| PgUp / PgDn | Scroll a long diff or command. |
| Esc | Stop the reply. The open prompt counts as a denial. *(Not on the trust screen.)* |

These keys are fixed. Changing `keybinds.submit` doesn't change them, so they work the same everywhere.

### In /model, /permissions, /theme and /config

| View | Keys |
|---|---|
| `/model` | Type to filter, Backspace, Up/Down/Tab, PgUp/PgDn, Enter picks, Esc cancels. |
| `/permissions` | Up/Down/Tab, PgUp/PgDn, `d` removes a saved rule (on `auto-approve (saved)`: turns auto-approve off), Esc closes. |
| `/theme` | Up/Down/Tab (and PgUp/PgDn) preview, Enter keeps, Esc goes back to the theme you had. |
| `/config` | Up/Down/PgUp/PgDn scroll, `e` edit your file, `p` edit the project file, `r` reload, Esc closes. |

### Changing keys

Add a `keybinds` section to a settings file:

```jsonc
{
  "keybinds": {
    "submit": "ctrl+s",
    "newline": "enter",
    "stop": "ctrl+q",
    "details": "ctrl+o"
  }
}
```

With this example, Enter adds a new line and Ctrl+S sends.

**Keys you can use:** `enter`, `escape` (or `esc`), `tab`, `shift+tab`, `ctrl+<letter>`, `alt+enter`, `pageup`, `pagedown`, `up`, `down`. Case and spaces don't matter (`Ctrl + S` works). `return` means `enter`.

**What can be changed now:** `submit`, `newline`, `stop`, `details`. The settings `sessions` (default `ctrl+r`), `undo` (default `ctrl+z`) and `agent_cycle` (default `shift+tab`) are checked and kept for features that come later; they do nothing yet, and until then their default keys are free for the other actions (for example `"stop": "ctrl+z"` works).

**Refused keys** (each gives one warning, and that action keeps its default):

- `ctrl+c`: it always stops and quits.
- `ctrl+a`, `ctrl+e`, `ctrl+h`, `ctrl+u`: editing keys in the message box.
- `up`, `down`, `pageup`, `pagedown` for `submit`, `newline` or `details`: they move the cursor or scroll.
- A key another action already has (its default, or a key you gave it). The defaults of the not-yet-built actions (`sessions`, `undo`, `agent_cycle`) don't count unless you set those actions yourself. Of two actions you gave the same key, the one earlier in the list `submit`, `newline`, `stop`, `details`, `sessions`, `undo`, `agent_cycle` keeps it.
- Anything not in the list above.

Note: `ctrl+i` is the same key as Tab and `ctrl+m` the same as Enter.

---

## 5. Slash commands and the command palette

Type a command at the start of the message box and press Enter. Commands are not case-sensitive.

### Built-in commands

| Command | What it does |
|---|---|
| `/model` | Opens the model picker. Every enabled provider's models, grouped by provider; providers from the settings file are marked `(settings)`. Your pick applies from the next message, is remembered for the next start, and is shown as a notice (`Model: …`). |
| `/new` | Starts a fresh session in the same folder: empty conversation, project instructions read again, and approvals given "for this session" forgotten. Saved "Always allow" rules stay. |
| `/init` | Asks the agent to study the project and write a concise `AGENTS.md` in the project root (or improve the one that's there). It's an ordinary request: you approve the file change as usual. Only when no reply is running. |
| `/permissions` | Lists every permission rule in effect and where it comes from; removes rules saved with "Always allow". See [The /permissions view](#the-permissions-view). |
| `/auto`, `/auto on`, `/auto off` | Shows, turns on or turns off auto-approve for this project (trusted folders only): actions run without asking, except paths outside the folder and what your settings' `deny` and `ask` rules cover. Read [Auto-approve mode](#auto-approve-mode) and its risks first. |
| `/theme` | Opens the theme picker. The screen previews each theme as you move; Enter keeps it and saves it in your settings file. |
| `/config` | Shows the settings in effect and lets you open your settings files in your editor and reload them. See [/config](#the-config-view). |
| `/config reload` | Rereads the settings files straight away (same as `r` in `/config`). |
| `/help` | Lists the built-in commands, your custom commands, and the keys in effect. |
| `/exit` (or `/quit`) | Quits. |

Your own commands appear after these (see [Custom commands](#11-custom-commands)).

**Text that only looks like a command.** A message like `/foo bar`, where `foo` isn't a command, isn't sent. You see *Unknown command /foo. Type /help for the list.* Text such as `/src/app.ts is broken` (a slash followed by a path) is not a command, so it is sent to the model as usual.

**While a reply is running**, `/init` and custom commands (which send a message) aren't run. You see *A reply is still running: wait for it, or press Esc to stop it.* and your text stays in the box. The other commands work at any time.

### The command palette

Type `/` at the start of the message box. A list opens below it with every command and its description. Keep typing to filter:

- names that start with what you typed come first,
- then names that contain it,
- then names that contain its letters in order (`/thm` finds `/theme`),
- then commands whose description contains it (from 3 letters on).

Up/Down move, **Enter** runs the highlighted command, **Tab** completes the name and adds a space so you can type arguments, **Esc** closes the list. The list shows up to 8 commands at once.

---

## 6. Talking to the agent

### What the agent can do

The agent has these tools. It decides which to use; you see each use as a tool line.

| Tool | What it does | Asks you? |
|---|---|---|
| `read` | Reads a text file, up to 2000 lines at a time (`tool_output.max_lines`) and 256 KB (`tool_output.max_bytes`). Refuses binary files. | No, inside the folder. |
| `list` | Lists a folder (folders first, up to 1000 entries). | No, inside the folder. |
| `glob` | Finds files by name pattern (`**/*.ts`), newest first, up to 1000, skipping what `.gitignore` ignores. | No, inside the folder. |
| `grep` | Searches file contents with a regular expression, up to 500 matches, skipping ignored and binary files. | No, inside the folder. |
| `edit` | Replaces an exact piece of text in a file. Keeps the file's line endings and encoding. | **Yes**, with a diff. |
| `write` | Creates a file (and any missing folders) or replaces a whole file. | **Yes**, with a diff (or the full new file). |
| `shell` | Runs one command in the project folder (PowerShell by default). Each command is a fresh process; nothing carries over between commands. There is no keyboard input, so interactive programs fail or wait until the timeout. Default timeout 2 minutes; the agent may ask for up to 10 minutes. | **Yes**, showing the full command. |
| Desktop tools | `web_search`, `fetch_url`, `get_current_datetime` and `calculator`, each only if it is switched on in the desktop app's settings. | No, unless a permission rule says so. |
| MCP tools | Tools from MCP servers (see [MCP servers](#13-mcp-servers)). | **Yes**, every call. |

**Anything outside the project folder asks first**, even reading. "Outside" is decided on the real path, so a shortcut, symbolic link or junction that leads out of the folder counts as outside. Network paths (`\\server\share`) are asked about before anything touches them.

Shell output keeps its start and end when it is long (about 30,000 characters; `tool_output.max_bytes` changes this). If a command times out or you press Esc, ZeeChat stops the command and every program it started.

When the conversation becomes too long for the model's context window, earlier messages are summarised automatically and you see *Earlier messages were summarised to make room in the context window.*

### Approvals (permission prompts)

When the agent wants to do something that needs your OK, a box replaces the input. It shows what will happen (a diff, a command, a path or an MCP tool's arguments) and a list of choices.

**Edits and new files** (`Edit src/app.ts`):

| Choice | Meaning |
|---|---|
| Allow once | Make this change. |
| Allow all edits this session | Make this change, and every later edit inside the folder without asking, until `/new` or you quit. Not offered when a settings `ask` rule matched, or for files outside the folder. |
| Always allow edits in this project | Make this change, and from now on every edit and new file inside the project folder without asking, also after you quit and start again. Saved in `permissions.json`. Only in a [trusted folder](#always-allow-in-a-trusted-folder); never for files outside the folder, and not offered when a settings `ask` rule matched. |
| Deny | Don't make it. The agent is told *The user declined this action.* |
| Deny and tell it why | Type a reason, then Enter. The agent gets your reason. |

**Shell commands** (`Run a shell command`):

| Choice | Meaning |
|---|---|
| Allow once | Run it. |
| Always allow `npm test` in this project | Run it, and from now on run any command made of these commands without asking, in this project. Saved in `permissions.json`. See below for when it is offered. |
| Always allow this exact command in this project | Only in a trusted folder, for a command no first-words rule can safely cover (see below). Run it, and from now on run this same command, word for word, without asking, in the same kind of shell (PowerShell, `cmd` or other: the same text can mean something else in another shell). Saved in `permissions.json`. |
| Deny / Deny and tell it why | As above. |

The *Always allow* rule is the first word of each part of the command, plus the second word when it's a plain word: `npm test -- --watch` offers `npm test`; `Get-ChildItem -Recurse` offers `Get-ChildItem`; `git status; npm test` offers both.

*Always allow* is **not offered** when:

- the shell isn't PowerShell (`cmd` or another program in `shell.program`),
- the command can't be safely split (it uses `$` variables, `( )`, `{ }`, redirection like `>`, the `&` call operator, backticks, comments, `--%`, unbalanced quotes, or runs another shell such as `pwsh -c` or `Invoke-Expression`),
- the rule would allow a whole program that can run any code: `node`, `python`, `py`, `npx`, `git`, `npm`, `yarn`, `pnpm`, `dotnet`, `java`, `deno`, `bun` and similar (a two-word rule such as `npm test` or `git status` is fine),
- a settings `ask` rule matched the command.

In a [trusted folder](#always-allow-in-a-trusted-folder), the first three cases (and a command with an option that runs code, such as `python -c …`, or a `git` command writing to a file with `--output`) offer **Always allow this exact command in this project** instead. Only an `ask` rule removes every *Always allow* choice.

#### Always allow in a trusted folder

A folder counts as **trusted** when you answered *Yes* on its trust screen (or the first-visit question) and didn't choose *Use safe settings only*. There, every edit and shell prompt has an *Always allow* choice:

- **Edits and new files:** *Always allow edits in this project* covers every file inside the project folder. Files outside the folder still ask, every time.
- **Commands ZeeChat can split safely** (`npm test`, `git status; npm run lint`): the first-words rule, as above.
- **Every other command** (`python metaedit.py --fix`, `node -e …`, `Get-ChildItem | ForEach-Object { … }`, a `cmd` command): *Always allow this exact command in this project*. Later, only **the very same text** runs without asking. Spaces at the ends are ignored and several spaces in a row count as one; anything else, an argument, a letter's case, a quote, a line break, makes it a different command that asks again. So approving `python metaedit.py --fix` doesn't approve `python metaedit.py --fix --all` or `python -c "…"`. The approval also holds only in the kind of shell it was given in: one given while `shell.program` is `cmd` doesn't apply after you switch to PowerShell. It isn't offered for a command that hides a deny or ask rule's text (see [Shell patterns](#shell-patterns)).
- **MCP tools:** as before.

In a folder that isn't trusted (or with safe settings) none of these choices appear, and edits or exact commands saved earlier don't apply until it is trusted again.

**Paths outside the folder** (`read: a path outside the project folder`): Allow once or Deny. If the path was reached through a link, both are shown as `link → target`. A change to a file outside the folder asks twice: first for the path, then with the diff.

**MCP tools** (`Use the MCP tool <name>`):

| Choice | Meaning |
|---|---|
| Allow once | Call it. |
| Allow `<tool>` this session | Call it, and this tool again without asking, until `/new` or you quit. |
| Always allow this tool in this project | Saved in `permissions.json`. |
| Deny / Deny and tell it why | As above. |

**Web tools and reads** only ask when a settings `ask` rule matches them: Allow once or Deny.

**Long diffs and commands scroll.** If the detail doesn't fit, use PgUp/PgDn. Until you have scrolled to the end, only the deny choices are offered (*Allowing is offered once you have read to the end.*). When the allow choices appear, the selection stays on Deny, so you pick Allow on purpose.

**Typing protection.** A new prompt ignores keys for 0.4 seconds. If you type into it as if it were the message box, the selection goes back to where it started and Enter does nothing until you press Up or Down (*Your typing went to this prompt. Choose with ↑/↓, then Enter.*).

Prompts come one at a time. If the agent wants several things, the next prompt appears after you answer.

### File mentions (`@file`)

Type `@` at the start of a word to attach a file to your message.

- A list of the project's files and folders opens (it skips what `.gitignore` ignores, and files hidden by a `read` deny or ask rule). Keep typing to narrow it down; letters match in order, so `@srvts` can find `src/server.ts`.
- **Tab** or **Enter** inserts the path, like `@src/server.ts`. A path with spaces is inserted in quotes: `@"docs/my notes.md"`.
- **Esc** closes the list.
- You can also type a path yourself, including an absolute one: `@C:\Users\you\notes.txt`.

When you send the message:

- a **text file** is attached like the `read` tool returns it: with line numbers, up to 2000 lines (and 256 KB). The transcript shows `📎 src/server.ts (142 lines)` or `📎 big.log (2000 of 9000 lines)`.
- a **folder** (`@src/`) is attached as a listing: `📎 src/ (12 entries)`.
- an **image** (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, up to 5 MB) is attached as an image if the model can see images. Otherwise you get a notice and it isn't attached.
- a binary file, a missing file or a refused file isn't attached; you get a notice saying why (for example `@data.bin is not a text file; not attached`).
- a path **outside the project folder** asks first, like the agent's own reads.

`@` inside code (between backticks) is not a mention, and neither is an email address like `me@example.com`. The same file mentioned twice is attached once. Punctuation right after a path (`see @README.md.`) is ignored.

The file list is read once per session. After `/new` it is read again, so new files appear.

There is no other way to attach files in the terminal.

### Stopping a reply

Press **Esc** (or your `keybinds.stop` key). This stops the model, any command that is running (and everything it started), and any open permission prompt (which counts as a denial). The transcript shows `⊘ Stopped`. Your next message continues the same conversation.

---

## 7. Project instructions (AGENTS.md)

Project instructions are files that tell the agent how your project works: how to build and test it, where things are, and the house rules. ZeeChat adds them to what the agent is told at the start of every session.

### Which files are read, in this order

1. **Your own instructions** for every project: `%APPDATA%\com.zeechat.app\cli\AGENTS.md`, if it exists.
2. **The project's**, from the top of the git repository down to the folder you started in. In each folder:
   - `AGENTS.md` and `ZEECHAT.md` (both, if both exist),
   - `CLAUDE.md` only if that folder has neither of the two.

   If the folder isn't in a git repository, only the folder you started in is checked.
3. **Files listed in `instructions`** in your settings files (see [`instructions`](#instructions)).

Each file is added with its path as a heading. A file is read only once, even if it matches twice.

**Limits:** a single file over 256 KB is skipped with a warning. All files together are cut at 32 KB, with the note `[instructions truncated at 32 KB]` and a warning.

The welcome view lists the files in use on its **Instructions** line.

### When changes are picked up

Instructions are read once per session, so the agent sees the same instructions for the whole conversation. After you change an instruction file, type `/new` to start a session that reads it again. (`/config reload` doesn't reread them for the current session either; the next `/new` does.)

### /init

`/init` asks the agent to look at the project (layout, manifest and config files, existing docs and instruction files) and write a short `AGENTS.md` in the project root with the build, test and lint commands, the layout, and conventions that aren't obvious from the code. If an `AGENTS.md` already exists, it is asked to improve it. You approve the change like any other edit. Then type `/new` so the agent reads it.

---

## 8. The settings file

Settings are optional. Without any settings file, `zeechat` works with sensible defaults.

### Where the files are

| File | Applies | Who it's for |
|---|---|---|
| `%APPDATA%\com.zeechat.app\cli\zeechat-terminal-settings.json` | in every folder | **Yours** (the "global" file). Always trusted. |
| `zeechat-terminal-settings.json` or `.zeechat\settings.json` | in a project | **The project's**. Often shared with a team through the repository. Some parts need [trust](#the-trust-screen). |

**Finding the project file:** ZeeChat looks in the folder you started in, then its parent, and so on, up to and including the top of the git repository (the first folder with `.git`). The first folder that has a project file wins. In a folder with both names, `.zeechat\settings.json` wins.

`--config <path>` replaces the project file for one run. That file is treated like a project file (trust applies).

### Which file wins

From lowest to highest:

1. built-in defaults,
2. your global file,
3. the project file (or `--config`),
4. the command line (`--model`, `--theme`).

A higher layer overrides a lower one **key by key**: objects are merged, while lists (arrays) and single values are replaced as a whole.

Two keys are never merged this way:

- **`permissions`**: the rules of every file count together; a `deny` in any file wins (see [Permissions in depth](#9-permissions-in-depth)).
- **`instructions`**: every file's list is read.

**`commands`** are also kept per file: your commands and the project's are loaded separately, and a project command replaces one of yours with the same name only in a trusted folder.

### JSON with comments

The file is JSONC: ordinary JSON that also allows `// line comments`, `/* block comments */` and trailing commas. It must be one JSON object (`{ … }`). An empty file is fine.

### Editor completion and checking

The settings files can point at the schema that ships next to `zeechat.exe` (usually `C:\Program Files\ZeeChat\cli\zeechat-terminal-settings.schema.json`). The starter file from `zeechat config init` already does this with its `"$schema"` line, so VS Code (and other editors that understand JSON Schema) completes setting names, shows descriptions and underlines mistakes:

```jsonc
{
  "$schema": "file:///C:/Program%20Files/ZeeChat/cli/zeechat-terminal-settings.schema.json"
}
```

### Creating a file

```powershell
zeechat config init              # yours, for every folder
zeechat config init --project    # .\zeechat-terminal-settings.json in this folder
zeechat config path              # which files are in effect here
```

Inside `zeechat`, `/config` then `e` (yours) or `p` (the project's) opens the file in your editor, creating a starter file first if there is none. `p` opens the project file in effect, or the `--config` file, or else creates `zeechat-terminal-settings.json` in the current folder.

### The /config view

`/config` shows the settings in effect as JSON, with a `// <scope>: <file>` line above each setting saying which file it comes from (`built-in default` if none). `permissions` and `instructions` are listed once per file, because every file's apply.

Secrets never show: every `api_key`, every `headers` value and every `env` value is shown as `••••`, and any other text that matches a known secret is masked too.

| Key | Action |
|---|---|
| Up / Down / PgUp / PgDn | Scroll. |
| `e` | Open your global file in your editor (creating it if needed). |
| `p` | Open the project file in your editor (creating it if needed). |
| `r` | Reload the settings files. |
| Esc | Close. |

The editor is `%VISUAL%`, else `%EDITOR%`, else Notepad. After saving in the editor, press `r`.

### Reloading

`r` in `/config`, or `/config reload`, rereads the files. If the project's risky parts changed, the trust screen comes up over the main screen first (Ctrl+C there means *Use safe settings only*). Then:

| Takes effect | What |
|---|---|
| **Straight away** | permission rules, custom commands, keys, the theme and the other `tui` settings (`mouse`, `scroll_speed`, `timestamps`, `show_thinking`, `diff_style`, `ascii`). |
| **From the next `/new`** | providers and the model list, project instructions, `shell.env`, `shell.timeout`, `tool_output`. |
| **Only after restarting `zeechat`** | `shell.program`, MCP servers (`mcp`). You get a notice when these changed. |

If a reload switches a folder from trusted to safe settings, MCP servers and the shell program that the trusted file started keep running until you restart; you get a notice saying so.

### Mistakes in the file

`zeechat` always starts, even with a broken settings file. Problems are shown as notices at the top of the transcript (and by `/config reload`):

- **A syntax error** skips that whole file: `C:\…\zeechat-terminal-settings.json:12:5: expected comma`.
- **An unknown setting** is ignored, with a suggestion when it looks like a typo: `…: "permisions" is not a setting. Did you mean "permissions"?`
- **A wrong value** drops just that section: `…: tui.diff_style: must be one of "unified", "split"; "tui" ignored.`
- **One bad entry** in `providers`, `commands` or `mcp.servers` drops only that entry.
- **A misspelled tool name** under `permissions` is ignored with a warning and a suggestion, so a typo never silently drops a deny rule: `…: permissions: "bash" is not a tool (shell, edit, write, read, mcp, fetch_url, web_search); its rules are ignored. Did you mean "shell"?` Tool names are not case-sensitive (`"Edit"` works).

### {env:NAME} and {file:path}

Inside any text value you can write placeholders that ZeeChat fills in when it reads the file:

| Placeholder | Becomes |
|---|---|
| `{env:NAME}` | The environment variable `NAME`. Empty if it isn't set, with the warning `<setting>: {env:NAME} is not set (left empty)`. |
| `{file:path}` | The contents of that file, with trailing line breaks removed. |

Rules for `{file:path}`:

- A relative path is taken from **the folder the settings file is in**. For `.zeechat\settings.json` that is the `.zeechat` folder. An absolute path and `~\…` (your user folder) work too.
- A missing file, a folder, a file over 1 MB or an unreadable file gives an empty value plus a warning (the warning names the placeholder and setting, never the contents).

Several placeholders and normal text can be mixed: `"Bearer {env:TOKEN}"`.

Placeholders are filled in everywhere except under `agents`, `lsp`, `formatter` and `plugins` (those sections aren't used yet).

**In a project that isn't trusted:**

- `{env:…}` is **not** filled in. It stays empty with the warning `{env:NAME} is used only after you trust this folder`.
- `{file:…}` reads only files **inside the project folder** (links are followed and checked). Anything else stays empty with a warning (`… is outside this folder and is used only after you trust it`). Network paths are never touched.
- Any `{env:…}`, and any `{file:…}` pointing outside the project, is listed on the trust screen.

Every value that came from a placeholder (4 characters or longer) is treated as a secret and masked on screen.

### Settings reference

Every option is optional. Durations are written `"250ms"`, `"30s"`, `"2m"`, `"1h"` (decimals allowed, e.g. `"1.5s"`), or as a number of milliseconds; zero isn't allowed.

Options marked **not used yet** are accepted (so a file written for a later version still loads) but do nothing in this version.

#### `$schema`

*Text.* Where your editor finds the schema. ZeeChat itself ignores it. See [Editor completion](#editor-completion-and-checking).

#### `model`

*Text, `<provider name or id>/<model id>`. Default: none.* The model to start with. It wins over the model you used last; see [Which model is used](#which-model-is-used). If it names a model that isn't available, the usual fallback is used with a notice: `Model "X/y" from <file> isn't available; using …`.

```jsonc
{ "model": "My Ollama/qwen3:8b" }
```

#### `small_model`

*Text.* **Not used yet** (planned for summaries and session titles).

#### `default_agent`

*Text.* **Not used yet.** The agent is always `build` in this version.

#### `disabled_providers`

*List of text. Default: none.* Desktop providers to hide from the terminal, by name or id (not case-sensitive). Their keys are never read. In a project file this needs trust.

```jsonc
{ "disabled_providers": ["Old Ollama", "Work OpenAI"] }
```

#### `providers`

*Object of named providers. Default: none.* Extra providers for the terminal only, shown after the desktop's. Full details in [Adding providers in the settings file](#adding-providers-in-the-settings-file). In a project file this needs trust.

| Field | Type | Meaning |
|---|---|---|
| `kind` | **required**: `openai`, `openai-compatible`, `anthropic`, `gemini`, `ollama`, `llamacpp` | The kind of API. |
| `models` | **required**: list | Model ids as text, or objects `{ "id": …, "name": …, "tools": true/false, "vision": true/false }`. |
| `name` | text | The name shown in `/model` and the header. Default: the key. |
| `base_url` | text | The server address. Required for `openai-compatible`. |
| `api_key` | text | **Only** `{env:NAME}` or `{file:path}`. A key written in the file is refused. |
| `headers` | object of text | Extra HTTP headers. |

```jsonc
{
  "providers": {
    "OpenRouter": {
      "kind": "openai-compatible",
      "base_url": "https://openrouter.ai/api/v1",
      "api_key": "{env:OPENROUTER_API_KEY}",
      "models": ["qwen/qwen3-coder", { "id": "openai/gpt-oss-120b", "name": "GPT-OSS 120B" }]
    }
  }
}
```

#### `instructions`

*List of file paths or globs. Default: none.* Extra instruction files added after `AGENTS.md` (see [Project instructions](#7-project-instructions-agentsmd)).

- In a **project** file, paths are relative to the project folder (the folder holding the settings file, or above `.zeechat`).
- In **your** file, paths are relative to `%APPDATA%\com.zeechat.app\cli\`. Absolute paths work in both.
- Globs: `*`, `**`, `?`, `[ ]`, `{a,b}`; not case-sensitive. `node_modules` and `.git` folders are skipped.
- `http://` and `https://` addresses are not loaded yet (warning: `instructions: URLs are not loaded yet (…)`).
- In an untrusted project, only files inside the project folder are read.

```jsonc
{ "instructions": ["CONTRIBUTING.md", "docs/guidelines/*.md"] }
```

#### `permissions`

*Object, per tool.* Rules that allow, ask or deny actions without (or before) a prompt. Tools: `shell`, `edit`, `write`, `read`, `mcp`, `fetch_url`, `web_search`. Each tool takes either one value for every use (`"fetch_url": "ask"`) or an object of `"pattern": "allow" | "ask" | "deny"`. Everything is explained in [Permissions in depth](#9-permissions-in-depth).

```jsonc
{
  "permissions": {
    "shell": { "npm test*": "allow", "git push*": "ask", "Remove-Item*": "deny" },
    "edit": { "*.lock": "deny" },
    "fetch_url": "ask"
  }
}
```

#### `commands`

*Object of named commands.* Your own slash commands. See [Custom commands](#11-custom-commands).

| Field | Type | Meaning |
|---|---|---|
| `template` | **required**: text | The message to send. |
| `description` | text | Shown in the palette and `/help`. Default: the template's first line. |
| `model` | text | `<provider>/<model>` for this command's message only. |
| `agent` | text | Stored for later versions; not used yet. In a project file it needs trust. |

```jsonc
{
  "commands": {
    "review": { "description": "Review my changes", "template": "Review the output of `git diff` for bugs. $ARGUMENTS" }
  }
}
```

#### `agents`

*Object.* **Not used yet** (custom agents come later). `allow` rules inside an agent's `permissions` still need trust in a project file.

#### `shell`

*Object.* How the `shell` tool runs commands.

| Field | Type | Default | Meaning |
|---|---|---|---|
| `program` | text | `pwsh.exe` (PowerShell 7) if it's on the PATH, else Windows PowerShell 5.1 | `pwsh`, `powershell`, `cmd`, a program name found on the PATH, or a full path to an exe. |
| `timeout` | duration | `"2m"` | The default time limit per command. At most `"10m"`; larger values are cut to 10 minutes with a warning. The agent may ask for a different limit per command, up to 10 minutes. |
| `env` | object of text | none | Environment variables added to (or replacing) the ones every command gets. |

Details:

- `powershell` always means Windows PowerShell 5.1 from `C:\Windows\System32\WindowsPowerShell\v1.0\`. `cmd` always means `C:\Windows\System32\cmd.exe`.
- A program name is looked up only in the PATH's absolute folders, **never in the project folder**. A relative path such as `.\tools\sh.exe` is refused. If the program isn't found, `zeechat` doesn't start (see [Troubleshooting](#zeechat-stops-with-shellprogram--was-not-found)).
- Only PowerShell (`pwsh` or `powershell`) supports allow rules and first-words *Always allow* rules. With `cmd` or any other program, every command asks (deny rules still apply), except that a trusted folder offers *Always allow this exact command* and honours auto-approve. Any other program is run as `<program> -c "<command>"`.
- In a project file, `program` and `env` need trust (`timeout` doesn't).

```jsonc
{
  "shell": {
    "program": "pwsh",
    "timeout": "5m",
    "env": { "CI": "1", "NODE_OPTIONS": "--max-old-space-size=4096" }
  }
}
```

#### `mcp`

*Object.* MCP servers for the terminal only, and desktop servers to hide. See [MCP servers](#13-mcp-servers).

| Field | Type | Meaning |
|---|---|---|
| `servers.<name>.command` | **required**: list of text (at least one) | The program and its arguments. |
| `servers.<name>.env` | object of text | Environment variables for the server. |
| `servers.<name>.enabled` | true/false (default true) | `false` keeps the entry but doesn't start it. |
| `servers.<name>.timeout` | duration | Accepted; **not used yet**. |
| `disabled` | list of text | Desktop MCP servers to hide, by id or name (not case-sensitive). |

```jsonc
{
  "mcp": {
    "servers": {
      "github": {
        "command": ["npx", "-y", "@modelcontextprotocol/server-github"],
        "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "{env:GITHUB_TOKEN}" }
      }
    },
    "disabled": ["Filesystem"]
  }
}
```

#### `lsp`, `formatter`, `plugins`

**Not used yet** (language servers, formatters and plugins come later). In a project file, `plugins` and any `lsp`/`formatter` entry with a `command` still need trust.

#### `compaction`

*Object: `auto` (true/false), `keep_tokens` (whole number), `buffer` (number or `"15%"`).* **Not used yet.** Earlier messages are always summarised automatically when the context window fills up.

#### `tool_output`

*Object.* How much tool output reaches the model.

| Field | Type | Default | Meaning |
|---|---|---|---|
| `max_lines` | whole number > 0 | `2000` | Lines `read` (and an `@file` mention) returns when no range is given. At most 20,000. |
| `max_bytes` | whole number > 0 | `262144` (256 KB) | Bytes of one `read` result (and an `@file` mention). Also sets how many characters of shell output are kept (default 30,000). At most 1 MB (1048576). |

```jsonc
{ "tool_output": { "max_lines": 4000, "max_bytes": 524288 } }
```

#### `snapshots`

*true/false.* **Not used yet** (undo comes later).

#### `theme`

*Text. Default: `"auto"` (scarlet on a dark background, paper on a light one).* The colour theme: `scarlet`, `ember`, `ocean`, `forest`, `graphite`, `paper`, `high-contrast`, `terminal`, `auto`, or the name of a custom theme. Not case-sensitive. An unknown name gives scarlet and a warning. `/theme` writes this setting in your global file. See [Themes](#12-themes).

```jsonc
{ "theme": "paper" }
```

#### `tui`

*Object.* The screen.

| Field | Type | Default | Meaning |
|---|---|---|---|
| `mouse` | true/false | `true` | Scroll with the mouse wheel. While on, hold Shift to select text. The environment variable `ZEECHAT_MOUSE=0` or `1` overrides this. |
| `scroll_speed` | number > 0 | `3` | Lines per mouse-wheel step, rounded, between 1 and 20. |
| `show_thinking` | `"collapsed"`, `"expanded"`, `"hidden"` | `"collapsed"` | How the model's thinking starts out: folded, open, or not shown at all. |
| `diff_style` | `"unified"`, `"split"` | `"unified"` | `split` shows diffs side by side in windows 140 columns or wider. |
| `timestamps` | true/false | `false` | Show the time (`HH:MM`) before each of your messages. |
| `ascii` | true/false | automatic | Draw only plain ASCII symbols. Automatic means on in a classic console window and off in Windows Terminal. See [Symbols](#symbols-and-old-console-fonts). |

```jsonc
{
  "tui": { "mouse": true, "scroll_speed": 5, "show_thinking": "hidden", "diff_style": "split", "timestamps": true, "ascii": false }
}
```

#### `keybinds`

*Object of key names.* `submit` (default `enter`), `newline` (`ctrl+j`), `stop` (`escape`), `details` (`tab`). `sessions` (`ctrl+r`), `undo` (`ctrl+z`) and `agent_cycle` (`shift+tab`) are reserved for later. See [Changing keys](#changing-keys).

```jsonc
{ "keybinds": { "submit": "ctrl+s", "newline": "enter" } }
```

### A complete example

This is a realistic global settings file. Copy what you need. (API keys come from environment variables, never written in the file.)

```jsonc
{
  // Lets VS Code complete and check this file.
  "$schema": "file:///C:/Program%20Files/ZeeChat/cli/zeechat-terminal-settings.schema.json",

  // Start with this model: <provider name or id>/<model id>.
  // It wins over the model you used last; --model wins over it.
  "model": "My Ollama/qwen3:8b",

  // Hide a desktop provider from the terminal (by name or id).
  "disabled_providers": ["Old Ollama"],

  // A provider for the terminal only. The key comes from an environment variable.
  "providers": {
    "OpenRouter": {
      "kind": "openai-compatible",
      "base_url": "https://openrouter.ai/api/v1",
      "api_key": "{env:OPENROUTER_API_KEY}",
      "models": [
        "qwen/qwen3-coder",
        { "id": "openai/gpt-oss-120b", "name": "GPT-OSS 120B" }
      ]
    }
  },

  // Extra instruction files, relative to this file's folder
  // (%APPDATA%\com.zeechat.app\cli\).
  "instructions": ["my-style.md"],

  // Permission rules. deny beats ask beats allow, across every file.
  "permissions": {
    "shell": {
      "npm test*": "allow",          // npm test, npm test -- --watch
      "npm run lint*": "allow",
      "git status*": "allow",
      "git diff*": "allow",
      "git push*": "ask",            // always ask, even if saved before
      "Remove-Item*": "deny",        // never, not even when asked
      "format *": "deny"
    },
    "edit": {
      "*.lock": "deny",              // package-lock.json is not a .lock file; yarn.lock is
      "package-lock.json": "deny",
      ".env*": "deny"
    },
    "read": {
      ".env*": "ask",                // asks, and hides them from search results
      "secrets": "deny"              // any folder named "secrets", at any depth
    },
    "fetch_url": "ask"               // ask before the agent opens a web page
  },

  // Your own slash commands.
  "commands": {
    "review": {
      "description": "Review my uncommitted changes",
      "template": "Review the output of `git diff` for bugs and risky changes. Focus on: $ARGUMENTS"
    },
    "explain": {
      "description": "Explain a file",
      "template": "Explain what @$1 does, in plain English, for someone new to the project."
    }
  },

  // The shell the agent's commands run in.
  "shell": {
    "program": "pwsh",
    "timeout": "5m",
    "env": { "CI": "1" }
  },

  // An MCP server for the terminal only, and a desktop one to hide.
  "mcp": {
    "servers": {
      "github": {
        "command": ["npx", "-y", "@modelcontextprotocol/server-github"],
        "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "{env:GITHUB_TOKEN}" }
      }
    },
    "disabled": ["Filesystem"]
  },

  // How much of a file or command output the model sees.
  "tool_output": { "max_lines": 2000, "max_bytes": 262144 },

  // The look.
  "theme": "ocean",
  "tui": {
    "mouse": true,
    "scroll_speed": 3,
    "show_thinking": "collapsed",
    "diff_style": "split",
    "timestamps": true
  },

  // Keys.
  "keybinds": { "submit": "enter", "newline": "ctrl+j", "stop": "escape", "details": "tab" }
}
```

---

## 9. Permissions in depth

Without any rules, the agent works like this:

| Action | Default |
|---|---|
| Read, list, glob, grep **inside** the folder | Allowed. |
| Edit or write a file | Asks, with a diff. |
| Shell command | Asks. |
| MCP tool | Asks. |
| Web search, fetch a web page, date/time, calculator (if on in the desktop app) | Allowed. |
| Anything **outside** the folder, reads included | Asks. |

Rules in the settings files change this. There are also two kinds of approval you give in prompts: **session** approvals ("Allow all edits this session", "Allow `<tool>` this session"), which end with `/new` or when you quit, and **saved** approvals ("Always allow … in this project"), stored in `%APPDATA%\com.zeechat.app\cli\permissions.json`. In a trusted folder you can also turn on [auto-approve](#auto-approve-mode), which answers *allow* for you.

### Rule syntax

```jsonc
{
  "permissions": {
    "shell": { "npm test*": "allow", "git push*": "ask", "Remove-Item*": "deny" },
    "edit": { "*.lock": "deny", "src/**": "allow" },
    "write": { "dist/**": "deny" },
    "read": { ".env*": "ask" },
    "mcp": { "mcp__settings_github__*": "ask" },
    "fetch_url": { "https://internal.example.com*": "deny" },
    "web_search": "allow"
  }
}
```

Each tool takes either:

- **one effect** for every use: `"fetch_url": "ask"`, or
- **patterns** with effects: `{ "<pattern>": "allow" | "ask" | "deny" }`.

| Tool key | What the pattern is matched against |
|---|---|
| `shell` | The command text, part by part. |
| `edit` | The file path. Also applies to `write` (see below). |
| `write` | The file path, for `write` (new files and whole-file rewrites). |
| `read` | The path, for `read`, `list`, `glob`, `grep` and `@file` mentions. |
| `mcp` | The MCP tool's full name, like `mcp__settings_github__create_issue`. |
| `fetch_url` | The web address. |
| `web_search` | The search text. |

### The order rules are checked in

For every action:

1. **A `deny` rule in any file** that matches: refused at once, no prompt. The agent is told *This action is not allowed by the user's settings (rule "<pattern>" in <file>).*
2. **An `ask` rule in any file** that matches: you are asked, **even if** a saved or session approval would have allowed it. In that prompt, the "session" and "always" choices are not offered.
3. **An `allow` rule** (from your file or a trusted project), a **saved** approval, or a **session** approval: allowed without asking.
4. **Auto-approve**, when it is on (trusted folders only): allowed without asking, except paths outside the folder.
5. Otherwise the default from the table above.

So **deny beats ask beats allow** (and every saved approval and auto-approve), and it doesn't matter which file a rule is in or how specific it is. A project can't override your own `deny`, and you can't override a project's `deny` from your file either.

A project's `deny` and `ask` rules always apply, even when the folder isn't trusted. Its `allow` rules apply only once you trust the folder.

### Shell patterns

- `*` matches any characters, including spaces. Nothing else is special. Matching is not case-sensitive, and runs of spaces count as one space.
- **Deny and ask** rules are checked against the whole command and against each part of it (parts are split at `;`, `&&`, `||`, `|` and new lines). So `"Remove-Item*": "deny"` also catches `cd build; Remove-Item -Recurse x`. They match a command's **leading text** only: aliases (`rm`, `ri`) and wrapped forms (`& { Remove-Item x }`) aren't recognised, so add rules for the aliases you care about. A command that contains a deny or ask rule's text (as whole words) in a form ZeeChat can't split, or that matches a rule once its quotes, the program's path or `.exe`, and git's options before the subcommand are taken away (`git 'push'`, `git.exe push`, `git -C repo push`), asks (Allow once or Deny) instead of running, in every shell. Because ZeeChat can't know which git options take a value, it tries each word after an option as the possible subcommand, so `git -C push status` also asks under a `"git push*"` rule.
- **Allow** rules must cover **every part** of the command (a part may also be covered by a saved approval). `"npm test*": "allow"` allows `npm test` but not `npm test; Remove-Item x`.
- For allow rules, a `*` right after a word only adds whole words: `"git status*"` matches `git status` and `git status -s`, but not `git statusfoo`.
- Allow rules only work for PowerShell commands that ZeeChat can split safely (see the list under [Approvals](#approvals-permission-prompts)). A command with `$`, `( )`, `{ }`, redirection, backticks and so on always asks.
- Commands with options that make a program run code given on the command line always ask, whatever the rules say: for example `node -e …`, `python -c …`, `node --require …`, `deno eval`, and npm/yarn/pnpm options such as `--script-shell` or `--userconfig`.

**Allow rules that are refused.** An allow rule that would hand over a whole program that can run any code is ignored, with a warning such as `…: "node*" would allow any node command; name the full command instead.` This covers:

- a rule whose first word has a wildcard: `"*"`, `"* --version"`, and a bare `"shell": "allow"`;
- a rule for one of these programs without a second, literal word before the first `*`: `node`, `python`, `python3`, `py`, `ruby`, `perl`, `php`, `deno`, `bun`, `npx`, `pnpx`, `bunx`, `dotnet`, `java`, `cscript`, `wscript`, `mshta`, `rundll32`, `regsvr32`, `msbuild`, `forfiles`, `schtasks`, `git`, `npm`, `yarn`, `pnpm`. So `"git *"`, `"npm*"` and `"py -3 *"` are refused, while `"git status*"`, `"npm test*"` and `"npm run build*"` are fine.

Refused rules don't appear in `/permissions`.

### Path patterns (edit, write, read)

- Paths inside the folder are matched **relative to the folder you started in**, with `/` between folders (you may write `\`; it's read as `/`). Matching is not case-sensitive.
- A pattern **without a `/`** matches the file or folder name at any depth: `"*.lock"` matches `yarn.lock` and `packages/a/yarn.lock`.
- A pattern **with a `/`** matches from the top of the folder: `"src/**"` is everything under `src`.
- A leading `./` anchors the pattern to the top: `"./secrets"` is only the top-level `secrets` folder, `"./*.env"` only `.env` files at the top.
- A pattern without wildcards that names a folder covers everything inside it: `"secrets"` covers any folder named `secrets` at any depth; `"src/gen"` covers everything under `src/gen`.
- Wildcards: `*` (within one folder), `**` (any depth), `?`, `[abc]`, `{a,b}`. Dot-files match (`*` matches `.env`).
- Paths **outside** the folder are matched only by **absolute** patterns, like `"C:/Users/you/notes/**"`. A relative pattern never matches an outside path.
- A one-value `"edit": "allow"` or `"read": "allow"` never reaches outside the folder. A one-value `deny` or `ask` covers everything, outside included.
- **Write rules add to edit rules.** For `write`, ZeeChat uses the `write` rules plus the `edit` deny and ask rules. Edit **allow** rules apply to writes only in a file that has no `write` key.
- **Read rules** also hide files: anything a `read` deny or ask rule covers is left out of `list`, `glob` and `grep` results and the `@` file picker (the tool says some files were hidden). Reading it directly is refused (deny) or asks (ask).
- To let the agent read a folder outside the project without asking, add an absolute `read` allow rule: `"read": { "C:/Users/you/notes/**": "allow" }`.

### MCP patterns

Matched against the tool's full name, with `*` and other wildcards, not case-sensitive. Tools from the settings file's servers are named `mcp__settings_<server>__<tool>`, and rules may also use the short form `mcp__<server>__<tool>` for them (`"mcp__github__*"` covers the settings server `github`); desktop servers' tools are `mcp__<server id>__<tool>`. The easiest way to find a name is to look at the prompt: it says *Use the MCP tool <name>*.

```jsonc
{ "permissions": { "mcp": { "mcp__settings_github__get_*": "allow", "mcp__settings_github__delete_*": "deny" } } }
```

### Web patterns

`fetch_url` patterns are matched against the address after tidying it (lower-case host, no default port, no user name or password). `web_search` patterns are matched against the search text. `*` matches anything.

```jsonc
{ "permissions": { "fetch_url": { "https://docs.example.com/*": "allow", "*": "ask" }, "web_search": "deny" } }
```

Here `docs.example.com` pages are not allowed straight through: the `"*": "ask"` rule matches them too, and ask beats allow. Use `deny` and `ask` for the exceptions and leave the rest at the default.

### Examples for common setups

**Run the tests without asking, but never delete anything:**

```jsonc
{
  "permissions": {
    "shell": { "npm test*": "allow", "npm run lint*": "allow", "Remove-Item*": "deny", "del *": "deny", "rd *": "deny" }
  }
}
```

**Let it edit source code freely, but never touch lock files or secrets:**

```jsonc
{
  "permissions": {
    "edit": { "src/**": "allow", "tests/**": "allow", "*.lock": "deny", "package-lock.json": "deny", ".env*": "deny" },
    "read": { ".env*": "deny" }
  }
}
```

**Always confirm pushes and releases, even if you said "Always allow" before:**

```jsonc
{ "permissions": { "shell": { "git push*": "ask", "npm publish*": "ask" } } }
```

**No web access at all:**

```jsonc
{ "permissions": { "fetch_url": "deny", "web_search": "deny" } }
```

**Read-only exploring (everything that changes something is refused):**

```jsonc
{ "permissions": { "edit": "deny", "shell": "deny", "mcp": "deny" } }
```

(`write` is covered by the `edit` deny.)

### The /permissions view

`/permissions` lists every rule in effect, grouped by where it comes from: each settings file (with its path), then `saved in permissions.json` for your *Always allow* approvals in this project. Each line shows the effect (`allow`, `ask`, `deny`), the tool and the pattern.

- Allow rules from an untrusted project, and refused allow rules, are not listed (they don't apply).
- Session approvals are not listed.
- Saved approvals show as tool `shell` (first-words rules), `exact (powershell)`, `exact (cmd)` or `exact (other)` (whole commands, for the shell they were approved in), `edits` (*all edits inside the project folder*), `mcp`, and `auto` (*auto-approve (saved)*).
- With the selection on a **saved** rule, `d` removes it; on `auto-approve (saved)` it turns auto-approve off. A rule from a settings file can't be removed here; `d` tells you which file to edit.
- With no rules at all: *No permission rules: every action asks as usual.*

Saved approvals belong to the **project**: the folder holding the project settings file (when it was found above the start folder, not given with `--config`), or else the repository's top folder (the one with `.git`), or else the folder you started in. Your user folder and drive roots are never used, so a dotfiles repository in your user folder doesn't make every folder share approvals. So starting in a subfolder of a repository uses the same saved approvals as its top folder. Approvals saved by older versions for a subfolder still apply there.

### MCP "Always allow"

The MCP prompt's *Always allow this tool in this project* saves that one tool for the project in `permissions.json`, next to the saved shell commands. It shows up in `/permissions` (tool `mcp`), where `d` removes it. A settings `ask` or `deny` rule still beats it.

### Auto-approve mode

If approving every step gets in the way in a project you trust, `/auto on` turns on **auto-approve** for that project. From then on the agent's edits, new files, shell commands, MCP tools and web tools run **without asking**.

| Command | Does |
|---|---|
| `/auto on` | Turns it on for this project (saved: it is still on after a restart). |
| `/auto off` | Turns it off. Prompts come back. |
| `/auto` | Says whether it is on. |

While it is on, the header shows `auto` (in the warning colour) before the agent's name, and the footer starts with `auto-approve on · /auto off`. `/permissions` lists it as `auto-approve (saved)`; `d` there turns it off too.

**What still asks or is refused, even with auto-approve on:**

- anything a settings `deny` rule covers (refused, as always) and anything an `ask` rule covers (asked, as always), from any settings file or the agent's own rules;
- **paths outside the project folder**: reading, editing or writing them always asks;
- the **plan** agent stays read-only: it has no edit or write tools, and its shell runs only the read-only commands your allow rules or saved first-words *Always allow* rules cover. Exact-command approvals and auto-approve never count there.
- **commands your shell rules can't check reliably.** Rules match the start of a command (and of each part). A program written another way, such as an alias (`rm`, `ri` for `Remove-Item`) or a wrapped form (`& { git push }`, `(git push)`, `iex 'git push'`), isn't recognised by them. So while you have any shell `deny` or `ask` rule, a command ZeeChat can't split safely (or any command when the shell isn't PowerShell) asks even with auto-approve on, unless you approved that exact text before. A command that contains a rule's text in such a form (`& { git push }` with a `"git push*"` rule), or names the program with its path or `.exe` (`git.exe push`), always asks, with only Allow once or Deny. Aliases are not caught: write rules for them too (`"rm *": "deny"`).

It is only offered in a **trusted folder** (see [Always allow in a trusted folder](#always-allow-in-a-trusted-folder)). Elsewhere `/auto on` says *Auto-approve needs a trusted folder.* If you later choose *Use safe settings only* for the folder (for example after `/config reload`), auto-approve stops applying until the folder is trusted again.

**The risks, plainly.** With auto-approve on you no longer see what the agent does before it happens. A wrong or misled step, from a bad instruction, a confusing error message, or text the agent read in a file, web page or tool result that tells it to do something, runs straight away: it can delete or overwrite files in the project, run any program, install packages, push code or call any MCP tool your servers offer. Shell commands can reach anything your Windows account can, outside the folder included: only the agent's own file tools are kept inside the folder. `/undo` puts back the agent's file edits, but not what shell commands did.

Use it only in a project under version control, with your work committed, and with the agent's model one you trust. Add `deny` or `ask` rules for anything you never want done unseen, for example:

```jsonc
{ "permissions": { "shell": { "git push*": "ask", "npm publish*": "ask", "Remove-Item*": "ask" } } }
```

Turn it off (`/auto off`) when you step away or start something unfamiliar.

---

## 10. Providers and models

### Desktop providers appear automatically

Every **enabled** provider in the desktop app, with its models, is available in the terminal. API keys and extra header values are read from Windows Credential Manager, exactly where the desktop app keeps them. The terminal never changes them.

If a key can't be read you see a notice like *Couldn't read the API key for Work OpenAI from Credential Manager.*

### Which model is used

At start, the first of these that names an available model:

1. `--model <provider>/<model>` (if it names nothing available, `zeechat` stops with an error),
2. `model` in the settings files,
3. the model you last used in the terminal,
4. the desktop app's default model,
5. the first model of the first provider.

Every start remembers the model it used, and so does every `/model` pick (in `%APPDATA%\com.zeechat.app\cli\state.json`). Note that if your settings file sets `model`, that model is used at every start, even after you picked another one with `/model` last time.

### Picking a model

- **At start:** `zeechat --model "My Ollama/qwen3:8b"`. The provider part may be the provider's name (as shown in the desktop app), its id, or for a settings-file provider its key. Names are not case-sensitive; model ids must match exactly.
- **While running:** `/model`, type to filter, Enter to pick. The change applies from your next message.
- **For one command:** a custom command's `model` (see [Custom commands](#11-custom-commands)).

Two warnings may appear the first time you use a model in a session:

- *`<model>` can't use tools, so it can chat but not read or change files. Pick another model with /model.*
- For a local model with a small context window (under 16,384 tokens): *This model's context window is … tokens, which is small for agent work. Raise it in ZeeChat → Settings → General → Default context length.*

### Adding providers in the settings file

Providers in the settings file appear **in addition to** the desktop's, only in the terminal. In `/model` they are marked `(settings)`.

```jsonc
{
  "providers": {
    "OpenRouter": {
      "kind": "openai-compatible",
      "base_url": "https://openrouter.ai/api/v1",
      "api_key": "{env:OPENROUTER_API_KEY}",
      "models": ["qwen/qwen3-coder"]
    },
    "Local llama": {
      "kind": "llamacpp",
      "models": [{ "id": "qwen3-coder-30b", "name": "Qwen3 Coder 30B" }]
    },
    "Claude (terminal)": {
      "kind": "anthropic",
      "api_key": "{file:~/keys/anthropic.txt}",
      "models": ["claude-opus-5-5"]
    }
  }
}
```

| `kind` | Default `base_url` |
|---|---|
| `openai` | `https://api.openai.com/v1` |
| `openai-compatible` | none: **`base_url` is required** |
| `anthropic` | `https://api.anthropic.com` |
| `gemini` | `https://generativelanguage.googleapis.com` |
| `ollama` | `http://localhost:11434` |
| `llamacpp` | `http://localhost:8080/v1` (llama-server's default) |

**Models are listed by hand.** ZeeChat doesn't ask the server for its model list. Each entry is either a model id (`"qwen/qwen3-coder"`) or an object:

- `id` (required): the model id the server expects,
- `name`: the name shown in `/model` and the header,
- `tools`: `false` if the model can't use tools (default `true`),
- `vision`: `true` if the model can see images, so `@` image attachments are sent to it (default `false`).

**API keys only through `{env:}` or `{file:}`.** The `api_key` value must consist only of `{env:NAME}` / `{file:path}` placeholders. A key written straight into the file is refused and that provider is skipped: *…: providers.OpenRouter.api_key must come from {env:NAME} or {file:path}, not be written in the file.* This is because a project's settings file may be committed to a repository.

To set an environment variable for your user in PowerShell (then open a new terminal):

```powershell
[Environment]::SetEnvironmentVariable("OPENROUTER_API_KEY", "<your key>", "User")
```

If the variable isn't set, the key is simply empty and the provider is used without one, which the server will usually reject.

A provider's id is `settings:<key>`. You can name it in `--model` and `model` by its `name`, its key, or that id: `--model OpenRouter/qwen/qwen3-coder`.

In a project file, providers need trust (they could send your prompts to a new server).

### Hiding desktop providers

```jsonc
{ "disabled_providers": ["Old Ollama"] }
```

By name or id, not case-sensitive. The provider's models disappear from the terminal and its key isn't read. In a project file this needs trust; without it you see *… wants to hide provider Old Ollama; trust this folder to apply it.*

### Changing providers while running

After editing providers in a settings file, reload (`/config reload`); the new model list applies from the next `/new`. Changes you make in the desktop app also apply after `/config reload` and `/new`. If the model you were using is gone, the first available model is used with a notice.

---

## 11. Custom commands

A custom command is a saved message, with blanks you fill in when you use it. Type `/review the login code` and ZeeChat sends your saved review prompt with "the login code" filled in.

### Where they come from

| Source | Location |
|---|---|
| Your settings file | `commands` in `%APPDATA%\com.zeechat.app\cli\zeechat-terminal-settings.json` |
| Your command files | `%APPDATA%\com.zeechat.app\cli\commands\<name>.md` |
| The project's settings file | `commands` in the project's settings file |
| The project's command files | `.zeechat\commands\<name>.md` in the project folder |

The file name (without `.md`) is the command name. Files in subfolders get the folder name in front with a colon: `.zeechat\commands\git\undo-last.md` is `/git:undo-last`.

Names may use letters, digits, `.`, `-` and `_` (other names are skipped with a warning). Names are not case-sensitive.

**When two have the same name:** later sources in the table win (your files over your settings; the project's files over the project's settings). A project command replaces one of **yours** only if the folder is trusted (you get a notice); otherwise yours stays.

**Built-in names are protected.** A custom command can never replace a built-in one, and these names are reserved for current and future built-ins: `model`, `agent`, `new`, `sessions`, `undo`, `redo`, `plan`, `build`, `theme`, `config`, `permissions`, `mcp`, `lsp`, `plugins`, `init`, `compact`, `export`, `help`, `exit`, `quit`. A clash gives a warning: */review from … clashes with a built-in command; skipped.*

### Command files

A Markdown file. Optional **front matter** at the top, between two `---` lines, with `key: value` lines; the rest is the template.

```markdown
---
description: Write tests for a file
model: My Ollama/qwen3-coder:30b
---
Write unit tests for @$1 using the test framework this project already uses.
Put them next to the existing tests and run them with the project's test command.
$2
```

Front matter keys:

- `description`: shown in the command palette and `/help`. Without it, the template's first line is used (cut to 60 characters).
- `model`: `<provider>/<model>` for this command's message only; the session's model doesn't change. If it isn't available you get a notice and the current model is used.
- `agent`: stored for later versions; not used yet. In a project's command file it needs trust (and is dropped without it).

Values may be in quotes.

### In the settings file

```jsonc
{
  "commands": {
    "review": {
      "description": "Review my changes",
      "template": "Review the output of `git diff` for bugs. Focus on: $ARGUMENTS"
    },
    "changelog": {
      "description": "Draft a changelog entry",
      "template": "Here are the recent commits:\n\n!`git log --oneline -20`\n\nDraft a short changelog entry for users."
    }
  }
}
```

### Template syntax

| In the template | Becomes |
|---|---|
| `$ARGUMENTS` | Everything you typed after the command name. |
| `$1` … `$9` | The 1st … 9th word you typed. Quotes keep words together: `/explain "src/my file.ts"` makes `$1` = `src/my file.ts`. A missing word is empty. |
| `@path` | That file's contents, attached like an `@file` mention (text inlined at that spot; images attached to the message). `@$1` uses the path you typed. `@"path with spaces"` works too. |
| `` !`command` `` | Runs the command with the agent's shell tool **and asks your permission first**, like any shell command; then puts its output (or the denial) at that spot. It shows as a tool line. Arguments can be used inside: `` !`git log -n $1` ``. |

More rules:

- If the template has **no** `$ARGUMENTS` or `$1`…`$9`, whatever you type after the command is added at the end, after a blank line.
- Only the template is scanned. What you type is inserted as it is: an `@` or `` !` `` in your arguments is not read or run, except where the template itself puts the arguments after an `@` or inside `` !`…` ``.
- Text in backticks (`` `like this` ``) is kept as it is; an `@` inside it isn't read.
- The filled-in message is shown in the transcript as you typed it (`/review the login code`) and sent as one message.
- If the result is empty you get the notice */name is empty.*
- Pressing Esc while a `` !`…` `` command runs stops the command and nothing is sent.
- Custom commands can't run while a reply is running.

### Examples

`%APPDATA%\com.zeechat.app\cli\commands\fix.md`:

```markdown
---
description: Fix a failing test
---
The test $1 is failing. Run it, find the cause, fix the code (not the test, unless the test is wrong), and run it again.
```

Use: `/fix tests/login.test.ts`

`.zeechat\commands\pr.md` (shared with the team):

```markdown
---
description: Summarise this branch for a pull request
---
Changes on this branch:

!`git diff main...HEAD --stat`

Write a pull request description: what changed, why, and how to test it.
```

Use: `/pr`

---

## 12. Themes

### Built-in themes

| Theme | Look |
|---|---|
| `scarlet` | ZeeChat's scarlet accent on your terminal's own colours. What `auto` (the default) uses on a dark background. |
| `ember` | Warm oranges and ambers. |
| `ocean` | Deep blues and teals. |
| `forest` | Greens. |
| `graphite` | Greys with one cool accent; quiet. |
| `paper` | For light (white) terminal backgrounds. |
| `high-contrast` | Pure white or black text with strong signal colours. |
| `terminal` | Only your terminal's 16 standard colours, so your terminal's colour scheme decides the look. |
| `auto` | **The default.** `scarlet` on a dark background, `paper` on a light one. |

Every built-in theme has a dark and a light variant for each colour where one colour can't serve both, and is checked for readable contrast on both black and white consoles.

### Choosing a theme

- **`/theme`**: a list of all themes (built-in and custom). Moving through it previews each theme on the whole screen. **Enter** keeps the one you're on and saves it as `"theme"` in your global settings file; **Esc** goes back to the theme you had.
- **In a settings file:** `"theme": "ocean"`.
- **For one run:** `zeechat --theme paper`.

Saving from `/theme` only changes the `theme` line in your global file; your comments and formatting stay as they were. If the file doesn't exist yet, it is created with just `$schema` and `theme`. It is the only setting ZeeChat writes by itself. If a project file or `--theme` also sets a theme, that one still wins in that folder, and you get a notice saying so.

If your global settings file has a syntax error, `/theme` won't overwrite it; you get *Theme: X for this session; couldn't save it (…)*.

### Light consoles

ZeeChat can only detect the background colour in **Windows Terminal** (it asks the terminal when it starts). Everywhere else it assumes a dark background.

- With the default theme on a light console you may find some colours hard to read. Set `"theme": "paper"`, or use `/theme`.
- The default, `"theme": "auto"`, picks `paper` automatically when Windows Terminal reports a light background.
- Where the background couldn't be detected (anywhere but Windows Terminal) and you haven't chosen a theme, warning, error and success **text** is drawn in the console's normal colour, and only the small marker in front is coloured. This keeps it readable whatever your console's colours are. Choosing a theme other than `auto` (in settings, with `--theme`, or in `/theme`) turns full colours on.
- The first time this applies in a classic console window, you see the tip *Light console? Set "theme": "paper" (or run /theme).* It is shown once.

### Colours in different terminals

| Terminal | Colours used |
|---|---|
| Windows Terminal (or `COLORTERM=truecolor`) | Full colour, exactly as the theme says. |
| Classic console window (conhost) | The 16 standard colours. Each theme colour is mapped to the nearest one, so your console's own colour scheme (including a light one) is respected. Diff backgrounds are left out. |
| Other terminals | 256 colours. |

### Symbols and old console fonts

ZeeChat draws symbols such as `◆ ● ✓ ✗ ⊘ ▸ ❯ 📎`. Classic console windows often use fonts that don't have them and show `?` or boxes instead. So by default:

- in a **classic console window**, only plain ASCII is used (`* * + x - > > +` and so on),
- in **Windows Terminal**, the full symbols are used.

`"tui": { "ascii": true }` forces plain ASCII everywhere; `"tui": { "ascii": false }` forces the symbols (for a console window whose font has them).

### Custom themes

A theme is a small JSON file in one of these folders:

- yours: `%APPDATA%\com.zeechat.app\cli\themes\<name>.json`
- the project's: `.zeechat\themes\<name>.json`

A project's themes are only colours, so they load whether or not the folder is trusted (but a theme file that links outside the project folder is not read).

```json
{
  "name": "my-theme",
  "roles": {
    "accent": "#7C4DFF",
    "text": "none",
    "error": { "dark": "brightRed", "light": "red" },
    "diff_add_bg": { "dark": "#0F2E14", "light": "#DDF4E0" }
  }
}
```

- `name` is optional (the file name without `.json` is used). It may use letters, digits, `.`, `-`, `_`, up to 64 characters. A name that is already taken (built-in or earlier file) is skipped with a warning.
- `roles` sets colours. **Roles you leave out come from `scarlet`.** The roles are:

  | Roles | Used for |
  |---|---|
  | `accent` | The brand mark, prompt marker, borders of prompts, headings. |
  | `text`, `muted`, `border` | Normal text, quieter text, the dividing lines. |
  | `user`, `assistant`, `thinking`, `tool` | Your messages, answers, thinking, tool lines. |
  | `success`, `warning`, `error` | Status colours (✓, ●, !, errors). |
  | `diff_add`, `diff_remove`, `diff_add_bg`, `diff_remove_bg` | Diff text and backgrounds. |
  | `code_keyword`, `code_string`, `code_comment`, `code_number`, `code_function` | Code colouring. |
  | `selection` | Selected items. |
  | `agent_build`, `agent_plan` | The agent name in the header (`agent_plan` is for later). |

- Each role is one of:
  - a hex colour: `"#FF1744"`,
  - a standard colour name: `black`, `red`, `green`, `yellow`, `blue`, `magenta`, `cyan`, `white`, `brightBlack`, `brightRed`, `brightGreen`, `brightYellow`, `brightBlue`, `brightMagenta`, `brightCyan`, `brightWhite` (`gray` and `grey` mean `brightBlack`),
  - `"none"`: use the terminal's own colour,
  - `{ "dark": …, "light": … }`: one colour for dark backgrounds and one for light.
- An unknown role is ignored with a warning. Any other mistake (bad JSON, a bad colour) skips the whole file with a warning. Files over 64 KB are skipped.

Use the theme with `"theme": "my-theme"` or pick it in `/theme`. New theme files are picked up on `/config reload` or the next start.

---

## 13. MCP servers

MCP servers give the agent extra tools (GitHub, databases, browsers and so on).

### The desktop app's servers

Every MCP server that is **enabled** in the desktop app starts when `zeechat` starts, with the environment values the desktop app stored in Credential Manager. A server that's switched off for tools in the desktop settings isn't offered to the model. Servers that started are listed on the welcome view (**MCP servers**). A server that fails to start gives a notice such as *An MCP server didn't start: GitHub: "npx" was not found (…)*.

To hide a desktop server from the terminal only:

```jsonc
{ "mcp": { "disabled": ["Filesystem"] } }
```

(by its name or id, not case-sensitive; in a project file this needs trust).

### Servers for the terminal only

```jsonc
{
  "mcp": {
    "servers": {
      "github": {
        "command": ["npx", "-y", "@modelcontextprotocol/server-github"],
        "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "{env:GITHUB_TOKEN}" }
      },
      "sqlite": {
        "command": ["C:\\Tools\\uv\\uvx.exe", "mcp-server-sqlite", "--db-path", "C:\\Data\\app.db"],
        "enabled": false
      }
    }
  }
}
```

- `command`: the program first, then its arguments, each as its own item.
- The program is looked up only in the PATH's absolute folders (also using the server's own `PATH` from `env`, if it sets one), **never in the project folder**. `npx` finds `npx.cmd`. A relative path like `.\server.exe` isn't found; use a full path.
- `env`: environment values for the server. Use `{env:…}` or `{file:…}` for tokens. These values are masked everywhere on screen.
- `enabled: false` keeps the entry without starting it.
- `timeout` is accepted but not used yet.
- In a project file, servers need trust. Untrusted, they don't start.

Only servers started as a program (stdio) can be added in the settings file.

### Using MCP tools

Every MCP tool call asks first (Allow once, Allow this session, Always allow in this project, Deny). Tool names look like `mcp__<server>__<tool>`; for settings servers `mcp__settings_<name>__<tool>`. Use these names in `permissions.mcp` rules (see [MCP patterns](#mcp-patterns)).

MCP changes in a settings file apply only after restarting `zeechat`. All servers are stopped when you quit.

---

## 14. Security and privacy

### What stays where

- **The desktop app's data is only read.** The terminal reads the desktop app's settings, providers and MCP servers, and reads keys from Windows Credential Manager. It never writes to the desktop app's database or to Credential Manager.
- **The terminal's own files** are in `%APPDATA%\com.zeechat.app\cli\`:

  | File or folder | What it holds |
  |---|---|
  | `zeechat-terminal-settings.json` | Your settings. |
  | `AGENTS.md` | Your own instructions for every project. |
  | `commands\`, `themes\` | Your custom commands and themes. |
  | `trust.json` | Folders you trusted (the first-visit *Yes* too), and what you trusted in them. |
  | `permissions.json` | Your "Always allow" approvals, per folder. |
  | `state.json` | The model you used last, and which one-time tips were shown. |
  | `sessions\` | Each terminal conversation, saved as a JSON file (there is no way to reopen one yet). |

  Delete any of them to reset that part.
- **A new folder is asked about once.** `zeechat` does nothing in a folder until you answer *Yes* to the first-visit trust question. That answer covers the folder and its subfolders, except in your user folder or a drive root, where it covers only that folder.
- **Your prompts and files go only to the model's provider.** With a local provider (Ollama, llama.cpp), they stay on your machine. With a hosted provider they go to that provider, as in the desktop app. ZeeChat has no telemetry.

### Secrets are masked

- API keys and header values (from the desktop app and from settings), `env` values in `shell` and `mcp`, and every value that came from a `{env:}` or `{file:}` placeholder are masked as `••••` in `/config`, in warnings and in error messages, including the message printed if `zeechat` crashes.
- A key can't be written into a settings file: `api_key` must use `{env:}` or `{file:}`.
- The trust screen and `trust.json` show placeholders as written (`{env:GITHUB_TOKEN}`), never their values, and only the **names** of environment variables in `shell.env` and server `env`.

### Safety rules you don't have to think about

- A project's settings can't run anything until you trust the folder (see [The trust screen](#the-trust-screen)).
- In an untrusted project, `{env:}` isn't read and `{file:}` can't reach outside the project folder.
- Every program ZeeChat starts (the shell, git, MCP servers, your editor, `taskkill`) is found by full path, never in the project folder, so a repository can't plant a fake `git.exe` or `pwsh.exe` for it to run.
- `git status` runs only in folders you trusted, with git hooks and file-system monitors switched off.
- Prompts ignore keys for 0.4 seconds, reset when you type into them, and never offer "Allow" for a diff or command you haven't scrolled to the end of.
- Text from the model and from files is cleaned of control characters before it's drawn, so it can't take over your terminal.

### What you should still watch

- **Read each command and diff before allowing it.** "Always allow" and allow rules are convenient; keep them to commands you'd happily run yourself.
- **Trust only projects you know.** Trusting a folder lets its settings start MCP servers, set the shell, send prompts to its providers, and allow commands.
- **Files you attach or the agent reads are sent to the model's provider.** Use `read` deny rules for files that must never leave your machine when you use a hosted model.

---

## 15. Troubleshooting

### `zeechat` is not recognised as a command

- Open a **new** terminal window after installing. Windows only reads the PATH when a window opens.
- Check that `C:\Program Files\ZeeChat\cli` (or the `cli` folder of wherever you installed ZeeChat) is on your PATH:

  ```powershell
  $env:Path -split ';' | Select-String ZeeChat
  ```

- If it isn't there, run the installer again (it adds the folder), or run it by full path: `& "C:\Program Files\ZeeChat\cli\zeechat.exe"`.

### `zeechat needs an interactive terminal.`

It was started with its input or output redirected (piped, or from a script). Run it directly in Windows Terminal, PowerShell or a Command Prompt window. The `--help`, `--version` and `config` commands work without an interactive terminal.

### `zeechat: could not start zeechat-host.exe (…)` / `Reinstall ZeeChat if this keeps happening.`

The terminal's backend program, `zeechat-host.exe`, must be next to `zeechat.exe`. Reinstall ZeeChat. The same advice follows `couldn't read ZeeChat's settings` and `the backend stopped`.

### `No models found. Open the ZeeChat app and add a provider first.`

The terminal found no enabled provider with at least one model. Open the desktop app, add a provider (or enable one) and make sure it lists models. Check that `disabled_providers` doesn't hide them all. Providers in a project file only count once you trust the folder.

### `zeechat: no model "…". Use --model <provider>/<model>, for example: …`

The `--model` value doesn't match. Copy one of the suggestions shown. Remember: the provider part is the provider's **name** in the desktop app (in quotes if it has spaces), and the model id must match exactly.

### `Model "…" from <file> isn't available; using …`

The `model` in a settings file names a provider that is hidden, skipped (for example because of a literal `api_key`), not trusted, or a model id that doesn't exist. Fix the `model` value or the provider.

### The model only chats and never reads or changes files

You probably see *`<model>` can't use tools…*. Pick a model that supports tool calling with `/model`. For a settings-file provider, check that you didn't set `"tools": false`.

### `zeechat` stops with `shell.program "…" was not found`

The program in `shell.program` isn't on the PATH (only absolute PATH folders are searched, never the project folder). Use a full path:

```jsonc
{ "shell": { "program": "C:\\Program Files\\PowerShell\\7\\pwsh.exe" } }
```

`Windows PowerShell was not found at …` means Windows PowerShell 5.1 is missing from `C:\Windows\System32\WindowsPowerShell\v1.0\`; set `shell.program` to the full path of a shell.

### PowerShell 7 or Python from the Microsoft Store

Store apps are started through small "app execution alias" files in `%LOCALAPPDATA%\Microsoft\WindowsApps`. ZeeChat recognises these, so a Store `pwsh` is used automatically, and a Store `python` (or `uvx`, `winget`) works as an MCP server command, **as long as that folder is on your PATH** (it is by default). If it isn't found, check *Settings → Apps → Advanced app settings → App execution aliases* and that `%LOCALAPPDATA%\Microsoft\WindowsApps` is on your PATH, or use a full path.

### An MCP server didn't start

The notice says why. `"npx" was not found` means Node.js isn't on the PATH (or not on the server's own `PATH` if its `env` sets one); install Node.js or use a full path in `command`. Check `/config` to see what `command` and `env` (masked) are in effect. A project's servers start only in a trusted folder.

### Colours are wrong or hard to read

- **Light background:** use `"theme": "paper"` or pick it in `/theme`. In Windows Terminal, `"theme": "auto"` switches automatically.
- **Classic console window (conhost):** only 16 colours are used, mapped from the theme, so your console's colour scheme decides the exact shades. Windows Terminal gives full colour.
- Status text drawn plain with only a coloured marker is on purpose when ZeeChat couldn't detect your background and you haven't chosen a theme. Choose any theme other than `auto` to get full colours.

### `?` or boxes instead of symbols

Your console font lacks the symbols. In classic console windows ZeeChat uses ASCII automatically; if you still see boxes elsewhere, set `"tui": { "ascii": true }`. If your console window's font does have the symbols, `"tui": { "ascii": false }` brings them back.

### I can't select text with the mouse

While mouse-wheel scrolling is on, hold **Shift** while dragging. Or switch it off with `"tui": { "mouse": false }` (or set the environment variable `ZEECHAT_MOUSE=0`).

### The git mark (✓ / ●) is missing

The branch is shown, but the clean/dirty mark needs all of this:

- You started `zeechat` in the **top folder** of the repository (the one with `.git`), not a subfolder.
- `git` is on the PATH.
- The repository's git settings look harmless: no `filter=` line in `.gitattributes` or `.git\info\attributes`, and `.git\config` is under 256 KB with only common sections (`core`, `remote`, `branch`, `user` and the like; no `[filter …]`, `[include …]`, `[extensions]` or promisor remotes).

If you chose *Use safe settings only*, the mark is off for that session.

### Settings errors

Notices at the top of the transcript name the file, the line and column, and the problem (see [Mistakes in the file](#mistakes-in-the-file)). Common ones:

- `expected comma`, `expected a property name`: a JSON syntax slip. Note that **backslashes in Windows paths must be doubled** inside JSON text (`"C:\\Tools\\x.exe"`), or use forward slashes (`"C:/Tools/x.exe"`).
- `"…" is not a setting. Did you mean "…"?`: a typo in a setting name.
- `"…" would allow any … command; name the full command instead.`: see [Shell patterns](#shell-patterns).
- `keybinds.<action>: …; keeping "…".`: see [Changing keys](#changing-keys).
- `No theme named "…"; using scarlet. Themes: …`: check the theme name.
- `{env:NAME} is used only after you trust this folder`: the project isn't trusted.

To see what's in effect, use `/config`. Outside `zeechat`, `zeechat config path` shows which files are read. There is also a hidden check, `zeechat --check-settings`, which prints the settings files found, their warnings, the folder's trust status, the risky parts and the theme, then exits (it never trusts anything).

### My setting doesn't seem to apply

- Is it in the file you think? `zeechat config path` and `/config` show which file each value comes from.
- Is it in a project file that isn't trusted? Allow rules, providers, MCP servers and shell settings are skipped there.
- Is it overridden? A project file beats your file; `--model` and `--theme` beat both. Lists are replaced, not added to.
- Does it apply only after `/new` or a restart? See [Reloading](#reloading).
- Is it one of the options that aren't used yet (`small_model`, `default_agent`, `agents`, `lsp`, `formatter`, `plugins`, `compaction`, `snapshots`, `mcp.servers.*.timeout`)?

### The agent keeps asking about the same command

Choose *Always allow … in this project*, or add an allow rule. If *Always allow* isn't offered, the command can't be split safely, names a program that can run any code, or an `ask` rule matches it (see [Approvals](#approvals-permission-prompts)). With `cmd` or another non-PowerShell shell, every command asks.

### My "Always allow" doesn't work in another folder

Saved approvals belong to the project (see [The /permissions view](#the-permissions-view)): any folder inside the same repository shares them, but a different repository, or a folder outside any repository, has its own. Use an allow rule in your settings file to allow a command everywhere.

### Edits outside the project folder ask twice

That's expected: first for touching a path outside the folder, then with the diff.

### Images in @ mentions aren't attached

The model must support images (set up in the desktop app, or `"vision": true` on a settings-file model). Images must be `.png`, `.jpg`, `.jpeg`, `.gif` or `.webp` and at most 5 MB.

### "Couldn't read the trusted folders" / "Couldn't read the saved shell permissions"

`trust.json` or `permissions.json` couldn't be read. A file that isn't valid JSON is renamed to `.bad` and ZeeChat starts fresh; a file it can't open at all means nothing from it applies this session. Check the files' permissions in `%APPDATA%\com.zeechat.app\cli\`.

---

## 16. Coming later

These are planned but **not built yet**. The settings for some of them are already accepted (and ignored) so files written for a later version keep working.

- **Sessions and resume**: listing and reopening earlier conversations (`/sessions`, `Ctrl+R`). Conversations are already saved, but can't be reopened yet.
- **Undo and redo** of the agent's file changes (`/undo`, `/redo`, `Ctrl+Z`, the `snapshots` setting).
- **Agents**: a read-only *plan* agent next to *build*, switching with `Shift+Tab`, `/plan`, `/build`, `/agent`, custom agents (`agents`, `default_agent`, a command's `agent`).
- **Sub-agents** the main agent can hand work to, and `small_model`.
- **Language servers** for code intelligence (`lsp`, `/lsp`).
- **Formatters** run after edits (`formatter`).
- **Plugins** (`plugins`, `/plugins`).
- **Compaction controls**: `/compact` and the `compaction` settings.
- `/export`, `/mcp`; instruction files from web addresses; MCP server start timeouts.

---

## 17. Quick reference card

### Starting

| Command | Does |
|---|---|
| `zeechat` | Start in the current folder. |
| `zeechat --model "<provider>/<model>"` | Start with a model. |
| `zeechat --theme <name>` | Use a theme for this run. |
| `zeechat --config <file>` | Use this settings file instead of the project's. |
| `zeechat config init [--project]` | Write a starter settings file (yours / this folder's). |
| `zeechat config path` | Show which settings files are in effect. |
| `zeechat --version` / `--help` | Version / usage. |

### Keys

| Key | Does |
|---|---|
| Enter | Send *(keybinds.submit)* |
| Ctrl+J, Alt+Enter, trailing `\` | New line *(keybinds.newline)* |
| Esc | Stop the reply *(keybinds.stop)* |
| Tab | Open/close thinking, diff or output *(keybinds.details)* |
| Up/Down (empty box) | Move between blocks |
| PgUp/PgDn, mouse wheel | Scroll |
| Shift + drag | Select text |
| Ctrl+C twice | Quit |
| `/` | Command palette |
| `@` | File picker |
| In prompts: Up/Down, Enter | Choose, answer |

### Commands

| Command | Does |
|---|---|
| `/model` | Pick the model |
| `/new` | Fresh session |
| `/init` | Write `AGENTS.md` |
| `/permissions` | Rules in effect; `d` removes saved ones |
| `/auto on`, `/auto off` | Auto-approve for this project (trusted folders) |
| `/theme` | Pick a theme (saved) |
| `/config` | Settings in effect; `e` `p` edit, `r` reload |
| `/config reload` | Reread the settings |
| `/help` | Commands and keys |
| `/exit`, `/quit` | Quit |

### Files

| Path | What |
|---|---|
| `%APPDATA%\com.zeechat.app\cli\zeechat-terminal-settings.json` | Your settings |
| `zeechat-terminal-settings.json` or `.zeechat\settings.json` | Project settings |
| `%APPDATA%\com.zeechat.app\cli\AGENTS.md` | Your instructions |
| `AGENTS.md`, `ZEECHAT.md` (`CLAUDE.md`) | Project instructions |
| `…\cli\commands\*.md`, `.zeechat\commands\*.md` | Custom commands |
| `…\cli\themes\*.json`, `.zeechat\themes\*.json` | Custom themes |
| `…\cli\trust.json`, `…\cli\permissions.json` | Trusted folders, saved approvals |

### Permission rules

| Rule | Effect |
|---|---|
| `"deny"` | Refused, no prompt. Wins over everything. |
| `"ask"` | Always prompts, even if saved before or with auto-approve on. |
| `"allow"` | No prompt (your file or a trusted project only). |
| Auto-approve (`/auto on`) | No prompt, except outside the folder; deny and ask rules still win. |
| Shell `*` | Any characters; every part of the command must be allowed. |
| Path without `/` | Matches the name at any depth. |
| Path with `/` or `./` | From the top of the folder. |
| Absolute path | Only paths outside the folder. |

### Settings at a glance

| Setting | Default |
|---|---|
| `model` | last used |
| `theme` | `auto` |
| `shell.program` | `pwsh` if found, else Windows PowerShell 5.1 |
| `shell.timeout` | `2m` (max `10m`) |
| `tool_output.max_lines` / `max_bytes` | `2000` / `262144` |
| `tui.mouse` / `scroll_speed` | `true` / `3` |
| `tui.show_thinking` / `diff_style` | `collapsed` / `unified` |
| `tui.timestamps` / `ascii` | `false` / automatic |
| `keybinds` submit / newline / stop / details | `enter` / `ctrl+j` / `escape` / `tab` |
