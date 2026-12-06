import fs from 'node:fs';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { render } from 'ink';
import React from 'react';
import { Agent } from './agent/agent.js';
import type { AgentEvents } from './agent/agent.js';
import { buildSystemPrompt, loadMemory } from './agent/prompt.js';
import type { PermissionMode, Settings, ThinkingLevel } from './config.js';
import { PERMISSION_MODES, THINKING_LEVELS, directoryWarnings, isTrusted, loadSettings, readJson, trustFolder, userSettingsPath, writeJson } from './config.js';
import { Hooks } from './hooks.js';
import { ServerUnreachableError } from './llm/client.js';
import { McpManager } from './mcp.js';
import { Permissions } from './permissions.js';
import { installPlugin, listPlugins, loadExtensions, removePlugin } from './plugins.js';
import { Session, findSession, listSessions, loadSession } from './session.js';
import { makeSkillTool } from './skills.js';
import { BUILTIN_TOOLS } from './tools/index.js';
import type { AnyTool } from './tools/types.js';
import { App } from './ui/App.js';
import type { Item } from './ui/items.js';
import { itemId } from './ui/items.js';
import type { TrustChoice } from './ui/Startup.js';
import { ResumePicker, TrustDialog } from './ui/Startup.js';
import { loadHistory, transcriptToItems } from './ui/support.js';
import { pickTagline } from './ui/taglines.js';
import { VERSION } from './version.js';

