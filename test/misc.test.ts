import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { mergeSettings, DEFAULT_SETTINGS, directoryWarnings, isTrusted, trustFolder } from '../src/config.js';
import { expandCommand, splitArgs } from '../src/custom-commands.js';
import { parseFrontmatter } from '../src/frontmatter.js';
import { Hooks, matches } from '../src/hooks.js';
import { sseEvents } from '../src/llm/client.js';
import { repairMessages } from '../src/session.js';
import * as E from '../src/ui/editor.js';
import { renderMarkdown, splitFinishedBlocks } from '../src/ui/markdown.js';
import { expandPastes } from '../src/ui/PromptInput.js';
import { userDisplayText } from '../src/ui/support.js';
import { pickTagline, taglinesFor } from '../src/ui/taglines.js';

describe('settings merge', () => {
  it('deep-merges and concatenates rule lists', () => {
    const a = mergeSettings(DEFAULT_SETTINGS, { permissions: { allow: ['Bash(ls)'] }, model: 'a' });
    const b = mergeSettings(a, { permissions: { allow: ['Edit'] }, thinking: 'high' });
    expect(b.permissions.allow).toEqual(['Bash(ls)', 'Edit']);
    expect(b.model).toBe('a');
    expect(b.thinking).toBe('high');
    expect(DEFAULT_SETTINGS.permissions.allow).toEqual([]);
  });
});

describe('directory warnings', () => {
  it('warns in the home folder and filesystem root', () => {
    expect(directoryWarnings(os.homedir()).some((w) => w.level === 'warn')).toBe(true);
    expect(directoryWarnings('/').some((w) => w.level === 'warn')).toBe(true);
  });
  it('notes a folder without git', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vesper-nogit-'));
    expect(directoryWarnings(d).some((w) => /not a git repository/.test(w.text))).toBe(true);
    fs.rmSync(d, { recursive: true });
  });
});

describe('frontmatter and custom commands', () => {
  it('parses frontmatter', () => {
    const r = parseFrontmatter('---\ndescription: "Do it"\nargument-hint: [x]\n---\nBody $ARGUMENTS');
    expect(r.data).toEqual({ description: 'Do it', 'argument-hint': '[x]' });
    expect(r.body).toBe('Body $ARGUMENTS');
  });
  it('splits quoted args', () => {
    expect(splitArgs('a "b c" \'d\'')).toEqual(['a', 'b c', 'd']);
  });
  it('expands $ARGUMENTS, $1 and !`cmd`', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vesper-cmd-'));
    const f = path.join(d, 'x.md');
    fs.writeFileSync(f, '---\ndescription: t\n---\nFix $1 in "$ARGUMENTS". Now: !`echo 42`');
    const out = await expandCommand({ name: 'x', description: 't', file: f, source: 'user' }, 'bug1 fast', d, true);
    expect(out).toBe('Fix bug1 in "bug1 fast". Now: 42');
    const safe = await expandCommand({ name: 'x', description: 't', file: f, source: 'user' }, 'a', d, false);
    expect(safe).toContain('!`echo 42`');
    fs.rmSync(d, { recursive: true });
  });
});

describe('hooks', () => {
  it('matches tool names by regex', () => {
    expect(matches('Edit|Write', 'Write')).toBe(true);
    expect(matches('Edit', 'Bash')).toBe(false);
    expect(matches(undefined, 'Bash')).toBe(true);
  });
  it('blocks on exit code 2 and passes JSON on stdin', async () => {
    const h = new Hooks(
      { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'grep -q "rm -rf" && { echo "no deleting" >&2; exit 2; } || exit 0' }] }] },
      os.tmpdir(),
      () => 'sid',
    );
    const bad = await h.run('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'rm -rf /' } }, 'Bash');
    expect(bad.blocked).toBe(true);
    expect(bad.reason).toBe('no deleting');
    const ok = await h.run('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } }, 'Bash');
    expect(ok.blocked).toBe(false);
  });
  it('reads permission decisions and context from JSON output', async () => {
    const h = new Hooks(
      {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'echo \'{"permissionDecision":"allow"}\'' }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo "Today is a holiday"' }] }],
      },
      os.tmpdir(),
      () => 'sid',
    );
    expect((await h.run('PreToolUse', {}, 'Bash')).permission).toBe('allow');
    expect((await h.run('UserPromptSubmit', { prompt: 'x' })).context).toBe('Today is a holiday');
  });
});

describe('sseEvents', () => {
  it('handles events split across chunks and CRLF', async () => {
    const enc = new TextEncoder();
    const parts = ['data: {"a":', '1}\r\n\r\ndata: {"b":2}\n', '\ndata: [DONE]\n\n'];
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of parts) c.enqueue(enc.encode(p));
        c.close();
      },
    });
    const out: string[] = [];
    for await (const d of sseEvents(stream)) out.push(d);
    expect(out).toEqual(['{"a":1}', '{"b":2}', '[DONE]']);
  });
});

