import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Tool, ToolResult } from './types.js';
import { toolError } from './types.js';
import { displayPath, isBinary, plural, resolvePath, str, truncateMiddle } from './util.js';

const IGNORED = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'target', '__pycache__', '.venv', 'venv', '.cache']);
const MAX_RESULTS = 200;

let rgPath: string | null | undefined;
function ripgrep(): string | null {
  if (rgPath === undefined) {
    const r = spawnSync('rg', ['--version'], { stdio: 'ignore' });
    rgPath = r.status === 0 ? 'rg' : null;
  }
  return rgPath;
}

// ---------------------------------------------------------------- Glob

interface GlobInput {
  pattern: string;
  path?: string;
}

export const GlobTool: Tool<GlobInput> = {
  name: 'Glob',
  kind: 'read',
  description:
    'Find files by name pattern, e.g. "**/*.ts" or "src/**/test_*.py". Returns paths sorted by most recently changed. Skips node_modules, .git and build folders.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Glob pattern.' },
      path: { type: 'string', description: 'Folder to search in (default: working directory).' },
    },
    required: ['pattern'],
  },
  label: (i) => `Glob(${str(i.pattern)}${i.path ? ` in ${str(i.path)}` : ''})`,
  paths: (i, cwd) => [resolvePath(str(i.path), cwd)],
  async run(input, ctx): Promise<ToolResult> {
    const base = resolvePath(str(input.path), ctx.cwd);
    if (!fs.existsSync(base)) return toolError(`Folder not found: ${displayPath(base, ctx.cwd)}`);
    const found: { file: string; mtime: number }[] = [];
    const pattern = str(input.pattern) || '**/*';
    for await (const entry of fs.promises.glob(pattern, {
      cwd: base,
      exclude: (p: string | fs.Dirent) => IGNORED.has(typeof p === 'string' ? path.basename(p) : p.name),
    })) {
      const full = path.join(base, entry);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) found.push({ file: full, mtime: st.mtimeMs });
      } catch {
        /* vanished */
      }
      if (found.length > 5000) break;
      if (ctx.signal.aborted) break;
    }
    found.sort((a, b) => b.mtime - a.mtime);
    if (!found.length) return { output: 'No files matched.', summary: 'No matches' };
    const shown = found.slice(0, MAX_RESULTS).map((f) => displayPath(f.file, ctx.cwd));
    const more = found.length > MAX_RESULTS ? `\n(${found.length - MAX_RESULTS} more not shown; use a narrower pattern)` : '';
    return { output: shown.join('\n') + more, summary: `Found ${plural(found.length, 'file')}` };
  },
};

// ---------------------------------------------------------------- Grep

interface GrepInput {
  pattern: string;
  path?: string;
  glob?: string;
  output_mode?: 'files_with_matches' | 'content' | 'count';
  case_insensitive?: boolean;
  context?: number;
}

export const GrepTool: Tool<GrepInput> = {
  name: 'Grep',
  kind: 'read',
  description:
    'Search file contents with a regular expression (ripgrep syntax). output_mode: "files_with_matches" (default, just file names), "content" (matching lines with line numbers) or "count". Filter files with glob, e.g. "*.py".',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression to search for.' },
      path: { type: 'string', description: 'File or folder to search (default: working directory).' },
      glob: { type: 'string', description: 'Only search files matching this glob, e.g. "*.ts".' },
      output_mode: { type: 'string', enum: ['files_with_matches', 'content', 'count'] },
      case_insensitive: { type: 'boolean' },
      context: { type: 'number', description: 'Lines of context around each match (content mode).' },
    },
    required: ['pattern'],
  },
  label: (i) => `Grep(${str(i.pattern)}${i.path ? ` in ${str(i.path)}` : ''})`,
  paths: (i, cwd) => [resolvePath(str(i.path), cwd)],
  async run(input, ctx): Promise<ToolResult> {
    const target = resolvePath(str(input.path), ctx.cwd);
    if (!fs.existsSync(target)) return toolError(`Not found: ${displayPath(target, ctx.cwd)}`);
    const mode = input.output_mode ?? 'files_with_matches';
    const rg = ripgrep();
    const text = rg ? await runRg(rg, input, target, mode, ctx.cwd, ctx.signal) : jsGrep(input, target, mode, ctx.cwd);
    if (!text.trim()) return { output: 'No matches.', summary: 'No matches' };
    const lines = text.trim().split('\n');
    const shown = mode === 'content' ? truncateMiddle(text.trim(), 20_000) : lines.slice(0, MAX_RESULTS).join('\n');
    const more = mode !== 'content' && lines.length > MAX_RESULTS ? `\n(${lines.length - MAX_RESULTS} more not shown)` : '';
    const summary = mode === 'files_with_matches' ? `Found ${plural(lines.length, 'file')}` : `${plural(lines.length, 'line')}`;
    return { output: shown + more, summary };
  },
};

