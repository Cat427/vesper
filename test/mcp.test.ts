import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/config.js';
import { McpManager } from '../src/mcp.js';

const mgr = new McpManager();
afterAll(() => mgr.closeAll());

describe('MCP', () => {
  it('connects to a stdio server and calls its tool', async () => {
    await mgr.connectAll({
      calc: { command: process.execPath, args: [path.resolve('test/mcp-server.mjs')] },
      broken: { command: 'definitely-not-a-real-command-xyz' },
      off: { command: 'x', disabled: true },
    });
    const byName = Object.fromEntries(mgr.servers.map((s) => [s.name, s.status]));
    expect(byName).toEqual({ calc: 'connected', broken: 'failed', off: 'disabled' });
    const tool = mgr.tools().find((t) => t.name === 'mcp__calc__add')!;
    expect(tool.kind).toBe('external');
    const r = await tool.run({ a: 2, b: 40 }, {
      cwd: '.', shellCwd: '.', settings: DEFAULT_SETTINGS, signal: new AbortController().signal, readFiles: new Map(), todos: [], setTodos() {},
    });
    expect(r.output).toBe('42');
  }, 30_000);
});