describe('session repair', () => {
  it('answers dangling tool calls', () => {
    const fixed = repairMessages([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
    ]);
    expect(fixed).toHaveLength(3);
    expect(fixed[2]).toMatchObject({ role: 'tool', tool_call_id: 'a' });
  });
});

describe('editor', () => {
  it('edits text', () => {
    let s: E.EditState = { text: '', cursor: 0 };
    s = E.insert(s, 'hello world');
    s = E.deleteWordBack(s);
    expect(s).toEqual({ text: 'hello ', cursor: 6 });
    s = E.insert(s, 'there\nsecond line');
    s = E.vertical(s, -1)!;
    expect(E.position(s).line).toBe(0);
    s = E.lineStart(s);
    s = E.killToLineEnd(s);
    expect(s.text).toBe('\nsecond line');
  });
  it('moves over emoji as one character', () => {
    let s: E.EditState = { text: 'a😀', cursor: 3 };
    s = E.backspace(s);
    expect(s).toEqual({ text: 'a', cursor: 1 });
  });
  it('expands collapsed pastes', () => {
    expect(expandPastes('see [Pasted text #1 +40 lines] ok', new Map([[1, 'BIG']]))).toBe('see BIG ok');
  });
});

describe('markdown', () => {
  it('splits finished blocks for streaming', () => {
    const [done, rest] = splitFinishedBlocks('# Title\n\nFirst para.\n\nSecond para is still go');
    expect(done).toBe('# Title\n\nFirst para.\n\n');
    expect(rest).toBe('Second para is still go');
  });
  it('never splits inside an open code fence', () => {
    const text = '```js\nconst a = 1;\n\nconst b = 2;\n';
    expect(splitFinishedBlocks(text)[0]).toBe('');
  });
  it('renders tables within the width', () => {
    const out = renderMarkdown('| a | b |\n|---|---|\n| one | a much longer cell that has to be cut down |', 30);
    // eslint-disable-next-line no-control-regex
    const plain = out.replace(/\x1b\[[0-9;]*m/g, '');
    for (const line of plain.split('\n')) expect([...line].length).toBeLessThanOrEqual(30);
  });
  it('strips Vesper additions from user text on resume', () => {
    expect(userDisplayText('fix it\n\n<file path="a">\n1\tx\n</file>')).toBe('fix it');
    expect(userDisplayText('<tool_response name="x">')).toBeUndefined();
  });
});

describe('taglines', () => {
  const at = (iso: string) => new Date(iso);
  it('follow the time of day', () => {
    // A Wednesday, so no special-day lines.
    expect(taglinesFor(at('2026-12-02T08:00:00'))).toContain('coffee first, then code');
    expect(taglinesFor(at('2026-12-02T14:00:00'))).toContain('bright skies, clean commits');
    expect(taglinesFor(at('2026-12-02T18:30:00'))).toContain('your evening star for code');
    expect(taglinesFor(at('2026-12-02T22:00:00'))).toContain('night owl hours, let\'s go');
    expect(taglinesFor(at('2026-12-02T02:00:00'))).toContain('still up? me too');
  });
  it('covers every hour', () => {
    for (let h = 0; h < 24; h++) expect(taglinesFor(new Date(2026, 11, 2, h)).length).toBeGreaterThan(0);
  });
  it('picks different lines', () => {
    const seen = new Set(Array.from({ length: 60 }, () => pickTagline(at('2026-12-02T18:30:00'))));
    expect(seen.size).toBeGreaterThan(2);
  });
  it('uses special days sometimes', () => {
    const friday = at('2026-12-04T17:00:00');
    expect(pickTagline(friday, () => 0)).toMatch(/Friday/);
    expect(taglinesFor(friday)).toContain(pickTagline(friday, () => 0.9));
  });
});

describe('folder trust', () => {
  it('covers subfolders, except when the trusted folder is home or /', () => {
    const old = process.env.VESPER_HOME;
    process.env.VESPER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vesper-trust-'));
    try {
      const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'vesper-proj-'));
      trustFolder(proj);
      expect(isTrusted(path.join(proj, 'sub', 'deeper'))).toBe(true);
      trustFolder(os.homedir());
      expect(isTrusted(os.homedir())).toBe(true);
      expect(isTrusted(path.join(os.homedir(), 'Downloads', 'random-repo'))).toBe(false);
      trustFolder('/');
      expect(isTrusted('/opt/something')).toBe(false);
    } finally {
      process.env.VESPER_HOME = old;
    }
  });
});
