# Extending Vesper: commands, skills, hooks and plugins

All of these are plain files. Put them in `~/.vesper/` for yourself, in `<project>/.vesper/` to share them with a project, or bundle them in a plugin. A complete example is in [`examples/plugins/hello-vesper`](../examples/plugins/hello-vesper).

## Slash commands

A markdown file in `commands/` becomes a slash command named after the file: `~/.vesper/commands/review.md` is `/review`, and `commands/git/log.md` is `/git:log`.

```markdown
---
description: Review uncommitted changes
argument-hint: [what to focus on]
---
Review my uncommitted changes. Focus on $ARGUMENTS.

!`git diff HEAD`
```

- `$ARGUMENTS` is everything typed after the command; `$1` … `$9` are single words (quotes group words).
- `` !`command` `` is replaced by the command's output before the prompt is sent.
- If the file doesn't use `$ARGUMENTS`, the arguments are added at the end.

## Skills

A skill is a folder with a `SKILL.md`. The model sees each skill's name and description, and loads the full instructions with the `Skill` tool when a task matches. Skills cost almost no context until they're used.

```markdown
---
name: commit-message
description: Write a git commit message for the current changes in the project's style.
---
1. Run `git diff --staged` and `git log --oneline -10`.
2. …
```

Other files in the skill's folder (scripts, templates) can be referenced from the instructions; the model is told where the folder is.

## Hooks

Hooks run your shell commands at points in the agent's work. Configure them in `settings.json` under `hooks`, or in a plugin's `hooks/hooks.json`:

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "npx prettier --write \"$(jq -r .tool_input.file_path)\"" }] }
    ],
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "~/.vesper/guard.sh", "timeout": 10 }] }
    ]
  }
}
```

| Event | When | Matcher |
|---|---|---|
| `SessionStart` | Vesper starts | — |
| `UserPromptSubmit` | you send a message | — |
| `PreToolUse` | before a tool runs (before the permission check) | tool name (regex) |
| `PostToolUse` | after a tool ran | tool name (regex) |
| `Stop` | the model finished its answer | — |
| `PreCompact` | before the conversation is summarized | — |

The hook gets a JSON object on **stdin**: `hook_event_name`, `session_id`, `cwd`, and depending on the event `prompt`, `tool_name`, `tool_input`, `tool_response`, `last_message`. `VESPER_PROJECT_DIR` is set too.

What the hook's result does:

| Exit code | Effect |
|---|---|
| `0` | Carry on. For `UserPromptSubmit`, `SessionStart` and `PostToolUse`, stdout is added to the conversation as context. |
| `2` | **Block.** stderr is the reason. A blocked `PreToolUse` doesn't run the tool and tells the model why. A blocked `Stop` sends the reason to the model and makes it keep working (useful for "tests must pass"). A blocked `UserPromptSubmit` drops the message. |
| other | A warning is shown; work carries on. |

A hook can print JSON instead: `{"decision": "block", "reason": "…"}`, or for `PreToolUse` `{"permissionDecision": "allow" | "deny" | "ask", "reason": "…"}` to skip or force the permission prompt.

Example guard that blocks `rm -rf`:

```sh
#!/bin/sh
if jq -r .tool_input.command | grep -q 'rm -rf'; then
  echo "Use trash-put instead of rm -rf" >&2
  exit 2
fi
```

## JavaScript tools

Plugins can add tools written in JavaScript. Each `.js`/`.mjs` file in a plugin's `tools/` folder exports a tool, a list of tools, or a function returning them:

```js
export default {
  name: 'WordCount',
  description: 'Count the words in a text file.',
  kind: 'read', // 'read' runs without asking; anything else asks like a command
  parameters: {
    type: 'object',
    properties: { file_path: { type: 'string' } },
    required: ['file_path'],
  },
  label: (input) => `WordCount(${input.file_path})`,
  async run(input, ctx) {
    // ctx.cwd, ctx.signal (aborted on Esc), ctx.settings
    return { output: 'text for the model', summary: 'short line for the transcript', isError: false };
  },
};
```

## Plugins

A plugin is a folder with any of the above:

```
my-plugin/
  plugin.json          {"name": "my-plugin", "version": "1.0.0", "description": "…"}
  commands/*.md
  skills/*/SKILL.md
  hooks/hooks.json
  .mcp.json            {"mcpServers": {…}}
  tools/*.mjs
```

In hook and MCP commands, `${VESPER_PLUGIN_ROOT}` is the plugin's folder. Plugins in Claude Code's layout (`.claude-plugin/plugin.json`, `${CLAUDE_PLUGIN_ROOT}`) work too; their commands, skills, hooks and MCP servers load. Their agents don't.

```sh
vesper plugin install owner/repo           # from GitHub
vesper plugin install https://…/x.git     # any git URL
vesper plugin install ./my-plugin         # a local folder (linked, so edits apply at once)
vesper plugin list
vesper plugin disable my-plugin
vesper plugin remove my-plugin
```

Inside Vesper, `/plugin` does the same. Restart Vesper after installing.

> **Plugins run code on your computer.** Read a plugin before installing it, as you would any script from the internet.