function runRg(rg: string, input: GrepInput, target: string, mode: string, cwd: string, signal: AbortSignal): Promise<string> {
  const args = ['--no-heading', '--color=never', '--max-columns=400', '--max-columns-preview'];
  if (mode === 'files_with_matches') args.push('-l');
  else if (mode === 'count') args.push('-c');
  else args.push('-n');
  if (input.case_insensitive) args.push('-i');
  if (mode === 'content' && input.context) args.push('-C', String(Math.min(Number(input.context) || 0, 20)));
  if (input.glob) args.push('--glob', str(input.glob));
  args.push('-e', str(input.pattern), '--', path.relative(cwd, target) || '.');
  return new Promise((resolve) => {
    const child = spawn(rg, args, { cwd, signal });
    let out = '';
    child.stdout.on('data', (b: Buffer) => {
      if (out.length < 200_000) out += b.toString('utf8');
    });
    child.on('close', () => resolve(out));
    child.on('error', () => resolve(out));
  });
}

/** Fallback when ripgrep isn't installed. */
function jsGrep(input: GrepInput, target: string, mode: string, cwd: string): string {
  let re: RegExp;
  try {
    re = new RegExp(str(input.pattern), input.case_insensitive ? 'i' : '');
  } catch (e) {
    return `Invalid regular expression: ${(e as Error).message}`;
  }
  const globRe = input.glob ? globToRegExp(str(input.glob)) : undefined;
  const out: string[] = [];
  const visit = (p: string) => {
    if (out.length > 2000) return;
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      if (IGNORED.has(path.basename(p)) && p !== target) return;
      for (const e of fs.readdirSync(p)) visit(path.join(p, e));
      return;
    }
    if (globRe && !globRe.test(path.basename(p))) return;
    if (st.size > 2_000_000) return;
    const buf = fs.readFileSync(p);
    if (isBinary(buf)) return;
    const lines = buf.toString('utf8').split('\n');
    const rel = displayPath(p, cwd);
    let n = 0;
    lines.forEach((l, i) => {
      if (re.test(l)) {
        n++;
        if (mode === 'content') out.push(`${rel}:${i + 1}:${l.slice(0, 400)}`);
      }
    });
    if (n && mode === 'files_with_matches') out.push(rel);
    if (n && mode === 'count') out.push(`${rel}:${n}`);
  };
  visit(target);
  return out.join('\n');
}

export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end > i) {
        re += '(?:' + glob.slice(i + 1, end).split(',').map(escapeRe).join('|') + ')';
        i = end;
      } else re += '\\{';
    } else re += escapeRe(c);
  }
  return new RegExp('^' + re + '$');
}

function escapeRe(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------- LS

interface LsInput {
  path?: string;
}

export const LsTool: Tool<LsInput> = {
  name: 'LS',
  kind: 'read',
  description: 'List the files and folders in a folder (folders end with /).',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: 'Folder to list (default: working directory).' } },
  },
  label: (i) => `LS(${str(i.path) || '.'})`,
  paths: (i, cwd) => [resolvePath(str(i.path), cwd)],
  async run(input, ctx): Promise<ToolResult> {
    const dir = resolvePath(str(input.path), ctx.cwd);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return toolError(`Can't list ${displayPath(dir, ctx.cwd)}: not a folder or not found.`);
    }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    const lines = entries.slice(0, 500).map((e) => (e.isDirectory() ? e.name + '/' : e.name));
    if (entries.length > 500) lines.push(`(${entries.length - 500} more)`);
    return { output: lines.join('\n') || '(empty folder)', summary: `Listed ${plural(entries.length, 'entry').replace('entrys', 'entries')}` };
  },
};
