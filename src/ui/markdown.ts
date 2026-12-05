// Markdown -> ANSI text for the terminal. Ink wraps the result to the window width, so this
// only needs the width for things that must be laid out by hand (tables, rules).
import { highlight, supportsLanguage } from 'cli-highlight';
import { marked, type Token, type Tokens } from 'marked';
import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import { c } from './theme.js';

export function renderMarkdown(text: string, width: number): string {
  const tokens = marked.lexer(text);
  return wrapLines(renderBlocks(tokens, width).replace(/\n{3,}/g, '\n\n').trimEnd(), width);
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;

/**
 * Wrap every line to `width` ourselves, so no line is ever wider than the terminal (letting
 * Ink re-wrap styled text can produce lines one column too wide). Continuation lines keep the
 * line's indent, plus the bullet's width for list items.
 */
export function wrapLines(text: string, width: number): string {
  const w = Math.max(10, width);
  return text
    .split('\n')
    .map((line) => {
      if (stringWidth(line) <= w) return line;
      const plain = line.replace(ANSI, '');
      const lead = /^(\s*(?:[•◦☐☑]|\d+\.|│)?\s*)/.exec(plain)?.[1] ?? '';
      const indent = ' '.repeat(Math.min(stringWidth(lead), Math.floor(w / 2)));
      const rows = wrapAnsi(line, w, { hard: true, trim: false, wordWrap: true }).split('\n');
      const out: string[] = [rows[0].replace(/\s+$/, '')];
      // Re-wrap the rest at the narrower width so the indent fits.
      const rest = rows.slice(1).join(' ').replace(/^\s+/, '');
      if (rest) {
        for (const r of wrapAnsi(rest, w - indent.length, { hard: true, trim: true }).split('\n')) out.push(indent + r);
      }
      return out.join('\n');
    })
    .join('\n');
}

function renderBlocks(tokens: Token[], width: number): string {
  const out: string[] = [];
  for (const t of tokens) {
    const s = renderBlock(t, width);
    if (s !== undefined) out.push(s);
  }
  return out.join('\n');
}

function renderBlock(t: Token, width: number): string | undefined {
  switch (t.type) {
    case 'space':
      return undefined;
    case 'heading': {
      const h = t as Tokens.Heading;
      const body = renderInline(h.tokens);
      return (h.depth <= 2 ? c.heading(body) : c.bold(body)) + '\n';
    }
    case 'paragraph':
      return renderInline((t as Tokens.Paragraph).tokens) + '\n';
    case 'text': {
      const tt = t as Tokens.Text;
      return (tt.tokens ? renderInline(tt.tokens) : tt.text) + '\n';
    }
    case 'code':
      return renderCode((t as Tokens.Code).text, (t as Tokens.Code).lang) + '\n';
    case 'blockquote': {
      const inner = renderBlocks((t as Tokens.Blockquote).tokens, width - 2).trimEnd();
      return inner.split('\n').map((l) => c.dim('│ ') + c.italic(l)).join('\n') + '\n';
    }
    case 'list':
      return renderList(t as Tokens.List, width, 0) + '\n';
    case 'hr':
      return c.dim('─'.repeat(Math.max(4, Math.min(width, 80)))) + '\n';
    case 'table':
      return renderTable(t as Tokens.Table, width) + '\n';
    case 'html':
      return (t as Tokens.HTML).text;
    default:
      return 'raw' in t ? String(t.raw) : undefined;
  }
}

function renderList(list: Tokens.List, width: number, depth: number): string {
  const lines: string[] = [];
  const start = typeof list.start === 'number' ? list.start : 1;
  list.items.forEach((item, i) => {
    const bullet = list.ordered ? `${start + i}.` : depth % 2 ? '◦' : '•';
    const marker = item.task ? (item.checked ? c.success('☑') : '☐') : c.dim(bullet);
    // Nested lists are rendered without indent; the parent adds `pad` to every line.
    const pad = ' '.repeat(stringWidth(list.ordered ? bullet : '•') + 1);
    const parts: string[] = [];
    for (const tok of item.tokens) {
      if (tok.type === 'list') parts.push(renderList(tok as Tokens.List, width, depth + 1));
      else if (tok.type === 'text') {
        const tt = tok as Tokens.Text;
        parts.push(tt.tokens ? renderInline(tt.tokens) : tt.text);
      } else if (tok.type === 'checkbox') continue;
      else {
        const s = renderBlock(tok, width - 4);
        if (s) parts.push(s.trimEnd());
      }
    }
    const body = parts.join('\n').split('\n');
    lines.push(`${marker} ${body[0] ?? ''}`);
    for (const l of body.slice(1)) lines.push(l.trim() === '' ? '' : `${pad}${l}`);
  });
  return lines.join('\n');
}

export function renderCode(code: string, lang?: string): string {
  const language = (lang ?? '').split(/\s/)[0];
  let body = code;
  try {
    if (language && supportsLanguage(language)) body = highlight(code, { language, ignoreIllegals: true });
    else if (!language) body = c.code(code);
  } catch {
    body = c.code(code);
  }
  return body
    .split('\n')
    .map((l) => '  ' + l)
    .join('\n');
}

function renderInline(tokens: Token[] | undefined): string {
  if (!tokens) return '';
  let s = '';
  for (const t of tokens) {
    switch (t.type) {
      case 'strong':
        s += c.bold(renderInline((t as Tokens.Strong).tokens));
        break;
      case 'em':
        s += c.italic(renderInline((t as Tokens.Em).tokens));
        break;
      case 'del':
        s += c.dim.strikethrough(renderInline((t as Tokens.Del).tokens));
        break;
      case 'codespan':
        s += c.code(unescape((t as Tokens.Codespan).text));
        break;
      case 'link': {
        const l = t as Tokens.Link;
        const label = renderInline(l.tokens);
        s += l.href === l.text || l.href === `mailto:${l.text}` ? c.link(l.href) : `${label} ${c.dim('(')}${c.link(l.href)}${c.dim(')')}`;
        break;
      }
      case 'image':
        s += c.dim(`[image: ${(t as Tokens.Image).text || (t as Tokens.Image).href}]`);
        break;
      case 'br':
        s += '\n';
        break;
      case 'escape':
        s += (t as Tokens.Escape).text;
        break;
      case 'text': {
        const tt = t as Tokens.Text;
        s += tt.tokens ? renderInline(tt.tokens) : unescape(tt.text);
        break;
      }
      case 'html':
        s += (t as Tokens.HTML).text;
        break;
      default:
        s += 'raw' in t ? String(t.raw) : '';
    }
  }
  return s;
}

function unescape(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function renderTable(t: Tokens.Table, width: number): string {
  const header = t.header.map((h) => renderInline(h.tokens));
  const rows = t.rows.map((r) => r.map((cell) => renderInline(cell.tokens)));
  const cols = header.length;
  const natural = Array.from({ length: cols }, (_, i) => Math.max(stringWidth(header[i]), ...rows.map((r) => stringWidth(r[i] ?? '')), 3));
  // Shrink the widest columns until the table fits.
  const avail = Math.max(cols * 4, width - (cols * 3 + 1));
  const widths = [...natural];
  while (widths.reduce((a, b) => a + b, 0) > avail) {
    const i = widths.indexOf(Math.max(...widths));
    if (widths[i] <= 4) break;
    widths[i]--;
  }
  const fit = (s: string, w: number) => {
    const sw = stringWidth(s);
    if (sw <= w) return s + ' '.repeat(w - sw);
    // Cut plain text; styled cells that don't fit lose their styling.
    // eslint-disable-next-line no-control-regex
    const plain = s.replace(/\x1b\[[0-9;]*m/g, '');
    let out = '';
    for (const ch of plain) {
      if (stringWidth(out + ch) > w - 1) break;
      out += ch;
    }
    return out + '…' + ' '.repeat(Math.max(0, w - stringWidth(out) - 1));
  };
  const line = (l: string, m: string, r: string) => c.dim(l + widths.map((w) => '─'.repeat(w + 2)).join(m) + r);
  const row = (cells: string[], bold = false) =>
    c.dim('│') + cells.map((cell, i) => ' ' + (bold ? c.bold(fit(cell, widths[i])) : fit(cell, widths[i])) + ' ').join(c.dim('│')) + c.dim('│');
  return [line('┌', '┬', '┐'), row(header, true), line('├', '┼', '┤'), ...rows.map((r) => row(r)), line('└', '┴', '┘')].join('\n');
}

/**
 * For streaming: split text into the part made of finished markdown blocks (safe to print
 * for good) and the unfinished tail that may still change.
 */
export function splitFinishedBlocks(text: string): [done: string, rest: string] {
  if (!text.includes('\n')) return ['', text];
  let tokens: Token[];
  try {
    tokens = marked.lexer(text);
  } catch {
    return ['', text];
  }
  let last = tokens.length - 1;
  while (last >= 0 && tokens[last].type === 'space') last--;
  if (last <= 0) return ['', text];
  // Lists and tables can keep growing after a blank line; keep the last block open.
  let done = '';
  for (let i = 0; i < last; i++) done += tokens[i].raw;
  if (!text.startsWith(done)) return ['', text];
  return [done, text.slice(done.length)];
}
