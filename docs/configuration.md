# Configuration

Vesper merges settings from these files. Later files win; permission rule lists are combined.

1. `~/.vesper/settings.json`: yours, for every project
2. `<project>/.vesper/settings.json`: shared with the project (commit it)
3. `<project>/.vesper/settings.local.json`: yours, for this project (git-ignored)
4. Command-line flags and environment variables (`VESPER_BASE_URL`, `VESPER_MODEL`, `VESPER_API_KEY`)

Project files (2 and 3) are only read if you trusted the folder.

Edit the user file by hand, or use `vesper config set <key> <value>` (dots reach inside objects: `vesper config set autoMode.classifier false`). `/config` inside Vesper shows the merged result. Set `VESPER_HOME` to keep everything somewhere other than `~/.vesper`.

## Example

```json
{
  "baseUrl": "http://127.0.0.1:11434/v1",
  "model": "qwen3-coder:30b",
  "contextWindow": 32768,
  "thinking": "medium",
  "serverCommand": "ollama serve",
  "permissions": {
    "allow": ["Bash(npm test:*)", "Bash(npm run lint:*)"],
    "deny": ["Bash(git push:*)", "Read(.env)"],
    "defaultMode": "acceptEdits"
  }
}
```

## All settings

| Key | Default | Meaning |
|---|---|---|
| `baseUrl` | `http://127.0.0.1:8000/v1` | The OpenAI-compatible server, ending in `/v1`. |
| `apiKey` | none | Sent as `Authorization: Bearer …` if set. |
| `model` | first model the server lists | Model name sent to the server. |
| `classifierModel` | `model` | A smaller, faster model for auto mode's safety judge. |
| `contextWindow` | `32768` | Your server's context size in tokens. Used for the context meter and auto-compact. |
| `maxTokens` | server default | Maximum tokens per answer. |
| `temperature` | server default | Sampling temperature. |
| `thinking` | `medium` | `off`, `low`, `medium`, `high` or `max`. |
| `thinkingParam` | `both` | How thinking levels are sent: `reasoning_effort`, `chat_template_kwargs` (`enable_thinking`, for llama.cpp/vLLM Qwen templates), `both`, or `none`. |
| `showThinking` | `true` | Show the model's thinking in the transcript (Ctrl+O toggles). |
| `fullscreen` | `true` | Take over the whole terminal like a full-screen app: the conversation scrolls inside (mouse wheel, PgUp/PgDn), the input bar stays at the bottom, and your terminal comes back as it was when you quit. Drag with the mouse to select and copy text (double-click copies a word). `false` (or `vesper --inline`) draws in the normal terminal instead. |
| `buddy` | `true` | The little star that sits on the input box and reacts to what Vesper is doing. `false` hides it. |
| `clearOnStart` | `true` | Inline mode only: start on a blank screen. What was on screen moves up into the scrollback, so nothing is lost. Only read from `~/.vesper/settings.json`. |
| `toolCallFormat` | `auto` | `native` (OpenAI tool calls), `text` (`<tool_call>` tags in the prompt) or `auto` (native, falling back to text if the server rejects tools). |
| `serverCommand` | none | Shell command that starts your model server; Vesper runs it if the server can't be reached. |
| `autoCompact` | `true` | Summarize the conversation when it gets near the context limit. |
| `autoCompactThreshold` | `0.8` | …at this fraction of `contextWindow`. |
| `permissions.allow` / `ask` / `deny` | `[]` | Rules; see [permissions.md](permissions.md). |
| `permissions.defaultMode` | `default` | Starting mode: `default`, `acceptEdits`, `plan` or `auto`. |
| `permissions.additionalDirectories` | `[]` | More folders Vesper may work in. |
| `autoMode.classifier` | `true` | Let the model judge unclear commands in auto mode (off = always ask). |
| `autoMode.safeCommands` | `[]` | Command prefixes treated as read-only, e.g. `"make check"`. |
| `hooks` | `{}` | See [plugins.md](plugins.md#hooks). |
| `mcpServers` | `{}` | See [mcp.md](mcp.md). |
| `enabledPlugins` | `{}` | `{"name": false}` turns a plugin off. |
| `statusLine.command` | none | A command whose first output line replaces the right side of the status bar. It gets JSON (model, mode, context use) on stdin. |
| `env` | `{}` | Extra environment variables for commands the model runs. |

## Files Vesper keeps

| Path | What |
|---|---|
| `~/.vesper/settings.json` | your settings |
| `~/.vesper/trusted-folders.json` | folders you trusted |
| `~/.vesper/projects/<folder>/<id>.jsonl` | saved conversations |
| `~/.vesper/history.jsonl` | your prompt history (↑) |
| `~/.vesper/AGENTS.md` | your personal instructions for every project |
| `~/.vesper/commands/`, `skills/`, `plugins/` | your commands, skills and plugins |
