// Selecting and copying text in full-screen mode. Vesper receives the mouse there (for the
// wheel), so the terminal can't select by itself; we draw the selection and copy it ourselves.
import { spawn, spawnSync } from 'node:child_process';
import chalk from 'chalk';
import sliceAnsi from 'slice-ansi';
import stringWidth from 'string-width';
import stripAnsi from 'strip-ansi';

/** A spot in the transcript. `line` counts from the bottom (0 = last line), so scrolling and
 * loading older lines don't move it. `col` is a screen column. */
export interface Pos {
  line: number;
  col: number;
}

export interface Selection {
  anchor: Pos;
  focus: Pos;
}

export interface MouseEvent {
  kind: 'press' | 'drag' | 'release' | 'wheel';
  button: number; // 0 left, 1 middle, 2 right
  x: number; // 1-based column
  y: number; // 1-based row
  delta: number; // wheel: +1 up, -1 down
}

/** SGR mouse reports: ESC [ < b ; x ; y (M press/motion | m release). */
export function parseMouse(data: string): MouseEvent[] {
  const out: MouseEvent[] = [];
  // eslint-disable-next-line no-control-regex
  for (const m of data.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)) {
    const b = Number(m[1]);
    const x = Number(m[2]);
    const y = Number(m[3]);
    const base = b & ~(4 | 8 | 16); // ignore shift/alt/ctrl
    if (base === 64 || base === 65) out.push({ kind: 'wheel', button: 0, x, y, delta: base === 64 ? 1 : -1 });
    else if (m[4] === 'm') out.push({ kind: 'release', button: base & 3, x, y, delta: 0 });
    else if (base & 32) out.push({ kind: 'drag', button: base & 3, x, y, delta: 0 });
    else out.push({ kind: 'press', button: base & 3, x, y, delta: 0 });
  }
  return out;
}

/** Start and end of a selection in reading order (end is inclusive). */
export function ordered(s: Selection): { start: Pos; end: Pos } {
  const aFirst = s.anchor.line > s.focus.line || (s.anchor.line === s.focus.line && s.anchor.col <= s.focus.col);
  return aFirst ? { start: s.anchor, end: s.focus } : { start: s.focus, end: s.anchor };
}

export function isEmpty(s: Selection): boolean {
  return s.anchor.line === s.focus.line && s.anchor.col === s.focus.col;
}

/** Columns [from, to) of line `fromBottom` that are selected, or undefined. */
export function selectedRange(s: Selection, fromBottom: number): [number, number] | undefined {
  const { start, end } = ordered(s);
  if (fromBottom > start.line || fromBottom < end.line) return undefined;
  const from = fromBottom === start.line ? start.col : 0;
  const to = fromBottom === end.line ? end.col + 1 : Infinity;
  return [from, to];
}

/** The line with columns [from, to) drawn inverted. */
export function highlight(line: string, from: number, to: number): string {
  const w = stringWidth(line);
  const end = Math.min(to, w);
  if (from >= end) return line;
  return sliceAnsi(line, 0, from) + chalk.inverse(stripAnsi(sliceAnsi(line, from, end))) + sliceAnsi(line, end, w);
}

/** The selected text, without colors. `lines` is the whole transcript, top to bottom. */
export function selectedText(lines: string[], s: Selection): string {
  const { start, end } = ordered(s);
  const out: string[] = [];
  for (let fb = start.line; fb >= end.line; fb--) {
    const line = stripAnsi(lines[lines.length - 1 - fb] ?? '');
    const [from, to] = selectedRange(s, fb)!;
    out.push(sliceAnsi(line, from, to === Infinity ? stringWidth(line) : to).trimEnd());
  }
  return tidyCopied(out);
}

/** Drop box borders from copied rows: the frame lines of boxes, and │ at either edge. */
export function tidyCopied(rows: string[]): string {
  const out: string[] = [];
  for (const row of rows) {
    if (row.trim() && /^[\s╭╮╰╯─│]*$/.test(row) && /[╭╮╰╯─]/.test(row)) continue;
    out.push(row.replace(/^\s*│ ?/, '').replace(/\s*│\s*$/, '').trimEnd());
  }
  while (out.length && !out[0].trim()) out.shift();
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.join('\n');
}

/** Columns [from, to] (inclusive) of the word under `col`. */
export function wordAt(line: string, col: number): [number, number] {
  const plain = stripAnsi(line);
  const cells: string[] = [];
  for (const ch of plain) {
    const w = stringWidth(ch);
    cells.push(ch);
    for (let i = 1; i < w; i++) cells.push('');
  }
  const isWord = (c: string | undefined) => !!c && /[\p{L}\p{N}_\-./~:@]/u.test(c);
  if (!isWord(cells[col])) return [col, col];
  let a = col;
  let b = col;
  while (a > 0 && isWord(cells[a - 1])) a--;
  while (b < cells.length - 1 && (isWord(cells[b + 1]) || cells[b + 1] === '')) b++;
  return [a, b];
}

// ---------------------------------------------------------------- clipboard

function has(cmd: string): boolean {
  return spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
}

let tool: string[] | null | undefined;
function clipboardTool(): string[] | null {
  if (tool !== undefined) return tool;
  const remote = !!(process.env.SSH_CONNECTION || process.env.SSH_TTY);
  if (remote) tool = null;
  else if (process.platform === 'darwin' && has('pbcopy')) tool = ['pbcopy'];
  else if (process.env.WAYLAND_DISPLAY && has('wl-copy')) tool = ['wl-copy'];
  else if (process.env.DISPLAY && has('xclip')) tool = ['xclip', '-selection', 'clipboard'];
  else if (process.env.DISPLAY && has('xsel')) tool = ['xsel', '--clipboard', '--input'];
  else tool = null;
  return tool;
}

/** Put text on the clipboard: the system's copy tool if there is one, else the terminal (OSC 52). */
export function copyToClipboard(text: string): void {
  const t = clipboardTool();
  if (t) {
    try {
      const child = spawn(t[0], t.slice(1), { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
      child.on('error', () => osc52(text));
      child.stdin.end(text);
      child.unref();
      return;
    } catch {
      // fall through
    }
  }
  osc52(text);
}

function osc52(text: string): void {
  const seq = `\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`;
  // Inside tmux the sequence has to be passed through.
  process.stdout.write(process.env.TMUX ? `\x1bPtmux;\x1b${seq}\x1b\\` : seq);
}
