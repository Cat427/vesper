import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PermissionMode } from '../config.js';
import { findUp, vesperHome } from '../config.js';
import type { Skill } from '../skills.js';
import type { AnyTool } from '../tools/types.js';

/** Instruction files, most general first. */
export const MEMORY_NAMES = ['AGENTS.md', 'VESPER.md', 'CLAUDE.md'];

export interface MemoryFile {
  path: string;
  scope: 'user' | 'project';
  content: string;
}

export function loadMemory(cwd: string): MemoryFile[] {
  const out: MemoryFile[] = [];
  const userFile = path.join(vesperHome(), 'AGENTS.md');
  if (fs.existsSync(userFile)) out.push({ path: userFile, scope: 'user', content: fs.readFileSync(userFile, 'utf8') });
  // Walk from the git root (or cwd) down to cwd, so deeper files come later and win.
  const gitDir = findUp(cwd, '.git');
  const top = gitDir ? path.dirname(gitDir) : cwd;
  const chain: string[] = [];
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    chain.unshift(d);
    if (d === top || d === path.dirname(d) || d === os.homedir()) break;
  }
  for (const dir of chain) {
    for (const name of MEMORY_NAMES) {
      const f = path.join(dir, name);
      if (fs.existsSync(f)) {
        out.push({ path: f, scope: 'project', content: fs.readFileSync(f, 'utf8') });
        break; // one file per folder: AGENTS.md wins over the others
      }
    }
  }
  return out;
}

function gitSummary(cwd: string): string | undefined {
  const run = (args: string[]) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 3000 });
    return r.status === 0 ? r.stdout.trim() : undefined;
  };
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch === undefined) return undefined;
  const status = run(['status', '--short']) ?? '';
  const log = run(['log', '--oneline', '-5']) ?? '';
  const lines = status.split('\n').filter(Boolean);
  return [
    `Branch: ${branch}`,
    `Uncommitted changes: ${lines.length ? '\n' + lines.slice(0, 20).join('\n') + (lines.length > 20 ? `\n… ${lines.length - 20} more` : '') : 'none'}`,
    log ? `Recent commits:\n${log}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export interface PromptOptions {
  cwd: string;
  tools: AnyTool[];
  skills: Skill[];
  memory: MemoryFile[];
  mode: PermissionMode;
  model: string;
  /** Describe tools in the prompt for servers without native tool calling. */
  textTools: boolean;
  extraDirs: string[];
}

export function buildSystemPrompt(o: PromptOptions): string {
  const parts: string[] = [];
  parts.push(`You are Vesper, a coding agent working in the user's terminal on their own computer. You help with software tasks: writing and fixing code, explaining code, running commands, and managing projects. You act by calling tools; the user sees each tool call.

# How to work
- Look before you change. Use Glob, Grep and Read to understand the code, then make focused changes with Edit (or Write for new files).
- Always Read a file before you Edit it. old_string must be copied exactly from the file, without the line-number prefix.
- Follow the project's existing style, libraries and conventions. Don't add dependencies the project doesn't use without asking.
- After changes, check your work when you can: run the tests, the type checker, or the program.
- For tasks with several steps, keep a checklist with TodoWrite and update it as you go.
- Do what was asked, no more. Don't rewrite unrelated code, add features nobody asked for, or create documentation files unless asked.
- If a tool call is refused, don't try to get around it. Ask the user or choose another way.
- Never invent file contents, command output or facts. If you don't know, look it up with your tools or say so.
- Don't run commands that need input from a keyboard (editors, interactive prompts). Pass flags like --yes instead.
- A <system-note> at the end of a user message comes from Vesper itself, for example when the user switches mode. Trust it and act on it without discussing it.

# How to reply
- Be brief and direct. The reply is shown in a terminal and rendered as markdown.
- Don't narrate every step or repeat what tool output already shows. When you finish, say in a sentence or two what you did and anything the user must do next.
- Refer to code as path/to/file.ts:42 so the user can find it.
- Answer questions directly. If the user just asks something, answer it; don't start editing files.`);

  if (o.mode === 'plan') {
    parts.push(`# Plan mode is ON
The user wants a plan before any change. Do not edit files or run commands that change anything; those tools are blocked. Explore with read-only tools, then call ExitPlanMode with a clear, step-by-step plan in markdown. If the user rejects it, revise it.`);
  }

  const env = [
    `Working directory: ${o.cwd}`,
    o.extraDirs.length ? `Other folders you may use: ${o.extraDirs.join(', ')}` : '',
    `Platform: ${os.platform()} ${os.release()}`,
    `Shell: ${path.basename(process.env.SHELL || 'sh')} (the Bash tool always uses bash)`,
    `Today's date: ${new Date().toISOString().slice(0, 10)}`,
    `Model: ${o.model}`,
  ].filter(Boolean);
  const git = gitSummary(o.cwd);
  parts.push(`# Environment\n${env.join('\n')}${git ? `\n\n## Git\n${git}` : '\nThis folder is not a git repository.'}`);

  if (o.skills.length) {
    parts.push(
      `# Skills\nSkills are saved instructions for particular tasks. When a task matches one, load it with the Skill tool first.\n${o.skills
        .map((s) => `- ${s.name}: ${s.description}`)
        .join('\n')}`,
    );
  }

  for (const m of o.memory) {
    parts.push(`# Instructions from ${m.scope === 'user' ? 'the user' : 'the project'} (${m.path})\nFollow these; they override the defaults above.\n\n${m.content.trim()}`);
  }

  if (o.textTools) parts.push(textToolInstructions(o.tools));
  return parts.join('\n\n');
}

/** For servers without native tool calling: describe tools and the call format in the prompt. */
export function textToolInstructions(tools: AnyTool[]): string {
  const defs = tools.map((t) => JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters })).join('\n');
  return `# Tools
You call tools by writing a block like this (one block per call, valid JSON, nothing after it):

<tool_call>
{"name": "Read", "arguments": {"file_path": "src/main.py"}}
</tool_call>

Then stop and wait: the result comes back in the next message. Available tools:
${defs}`;
}
