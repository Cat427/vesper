import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, type AgentEvents, type PermissionAnswer } from '../src/agent/agent.js';
import { askBtw } from '../src/agent/btw.js';
import { buildSystemPrompt } from '../src/agent/prompt.js';
import { DEFAULT_SETTINGS, type PermissionMode, type Settings } from '../src/config.js';
import { Hooks } from '../src/hooks.js';
import type { Message } from '../src/llm/types.js';
import { Permissions } from '../src/permissions.js';
import { Session, listSessions, loadSession } from '../src/session.js';
import { BUILTIN_TOOLS } from '../src/tools/index.js';
import { startFakeServer, type FakeServer, type Reply } from './fake-server.js';

let dir: string;
let home: string;
let server: FakeServer | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vesper-agent-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'vesper-home-'));
  process.env.VESPER_HOME = home;
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'line one\nline two\n');
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

interface Recorded {
  text: string;
  reasoning: string;
  tools: { label: string; isError?: boolean; denied?: boolean; output: string }[];
  notices: string[];
  asked: string[];
}

async function setup(replies: Reply[] | ((req: Record<string, unknown>) => Reply), opts: { mode?: PermissionMode; answer?: PermissionAnswer; settings?: Partial<Settings> } = {}) {
  server = await startFakeServer(replies);
  const settings: Settings = { ...structuredClone(DEFAULT_SETTINGS), baseUrl: server.url, model: 'fake-model', ...opts.settings };
  const rec: Recorded = { text: '', reasoning: '', tools: [], notices: [], asked: [] };
  const events: AgentEvents = {
    onText: (t) => (rec.text += t),
    onReasoning: (t) => (rec.reasoning += t),
    onToolEnd: (c, r) => rec.tools.push({ label: c.label, isError: r.isError, denied: r.denied, output: r.output }),
    onNotice: (_l, t) => rec.notices.push(t),
    askPermission: async (req) => {
      rec.asked.push(req.label);
      return opts.answer ?? { allow: true };
    },
    approvePlan: async () => 'acceptEdits',
  };
  const permissions = new Permissions(settings, dir, opts.mode);
  const session = new Session(dir);
  const agent: Agent = new Agent({
    settings,
    cwd: dir,
    session,
    permissions,
    hooks: new Hooks({}, dir, () => session.id),
    tools: BUILTIN_TOOLS,
    events,
    systemPrompt: (textTools) => buildSystemPrompt({ cwd: dir, tools: BUILTIN_TOOLS, skills: [], memory: [], mode: permissions.mode, model: 'fake-model', textTools, extraDirs: [] }),
  });
  return { agent, rec, server: server! };
}

const msgs = (req: Record<string, unknown>) => req.messages as Message[];

