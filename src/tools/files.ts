import fs from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import type { Tool, ToolContext, ToolDisplay, ToolResult } from './types.js';
import { toolError } from './types.js';
import { displayPath, isBinary, num, plural, resolvePath, str } from './util.js';

const MAX_LINES = 2000;
const MAX_LINE_CHARS = 2000;

function mtime(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

export function makeDiff(file: string, before: string, after: string, cwd: string): ToolDisplay {
  const name = displayPath(file, cwd);
  const patch = createTwoFilesPatch(name, name, before, after, '', '', { context: 3 });
  let added = 0;
  let removed = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++;
    else if (line.startsWith('-') && !line.startsWith('---')) removed++;
  }
  return { kind: 'diff', path: name, patch, added, removed };
}

function checkFreshRead(file: string, ctx: ToolContext): string | undefined {
  if (!fs.existsSync(file)) return undefined;
  const seen = ctx.readFiles.get(file);
  if (seen === undefined) return `You must Read ${displayPath(file, ctx.cwd)} before changing it.`;
  if (mtime(file) > seen + 1) return `${displayPath(file, ctx.cwd)} changed on disk since you last read it. Read it again before changing it.`;
  return undefined;
}

// ---------------------------------------------------------------- Read

interface ReadInput {
  file_path: string;
  offset?: number;
  limit?: number;
}

export const ReadTool: Tool<ReadInput> = {
  name: 'Read',
  kind: 'read',
  description:
    'Read a text file. Returns lines numbered like `cat -n` (number, tab, text). Reads up to 2000 lines; use offset (1-based line) and limit for big files. Read a file before editing it.',
  parameters: {
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'Path of the file (absolute or relative to the working directory).' },
      offset: { type: 'number', description: 'First line to read, starting at 1.' },
      limit: { type: 'number', description: 'Number of lines to read.' },
    },
    required: ['file_path'],
  },
  label: (i) => `Read(${str(i.file_path)})`,
  paths: (i, cwd) => [resolvePath(str(i.file_path), cwd)],
  async run(input, ctx): Promise<ToolResult> {
    const file = resolvePath(str(input.file_path), ctx.cwd);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      return toolError(`File not found: ${displayPath(file, ctx.cwd)}`);
    }
    if (stat.isDirectory()) return toolError(`${displayPath(file, ctx.cwd)} is a folder. Use LS or Glob to list it.`);
    const buf = fs.readFileSync(file);
    if (isBinary(buf)) return toolError(`${displayPath(file, ctx.cwd)} is a binary file (${buf.length} bytes); it can't be shown as text.`);
    const lines = buf.toString('utf8').split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const offset = Math.max(1, Math.floor(num(input.offset) ?? 1));
    const limit = Math.max(1, Math.floor(num(input.limit) ?? MAX_LINES));
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    ctx.readFiles.set(file, stat.mtimeMs);
    if (!slice.length) {
      if (!lines.length || (lines.length === 1 && lines[0] === '')) return { output: '(the file is empty)', summary: 'Empty file' };
      return toolError(`The file has only ${lines.length} lines; offset ${offset} is past the end.`);
    }
    const width = String(offset + slice.length - 1).length;
    const body = slice
      .map((l, i) => {
        const text = l.length > MAX_LINE_CHARS ? l.slice(0, MAX_LINE_CHARS) + '… [line cut]' : l;
        return `${String(offset + i).padStart(width)}\t${text}`;
      })
      .join('\n');
    const more = offset - 1 + slice.length < lines.length;
    const note = more ? `\n\n(Showing lines ${offset}-${offset + slice.length - 1} of ${lines.length}. Use offset to read more.)` : '';
    return { output: body + note, summary: `Read ${plural(slice.length, 'line')}` };
  },
};

// ---------------------------------------------------------------- Write

interface WriteInput {
  file_path: string;
  content: string;
}

export const WriteTool: Tool<WriteInput> = {
  name: 'Write',
  kind: 'edit',
  description:
    'Create a file or replace a whole file. For changes to an existing file prefer Edit. You must Read an existing file before overwriting it.',
  parameters: {
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'Path of the file to write.' },
      content: { type: 'string', description: 'The complete new contents of the file.' },
    },
    required: ['file_path', 'content'],
  },
  label: (i) => `Write(${str(i.file_path)})`,
  paths: (i, cwd) => [resolvePath(str(i.file_path), cwd)],
  async preview(input, ctx) {
    const file = resolvePath(str(input.file_path), ctx.cwd);
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    return makeDiff(file, before, str(input.content), ctx.cwd);
  },
  async run(input, ctx) {
    const file = resolvePath(str(input.file_path), ctx.cwd);
    const stale = checkFreshRead(file, ctx);
    if (stale) return toolError(stale);
    const exists = fs.existsSync(file);
    const before = exists ? fs.readFileSync(file, 'utf8') : '';
    const content = str(input.content);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    ctx.readFiles.set(file, mtime(file));
    const lines = content.split('\n').length;
    return {
      output: `${exists ? 'Updated' : 'Created'} ${displayPath(file, ctx.cwd)} (${plural(lines, 'line')}).`,
      summary: exists ? `Rewrote ${plural(lines, 'line')}` : `Created with ${plural(lines, 'line')}`,
      display: makeDiff(file, before, content, ctx.cwd),
    };
  },
};

// ---------------------------------------------------------------- Edit

