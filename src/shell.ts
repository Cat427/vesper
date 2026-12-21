// Reads a shell command the way bash would, so the permission rules see what will really run:
// quotes and backslashes are resolved (`"r"m` is rm), redirects are separated from words, and
// anything that can't be known in advance (variables, command substitution) is reported.

export interface ShellCommand {
  /** The command as written, without the separators around it. */
  raw: string;
  /** VAR=value in front of the command. */
  assigns: string[];
  /** The command and its arguments, unquoted, with {a,b} expanded. */
  words: string[];
  /** Files that output is redirected to (not 2>&1). */
  writes: string[];
  /** Files that input is redirected from. */
  reads: string[];
}

export interface ShellScript {
  commands: ShellCommand[];
  /** Runs a command inside the command: $(…), backticks, <(…), or quoting we can't follow. */
  substitution: boolean;
  /** Why the words can't be fully known, if they can't. */
  unclear?: string;
}

// Unquoted { , } while reading a word; quoted ones stay as they are.
const OPEN = '\u0001';
const COMMA = '\u0002';
const CLOSE = '\u0003';
const MAX_EXPANSION = 256;

/** Expand {a,b}. Returns undefined if there are too many results or the braces are a {1..9} range. */
function expandBraces(word: string): string[] | undefined {
  const close = word.indexOf(CLOSE);
  if (close < 0) return [plain(word)];
  const open = word.lastIndexOf(OPEN, close);
  if (open < 0) return expandBraces(`${word.slice(0, close)}}${word.slice(close + 1)}`); // a } on its own
  const inner = word.slice(open + 1, close);
  const before = word.slice(0, open);
  const after = word.slice(close + 1);
  if (!inner.includes(COMMA)) {
    if (inner.includes('..')) return undefined;
    return expandBraces(`${before}{${inner}}${after}`);
  }
  const out: string[] = [];
  for (const option of inner.split(COMMA)) {
    const more = expandBraces(before + option + after);
    if (!more) return undefined;
    out.push(...more);
    if (out.length > MAX_EXPANSION) return undefined;
  }
  return out;
}

function plain(word: string): string {
  return word.replaceAll(OPEN, '{').replaceAll(COMMA, ',').replaceAll(CLOSE, '}');
}