const HELP = `Vesper ${VERSION}: a coding agent for local AI models

Usage:
  vesper [prompt]                 start a conversation (optionally with a first message)
  vesper -p "prompt"              answer once and exit (for scripts; reads extra input from a pipe)
  vesper -c                       continue the last conversation in this folder
  vesper -r [id]                  resume a conversation (shows a list without an id)
  vesper plugin <list|install|remove|enable|disable> [name]
  vesper config <get|set|unset> [key] [value]

Options:
  -m, --model <name>              model name on your server
  -u, --base-url <url>            OpenAI-compatible server, e.g. http://127.0.0.1:11434/v1 (Ollama)
      --api-key <key>             API key, if your server needs one
  -t, --think <level>             off | low | medium | high | max
      --mode <mode>               default | acceptEdits | plan | auto
      --plan / --auto / --accept-edits   shortcuts for --mode
      --yolo                      skip all permission checks (dangerous)
      --add-dir <path>            also allow work in this folder (repeatable)
      --allow <rule>              allow a tool, e.g. "Bash(npm test:*)" (repeatable)
      --deny <rule>               block a tool (repeatable)
      --context-window <tokens>   your server's context size
      --output-format <fmt>       with -p: text | json | stream-json
      --trust                     trust this folder without asking
      --inline                    draw in the normal terminal instead of full screen
  -v, --version
  -h, --help

Settings live in ~/.vesper/settings.json; see docs/configuration.md.`;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === 'plugin' || argv[0] === 'plugins') return pluginCommand(argv.slice(1));
  if (argv[0] === 'config') return configCommand(argv.slice(1));

  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      print: { type: 'boolean', short: 'p' },
      continue: { type: 'boolean', short: 'c' },
      resume: { type: 'boolean', short: 'r' },
      model: { type: 'string', short: 'm' },
      'base-url': { type: 'string', short: 'u' },
      'api-key': { type: 'string' },
      think: { type: 'string', short: 't' },
      mode: { type: 'string' },
      'permission-mode': { type: 'string' },
      plan: { type: 'boolean' },
      auto: { type: 'boolean' },
      'accept-edits': { type: 'boolean' },
      yolo: { type: 'boolean' },
      'dangerously-skip-permissions': { type: 'boolean' },
      'add-dir': { type: 'string', multiple: true },
      allow: { type: 'string', multiple: true },
      'allowed-tools': { type: 'string', multiple: true },
      deny: { type: 'string', multiple: true },
      'disallowed-tools': { type: 'string', multiple: true },
      'context-window': { type: 'string' },
      'output-format': { type: 'string' },
      trust: { type: 'boolean' },
      inline: { type: 'boolean' },
      fullscreen: { type: 'boolean' },
      version: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return void console.log(HELP);
  if (values.version) return void console.log(VERSION);

  const cwd = process.cwd();
  const printMode = !!values.print || !process.stdout.isTTY;
  const yolo = !!(values.yolo || values['dangerously-skip-permissions']);

  // With --resume, the first positional may be a session id.
  let resumeId: string | undefined;
  if (values.resume && positionals[0] && findSession(cwd, positionals[0])) resumeId = positionals.shift();
  let prompt = positionals.join(' ').trim();
  if (printMode && !process.stdin.isTTY) {
    // With a prompt on the command line, stdin is optional extra input: don't wait forever
    // on a pipe nobody writes to (common when another program starts Vesper).
    const piped = (await readStdin(prompt ? 300 : undefined)).trim();
    if (piped) prompt = prompt ? `${prompt}\n\n${piped}` : piped;
  }

  // Start on a blank screen, like a full-screen app, but keep what was there: scroll it up
  // into the scrollback instead of erasing it. (Read from the user file only: project settings
  // aren't trusted yet at this point.)
  const early = readJson<{ clearOnStart?: boolean; fullscreen?: boolean }>(userSettingsPath()) ?? {};
  const fullscreen = !printMode && !!process.stdout.isTTY && (values.fullscreen || (!values.inline && early.fullscreen !== false));
  if (!printMode && !fullscreen && process.stdout.isTTY && early.clearOnStart !== false) {
    process.stdout.write('\n'.repeat(process.stdout.rows ?? 24) + '\x1b[H\x1b[2J');
  }

  // ---------------------------------------------------------- trust
  const warnings = directoryWarnings(cwd);
  let trusted = isTrusted(cwd) || !!values.trust;
  if (values.trust) trustFolder(cwd);
  if (!trusted && !printMode) {
    const choice = await ask<TrustChoice>((done) => <TrustDialog cwd={cwd} warnings={warnings} onDone={done} />, fullscreen);
    if (choice === 'no') process.exit(0);
    if (choice === 'always') trustFolder(cwd);
    trusted = true;
  }

  // ---------------------------------------------------------- settings
  const overrides: Omit<Partial<Settings>, 'permissions'> & { permissions?: Partial<Settings['permissions']> } = {};
  if (values.model) overrides.model = values.model;
  if (values['base-url']) overrides.baseUrl = values['base-url'];
  if (values['api-key']) overrides.apiKey = values['api-key'];
  if (values['context-window']) overrides.contextWindow = Number(values['context-window']);
  if (values.think) {
    if (!THINKING_LEVELS.includes(values.think as ThinkingLevel)) fail(`--think must be one of: ${THINKING_LEVELS.join(', ')}`);
    overrides.thinking = values.think as ThinkingLevel;
  }
  const splitRules = (xs?: string[]) => (xs ?? []).flatMap((x) => x.split(/,(?![^(]*\))/)).map((x) => x.trim()).filter(Boolean);
  overrides.permissions = {
    allow: splitRules([...(values.allow ?? []), ...(values['allowed-tools'] ?? [])]),
    deny: splitRules([...(values.deny ?? []), ...(values['disallowed-tools'] ?? [])]),
    additionalDirectories: values['add-dir'] ?? [],
  };
  const loaded = loadSettings(cwd, trusted, overrides as Partial<Settings>);
  const settings = loaded.settings;

  let mode: PermissionMode | undefined = (values.mode ?? values['permission-mode']) as PermissionMode | undefined;
  if (values.plan) mode = 'plan';
  if (values.auto) mode = 'auto';
  if (values['accept-edits']) mode = 'acceptEdits';
  if (yolo) mode = 'yolo';
  if (mode && mode !== 'yolo' && !PERMISSION_MODES.includes(mode)) fail(`--mode must be one of: ${PERMISSION_MODES.join(', ')}`);

  // ---------------------------------------------------------- extensions
  const ext = await loadExtensions(cwd, trusted, settings);
  const mcp = new McpManager();
  if (Object.keys(ext.mcpServers).length) {
    if (!printMode) process.stderr.write('Connecting to MCP servers…\r');
    await mcp.connectAll(ext.mcpServers);
    if (!printMode) process.stderr.write('\x1b[2K');
  }
  const tools: AnyTool[] = [...BUILTIN_TOOLS, ...ext.tools, ...mcp.tools()];
  if (ext.skills.length) tools.push(makeSkillTool(ext.skills));

  // ---------------------------------------------------------- session
  let session: Session;
  let resumed: ReturnType<typeof loadSession> | undefined;
  if (values.continue) {
    const last = listSessions(cwd)[0];
    if (last) resumed = loadSession(last.file);
  } else if (values.resume) {
    const target = resumeId ? findSession(cwd, resumeId) : undefined;
    if (target) resumed = loadSession(target.file);
    else if (!printMode) {
      const sessions = listSessions(cwd);
      if (sessions.length) {
        const file = await ask<string | undefined>((done) => <ResumePicker sessions={sessions} onDone={done} />, fullscreen);
        if (file) resumed = loadSession(file);
      } else console.error('No earlier conversations in this folder; starting a new one.');
    }
  }
  session = new Session(cwd, resumed?.id);

  const permissions = new Permissions(settings, cwd, mode);
  const hooks = new Hooks(ext.hooks, cwd, () => agent.session.id);
  const events: AgentEvents = { askPermission: async () => ({ allow: false }) };
  const agent: Agent = new Agent({
    settings,
    cwd,
    session,
    permissions,
    hooks,
    tools,
    events,
    systemPrompt: (textTools) =>
      buildSystemPrompt({
        cwd,
        tools: agent.tools,
        skills: ext.skills,
        memory: loadMemory(cwd),
        mode: agent.permissions.mode,
        model: settings.model ?? 'unknown',
        textTools,
        extraDirs: permissions.extraDirs,
      }),
  });
  if (resumed) agent.loadMessages(resumed.messages);
  if (mode === 'plan') agent.note('Plan mode is ON. Do not change anything: explore with read-only tools, then call ExitPlanMode with your plan.');

  if (hooks.has('SessionStart')) {
    const h = await hooks.run('SessionStart', { source: resumed ? 'resume' : 'startup' });
    if (h.context) agent.note(h.context);
  }

  if (printMode) return printRun(agent, prompt, (values['output-format'] as string) ?? 'text', mcp);

  // ---------------------------------------------------------- interactive
  const bannerLines: { text: string; level?: 'warn' | 'info' }[] = [];
  for (const w of warnings) bannerLines.push({ text: w.text, level: w.level });
  if (yolo) bannerLines.push({ level: 'warn', text: 'yolo mode: every command and edit runs without asking. Only use this in a throwaway folder or container.' });
  for (const e of [...loaded.errors, ...ext.errors]) bannerLines.push({ level: 'warn', text: e });
  for (const s of mcp.servers.filter((x) => x.status === 'failed')) bannerLines.push({ level: 'warn', text: `MCP server ${s.name} failed: ${s.error}` });
  if (!fs.existsSync(userSettingsPath())) {
    bannerLines.push({ text: `No settings yet; using ${settings.baseUrl}. Run \`vesper config set baseUrl <url>\` to point at your server.` });
  }
  bannerLines.push({ text: '/help for commands · shift+tab to switch modes · esc to interrupt' });
  const banner: Item = {
    kind: 'banner',
    tagline: pickTagline(),
    id: itemId(),
    title: `Vesper ${VERSION}`,
    subtitle: `${settings.model || 'model from server'} @ ${settings.baseUrl.replace(/^https?:\/\//, '')}\n${cwd.startsWith(os.homedir()) ? '~' + cwd.slice(os.homedir().length) : cwd}`,
    lines: bannerLines,
  };
  const initialItems: Item[] = [banner];
  if (resumed) initialItems.push(...transcriptToItems(resumed.transcript, resumed.toolResults, tools));

  let exiting = false;
  // Stop the terminal from echoing input before Ink takes over: Ink asks the terminal whether it
  // supports the kitty keyboard protocol, and a fast answer would otherwise be printed as ^[[?0u.
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  const instance = render(
    <App
      agent={agent}
      cwd={cwd}
      trusted={trusted}
      extensions={ext}
      mcp={mcp}
      hooks={hooks}
      settingsSources={loaded.sources}
      initialItems={initialItems}
      initialPrompt={prompt || undefined}
      history={loadHistory(cwd)}
      allowYolo={yolo}
      fullscreen={fullscreen}
      clearInk={() => instance.clear()}
      onExit={() => {
        exiting = true;
      }}
    />,
    { exitOnCtrlC: false, kittyKeyboard: { mode: 'auto' }, alternateScreen: fullscreen },
  );
  await instance.waitUntilExit();
  if (exiting && agent.messages.length) {
    console.log(`\nResume this conversation with: vesper --resume ${agent.session.id.slice(0, 8)}`);
  }
  process.exit(0);
}

