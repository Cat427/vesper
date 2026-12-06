import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { vesperHome } from '../config.js';
import { parseToolArguments } from '../llm/parse.js';
import type { Message } from '../llm/types.js';
import type { AnyTool } from '../tools/types.js';
import type { Item } from './items.js';
import { itemId } from './items.js';

// ---------------------------------------------------------------- prompt history

function historyFile(): string {
  return path.join(vesperHome(), 'history.jsonl');
}

export function loadHistory(cwd: string, max = 500): string[] {
  try {
    const lines = fs.readFileSync(historyFile(), 'utf8').split('\n').filter(Boolean);
    const out: string[] = [];
    for (const l of lines) {
      try {
        const e = JSON.parse(l) as { cwd: string; text: string };
        if (e.cwd === cwd) out.push(e.text);
      } catch {
        /* skip */
      }
    }
    return out.slice(-max);
  } catch {
    return [];
  }
}

export function appendHistory(cwd: string, text: string): void {
  try {
    fs.mkdirSync(vesperHome(), { recursive: true });
    fs.appendFileSync(historyFile(), JSON.stringify({ cwd, text, ts: Date.now() }) + '\n');
  } catch {
    /* history is best effort */
  }
}

// ---------------------------------------------------------------- @file completion

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__', '.next', '.cache']);

export class FileIndex {
  private files: string[] = [];
  private loadedAt = 0;

  constructor(private cwd: string) {}

  list(): string[] {
    if (Date.now() - this.loadedAt > 30_000) this.refresh();
    return this.files;
  }

  private refresh(): void {
    this.loadedAt = Date.now();
    const git = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: this.cwd, encoding: 'utf8', timeout: 3000, maxBuffer: 50_000_000 });
    let files: string[];
    if (git.status === 0) files = git.stdout.split('\n').filter(Boolean);
    else {
      files = [];
      const walk = (dir: string, depth: number) => {
        if (files.length > 20_000 || depth > 8) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          if (SKIP.has(e.name) || (e.name.startsWith('.') && e.name !== '.github')) continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) walk(full, depth + 1);
          else files.push(path.relative(this.cwd, full));
        }
      };
      walk(this.cwd, 0);
    }
    const dirs = new Set<string>();
    for (const f of files) {
      let d = path.dirname(f);
      while (d !== '.' && !dirs.has(d + '/')) {
        dirs.add(d + '/');
        d = path.dirname(d);
      }
    }
    this.files = [...dirs, ...files];
  }

  search(query: string, limit = 8): string[] {
    const q = query.toLowerCase();
    const scored: { f: string; score: number }[] = [];
    for (const f of this.list()) {
      const lf = f.toLowerCase();
      const base = path.basename(lf.replace(/\/$/, ''));
      let score: number;
      if (!q) score = f.includes('/') && !f.endsWith('/') ? 3 : 1;
      else if (base.startsWith(q)) score = 0;
      else if (lf.startsWith(q)) score = 1;
      else if (lf.includes(q)) score = 2;
      else continue;
      scored.push({ f, score: score * 1000 + f.length });
    }
    return scored
      .sort((a, b) => a.score - b.score)
      .slice(0, limit)
      .map((s) => s.f);
  }
}

// ---------------------------------------------------------------- transcript for --resume

/** Strip what Vesper added to a user message (attachments, notes) for display. */
export function userDisplayText(content: string): string | undefined {
  if (content.startsWith('<tool_response')) return undefined;
  if (content.startsWith('This conversation was compacted')) return undefined;
  const cut = content.search(/\n\n<(file|folder|system-note|hook-context|hook-feedback) /);
  const cut2 = content.search(/\n\n<(system-note|hook-context|hook-feedback)>/);
  const ends = [cut, cut2].filter((i) => i >= 0);
  return (ends.length ? content.slice(0, Math.min(...ends)) : content).trim();
}

export function transcriptToItems(
  messages: Message[],
  toolResults: Map<string, { summary?: string; isError?: boolean }>,
  tools: AnyTool[],
): Item[] {
  const items: Item[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      if (m.content.startsWith('<bash-input>')) continue;
      const t = userDisplayText(m.content);
      if (t) items.push({ kind: 'user', id: itemId(), text: t });
    } else if (m.role === 'assistant') {
      if (m.content && m.content !== 'Noted.') {
        items.push({ kind: 'assistant', id: itemId(), text: m.content.replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '').trim(), first: true });
      }
      for (const c of m.tool_calls ?? []) {
        const tool = tools.find((t) => t.name === c.function.name);
        let label = c.function.name;
        try {
          if (tool) label = tool.label(parseToolArguments(c.function.arguments));
        } catch {
          /* keep name */
        }
        const r = toolResults.get(c.id);
        items.push({ kind: 'tool', id: itemId(), label, status: r?.isError ? 'error' : 'ok', summary: r?.summary });
      }
    }
  }
  return items;
}
