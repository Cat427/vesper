# Configuration

Hearth merges settings from these files. Later files win; permission rule lists are combined.

1. `~/.hearth/settings.json`: yours, for every project
2. `<project>/.hearth/settings.json`: shared with the project (commit it)
3. `<project>/.hearth/settings.local.json`: yours, for this project (git-ignored)
4. Command-line flags and environment variables (`HEARTH_BASE_URL`, `HEARTH_MODEL`, `HEARTH_API_KEY`)

Project files (2 and 3) are only read if you trusted the folder.

Edit the user file by hand, or use `hearth config set <key> <value>` (dots reach inside objects: `hearth config set autoMode.classifier false`). `/config` inside Hearth shows the merged result. Set `HEARTH_HOME` to keep everything somewhere other than `~/.hearth`.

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
| `toolCallFormat` | `auto` | `native` (OpenAI tool calls), `text` (`<tool_call>` tags in the prompt) or `auto` (native, falling back to text if the server rejects tools). |
| `serverCommand` | none | Shell command that starts your model server; Hearth runs it if the server can't be reached. |
| `autoCompact` | `true` | Summarize the conversation when it gets near the context limit. |
| `autoCompactThreshold` | `0.8` | …at this fraction of `contextWindow`. |
| `permissions.allow` / `ask` / `deny` | `[]` | Rules; see [permissions.md](permissions.md). |
| `permissions.defaultMode` | `default` | Starting mode: `default`, `acceptEdits`, `plan` or `auto`. |
| `permissions.additionalDirectories` | `[]` | More folders Hearth may work in. |
| `autoMode.classifier` | `true` | Let the model judge unclear commands in auto mode (off = always ask). |
| `autoMode.safeCommands` | `[]` | Command prefixes treated as read-only, e.g. `"make check"`. |
| `hooks` | `{}` | See [plugins.md](plugins.md#hooks). |
| `mcpServers` | `{}` | See [mcp.md](mcp.md). |
| `enabledPlugins` | `{}` | `{"name": false}` turns a plugin off. |
| `statusLine.command` | none | A command whose first output line replaces the right side of the status bar. It gets JSON (model, mode, context use) on stdin. |
| `env` | `{}` | Extra environment variables for commands the model runs. |

## Files Hearth keeps

| Path | What |
|---|---|
| `~/.hearth/settings.json` | your settings |
| `~/.hearth/trusted-folders.json` | folders you trusted |
| `~/.hearth/projects/<folder>/<id>.jsonl` | saved conversations |
| `~/.hearth/history.jsonl` | your prompt history (↑) |
| `~/.hearth/AGENTS.md` | your personal instructions for every project |
| `~/.hearth/commands/`, `skills/`, `plugins/` | your commands, skills and plugins |
