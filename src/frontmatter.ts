/** Parse a markdown file with optional `---` frontmatter of simple `key: value` lines. */
export function parseFrontmatter(text: string): { data: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { data: {}, body: text };
  const data: Record<string, string> = {};
  let lastKey = '';
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) {
      lastKey = kv[1];
      data[lastKey] = unquote(kv[2].trim());
    } else if (lastKey && /^\s+\S/.test(line)) {
      // folded continuation line
      data[lastKey] = (data[lastKey] ? data[lastKey] + ' ' : '') + unquote(line.trim());
    }
  }
  return { data, body: text.slice(m[0].length) };
}

function unquote(s: string): string {
  if (s === '>' || s === '|') return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  return s;
}