/** Show one Ink component until it calls done, then remove it. */
async function ask<T>(view: (done: (v: T) => void) => React.ReactElement, fullscreen = false): Promise<T> {
  let result!: T;
  const inst = render(
    view((v) => {
      result = v;
      inst.clear();
      inst.unmount();
    }),
    { exitOnCtrlC: false, alternateScreen: fullscreen },
  );
  await inst.waitUntilExit();
  return result;
}

/** Read piped input. Async, because readFileSync(0) fails with EAGAIN on non-blocking pipes. */
async function readStdin(firstDataTimeoutMs?: number): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const stdin = process.stdin;
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (timer) clearTimeout(timer);
      stdin.removeAllListeners('data');
      stdin.removeAllListeners('end');
      stdin.removeAllListeners('error');
      stdin.pause();
      stdin.unref?.();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    if (firstDataTimeoutMs !== undefined) timer = setTimeout(finish, firstDataTimeoutMs);
    stdin.on('data', (c: Buffer) => {
      // Data is coming: read to the end, however long the writer takes.
      if (timer) clearTimeout(timer);
      timer = undefined;
      chunks.push(c);
    });
    stdin.on('end', finish);
    stdin.on('error', finish);
  });
}

function fail(msg: string): never {
  console.error(`vesper: ${msg}`);
  process.exit(2);
}