interface EditInput {
  file_path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

/**
 * Find old_string in text. Local models often get whitespace slightly wrong, so if the exact
 * text isn't there, try again ignoring trailing spaces and indentation, line by line.
 */
export function locate(text: string, old: string): { start: number; end: number; count: number; fuzzy: boolean } | undefined {
  const first = text.indexOf(old);
  if (first >= 0) {
    let count = 0;
    for (let i = text.indexOf(old); i >= 0; i = text.indexOf(old, i + Math.max(old.length, 1))) count++;
    return { start: first, end: first + old.length, count, fuzzy: false };
  }
  const norm = (l: string) => l.trim();
  const oldLines = old.replace(/\n$/, '').split('\n').map(norm);
  if (!oldLines.join('').length) return undefined;
  const lines = text.split('\n');
  const offsets: number[] = [];
  let pos = 0;
  for (const l of lines) {
    offsets.push(pos);
    pos += l.length + 1;
  }
  const hits: number[] = [];
  for (let i = 0; i + oldLines.length <= lines.length; i++) {
    let ok = true;
    for (let j = 0; j < oldLines.length; j++) {
      if (norm(lines[i + j]) !== oldLines[j]) {
        ok = false;
        break;
      }
    }
    if (ok) hits.push(i);
  }
  if (!hits.length) return undefined;
  const i = hits[0];
  const last = i + oldLines.length - 1;
  return { start: offsets[i], end: offsets[last] + lines[last].length, count: hits.length, fuzzy: true };
}

/** Re-indent new_string to match the indentation actually found in the file. */
function reindent(found: string, oldStr: string, newStr: string): string {
  const indentOf = (s: string) => /^[ \t]*/.exec(s.split('\n').find((l) => l.trim()) ?? '')?.[0] ?? '';
  const want = indentOf(found);
  const have = indentOf(oldStr);
  if (want === have) return newStr;
  return newStr
    .split('\n')
    .map((l) => (l.startsWith(have) ? want + l.slice(have.length) : l))
    .join('\n');
}

export function applyEdit(text: string, input: EditInput): { result: string; replaced: number } | string {
  const oldStr = str(input.old_string);
  const newStr = str(input.new_string);
  if (oldStr === newStr) return 'old_string and new_string are the same; nothing to change.';
  if (oldStr === '') return 'old_string is empty. To create a file use Write.';
  const hit = locate(text, oldStr);
  if (!hit) return 'old_string was not found in the file. Read the file again and copy the exact text, including indentation.';
  if (hit.fuzzy) {
    if (hit.count > 1 && !input.replace_all) return `old_string matches ${hit.count} places. Add more surrounding lines to make it unique, or set replace_all.`;
    const found = text.slice(hit.start, hit.end);
    const replacement = reindent(found, oldStr.replace(/\n$/, ''), newStr.replace(/\n$/, ''));
    return { result: text.slice(0, hit.start) + replacement + text.slice(hit.end), replaced: 1 };
  }
  if (hit.count > 1 && !input.replace_all) {
    return `old_string appears ${hit.count} times. Add more surrounding lines to make it unique, or set replace_all to change every one.`;
  }
  if (input.replace_all) return { result: text.split(oldStr).join(newStr), replaced: hit.count };
  return { result: text.slice(0, hit.start) + newStr + text.slice(hit.end), replaced: 1 };
}

export const EditTool: Tool<EditInput> = {
  name: 'Edit',
  kind: 'edit',
  description:
    'Replace text in a file. old_string must match the file exactly (copy it from Read output without the line numbers) and must be unique unless replace_all is true. Read the file first.',
  parameters: {
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'Path of the file to change.' },
      old_string: { type: 'string', description: 'The exact text to replace.' },
      new_string: { type: 'string', description: 'The text to put in its place.' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence (default false).' },
    },
    required: ['file_path', 'old_string', 'new_string'],
  },
  label: (i) => `Edit(${str(i.file_path)})`,
  paths: (i, cwd) => [resolvePath(str(i.file_path), cwd)],
  async preview(input, ctx) {
    const file = resolvePath(str(input.file_path), ctx.cwd);
    if (!fs.existsSync(file)) return undefined;
    const before = fs.readFileSync(file, 'utf8');
    const r = applyEdit(before, input);
    return typeof r === 'string' ? undefined : makeDiff(file, before, r.result, ctx.cwd);
  },
  async run(input, ctx) {
    const file = resolvePath(str(input.file_path), ctx.cwd);
    if (!fs.existsSync(file)) return toolError(`File not found: ${displayPath(file, ctx.cwd)}. Use Write to create it.`);
    const stale = checkFreshRead(file, ctx);
    if (stale) return toolError(stale);
    const before = fs.readFileSync(file, 'utf8');
    const r = applyEdit(before, input);
    if (typeof r === 'string') return toolError(r);
    fs.writeFileSync(file, r.result);
    ctx.readFiles.set(file, mtime(file));
    const d = makeDiff(file, before, r.result, ctx.cwd);
    const summary = d.kind === 'diff' ? `Added ${d.added}, removed ${d.removed} ${d.removed === 1 ? 'line' : 'lines'}` : undefined;
    return {
      output: `Edited ${displayPath(file, ctx.cwd)}${r.replaced > 1 ? ` (${r.replaced} replacements)` : ''}.`,
      summary,
      display: d,
    };
  },
};
