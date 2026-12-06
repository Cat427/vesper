import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Agent } from './agent/agent.js';
import type { MemoryFile } from './agent/prompt.js';
import type { PermissionMode, ThinkingLevel } from './config.js';
import { PERMISSION_MODES, THINKING_LEVELS, vesperHome, saveSetting } from './config.js';
import type { CustomCommand } from './custom-commands.js';
import type { Hooks } from './hooks.js';
import { estimateTokens } from './llm/client.js';
import type { McpManager } from './mcp.js';
import { MODE_LABELS } from './permissions.js';
import type { Extensions } from './plugins.js';
import { installPlugin, listPlugins, removePlugin } from './plugins.js';
import { listSessions } from './session.js';
import { toolSpecs } from './tools/index.js';
import { resolvePath } from './tools/util.js';
import type { Option } from './ui/Select.js';
import { VERSION } from './version.js';

export interface UsageStats {
  promptTokens: number;
  completionTokens: number;
  requests: number;
  generatingMs: number;
}

export interface CommandContext {
  agent: Agent;
  cwd: string;
  args: string;
  trusted: boolean;
  extensions: Extensions;
  mcp: McpManager;
  hooks: Hooks;
  memory: MemoryFile[];
  settingsSources: string[];
  usage: UsageStats;
  print(text: string, markdown?: boolean): void;
  notice(level: 'info' | 'warn' | 'error', text: string): void;
  pick<T>(title: string, options: Option<T>[], initial?: number): Promise<T | undefined>;
  submit(prompt: string, display?: string): void;
  clearConversation(): void;
  resume(file: string): void;
  setThinking(level: ThinkingLevel): void;
  setMode(mode: PermissionMode): void;
  setModel(model: string): void;
  reloadMemory(): void;
  /** Ask a side question (/btw); works while the agent is busy. */
  btw(question: string): void;
  /** Hand the terminal to a child program (an editor) and redraw afterwards. */
  suspend(fn: () => void | Promise<void>): Promise<void>;
  exit(): void;
}

export interface SlashCommand {
  name: string;
  aliases?: string[];
  description: string;
  argHint?: string;
  run(ctx: CommandContext): void | Promise<void>;
}

function bar(fraction: number, width = 30): string {
  const f = Math.max(0, Math.min(1, fraction));
  const full = Math.round(f * width);
  return '█'.repeat(full) + '░'.repeat(width - full);
}

