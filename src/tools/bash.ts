import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Tool, ToolResult } from './types.js';
import { num, str, truncateMiddle } from './util.js';

const MAX_OUTPUT = 30_000;
const DEFAULT_TIMEOUT = 120_000;
const MAX_TIMEOUT = 600_000;

interface BashInput {
  command: string;
  timeout?: number;
  description?: string;
}

function shell(): string {
  for (const s of ['/bin/bash', '/usr/bin/bash']) if (fs.existsSync(s)) return s;
  return '/bin/sh';
}

export interface ExecResult {
  stdout: string;
  code: number | null;
  timedOut: boolean;
  interrupted: boolean;
  cwd?: string;
}

/** Run a shell command in its own process group so the whole tree can be stopped. */
export function exec(
  command: string,
  opts: { cwd: string; env?: Record<string, string>; timeout?: number; signal?: AbortSignal; onData?: (s: string) => void; trackCwd?: boolean },
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const cwdFile = opts.trackCwd ? path.join(os.tmpdir(), `vesper-cwd-${process.pid}-${Date.now()}`) : undefined;
    const script = cwdFile ? `${command}\n__vesper_ec=$?\npwd -P > '${cwdFile}' 2>/dev/null\nexit $__vesper_ec` : command;
    const child = spawn(shell(), ['-c', script], {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env, VESPER: '1', GIT_PAGER: 'cat', PAGER: 'cat', TERM: 'dumb' },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let timedOut = false;
    let interrupted = false;
    const add = (b: Buffer) => {
      const s = b.toString('utf8');
      if (out.length < MAX_OUTPUT * 4) out += s;
      opts.onData?.(s);
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
      setTimeout(() => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }, 2000).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeout ?? DEFAULT_TIMEOUT);
    const onAbort = () => {
      interrupted = true;
      kill();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('close', (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      let cwd: string | undefined;
      if (cwdFile) {
        try {
          cwd = fs.readFileSync(cwdFile, 'utf8').trim() || undefined;
          fs.unlinkSync(cwdFile);
        } catch {
          /* command exited early */
        }
      }
      resolve({ stdout: out, code, timedOut, interrupted, cwd });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ stdout: String(err), code: 127, timedOut, interrupted });
    });
  });
}

export const BashTool: Tool<BashInput> = {
  name: 'Bash',
  kind: 'exec',
  description:
    'Run a shell command (bash) and get its output. The working folder carries over between calls. Use for git, builds, tests, package managers and other programs. Do not use it to read, search or edit files: use Read, Grep, Glob and Edit. Commands that wait for input will hang; pass flags like --yes. Default timeout 2 minutes, max 10.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The command to run.' },
      description: { type: 'string', description: 'A few words saying what the command does.' },
      timeout: { type: 'number', description: 'Timeout in milliseconds (max 600000).' },
    },
    required: ['command'],
  },
  label: (i) => `Bash(${str(i.command).split('\n')[0]}${str(i.command).includes('\n') ? ' …' : ''})`,
  async run(input, ctx): Promise<ToolResult> {
    const command = str(input.command);
    if (!command.trim()) return { output: 'No command given.', isError: true };
    const timeout = Math.min(num(input.timeout) ?? DEFAULT_TIMEOUT, MAX_TIMEOUT);
    let cwd = ctx.shellCwd;
    if (!fs.existsSync(cwd)) cwd = ctx.cwd;
    const r = await exec(command, { cwd, env: ctx.settings.env, timeout, signal: ctx.signal, onData: ctx.onProgress, trackCwd: true });
    if (r.cwd) ctx.shellCwd = r.cwd;
    let output = truncateMiddle(r.stdout.replace(/\s+$/, ''), MAX_OUTPUT);
    const notes: string[] = [];
    if (r.timedOut) notes.push(`The command was stopped after ${Math.round(timeout / 1000)}s (timeout).`);
    if (r.interrupted) notes.push('The user interrupted the command.');
    if (r.code !== 0 && r.code !== null && !r.timedOut && !r.interrupted) notes.push(`Exit code ${r.code}.`);
    if (r.cwd && r.cwd !== cwd) notes.push(`Working folder is now ${r.cwd}.`);
    if (!output) output = '(no output)';
    const full = notes.length ? `${output}\n\n${notes.join(' ')}` : output;
    const lines = r.stdout.trim() ? r.stdout.trim().split('\n') : [];
    const first = lines[0]?.slice(0, 200);
    const summary = r.timedOut
      ? 'Timed out'
      : r.interrupted
        ? 'Interrupted'
        : first ?? (r.code === 0 ? 'Done (no output)' : `Exit code ${r.code}`);
    const more = lines.slice(1, 4).map((l) => l.slice(0, 200));
    if (lines.length > 4) more.push(`… +${lines.length - 4} lines`);
    return {
      output: full,
      isError: r.code !== 0 || r.timedOut || r.interrupted,
      summary,
      display: more.length ? { kind: 'text', text: more.join('\n') } : undefined,
    };
  },
};
