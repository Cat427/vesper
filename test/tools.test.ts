import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/config.js';
import { BashTool } from '../src/tools/bash.js';
import { EditTool, ReadTool, WriteTool, applyEdit } from '../src/tools/files.js';
import { GlobTool, GrepTool, LsTool, globToRegExp } from '../src/tools/search.js';
import type { ToolContext } from '../src/tools/types.js';

let dir: string;
function ctx(): ToolContext {
  return {
    cwd: dir,
    shellCwd: dir,
    settings: structuredClone(DEFAULT_SETTINGS),
    signal: new AbortController().signal,
    readFiles: new Map(),
    todos: [],
    setTodos() {},
  };
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-test-'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/app.ts'), 'function main() {\n    console.log("hi");\n    return 1;\n}\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\nhello world\n');
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('applyEdit', () => {
  it('replaces a unique match', () => {
    const r = applyEdit('a b c', { file_path: '', old_string: 'b', new_string: 'X' });
    expect(r).toEqual({ result: 'a X c', replaced: 1 });
  });
  it('refuses ambiguous matches unless replace_all', () => {
    expect(applyEdit('x x', { file_path: '', old_string: 'x', new_string: 'y' })).toMatch(/appears 2 times/);
    expect(applyEdit('x x', { file_path: '', old_string: 'x', new_string: 'y', replace_all: true })).toEqual({ result: 'y y', replaced: 2 });
  });
  it('forgives wrong indentation and re-indents the replacement', () => {
    const text = 'def f():\n    if x:\n        return 1\n';
    const r = applyEdit(text, { file_path: '', old_string: 'if x:\n    return 1', new_string: 'if x:\n    return 2' });
    expect(r).toEqual({ result: 'def f():\n    if x:\n        return 2\n', replaced: 1 });
  });
  it('explains when nothing matches', () => {
    expect(applyEdit('abc', { file_path: '', old_string: 'zzz', new_string: 'y' })).toMatch(/not found/);
  });
});

describe('file tools', () => {
  it('Read numbers lines and records the read', async () => {
    const c = ctx();
    const r = await ReadTool.run({ file_path: 'src/app.ts' }, c);
    expect(r.output).toContain('1\tfunction main() {');
    expect(c.readFiles.has(path.join(dir, 'src/app.ts'))).toBe(true);
  });

  it('Edit requires a read first, then edits and returns a diff', async () => {
    const c = ctx();
    const input = { file_path: 'src/app.ts', old_string: 'return 1;', new_string: 'return 2;' };
    const before = await EditTool.run(input, c);
    expect(before.isError).toBe(true);
    expect(before.output).toMatch(/Read/);
    await ReadTool.run({ file_path: 'src/app.ts' }, c);
    const r = await EditTool.run(input, c);
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(dir, 'src/app.ts'), 'utf8')).toContain('return 2;');
    expect(r.display?.kind).toBe('diff');
  });

  it('Write creates new files without a read', async () => {
    const r = await WriteTool.run({ file_path: 'new/dir/x.txt', content: 'hello\n' }, ctx());
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(dir, 'new/dir/x.txt'), 'utf8')).toBe('hello\n');
  });

  it('Glob, Grep and LS find things', async () => {
    const g = await GlobTool.run({ pattern: '**/*.ts' }, ctx());
    expect(g.output).toContain('src/app.ts');
    const gr = await GrepTool.run({ pattern: 'hello', output_mode: 'content' }, ctx());
    expect(gr.output).toMatch(/README\.md:2:hello world/);
    const ls = await LsTool.run({}, ctx());
    expect(ls.output.split('\n')[0]).toMatch(/\/$/);
  });
});

describe('Bash', () => {
  it('runs commands and keeps the working folder between calls', async () => {
    const c = ctx();
    await BashTool.run({ command: 'cd src' }, c);
    expect(c.shellCwd).toBe(fs.realpathSync(path.join(dir, 'src')));
    const r = await BashTool.run({ command: 'ls' }, c);
    expect(r.output).toContain('app.ts');
  });
  it('reports exit codes', async () => {
    const r = await BashTool.run({ command: 'echo oops >&2; exit 3' }, ctx());
    expect(r.isError).toBe(true);
    expect(r.output).toContain('oops');
    expect(r.output).toContain('Exit code 3');
  });
  it('times out', async () => {
    const r = await BashTool.run({ command: 'sleep 5', timeout: 300 }, ctx());
    expect(r.output).toMatch(/timeout/);
  });
  it('can be interrupted', async () => {
    const ac = new AbortController();
    const c = { ...ctx(), signal: ac.signal };
    setTimeout(() => ac.abort(), 200);
    const started = Date.now();
    const r = await BashTool.run({ command: 'sleep 10' }, c);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(r.output).toMatch(/interrupted/);
  });
});

describe('globToRegExp', () => {
  it('handles ** and braces', () => {
    expect(globToRegExp('src/**/*.ts').test('src/a/b/c.ts')).toBe(true);
    expect(globToRegExp('src/**/*.ts').test('src/c.ts')).toBe(true);
    expect(globToRegExp('*.{js,ts}').test('a.ts')).toBe(true);
    expect(globToRegExp('*.ts').test('a/b.ts')).toBe(false);
  });
});
