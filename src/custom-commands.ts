// Custom slash commands: markdown files in ~/.vesper/commands, .vesper/commands or a plugin's
// commands/ folder. The file name is the command name (subfolders become "folder:name").
//
//   ---
//   description: Review the current diff
//   argument-hint: [focus]
//   ---
//   Review the staged changes. Focus on $ARGUMENTS.
//   Current diff: !`git diff --staged`
//
// $ARGUMENTS is everything after the command, $1…$9 are single words, and !`cmd` is replaced
// with the command's output (only for folders you trust).
import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from './frontmatter.js';
import { exec } from './tools/bash.js';

export interface CustomCommand {
  name: string;
  description: string;
  argumentHint?: string;
  file: string;
  source: string;
}

export function loadCommandsFrom(dir: string, source: string, prefix = ''): CustomCommand[] {
  const out: CustomCommand[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...loadCommandsFrom(full, source, `${prefix}${e.name}:`));
    } else if (e.name.endsWith('.md')) {
      const { data, body } = parseFrontmatter(fs.readFileSync(full, 'utf8'));
      out.push({
        name: prefix + e.name.slice(0, -3),
        description: data.description || body.trim().split('\n')[0].slice(0, 80),
        argumentHint: data['argument-hint'],
        file: full,
        source,
      });
    }
  }
  return out;
}

/** Split arguments like a shell would, respecting quotes. */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const m of s.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

export async function expandCommand(cmd: CustomCommand, args: string, cwd: string, allowShell: boolean): Promise<string> {
  const { body } = parseFrontmatter(fs.readFileSync(cmd.file, 'utf8'));
  const words = splitArgs(args);
  let text = body.replace(/\$ARGUMENTS/g, args).replace(/\$([1-9])/g, (_m, n: string) => words[Number(n) - 1] ?? '');
  if (!body.includes('$ARGUMENTS') && args.trim()) text += `\n\n${args}`;
  const shellRe = /!`([^`]+)`/g;
  if (allowShell) {
    const parts: string[] = [];
    let last = 0;
    for (const m of text.matchAll(shellRe)) {
      parts.push(text.slice(last, m.index));
      const r = await exec(m[1], { cwd, timeout: 30_000 });
      parts.push(r.stdout.trim());
      last = (m.index ?? 0) + m[0].length;
    }
    parts.push(text.slice(last));
    text = parts.join('');
  }
  return text.trim();
}