function k(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export const BUILTIN_COMMANDS: SlashCommand[] = [
  {
    name: 'help',
    aliases: ['?'],
    description: 'Commands and keys',
    run(ctx) {
      const cmds = allCommands(ctx.extensions.commands)
        .map((c) => `- \`/${c.name}${c.argHint ? ' ' + c.argHint : ''}\` ${c.description}`)
        .join('\n');
      ctx.print(
        `## Commands\n${cmds}\n\n## Keys\n` +
          [
            '`Enter` send · `Shift+Enter`, `Alt+Enter`, `Ctrl+J` or `\\` then Enter: new line',
            '`Esc` stop the model · `Esc` `Esc` clear the input · `Ctrl+C` twice to quit',
            '`Shift+Tab` switch mode (ask / accept edits / plan / auto)',
            '`Ctrl+O` show or hide thinking · `Ctrl+T` show the todo list · `Ctrl+L` redraw',
            '`↑`/`↓` history · `Tab` complete commands and @files',
          ]
            .map((l) => `- ${l}`)
            .join('\n') +
          `\n\n## Prompt tricks\n- \`@path/to/file\` attaches a file\n- \`!cmd\` runs a shell command\n- \`#note\` saves a note to AGENTS.md\n- \`think hard\` / \`ultrathink\` thinks harder once`,
        true,
      );
    },
  },
  {
    name: 'btw',
    argHint: '<question>',
    description: 'Side question (not saved)',
    run(ctx) {
      ctx.btw(ctx.args);
    },
  },
  {
    name: 'clear',
    aliases: ['new', 'reset'],
    description: 'New conversation',
    run(ctx) {
      ctx.clearConversation();
    },
  },
  {
    name: 'compact',
    argHint: '[what to focus on]',
    description: 'Summarize to free up context',
    async run(ctx) {
      const before = ctx.agent.contextTokens;
      ctx.notice('info', 'Summarizing…');
      const summary = await ctx.agent.compact(ctx.args || undefined);
      ctx.print(`**Compacted** (${k(before)} → ${k(ctx.agent.contextTokens)} tokens)\n\n${summary}`, true);
    },
  },
  {
    name: 'model',
    argHint: '[name]',
    description: 'Choose the model',
    async run(ctx) {
      let name = ctx.args.trim();
      if (!name) {
        let models: string[] = [];
        try {
          models = await ctx.agent.client.listModels();
        } catch (e) {
          ctx.notice('error', (e as Error).message);
          return;
        }
        if (!models.length) return ctx.notice('warn', 'Server lists no models. Use /model <name>');
        const cur = ctx.agent.settings.model;
        const picked = await ctx.pick(
          'Choose a model',
          models.map((m) => ({ label: m, value: m, hint: m === cur ? '(current)' : undefined })),
          Math.max(0, models.indexOf(cur ?? '')),
        );
        if (!picked) return;
        name = picked;
      }
      ctx.setModel(name);
      saveSetting('user', ctx.cwd, { model: name });
      ctx.notice('info', `Model set to ${name} (saved).`);
    },
  },
  {
    name: 'think',
    aliases: ['thinking', 'effort'],
    argHint: '[off|low|medium|high|max]',
    description: 'Set thinking level',
    async run(ctx) {
      let level = ctx.args.trim() as ThinkingLevel;
      if (!level) {
        const cur = ctx.agent.thinking;
        const picked = await ctx.pick<ThinkingLevel>(
          'Thinking level',
          THINKING_LEVELS.map((l) => ({
            label: l,
            value: l,
            hint: { off: 'fastest, no thinking', low: 'a little', medium: 'balanced', high: 'careful', max: 'slowest, most thorough' }[l] + (l === cur ? ' (current)' : ''),
          })),
          THINKING_LEVELS.indexOf(cur),
        );
        if (!picked) return;
        level = picked;
      }
      if (!THINKING_LEVELS.includes(level)) return ctx.notice('error', `Unknown level "${level}". Use: ${THINKING_LEVELS.join(', ')}.`);
      ctx.setThinking(level);
      ctx.notice('info', `Thinking: ${level}`);
    },
  },
  {
    name: 'mode',
    argHint: '[default|acceptEdits|plan|auto]',
    description: 'Set permission mode',
    async run(ctx) {
      let mode = ctx.args.trim() as PermissionMode;
      if (!mode) {
        const picked = await ctx.pick<PermissionMode>(
          'Permission mode',
          PERMISSION_MODES.map((m) => ({ label: m, value: m, hint: MODE_LABELS[m] })),
          PERMISSION_MODES.indexOf(ctx.agent.permissions.mode),
        );
        if (!picked) return;
        mode = picked;
      }
      if (!PERMISSION_MODES.includes(mode)) return ctx.notice('error', `Unknown mode "${mode}". Use: ${PERMISSION_MODES.join(', ')}. (yolo needs --yolo.)`);
      ctx.setMode(mode);
    },
  },
  {
    name: 'plan',
    argHint: '[task]',
    description: 'Plan before changing anything',
    run(ctx) {
      ctx.setMode(ctx.agent.permissions.mode === 'plan' && !ctx.args ? 'default' : 'plan');
      if (ctx.args.trim()) ctx.submit(ctx.args.trim());
    },
  },
  {
    name: 'permissions',
    aliases: ['allowed-tools'],
    description: 'Permission rules',
    run(ctx) {
      const p = ctx.agent.permissions;
      const s = ctx.agent.settings.permissions;
      const list = (xs: string[]) => (xs.length ? xs.map((x) => `- \`${x}\``).join('\n') : '- (none)');
      ctx.print(
        `**Mode:** ${p.mode} (${MODE_LABELS[p.mode]})\n\n**Allow**\n${list(s.allow)}\n\n**Ask**\n${list(s.ask)}\n\n**Deny**\n${list(s.deny)}\n\n**Allowed this session**\n${list(p.sessionAllow)}\n\n**Folders Vesper may work in**\n${list(p.workspaceDirs())}`,
        true,
      );
    },
  },
  {
    name: 'add-dir',
    argHint: '<path>',
    description: 'Add a folder to work in',
    run(ctx) {
      const dir = resolvePath(ctx.args.trim(), ctx.cwd);
      if (!ctx.args.trim() || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return ctx.notice('error', 'Give a folder that exists: /add-dir ../other-project');
      ctx.agent.permissions.extraDirs.push(dir);
      ctx.agent.note(`The user added the folder ${dir}; you may read and change files there too.`);
      ctx.notice('info', `Added ${dir}`);
    },
  },
  {
    name: 'resume',
    aliases: ['continue'],
    description: 'Resume a conversation',
    async run(ctx) {
      const sessions = listSessions(ctx.cwd).filter((s) => s.id !== ctx.agent.session.id);
      if (!sessions.length) return ctx.notice('info', 'No earlier conversations here');
      const picked = await ctx.pick(
        'Resume a conversation',
        sessions.map((s) => ({ label: s.title, value: s.file, hint: `${timeAgo(s.modified)} · ${s.messageCount} messages` })),
      );
      if (picked) ctx.resume(picked);
    },
  },
  {
    name: 'init',
    description: 'Write AGENTS.md for this project',
    run(ctx) {
      const exists = fs.existsSync(path.join(ctx.cwd, 'AGENTS.md'));
      ctx.submit(
        `Look around this project and ${exists ? 'improve the existing AGENTS.md' : 'create an AGENTS.md file in the project root'}. It is read by coding agents at the start of every session, so make it short and useful:
- What the project is, in one or two sentences.
- How to build, run, test (including a single test) and lint it: the exact commands.
- The layout: the important folders and files and what they hold.
- Code style and conventions that aren't obvious from the code.
- Anything surprising a new contributor must know.
Don't list every file or repeat generic advice. Look at README, package/build files, CI config and existing agent instructions (.cursorrules, CLAUDE.md, .github/copilot-instructions.md) first.`,
        '/init',
      );
    },
  },
  {
    name: 'memory',
    description: 'Edit AGENTS.md',
    async run(ctx) {
      const projectFile = path.join(ctx.cwd, 'AGENTS.md');
      const userFile = path.join(vesperHome(), 'AGENTS.md');
      const loaded = ctx.memory.map((m) => `- ${m.path} (${m.scope}, ${m.content.length} chars)`).join('\n') || '- (none yet)';
      const choice = await ctx.pick(`Loaded:\n${loaded}\n\nOpen in editor:`, [
        { label: 'Project: AGENTS.md', value: projectFile, hint: 'shared' },
        { label: 'User: ~/.vesper/AGENTS.md', value: userFile, hint: 'all projects' },
      ]);
      if (!choice) return;
      await ctx.suspend(() => openInEditor(choice));
      ctx.reloadMemory();
      ctx.notice('info', 'Saved (applies after /clear)');
    },
  },
  {
    name: 'context',
    description: 'Context usage',
    run(ctx) {
      const a = ctx.agent;
      const win = a.settings.contextWindow;
      const sys = estimateTokens([{ role: 'system', content: a.systemPrompt() }]);
      const tools = a.textTools ? 0 : Math.ceil(JSON.stringify(toolSpecs(a.tools)).length / 3.5);
      const msgs = estimateTokens(a.messages);
      const used = Math.max(a.contextTokens, sys + tools + msgs);
      ctx.print(
        `\`${bar(used / win)}\` ${k(used)} / ${k(win)} tokens (${Math.round((used / win) * 100)}%)\n\n` +
          `- System prompt and instructions: ~${k(sys)}\n- Tool definitions (${a.tools.length} tools): ~${k(tools)}\n- Messages (${a.messages.length}): ~${k(msgs)}\n- Free: ~${k(Math.max(0, win - used))}\n\n` +
          `Auto-compact at ${Math.round(a.settings.autoCompactThreshold * 100)}%${a.settings.autoCompact ? '' : ' (off)'}`,
        true,
      );
    },
  },
  {
    name: 'usage',
    aliases: ['cost', 'stats'],
    description: 'Tokens and speed',
    run(ctx) {
      const u = ctx.usage;
      const tps = u.generatingMs ? (u.completionTokens / (u.generatingMs / 1000)).toFixed(1) : '–';
      ctx.print(`- Requests: ${u.requests}\n- Prompt tokens: ${k(u.promptTokens)}\n- Generated tokens: ${k(u.completionTokens)}\n- Average speed: ${tps} tokens/s\n- Cost: $0.00 ✦`, true);
    },
  },
  {
    name: 'status',
    description: 'Status',
    async run(ctx) {
      const a = ctx.agent;
      let server = 'reachable';
      try {
        await a.client.listModels();
      } catch (e) {
        server = `not reachable: ${(e as Error).message}`;
      }
      const mcp = ctx.mcp.servers.map((s) => `${s.name} (${s.status})`).join(', ') || 'none';
      ctx.print(
        [
          `- Vesper ${VERSION}`,
          `- Folder: ${ctx.cwd}${ctx.trusted ? '' : ' (not trusted)'}`,
          `- Server: ${a.settings.baseUrl}, ${server}`,
          `- Model: ${a.settings.model ?? '(server default)'} · thinking ${a.thinking} · tools ${a.textTools ? 'as text' : 'native'}`,
          `- Mode: ${MODE_LABELS[a.permissions.mode]}`,
          `- Session: ${a.session.id}`,
          `- Settings files: ${ctx.settingsSources.join(', ') || 'none (defaults)'}`,
          `- Instructions: ${ctx.memory.map((m) => m.path).join(', ') || 'none'}`,
          `- MCP servers: ${mcp}`,
          `- Plugins: ${ctx.extensions.plugins.filter((p) => p.enabled).map((p) => p.name).join(', ') || 'none'}`,
          `- Skills: ${ctx.extensions.skills.map((s) => s.name).join(', ') || 'none'}`,
          `- Custom commands: ${ctx.extensions.commands.length}`,
        ].join('\n'),
        true,
      );
    },
  },
  {
    name: 'doctor',
    description: 'Check your setup',
    async run(ctx) {
      const a = ctx.agent;
      const lines: string[] = [];
      const ok = (b: boolean) => (b ? '✓' : '✗');
      let models: string[] = [];
      try {
        models = await a.client.listModels();
        lines.push(`${ok(true)} Server at ${a.settings.baseUrl} answers (${models.length} models)`);
      } catch (e) {
        lines.push(`${ok(false)} Server: ${(e as Error).message}${a.settings.serverCommand ? '' : '\n   Set "serverCommand" to start it automatically.'}`);
      }
      if (models.length && a.settings.model && !models.includes(a.settings.model)) {
        lines.push(`${ok(false)} Model "${a.settings.model}" not on server (has: ${models.slice(0, 5).join(', ')})`);
      }
      if (models.length) {
        ctx.notice('info', 'Testing tool calls…');
        try {
          const r = await a.client.chat({
            messages: [{ role: 'user', content: 'Call the ping tool with message "hi". Do not write anything else.' }],
            tools: [{ type: 'function', function: { name: 'ping', description: 'Ping', parameters: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } } }],
            thinking: 'off',
            maxTokens: 200,
            nativeTools: !a.textTools,
            signal: AbortSignal.timeout(120_000),
          });
          const called = r.toolCalls.some((c) => c.function.name === 'ping');
          lines.push(`${ok(called)} Tool calling ${called ? 'works' : `didn't work; the model answered: ${JSON.stringify(r.content.slice(0, 120))}. Try "toolCallFormat": "text" in settings.`}`);
          if (r.usage) lines.push(`${ok(true)} Token usage reported`);
        } catch (e) {
          lines.push(`${ok(false)} Tool-call test failed: ${(e as Error).message}`);
        }
      }
      const has = (cmd: string) => spawnSync(cmd, ['--version'], { stdio: 'ignore' }).status === 0;
      lines.push(`${ok(has('rg'))} ripgrep ${has('rg') ? 'found (fast search)' : 'not found (slower search)'}`);
      lines.push(`${ok(has('git'))} git ${has('git') ? 'found' : 'not found'}`);
      lines.push(`${ok(Number(process.versions.node.split('.')[0]) >= 22)} Node ${process.versions.node}`);
      for (const s of ctx.mcp.servers) lines.push(`${ok(s.status === 'connected' || s.status === 'disabled')} MCP ${s.name}: ${s.status}${s.error ? ` (${s.error})` : ''}`);
      for (const e of ctx.extensions.errors) lines.push(`✗ ${e}`);
      ctx.print(lines.join('\n'));
    },
  },
  {
    name: 'mcp',
    description: 'MCP servers',
    run(ctx) {
      if (!ctx.mcp.servers.length) return ctx.print('No MCP servers. Add them under "mcpServers" in settings.json or a .mcp.json file.');
      ctx.print(
        ctx.mcp.servers
          .map((s) => `**${s.name}**: ${s.status}${s.error ? ` (${s.error})` : ''}${s.tools.length ? '\n' + s.tools.map((t) => `  - ${t.name}`).join('\n') : ''}`)
          .join('\n\n'),
        true,
      );
    },
  },
  {
    name: 'plugin',
    aliases: ['plugins'],
    argHint: '[install <git-url|owner/repo|path> | remove <name> | enable <name> | disable <name>]',
    description: 'Manage plugins',
    run(ctx) {
      const [sub, ...rest] = ctx.args.trim().split(/\s+/);
      const arg = rest.join(' ');
      if (sub === 'install' && arg) {
        const r = installPlugin(arg);
        return ctx.notice(r.ok ? 'info' : 'error', r.message + (r.ok ? ' Restart to load it.' : ''));
      }
      if ((sub === 'remove' || sub === 'uninstall') && arg) {
        const r = removePlugin(arg);
        return ctx.notice(r.ok ? 'info' : 'error', r.message);
      }
      if ((sub === 'enable' || sub === 'disable') && arg) {
        saveSetting('user', ctx.cwd, { enabledPlugins: { [arg]: sub === 'enable' } });
        return ctx.notice('info', `${arg} ${sub}d (restart to apply)`);
      }
      const plugins = listPlugins(ctx.cwd, ctx.trusted, ctx.agent.settings);
      if (!plugins.length) return ctx.print('No plugins. `/plugin install owner/repo`', true);
      ctx.print(
        plugins
          .map((p) => `- **${p.name}**${p.version ? ` ${p.version}` : ''} ${p.enabled ? '' : '(disabled) '}— ${p.description ?? ''} _[${p.contents.join(', ') || 'empty'}; ${p.scope}]_`)
          .join('\n'),
        true,
      );
    },
  },
  {
    name: 'skills',
    description: 'Skills',
    run(ctx) {
      const s = ctx.extensions.skills;
      ctx.print(s.length ? s.map((x) => `- **${x.name}** (${x.source}): ${x.description}`).join('\n') : 'No skills. Put a folder with a SKILL.md in ~/.vesper/skills/ or .vesper/skills/.', true);
    },
  },
  {
    name: 'hooks',
    description: 'Hooks',
    run(ctx) {
      const h = ctx.hooks.list();
      ctx.print(h.length ? h.map((x) => `- **${x.event}** \`${x.matcher}\` → \`${x.command}\``).join('\n') : 'No hooks', true);
    },
  },
  {
    name: 'todos',
    description: 'Todo list',
    run(ctx) {
      const t = ctx.agent.ctx.todos;
      ctx.print(t.length ? t.map((x) => `- [${x.status === 'completed' ? 'x' : ' '}] ${x.status === 'in_progress' ? '**' + x.content + '**' : x.content}`).join('\n') : 'No todos.', true);
    },
  },
  {
    name: 'export',
    argHint: '[file]',
    description: 'Save as markdown',
    run(ctx) {
      const file = resolvePath(ctx.args.trim() || `vesper-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.md`, ctx.cwd);
      const md = ctx.agent.messages
        .map((m) => {
          if (m.role === 'user') return `## You\n\n${m.content}`;
          if (m.role === 'assistant') {
            const calls = (m.tool_calls ?? []).map((c) => `> tool: ${c.function.name} ${c.function.arguments}`).join('\n');
            return `## Vesper\n\n${m.content ?? ''}${calls ? '\n\n' + calls : ''}`;
          }
          if (m.role === 'tool') return `<details><summary>tool result</summary>\n\n\`\`\`\n${m.content.slice(0, 5000)}\n\`\`\`\n</details>`;
          return '';
        })
        .filter(Boolean)
        .join('\n\n');
      fs.writeFileSync(file, `# Vesper conversation\n\n${md}\n`);
      ctx.notice('info', `Saved to ${file}`);
    },
  },
  {
    name: 'config',
    aliases: ['settings'],
    description: 'Settings',
    run(ctx) {
      const s = { ...ctx.agent.settings, apiKey: ctx.agent.settings.apiKey ? '(set)' : undefined };
      ctx.print(`Settings files (later ones win):\n${ctx.settingsSources.map((f) => `- ${f}`).join('\n') || '- none, using defaults'}\n\n\`\`\`json\n${JSON.stringify(s, null, 2)}\n\`\`\``, true);
    },
  },
  {
    name: 'exit',
    aliases: ['quit', 'q'],
    description: 'Quit',
    run(ctx) {
      ctx.exit();
    },
  },
];

export function allCommands(custom: CustomCommand[]): SlashCommand[] {
  const builtin = new Set(BUILTIN_COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]));
  const extra: SlashCommand[] = custom
    .filter((c) => !builtin.has(c.name))
    .map((c) => ({ name: c.name, description: `${c.description} (${c.source})`, argHint: c.argumentHint, run: () => {} }));
  return [...BUILTIN_COMMANDS, ...extra];
}

export function findCommand(name: string): SlashCommand | undefined {
  return BUILTIN_COMMANDS.find((c) => c.name === name || c.aliases?.includes(name));
}

export function openInEditor(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, '# Instructions for coding agents\n\n');
  const editor = process.env.VISUAL || process.env.EDITOR || 'nano';
  spawnSync(process.env.SHELL || 'sh', ['-c', `${editor} "${file.replace(/"/g, '\\"')}"`], { stdio: 'inherit' });
}

export function timeAgo(d: Date): string {
  const s = Math.round((Date.now() - d.getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}
