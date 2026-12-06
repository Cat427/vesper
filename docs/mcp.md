# MCP servers

[MCP](https://modelcontextprotocol.io) servers give the model extra tools: GitHub, databases, browsers, documentation search and more. Vesper connects to them at startup and offers their tools to the model as `mcp__<server>__<tool>`.

## Configure

In `~/.vesper/settings.json` (for you) or `.mcp.json` in a trusted project (shared):

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/me/notes"]
    },
    "github": {
      "command": "github-mcp-server",
      "args": ["stdio"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "…" }
    },
    "docs": {
      "type": "http",
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer …" }
    },
    "old-server": { "command": "x", "disabled": true }
  }
}
```

- **stdio** (default): `command`, `args`, `env`
- **http** (streamable HTTP): `"type": "http"`, `url`, `headers`
- **sse** (older servers): `"type": "sse"`, `url`, `headers`

`/mcp` shows each server's status and tools; `/doctor` reports failures.

## Permissions

MCP tools ask before running, unless the server marks a tool read-only. Allow them with rules:

```json
{ "permissions": { "allow": ["mcp__filesystem__*", "mcp__github__get_issue"] } }
```

In auto mode the safety judge decides about MCP tools that aren't allowed by a rule.

## Small context windows

Every tool's description takes up context. Big servers can add thousands of tokens; check with `/context` and disable servers you don't need.