describe('agent loop', () => {
  it('streams an answer with thinking and saves the session', async () => {
    const { agent, rec, server } = await setup([{ reasoning: 'Let me think.', text: 'Hello **there**.', usage: { prompt_tokens: 120, completion_tokens: 8 } }]);
    await agent.runTurn('hi');
    expect(rec.text).toBe('Hello **there**.');
    expect(rec.reasoning).toBe('Let me think.');
    expect(agent.contextTokens).toBe(128);
    expect(server.requests[0].reasoning_effort).toBe('medium');
    expect(server.requests[0].chat_template_kwargs).toEqual({ enable_thinking: true });
    const sessions = listSessions(dir);
    expect(sessions).toHaveLength(1);
    expect(loadSession(sessions[0].file).messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('runs tools and sends results back', async () => {
    const { agent, rec, server } = await setup([{ text: 'Reading.', toolCalls: [{ name: 'Read', args: { file_path: 'notes.txt' } }] }, { text: 'It has two lines.' }]);
    await agent.runTurn('what is in notes.txt?');
    expect(rec.tools[0].label).toBe('Read(notes.txt)');
    const second = msgs(server.requests[1]);
    const toolMsg = second.find((m) => m.role === 'tool') as Extract<Message, { role: 'tool' }>;
    expect(toolMsg.content).toContain('line two');
    expect(rec.asked).toEqual([]); // reads never ask
  });

  it('asks before editing and stops when refused', async () => {
    const { agent, rec, server } = await setup(
      [
        { toolCalls: [{ name: 'Read', args: { file_path: 'notes.txt' } }] },
        { toolCalls: [{ name: 'Edit', args: { file_path: 'notes.txt', old_string: 'one', new_string: 'ONE' } }] },
        { text: 'should not get here' },
      ],
      { answer: { allow: false } },
    );
    await agent.runTurn('change it');
    expect(rec.asked).toEqual(['Edit(notes.txt)']);
    expect(rec.tools[1].denied).toBe(true);
    expect(server.requests).toHaveLength(2);
    expect(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8')).toContain('line one');
  });

  it('feeds refusal feedback back to the model', async () => {
    const { agent, server } = await setup(
      [{ toolCalls: [{ name: 'Bash', args: { command: 'npm publish' } }] }, { text: 'OK, I will not publish.' }],
      { answer: { allow: false, feedback: 'do not publish, just build' } },
    );
    await agent.runTurn('ship it');
    const toolMsg = msgs(server.requests[1]).find((m) => m.role === 'tool');
    expect(toolMsg?.content).toContain('do not publish, just build');
  });

  it('tells the model only where the mode ended up, once', async () => {
    const { agent } = await setup([{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }]);
    const lastUser = () => agent.messages.filter((m) => m.role === 'user').at(-1)!.content as string;
    // Shift+Tab around the cycle three times, ending in auto
    for (let i = 0; i < 3; i++) for (const m of ['acceptEdits', 'plan', 'auto', 'default'] as const) agent.setMode(m);
    agent.setMode('auto');
    await agent.runTurn('one');
    expect(lastUser()).not.toMatch(/Plan mode/); // never told it was on, so nothing to say
    agent.setMode('plan');
    agent.setMode('auto');
    agent.setMode('plan');
    await agent.runTurn('two');
    expect(lastUser().match(/Plan mode/g)).toEqual(['Plan mode']);
    expect(lastUser()).toMatch(/Plan mode is ON/);
    agent.setMode('auto');
    await agent.runTurn('three');
    expect(lastUser().match(/Plan mode/g)).toEqual(['Plan mode']);
    expect(lastUser()).toMatch(/Plan mode is OFF/);
    await agent.runTurn('four');
    expect(lastUser()).not.toMatch(/Plan mode/);
  });

  it('plan mode blocks edits until the plan is approved', async () => {
    const { agent, rec } = await setup(
      [
        { toolCalls: [{ name: 'Write', args: { file_path: 'x.txt', content: 'x' } }] },
        { toolCalls: [{ name: 'ExitPlanMode', args: { plan: '1. write x.txt' } }] },
        { toolCalls: [{ name: 'Write', args: { file_path: 'x.txt', content: 'x' } }] },
        { text: 'Done.' },
      ],
      { mode: 'plan' },
    );
    await agent.runTurn('make x.txt');
    expect(rec.tools[0].denied).toBe(true);
    expect(rec.tools[0].output).toMatch(/plan mode/);
    expect(agent.permissions.mode).toBe('acceptEdits');
    expect(rec.tools[2].isError).toBeFalsy();
    expect(fs.existsSync(path.join(dir, 'x.txt'))).toBe(true);
  });

  it('falls back to text tool calls when the server rejects tools', async () => {
    const { agent, rec, server } = await setup([
      { status: 400, body: '{"error":"tools are not supported by this model"}' },
      { text: 'Let me read.\n<tool_call>\n{"name": "Read", "arguments": {"file_path": "notes.txt"}}\n</tool_call>' },
      { text: 'Two lines.' },
    ]);
    await agent.runTurn('read notes');
    expect(agent.textTools).toBe(true);
    expect(server.requests[1].tools).toBeUndefined();
    expect(msgs(server.requests[1])[0].content).toContain('<tool_call>');
    expect(rec.tools[0].label).toBe('Read(notes.txt)');
    expect(rec.text).not.toContain('<tool_call>');
    const last = msgs(server.requests[2]);
    expect(last[last.length - 1].content).toContain('<tool_response name="Read">');
  });

  it('ultrathink raises thinking for one turn', async () => {
    const { agent, server } = await setup([{ text: 'a' }, { text: 'b' }], { settings: { thinking: 'low' } });
    await agent.runTurn('ultrathink about this');
    await agent.runTurn('and now normally');
    expect(server.requests[0].reasoning_effort).toBe('xhigh');
    expect(server.requests[1].reasoning_effort).toBe('low');
  });

  it('auto mode asks the classifier about unclear commands', async () => {
    const { agent, rec, server } = await setup((req) => {
      const m = msgs(req);
      if (String(m[0].content).startsWith('You are a safety check')) return { text: '{"decision": "allow", "reason": "running tests is expected"}' };
      const n = m.filter((x) => x.role === 'tool').length;
      return n === 0 ? { toolCalls: [{ name: 'Bash', args: { command: 'touch made.txt && echo done' } }] } : { text: 'Tests ran.' };
    }, { mode: 'auto' });
    await agent.runTurn('run the tests');
    expect(rec.asked).toEqual([]);
    expect(rec.tools[0].output).toContain('done');
    expect(server.requests.some((r) => String(msgs(r)[0].content).startsWith('You are a safety check'))).toBe(true);
    expect(server.requests.find((r) => String(msgs(r)[0].content).startsWith('You are a safety check'))?.reasoning_effort).toBe('none');
  });

  it('can be interrupted and leaves a valid history', async () => {
    const { agent } = await setup([{ toolCalls: [{ name: 'Bash', args: { command: 'sleep 10' } }] }], { mode: 'yolo' });
    const p = agent.runTurn('wait');
    setTimeout(() => agent.interrupt(), 500);
    await expect(p).rejects.toThrow(/Interrupted/);
    const roles = agent.messages.map((m) => m.role);
    expect(roles[roles.length - 1]).toBe('assistant');
    expect(roles).toContain('tool');
  });

  it('compacts the conversation', async () => {
    const { agent } = await setup([{ text: 'first answer' }, { text: '## Summary\nUser said hi.' }]);
    await agent.runTurn('hi');
    const summary = await agent.compact();
    expect(summary).toContain('User said hi');
    expect(agent.messages[0].content).toContain('compacted');
    expect(agent.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('attaches @mentioned files', async () => {
    const { agent, server } = await setup([{ text: 'ok' }]);
    await agent.runTurn('look at @notes.txt please');
    const user = msgs(server.requests[0]).find((m) => m.role === 'user');
    expect(user?.content).toContain('<file path="notes.txt">');
    expect(user?.content).toContain('line two');
  });

  it('PreToolUse hook can block a tool', async () => {
    server = await startFakeServer([{ toolCalls: [{ name: 'Bash', args: { command: 'echo hi' } }] }, { text: 'blocked, fine' }]);
    const settings: Settings = { ...structuredClone(DEFAULT_SETTINGS), baseUrl: server.url, model: 'm' };
    const session = new Session(dir);
    const blocked: string[] = [];
    const agent = new Agent({
      settings,
      cwd: dir,
      session,
      permissions: new Permissions(settings, dir, 'yolo'),
      hooks: new Hooks({ PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo "no shell today" >&2; exit 2' }] }] }, dir, () => session.id),
      tools: BUILTIN_TOOLS,
      events: { askPermission: async () => ({ allow: true }), onToolEnd: (_c, r) => blocked.push(r.output) },
      systemPrompt: () => 'sys',
    });
    await agent.runTurn('say hi');
    expect(blocked[0]).toContain('no shell today');
  });
});

describe('print mode (built CLI)', () => {
  it('answers and prints JSON', async () => {
    const cli = path.resolve('dist/cli.js');
    if (!fs.existsSync(cli)) return; // run `npm run build` first
    server = await startFakeServer([{ text: 'The answer is 4.' }]);
    // spawnSync blocks the event loop, so run the CLI asynchronously.
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, [cli, '-p', 'what is 2+2', '-u', server.url, '-m', 'fake', '--output-format', 'json'], {
      cwd: dir,
      env: { ...process.env, VESPER_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (b) => (out += b));
    const code = await new Promise((r) => child.on('close', r));
    expect(code).toBe(0);
    const result = JSON.parse(out.trim().split('\n').pop()!);
    expect(result).toMatchObject({ type: 'result', ok: true, result: 'The answer is 4.' });
  });
});

describe('/btw', () => {
  it('answers from the conversation without adding to it', async () => {
    const { agent, server } = await setup((req) => {
      const m = msgs(req);
      if (String(m[0].content).startsWith('You answer a quick side question')) return { text: 'It is a notes file.' };
      return m.some((x) => x.role === 'tool') ? { text: 'Done reading.' } : { toolCalls: [{ name: 'Read', args: { file_path: 'notes.txt' } }] };
    });
    await agent.runTurn('read notes.txt');
    const before = agent.messages.length;
    let streamed = '';
    const answer = await askBtw(agent.client, agent.messages, 'what kind of file is it?', 32768, (t) => (streamed += t), new AbortController().signal);
    expect(answer).toBe('It is a notes file.');
    expect(streamed).toBe(answer);
    expect(agent.messages.length).toBe(before);
    const btwReq = server.requests[server.requests.length - 1];
    expect(btwReq.tools).toBeUndefined();
    const prompt = String(msgs(btwReq)[1].content);
    expect(prompt).toContain('line two'); // saw the tool result from the conversation
    expect(prompt).toContain('My side question: what kind of file is it?');
  });
});