export function parseShell(cmd: string): ShellScript {
  const script: ShellScript = { commands: [], substitution: false };
  const unclear = (why: string) => {
    script.unclear ??= why;
  };
  const substitution = () => {
    script.substitution = true;
    unclear('runs a command inside another command');
  };

  let cur: ShellCommand = { raw: '', assigns: [], words: [], writes: [], reads: [] };
  let start = 0;
  let word: string | undefined;
  let quoted = false; // whether any part of the current word was quoted
  let redirect: 'write' | 'dup' | 'read' | 'text' | 'heredoc' | undefined;
  const heredocs: { end: string; literal: boolean }[] = [];
  let i = 0;

  const add = (s: string) => {
    word = (word ?? '') + s;
  };
  const endWord = () => {
    if (word === undefined) return;
    const w = word;
    const wasQuoted = quoted;
    word = undefined;
    quoted = false;
    if (redirect) {
      const target = plain(w);
      if (redirect === 'heredoc') heredocs.push({ end: target, literal: wasQuoted });
      else if (redirect === 'read') cur.reads.push(target);
      else if (redirect === 'write' || (redirect === 'dup' && !/^(\d+-?|-)$/.test(target))) cur.writes.push(target);
      redirect = undefined;
      return;
    }
    if (!cur.words.length && /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/.test(w)) {
      cur.assigns.push(plain(w));
      return;
    }
    const expanded = expandBraces(w);
    if (!expanded) unclear('uses a {…} pattern that can\'t be checked');
    // {,rm} x runs rm x: the shell drops empty results, unless they were quoted.
    if (expanded && expanded.length > 1 && expanded.includes('')) {
      if (wasQuoted) unclear('uses a {…} pattern that can\'t be checked');
      cur.words.push(...expanded.filter((x) => x));
    } else cur.words.push(...(expanded ?? [plain(w)]));
  };
  const endCommand = (at: number) => {
    endWord();
    redirect = undefined;
    cur.raw = cmd.slice(start, at).trim();
    if (cur.words.length || cur.assigns.length || cur.writes.length || cur.reads.length) script.commands.push(cur);
    cur = { raw: '', assigns: [], words: [], writes: [], reads: [] };
  };
  /** Handle a $ (inside or outside double quotes). */
  const dollar = (inQuotes: boolean) => {
    const next = cmd[i + 1] ?? '';
    const home = /^\$(HOME(?![A-Za-z0-9_])|\{HOME\})/.exec(cmd.slice(i, i + 8));
    if (home) {
      add('~'); // checked as the home folder
      i += home[0].length;
      return;
    }
    if (next === '(') substitution();
    else if (!inQuotes && (next === "'" || next === '"')) {
      script.substitution = true;
      unclear('uses quoting that can\'t be checked');
    } else if (/[A-Za-z0-9_{@*#?!$-]/.test(next)) unclear('uses a variable, so what it does can\'t be checked');
    add('$');
    i++;
  };

  while (i < cmd.length) {
    const c = cmd[i];
    const next = cmd[i + 1];
    if (c === '\\') {
      if (next !== '\n') {
        add(next ?? '\\');
        quoted = true;
      }
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = cmd.indexOf("'", i + 1);
      quoted = true;
      add(cmd.slice(i + 1, end < 0 ? undefined : end));
      if (end < 0) {
        script.substitution = true;
        unclear('has a quote that is never closed');
      }
      i = end < 0 ? cmd.length : end + 1;
      continue;
    }
    if (c === '"') {
      quoted = true;
      add('');
      i++;
      while (i < cmd.length && cmd[i] !== '"') {
        if (cmd[i] === '\\' && /[$`"\\\n]/.test(cmd[i + 1] ?? '')) {
          if (cmd[i + 1] !== '\n') add(cmd[i + 1]);
          i += 2;
        } else if (cmd[i] === '$') dollar(true);
        else {
          if (cmd[i] === '`') substitution();
          add(cmd[i++]);
        }
      }
      if (i >= cmd.length) {
        script.substitution = true;
        unclear('has a quote that is never closed');
      }
      i++;
      continue;
    }
    if (c === '$') {
      dollar(false);
      continue;
    }
    if (c === '`') {
      substitution();
      add(c);
      i++;
      continue;
    }
    if (c === ' ' || c === '\t') {
      endWord();
      i++;
      continue;
    }
    if (c === '#' && word === undefined) {
      const at = i;
      while (i < cmd.length && cmd[i] !== '\n') i++;
      endCommand(at);
      start = i;
      continue;
    }
    if (c === '<' || c === '>' || (c === '&' && next === '>')) {
      if (c !== '&' && next === '(') substitution();
      // A number right before the arrow says which stream, it isn't an argument (2>file).
      if (word !== undefined && !quoted && c !== '&' && /^\d+$/.test(word)) word = undefined;
      endWord();
      const op = /^(&>>|&>|<<<|<<-|<<|<>|<&|<|>>|>&|>\||>)/.exec(cmd.slice(i, i + 3))![0];
      redirect = op === '<<<' ? 'text' : op.startsWith('<<') ? 'heredoc' : op === '<' ? 'read' : op.endsWith('&') ? 'dup' : 'write';
      i += op.length;
      continue;
    }
    if (c === '\n') {
      endCommand(i);
      i++;
      for (const h of heredocs.splice(0)) {
        while (i < cmd.length) {
          const eol = cmd.indexOf('\n', i);
          const line = cmd.slice(i, eol < 0 ? undefined : eol);
          i = eol < 0 ? cmd.length : eol + 1;
          if (line.replace(/^\t+/, '') === h.end) break;
          if (!h.literal && /`|\$\(/.test(line)) substitution();
          else if (!h.literal && /\$[A-Za-z_{]/.test(line)) unclear('uses a variable, so what it does can\'t be checked');
        }
      }
      start = i;
      continue;
    }
    if (c === ';' || c === '|' || c === '&' || c === '(' || c === ')') {
      endCommand(i);
      i++;
      if (c !== '(' && c !== ')' && (cmd[i] === c || (c === '|' && cmd[i] === '&'))) i++;
      start = i;
      continue;
    }
    add(c === '{' ? OPEN : c === ',' ? COMMA : c === '}' ? CLOSE : c);
    i++;
  }
  endCommand(cmd.length);
  return script;
}

const WRAPPER = /^(time|nice|nohup)$/;

/** The words of a command without a harmless wrapper in front (time, nohup, timeout 30). */
export function unwrap(words: string[]): string[] {
  if (words.length > 1 && WRAPPER.test(words[0])) return words.slice(1);
  if (words.length > 2 && words[0] === 'timeout' && /^\d+[smh]?$/.test(words[1])) return words.slice(2);
  return words;
}

/** Pieces of a command that run inside $(…), backticks or <(…), roughly cut out. */
export function innerCommands(cmd: string): string[] {
  return cmd.split(/\$\(|`|[<>]\(/).slice(1).map((s) => s.replace(/\)[^)]*$/, ''));
}