// ---------------------------------------------------------- print mode

async function printRun(agent: Agent, prompt: string, format: string, mcp: McpManager): Promise<void> {
  if (!prompt) fail('no prompt given. Use: vesper -p "your question"');
  const ev = agent.events;
  let finalText = '';
  const out = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + '\n');
  ev.onText = (t) => {
    finalText += t;
    if (format === 'text') process.stdout.write(t);
    else if (format === 'stream-json') out({ type: 'text', text: t });
  };
  ev.onReasoning = (t) => {
    if (format === 'stream-json') out({ type: 'thinking', text: t });
  };
  ev.onAssistantDone = () => {
    if (format === 'text' && finalText && !finalText.endsWith('\n')) process.stdout.write('\n');
    finalText = finalText ? finalText + '\n' : '';
  };
  ev.onToolStart = (c) => {
    if (format === 'stream-json') out({ type: 'tool_start', id: c.id, name: c.name, label: c.label });
    else process.stderr.write(`● ${c.label}\n`);
  };
  ev.onToolEnd = (c, r) => {
    if (format === 'stream-json') out({ type: 'tool_end', id: c.id, name: c.name, is_error: !!r.isError, summary: r.summary });
    else if (r.denied) process.stderr.write(`  ⎿  not allowed: ${r.summary ?? ''}\n`);
  };
  ev.onNotice = (level, text) => process.stderr.write(`${level}: ${text}\n`);
  // Nobody can answer a question in print mode: anything that would ask is refused.
  ev.askPermission = async (req) => {
    process.stderr.write(`  ⎿  ${req.label} needs permission; refused${req.reason ? ` (${req.reason})` : ''}${req.warning ? ` (${req.warning})` : ''}. Allow it with --allow "${req.suggestion ?? req.tool.name}".\n`);
    return { allow: false, feedback: 'This is a non-interactive run, so the user cannot approve this. Do what you can without it, and say what still needs to be done.' };
  };
  let ok = true;
  const started = Date.now();
  try {
    await agent.runTurn(prompt);
  } catch (e) {
    ok = false;
    const msg = e instanceof ServerUnreachableError ? `${(e as Error).message} Start your model server first.` : (e as Error).message;
    if (format === 'text') process.stderr.write(`error: ${msg}\n`);
    else out({ type: 'error', error: msg });
  }
  if (format === 'json' || format === 'stream-json') {
    const last = [...agent.messages].reverse().find((m) => m.role === 'assistant' && m.content);
    out({ type: 'result', ok, result: last?.content ?? '', session_id: agent.session.id, duration_ms: Date.now() - started, context_tokens: agent.contextTokens });
  }
  await mcp.closeAll();
  process.exit(ok ? 0 : 1);
}

