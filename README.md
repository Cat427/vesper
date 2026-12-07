# ✦ Vesper

**A coding agent for your terminal that runs on local AI models.**

Vesper reads your code, edits files, runs commands and checks its own work, using a model on your own computer: Ollama, llama.cpp, LM Studio, vLLM, colibri, or anything else that speaks the OpenAI chat API. Nothing leaves your machine unless you point it at a remote server.

```
› add a --verbose flag to the CLI and a test for it

● Read(src/cli.py)
  ⎿  Read 84 lines

● Edit(src/cli.py)
  ⎿  Added 6, removed 1 line
     12   parser = argparse.ArgumentParser()
     13 + parser.add_argument("--verbose", action="store_true")

● Bash(pytest -q tests/test_cli.py)
  ⎿  4 passed in 0.31s

● Added --verbose (src/cli.py:13) and a test for it. All 4 tests pass.
```

## Features

- **Full-screen app.** Vesper takes over the terminal while it runs and gives it back as it was when you quit. The conversation scrolls inside (mouse wheel, PgUp/PgDn) while the input bar stays put. Prefer your normal terminal? `vesper --inline`.
- **A terminal UI that doesn't fall apart.** Markdown, syntax-highlighted code, tables and colored diffs. Long answers stream without flicker and stay within the window. Resizing redraws cleanly.
- **Permission modes** (Shift+Tab to switch):
  - *default*: asks before every change
  - *accept edits*: edits files in the project without asking
  - *plan*: read-only; the model writes a plan for you to approve
  - *auto*: safe steps inside the project run on their own. Deleting files, touching anything outside the project, or other risky commands always ask you; the model only judges ordinary commands
  - *yolo* (`--yolo`): no checks
- **Rules** like `Bash(npm test:*)` or `Edit(src/**)` to always allow or always block things.
- **Folder safety.** Vesper asks before trusting a new folder, warns if you start it in your home folder or a system folder, and asks before touching files outside the project.
- **Thinking levels**: `off`, `low`, `medium`, `high`, `max`. Write "think hard" or "ultrathink" in a message to raise it for that one message.
- **Resume conversations** with `vesper --continue` / `vesper --resume`.
- **`/btw` side questions** while the model works, without interrupting it.
- **Slash commands**: `/model`, `/think`, `/compact`, `/context`, `/resume`, `/init`, `/doctor` and more. You can add your own as markdown files.
- **Plugins** bundle commands, skills, hooks, MCP servers and JavaScript tools. Plugins in Claude Code's format also load.
- **Hooks** run your own scripts before or after tool calls, e.g. format on save or block a command.
- **MCP servers** give the model extra tools.
- **Made for small context windows.** Old tool output is trimmed and the conversation is summarized automatically before it overflows.
- **Works with any model.** It uses native tool calling when the server supports it, and falls back to text tool calls (`<tool_call>` tags) when it doesn't. Inline `<think>` blocks are shown as thinking.
- **A little star** sits on the input box and keeps you company: it waves hello, talks while the reply streams in, flaps its arms while tools run, looks up with a "!" when Vesper needs your answer, cheers when a reply is done and naps if you leave it alone. `vesper config set buddy false` hides it.
- **Scripting:** `vesper -p "question"` answers once, with text, JSON or streaming JSON output.

## Install

