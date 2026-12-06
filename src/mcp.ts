// MCP (Model Context Protocol) servers give the model extra tools: GitHub, databases,
// browsers… Configure them in settings.json under "mcpServers" or in a project .mcp.json:
//
//   "mcpServers": {
//     "files": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] },
//     "remote": { "type": "http", "url": "https://example.com/mcp" }
//   }
//
// Their tools show up as mcp__<server>__<tool>.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpServerConfig } from './config.js';
import type { AnyTool, ToolResult } from './tools/types.js';
import { truncateMiddle } from './tools/util.js';
import { VERSION } from './version.js';

export interface McpServerState {
  name: string;
  status: 'connecting' | 'connected' | 'failed' | 'disabled';
  error?: string;
  tools: AnyTool[];
  client?: Client;
}

export function mcpToolName(server: string, tool: string): string {
  return `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
}

export class McpManager {
  servers: McpServerState[] = [];

  async connectAll(configs: Record<string, McpServerConfig>, timeoutMs = 20_000): Promise<void> {
    await Promise.all(
      Object.entries(configs).map(async ([name, cfg]) => {
        const state: McpServerState = { name, status: cfg.disabled ? 'disabled' : 'connecting', tools: [] };
        this.servers.push(state);
        if (cfg.disabled) return;
        try {
          await withTimeout(this.connect(state, cfg), timeoutMs, `timed out after ${timeoutMs / 1000}s`);
          state.status = 'connected';
        } catch (e) {
          state.status = 'failed';
          state.error = (e as Error).message;
        }
      }),
    );
  }

  private async connect(state: McpServerState, cfg: McpServerConfig): Promise<void> {
    const client = new Client({ name: 'vesper', version: VERSION });
    const type = cfg.type ?? (cfg.url ? 'http' : 'stdio');
    if (type === 'stdio') {
      if (!cfg.command) throw new Error('no command set');
      await client.connect(
        new StdioClientTransport({
          command: cfg.command,
          args: cfg.args ?? [],
          env: { ...(process.env as Record<string, string>), ...cfg.env },
          stderr: 'ignore',
        }),
      );
    } else if (type === 'sse') {
      await client.connect(new SSEClientTransport(new URL(cfg.url!), { requestInit: { headers: cfg.headers } }));
    } else {
      await client.connect(new StreamableHTTPClientTransport(new URL(cfg.url!), { requestInit: { headers: cfg.headers } }));
    }
    state.client = client;
    const { tools } = await client.listTools();
    state.tools = tools.map((t) => this.wrap(state.name, client, t));
  }

  private wrap(server: string, client: Client, t: { name: string; description?: string; inputSchema: unknown; annotations?: { readOnlyHint?: boolean } }): AnyTool {
    return {
      name: mcpToolName(server, t.name),
      description: `[${server}] ${t.description ?? t.name}`.slice(0, 1024),
      parameters: (t.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
      kind: t.annotations?.readOnlyHint ? 'read' : 'external',
      label: (input: Record<string, unknown>) => {
        const args = JSON.stringify(input);
        return `${server}:${t.name}(${args.length > 60 ? args.slice(0, 57) + '…' : args})`;
      },
      async run(input: Record<string, unknown>, ctx): Promise<ToolResult> {
        try {
          const res = (await client.callTool({ name: t.name, arguments: input }, undefined, { signal: ctx.signal, timeout: 300_000 })) as {
            content?: { type: string; text?: string }[];
            isError?: boolean;
            structuredContent?: unknown;
          };
          const text = (res.content ?? [])
            .map((c) => (c.type === 'text' ? c.text : `[${c.type} content]`))
            .join('\n') || (res.structuredContent ? JSON.stringify(res.structuredContent, null, 2) : '(no output)');
          return { output: truncateMiddle(text, 30_000), isError: !!res.isError, summary: text.split('\n')[0].slice(0, 100) };
        } catch (e) {
          return { output: `MCP call failed: ${(e as Error).message}`, isError: true };
        }
      },
    };
  }

  tools(): AnyTool[] {
    return this.servers.flatMap((s) => s.tools);
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.servers.map((s) => s.client?.close().catch(() => {})));
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(msg)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
