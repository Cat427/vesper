import chalk from 'chalk';
import stripAnsi from 'strip-ansi';
import { describe, expect, it } from 'vitest';
import { highlight, parseMouse, selectedText, tidyCopied, wordAt } from '../src/ui/selection.js';

chalk.level = 3;

describe('mouse reports', () => {
  it('reads wheel, press, drag and release', () => {
    expect(parseMouse('\x1b[<64;10;5M\x1b[<65;10;5M').map((e) => [e.kind, e.delta])).toEqual([['wheel', 1], ['wheel', -1]]);
    expect(parseMouse('\x1b[<68;10;5M')[0]).toMatchObject({ kind: 'wheel', delta: 1 }); // shift held
    expect(parseMouse('\x1b[<0;3;4M\x1b[<32;5;4M\x1b[<0;6;4m').map((e) => [e.kind, e.x, e.y])).toEqual([
      ['press', 3, 4],
      ['drag', 5, 4],
      ['release', 6, 4],
    ]);
    expect(parseMouse('\x1b[<2;1;1M')[0]).toMatchObject({ kind: 'press', button: 2 });
    expect(parseMouse('hello')).toEqual([]);
  });
});

describe('selection', () => {
  const lines = [chalk.red('first line here'), '  second ' + chalk.bold('bold') + ' text', 'third'];
  // line numbers count from the bottom: 2 = "first…", 0 = "third"
  it('copies across lines without colors, in reading order', () => {
    expect(selectedText(lines, { anchor: { line: 2, col: 6 }, focus: { line: 1, col: 7 } })).toBe('line here\n  second');
    // dragged upwards: same text
    expect(selectedText(lines, { anchor: { line: 1, col: 7 }, focus: { line: 2, col: 6 } })).toBe('line here\n  second');
    expect(selectedText(lines, { anchor: { line: 1, col: 9 }, focus: { line: 1, col: 12 } })).toBe('bold');
  });

  it('highlights only the selected columns and keeps the rest', () => {
    const h = highlight(lines[1], 9, 13);
    expect(stripAnsi(h)).toBe(stripAnsi(lines[1]));
    expect(h).toContain(chalk.inverse('bold'));
  });

  it('finds the word under a double-click, paths included', () => {
    const l = 'see src/ui/App.tsx now';
    expect(wordAt(l, 8)).toEqual([4, 17]);
    expect(wordAt(l, 3)).toEqual([3, 3]); // a space
  });

  it('leaves box borders out of copied text', () => {
    expect(
      tidyCopied([
        '╭──────────────╮',
        '│ Run this?     │',
        'rm -rf build      │',
        '│ ⚠ Deletes files │',
        '╰──────────────╯',
      ]),
    ).toBe('Run this?\nrm -rf build\n⚠ Deletes files');
  });
});