You need [Node.js](https://nodejs.org) 22 or newer.

```sh
git clone https://github.com/YOUR-NAME/vesper.git
cd vesper
npm install        # also builds dist/cli.js
npm link           # puts `vesper` on your PATH (or: ln -s "$PWD/dist/cli.js" ~/.local/bin/vesper)
```

## Point it at your model

Start your model server, then tell Vesper where it is (once):

| Server | Command to start it | `baseUrl` |
|---|---|---|
| Ollama | `ollama serve` | `http://127.0.0.1:11434/v1` |
| llama.cpp | `llama-server -m model.gguf --jinja -c 32768` | `http://127.0.0.1:8080/v1` |
| LM Studio | start the server in the Developer tab | `http://127.0.0.1:1234/v1` |
| vLLM | `vllm serve <model> --enable-auto-tool-choice` | `http://127.0.0.1:8000/v1` |
| colibri | `coli serve --model <dir>` | `http://127.0.0.1:8000/v1` |

```sh
vesper config set baseUrl http://127.0.0.1:11434/v1
vesper config set model qwen3-coder:30b        # optional: defaults to the server's first model
vesper config set contextWindow 32768          # match your server's context size
```

Then, in a project folder:

```sh
cd my-project
vesper
```

Run `/doctor` inside Vesper to check that the server answers and that tool calling works.

> **Tip:** Set `serverCommand` (for example `vesper config set serverCommand "ollama serve"`) and Vesper will start the server for you when it isn't running.

### Which models work well?

Agents need a model that is good at **tool calling**. Recent coding-tuned models with 14B+ parameters do well (Qwen-Coder, Qwen 3.x/4, Devstral, GPT-OSS, GLM). Very small models often make wrong tool calls. If tool calls fail, try `"toolCallFormat": "text"`, and give the model at least 16K of context.

## Using it

| Do this | To |
|---|---|
| type and press Enter | send a message |
| Shift+Enter, Alt+Enter, Ctrl+J or `\` then Enter | add a new line |
| `@src/app.ts` | attach a file (Tab completes paths) |
| `!git status` | run a command yourself; the model sees the output |
| `#always use pnpm` | save a note to AGENTS.md |
| `/btw is this safe?` | ask a side question while it works; it doesn't interrupt and isn't saved to the conversation |
| Esc | stop the model (or close a /btw answer) |
| Shift+Tab | switch permission mode |
| Ctrl+O | show or hide the model's thinking |
| Ctrl+T | show or hide the todo list |
| ↑ / ↓ | previous messages |
| mouse wheel, PgUp / PgDn | scroll the conversation |
| Drag / double-click | select and copy text (full-screen mode) |
| Ctrl+C twice | quit |

Type `/help` for every command.

### Project instructions

Vesper reads `AGENTS.md` (the shared standard used by many coding tools; `VESPER.md` and `CLAUDE.md` also work) from your project, and `~/.vesper/AGENTS.md` for your personal preferences. Run `/init` and the model will write one for your project.

### Command line

```sh
vesper "explain this repo"              # start with a first message
vesper -c                               # continue the last conversation here
vesper -r                               # pick an earlier conversation
vesper --plan "migrate to TypeScript"   # plan first, change later
vesper --auto                           # auto mode
vesper -p "summarize README.md"         # answer once, print, exit
git diff | vesper -p "review this"      # pipe input in
vesper -p "fix the lint errors" --allow "Bash(npm run lint:*)" --accept-edits
```

`vesper --help` lists every option.

## Documentation

- [Configuration](docs/configuration.md): every setting
- [Permissions and safety](docs/permissions.md): modes, rules, auto mode
- [Commands, skills, hooks and plugins](docs/plugins.md): extending Vesper
- [MCP servers](docs/mcp.md)
- [Contributing](CONTRIBUTING.md)

## How it works

```
src/
  cli.tsx            command line, startup (trust dialog, resume), print mode
  agent/agent.ts     the loop: model → tool calls → permission check → run → repeat
  agent/prompt.ts    system prompt, AGENTS.md loading
  agent/classifier.ts  auto mode's safety judge
  agent/compact.ts   keeping long conversations inside the context window
  llm/               OpenAI-compatible streaming client and parsers for <think>/<tool_call>
  tools/             Read, Edit, Write, Bash, Glob, Grep, LS, TodoWrite, WebFetch, ExitPlanMode
  permissions.ts     modes and rules
  hooks.ts, plugins.ts, mcp.ts, skills.ts, custom-commands.ts
  session.ts         saving and resuming conversations (~/.vesper/projects/)
  ui/                the Ink (React for terminals) interface
```

Vesper is an independent open-source project. Its feature set is inspired by agentic coding CLIs such as Claude Code, but it shares no code with them.

## License

[MIT](LICENSE)