// ---------------------------------------------------------- subcommands

function pluginCommand(args: string[]): void {
  const [sub, name] = args;
  if (sub === 'install' && name) {
    const r = installPlugin(name);
    console.log(r.message);
    process.exit(r.ok ? 0 : 1);
  }
  if ((sub === 'remove' || sub === 'uninstall') && name) {
    const r = removePlugin(name);
    console.log(r.message);
    process.exit(r.ok ? 0 : 1);
  }
  if ((sub === 'enable' || sub === 'disable') && name) {
    const file = userSettingsPath();
    const cur = readJson<Record<string, unknown>>(file) ?? {};
    const enabled = { ...((cur.enabledPlugins as Record<string, boolean>) ?? {}), [name]: sub === 'enable' };
    writeJson(file, { ...cur, enabledPlugins: enabled });
    console.log(`${name} ${sub}d.`);
    return;
  }
  const settings = loadSettings(process.cwd(), isTrusted(process.cwd())).settings;
  const plugins = listPlugins(process.cwd(), isTrusted(process.cwd()), settings);
  if (!plugins.length) console.log('No plugins installed. Install one with: vesper plugin install <git-url | owner/repo | folder>');
  for (const p of plugins) console.log(`${p.enabled ? '●' : '○'} ${p.name}${p.version ? ' ' + p.version : ''}  ${p.description ?? ''}  [${p.contents.join(', ')}]  ${p.dir}`);
}

function configCommand(args: string[]): void {
  const [sub, key, ...rest] = args;
  const file = userSettingsPath();
  const cur = readJson<Record<string, unknown>>(file) ?? {};
  if (sub === 'set' && key && rest.length) {
    const raw = rest.join(' ');
    let value: unknown = raw;
    try {
      value = JSON.parse(raw);
    } catch {
      /* plain string */
    }
    setPath(cur, key, value);
    writeJson(file, cur);
    console.log(`${key} = ${JSON.stringify(value)}  (${file})`);
    return;
  }
  if (sub === 'unset' && key) {
    setPath(cur, key, undefined);
    writeJson(file, cur);
    console.log(`Removed ${key}.`);
    return;
  }
  if (sub === 'get' && key) {
    const s = loadSettings(process.cwd(), isTrusted(process.cwd())).settings as unknown as Record<string, unknown>;
    console.log(JSON.stringify(key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], s), null, 2));
    return;
  }
  if (sub === 'path') return void console.log(file);
  console.log(`Settings file: ${file}\n`);
  console.log(JSON.stringify(cur, null, 2));
  console.log('\nChange with: vesper config set <key> <value>   e.g. vesper config set baseUrl http://127.0.0.1:11434/v1');
}

function setPath(obj: Record<string, unknown>, key: string, value: unknown): void {
  const parts = key.split('.');
  let o = obj;
  for (const p of parts.slice(0, -1)) {
    if (typeof o[p] !== 'object' || o[p] === null) o[p] = {};
    o = o[p] as Record<string, unknown>;
  }
  const last = parts[parts.length - 1];
  if (value === undefined) delete o[last];
  else o[last] = value;
}

main().catch((e) => {
  console.error(`vesper: ${(e as Error).stack ?? e}`);
  process.exit(1);
});

