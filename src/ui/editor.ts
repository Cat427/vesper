// Text editing for the prompt box, as pure functions on {text, cursor} so they're easy to test.

export interface EditState {
  text: string;
  cursor: number;
}

export function insert(s: EditState, str: string): EditState {
  return { text: s.text.slice(0, s.cursor) + str + s.text.slice(s.cursor), cursor: s.cursor + str.length };
}

export function backspace(s: EditState): EditState {
  if (s.cursor === 0) return s;
  const prev = prevCharIndex(s.text, s.cursor);
  return { text: s.text.slice(0, prev) + s.text.slice(s.cursor), cursor: prev };
}

export function del(s: EditState): EditState {
  if (s.cursor >= s.text.length) return s;
  const next = nextCharIndex(s.text, s.cursor);
  return { text: s.text.slice(0, s.cursor) + s.text.slice(next), cursor: s.cursor };
}

export function left(s: EditState): EditState {
  return { ...s, cursor: prevCharIndex(s.text, s.cursor) };
}

export function right(s: EditState): EditState {
  return { ...s, cursor: nextCharIndex(s.text, s.cursor) };
}

/** Move over a whole surrogate pair, not half of an emoji. */
function prevCharIndex(text: string, i: number): number {
  if (i <= 0) return 0;
  const code = text.charCodeAt(i - 1);
  return code >= 0xdc00 && code <= 0xdfff && i >= 2 ? i - 2 : i - 1;
}

function nextCharIndex(text: string, i: number): number {
  if (i >= text.length) return text.length;
  const code = text.charCodeAt(i);
  return code >= 0xd800 && code <= 0xdbff && i + 1 < text.length ? i + 2 : i + 1;
}

export function lineStart(s: EditState): EditState {
  return { ...s, cursor: s.text.lastIndexOf('\n', s.cursor - 1) + 1 };
}

export function lineEnd(s: EditState): EditState {
  const e = s.text.indexOf('\n', s.cursor);
  return { ...s, cursor: e < 0 ? s.text.length : e };
}

export function wordLeft(s: EditState): EditState {
  let i = s.cursor;
  while (i > 0 && /\s/.test(s.text[i - 1])) i--;
  while (i > 0 && !/\s/.test(s.text[i - 1])) i--;
  return { ...s, cursor: i };
}

export function wordRight(s: EditState): EditState {
  let i = s.cursor;
  while (i < s.text.length && /\s/.test(s.text[i])) i++;
  while (i < s.text.length && !/\s/.test(s.text[i])) i++;
  return { ...s, cursor: i };
}

export function deleteWordBack(s: EditState): EditState {
  const w = wordLeft(s);
  return { text: s.text.slice(0, w.cursor) + s.text.slice(s.cursor), cursor: w.cursor };
}

export function killToLineEnd(s: EditState): EditState {
  const e = lineEnd(s).cursor;
  // At the end of a line, kill the newline.
  const end = e === s.cursor && e < s.text.length ? e + 1 : e;
  return { text: s.text.slice(0, s.cursor) + s.text.slice(end), cursor: s.cursor };
}

export function killToLineStart(s: EditState): EditState {
  const st = lineStart(s).cursor;
  return { text: s.text.slice(0, st) + s.text.slice(s.cursor), cursor: st };
}

/** Line and column of the cursor. */
export function position(s: EditState): { line: number; col: number; lines: string[] } {
  const lines = s.text.split('\n');
  let rest = s.cursor;
  for (let i = 0; i < lines.length; i++) {
    if (rest <= lines[i].length) return { line: i, col: rest, lines };
    rest -= lines[i].length + 1;
  }
  return { line: lines.length - 1, col: lines[lines.length - 1].length, lines };
}

/** Move up or down a line, keeping the column. Returns undefined at the first/last line. */
export function vertical(s: EditState, dir: -1 | 1): EditState | undefined {
  const { line, col, lines } = position(s);
  const target = line + dir;
  if (target < 0 || target >= lines.length) return undefined;
  let cursor = 0;
  for (let i = 0; i < target; i++) cursor += lines[i].length + 1;
  cursor += Math.min(col, lines[target].length);
  return { ...s, cursor };
}

/** The @word or /word being typed at the cursor, for autocomplete. */
export function tokenAtCursor(s: EditState): { start: number; token: string } | undefined {
  let i = s.cursor;
  while (i > 0 && !/\s/.test(s.text[i - 1])) i--;
  const token = s.text.slice(i, s.cursor);
  if (!token) return undefined;
  return { start: i, token };
}

export function replaceRange(s: EditState, start: number, end: number, str: string): EditState {
  return { text: s.text.slice(0, start) + str + s.text.slice(end), cursor: start + str.length };
}
