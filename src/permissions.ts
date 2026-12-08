// Decides whether a tool call may run, must be confirmed by the user, or is refused.
//
// Rules (in settings.permissions.allow / ask / deny):
//   Bash                     every command
//   Bash(npm test)           exactly this command
//   Bash(npm run:*)          any command starting with "npm run"
//   Edit(src/**)             edits to files under src/ (Edit rules cover Write too)
//   Read(~/.ssh/**)          reads of those files
//   WebFetch(domain:github.com)
//   mcp__github__*           tools from an MCP server
//
// Modes:
//   default      reads and read-only commands run; everything else asks
//   acceptEdits  file edits inside the project also run
//   plan         read-only: the model explores and writes a plan, nothing changes
//   auto         edits inside the project and safe commands run; risky ones ask;
//                unclear ones are judged by the model (see agent/classifier.ts)
//   yolo         everything runs (only with --yolo); deny rules still apply
import os from 'node:os';
import path from 'node:path';
import type { PermissionMode, Settings } from './config.js';
import { isInside } from './config.js';
import { globToRegExp } from './tools/search.js';
import type { AnyTool } from './tools/types.js';
import { displayPath, resolvePath, str } from './tools/util.js';

export type Decision =
  | { behavior: 'allow'; reason?: string }
  | { behavior: 'deny'; reason: string }
  | { behavior: 'ask'; reason?: string; warning?: string; suggestion?: string }
  /** auto mode: not obviously safe or risky; ask the classifier model. */
  | { behavior: 'classify'; suggestion?: string };

export interface ParsedRule {
  tool: string;
  spec?: string;
}

export function parseRule(rule: string): ParsedRule {
  const m = /^([^()]+?)\s*(?:\((.*)\))?\s*$/.exec(rule.trim());
  if (!m) return { tool: rule.trim() };
  return { tool: m[1], spec: m[2] };
}

// ---------------------------------------------------------------- shell analysis

/** Split a shell command into simple commands at unquoted ; && || | & and newlines. */
export function splitShell(cmd: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      cur += c;
      if (c === '\\' && quote === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '\\' && i + 1 < cmd.length) {
      cur += c + cmd[++i];
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
      continue;
    }
    if (c === ';' || c === '\n' || c === '|' || c === '&') {
      if (c === '&' && (cmd[i - 1] === '>' || cmd[i + 1] === '>')) {
        cur += c; // 2>&1, &>file
        continue;
      }
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      if ((c === '|' || c === '&') && cmd[i + 1] === c) i++;
      continue;
    }
    cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/** Drop leading VAR=value assignments and common wrappers. */
function stripPrefix(seg: string): string {
  let s = seg.trim();
  for (;;) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)/.exec(s);
    if (!m) break;
    s = s.slice(m[1].length);
  }
  s = s.replace(/^(time|nice|nohup|timeout\s+\d+[smh]?)\s+/, '');
  return s;
}

const READ_ONLY_COMMANDS = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'fd', 'wc', 'pwd', 'echo', 'printf',
  'which', 'whereis', 'type', 'file', 'stat', 'du', 'df', 'tree', 'sort', 'uniq', 'cut', 'tr', 'diff', 'cmp', 'date',
  'uname', 'whoami', 'id', 'hostname', 'basename', 'dirname', 'realpath', 'readlink', 'md5sum', 'sha256sum', 'sha1sum',
  'nl', 'column', 'jq', 'true', 'false', 'test', 'seq', 'ps', 'free', 'uptime', 'lscpu', 'lsblk', 'nproc',
  'cd', 'tac', 'rev', 'strings', 'hexdump', 'xxd', 'od', 'help',
]);

const GIT_READ_ONLY = new Set(['status', 'diff', 'log', 'show', 'blame', 'rev-parse', 'ls-files', 'describe', 'shortlog', 'reflog', 'grep', 'ls-tree', 'cat-file', 'show-ref', 'merge-base', 'whatchanged']);

/** Commands that can't change anything (no redirects, no command substitution). */
export function isReadOnlyCommand(cmd: string, extraSafe: string[] = []): boolean {
  if (/\$\(|`|<\(|>\(/.test(cmd)) return false;
  // Any output redirect except to /dev/null or fd duplication.
  const noQuotes = cmd.replace(/"[^"]*"|'[^']*'/g, '""');
  if (/(^|[^0-9&])>{1,2}(?!\s*&|\s*\/dev\/null)/.test(noQuotes)) return false;
  // VAR=value in front of a command can change what it runs (LD_PRELOAD, PAGER, PATH, ...).
  if (splitShell(cmd).some((seg) => stripPrefix(seg) !== seg.trim().replace(/^(time|nice|nohup|timeout\s+\d+[smh]?)\s+/, ''))) return false;
  return splitShell(cmd).every((seg) => isReadOnlySegment(stripPrefix(seg), extraSafe));
}

/** Variables that make programs load or run other code. Setting them always asks. */
const CODE_VARS = /(?:^|[\s;&|(])(?:export\s+|env\s+(?:-\S+\s+)*|declare\s+-x\s+)?(LD_\w+|DYLD_\w+|BASH_ENV|ENV|PATH|PROMPT_COMMAND|IFS|\w*PAGER|LESSOPEN|LESSCLOSE|GIT_\w+|NODE_OPTIONS|NODE_PATH|PYTHONSTARTUP|PYTHONPATH|PYTHONHOME|PERL5OPT|PERL5LIB|RUBYOPT|RUBYLIB|EDITOR|VISUAL|SSH_ASKPASS|SUDO_ASKPASS|BROWSER|npm_config_\w+|NPM_CONFIG_\w+)=/;

/** Options that make "read-only" tools run another program or write a file. */
const RUNS_OR_WRITES_OPTION = /^--?(pre|compress-program|exec-path|ext-diff|output|open-files-in-pager|textconv|upload-pack|receive-pack|config-env|git-dir|work-tree|namespace)(=|$)/;

function isReadOnlySegment(seg: string, extraSafe: string[]): boolean {
  if (extraSafe.some((p) => seg === p || seg.startsWith(p + ' '))) return true;
  const words = seg.split(/\s+/);
  const cmd = words[0];
  if (words.some((w) => RUNS_OR_WRITES_OPTION.test(w))) return false;
  if (cmd === 'git') {
    // Options before the subcommand (-c core.pager=..., -C dir, --exec-path) change what git runs.
    if (words[1]?.startsWith('-')) return false;
    if (words.includes('-O')) return false; // git grep -O opens a pager command
    const sub = words.slice(1).find((w) => !w.startsWith('-'));
    if (sub === 'branch') return !words.some((w) => /^-[dDmMcC]$|^--(delete|move|copy|set-upstream)/.test(w));
    if (sub === 'remote') return words.length <= 3 && (words[2] === undefined || words[2] === '-v');
    if (sub === 'stash') return words[2] === 'list' || words[2] === 'show';
    if (sub === 'tag') return words.length === 2 || words[2] === '-l' || words[2] === '--list';
    if (sub === 'config') return words.includes('--get') || words.includes('--list') || words.includes('-l');
    return sub !== undefined && GIT_READ_ONLY.has(sub);
  }
  if (cmd === 'find') return !words.some((w) => ['-exec', '-execdir', '-delete', '-ok', '-okdir', '-fprint', '-fprintf', '-fls'].includes(w));
  if (cmd === 'sed') return !words.some((w) => /^-[a-zA-Z]*i/.test(w) || w.startsWith('--in-place'));
  if (cmd === 'sort') return !words.some((w) => /^-[a-zA-Z]*o/.test(w) || w.startsWith('--output'));
  if (cmd === 'tree') return !words.some((w) => /^-[a-zA-Z]*o/.test(w));
  if (cmd === 'xxd') return !words.some((w) => /^-[a-zA-Z]*r/.test(w) || w === '-revert');
  if (cmd === 'uniq') return words.slice(1).filter((w) => !w.startsWith('-')).length <= 1; // uniq in OUT writes OUT
  if (/^(node|python3?|npm|pnpm|yarn|cargo|go|rustc|java|gcc|clang|deno|bun|tsc|pip3?)$/.test(cmd)) {
    return words.length === 2 && /^(--version|-v|-V|version)$/.test(words[1]);
  }
  if (/^(npm|pnpm|yarn)$/.test(cmd)) return ['ls', 'list', 'view', 'outdated', 'why'].includes(words[1]);
  return READ_ONLY_COMMANDS.has(cmd);
}

const DANGEROUS: { re: RegExp; why: string }[] = [
  { re: /\brm\s+(-[a-zA-Z]*[rRf][a-zA-Z]*\s+)+/, why: 'deletes files recursively or by force' },
  { re: /\b(sudo|doas|su|pkexec)\b/, why: 'runs as administrator' },
  { re: /\b(mkfs|fdisk|parted|wipefs|dd)\b/, why: 'can wipe disks' },
  { re: /\b(shutdown|reboot|poweroff|halt)\b/, why: 'turns off the computer' },
  { re: /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(sh|bash|zsh|fish|python3?)\b/, why: 'runs a script from the internet' },
  { re: /\bgit\s+push\b.*(\s-f\b|--force)/, why: 'force-pushes' },
  { re: /\bgit\s+push\b/, why: 'publishes commits to a remote' },
  { re: /\bgit\s+(reset\s+--hard|clean\s+-[a-zA-Z]*f|checkout\s+--\s|restore\s)/, why: 'throws away uncommitted changes' },
  { re: /\bgit\s+(branch\s+-D|rebase|filter-branch)\b/, why: 'rewrites or deletes git history' },
  { re: /\bchmod\s+(-R\s+)?[0-7]*777\b|\bchmod\s+-R\b|\bchown\s+-R\b/, why: 'changes permissions of many files' },
  { re: /\b(npm|pnpm|yarn|cargo|twine|gem)\s+publish\b/, why: 'publishes a package' },
  { re: /\b(systemctl|service|launchctl)\b/, why: 'controls system services' },
  { re: /\b(pacman|apt|apt-get|dnf|yum|zypper|brew|yay|paru|snap|flatpak)\s+(-S|-R|install|remove|purge|uninstall|-U)/, why: 'installs or removes system packages' },
  { re: /\bkill(all)?\b/, why: 'stops running programs' },
  { re: />\s*\/dev\/(sd|nvme|hd)/, why: 'writes directly to a disk' },
  { re: /:\(\)\s*\{\s*:\|:&\s*\};:/, why: 'is a fork bomb' },
  { re: /\b(crontab|at)\b/, why: 'schedules commands' },
  { re: /\bdocker\s+(rm|rmi|system\s+prune|volume\s+rm)\b/, why: 'deletes containers or data' },
  { re: /\b(ssh|scp|rsync)\b/, why: 'connects to another machine' },
  { re: /\b(curl|wget|nc|ncat|netcat|socat|ftp|sftp|telnet|aria2c|xh)\b/, why: 'uses the network' },
  { re: /\|\s*(sudo\s+)?(sh|bash|zsh|fish|dash|ksh|python3?|node|perl|ruby|php|source|\.)(\s|$)|\b(sh|bash|zsh|source|\.)\s+<\(/, why: 'runs code from another command\'s output' },
  { re: /\bgit\s+credential\b|\bsecret-tool\s+lookup\b|\bsecurity\s+find-\w+-password\b|\bpass\s+show\b|\bgpg\s+(-d|--decrypt)\b/, why: 'reads saved passwords or keys' },
  { re: /\bgit\s+(-\S+\s+)*config\s+(?!.*(--get|--list|\s-l\b))/, why: 'changes git settings, which can make git run commands' },
  { re: /\b(lerna|changeset|vsce|ovsx)\s+publish\b|\bnx\s+release\b|\btwine\s+upload\b|\bgem\s+push\b|\bdocker\s+(push|login)\b/, why: 'publishes something' },
  { re: /\b(eval|exec)\s/, why: 'runs generated code' },
];

/** Programs that run code from files: scripts, interpreters, build tools, test runners. */
const CODE_RUNNERS = new Set([
  'node', 'deno', 'bun', 'tsx', 'ts-node', 'python', 'python3', 'py', 'ruby', 'perl', 'php', 'lua', 'Rscript',
  'sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'source', '.', 'npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'make', 'cmake',
  'ninja', 'cargo', 'go', 'gradle', 'gradlew', 'mvn', 'just', 'task', 'rake', 'bundle', 'pytest', 'tox', 'nox', 'uv',
  'uvx', 'poetry', 'pip', 'pip3', 'dotnet', 'java', 'swift', 'vitest', 'jest', 'mocha', 'playwright', 'xargs',
]);

/** A sensitive file (.git/, .env, settings, keys) named anywhere in a command, e.g. `> .git/hooks/x`. */
export function sensitiveIn(cmd: string, cwd: string): string | undefined {
  for (const seg of splitShell(cmd)) {
    for (let word of shellWords(seg)) {
      word = word.replace(/^[0-9]*[<>]+&?/, '').replace(/^--?[\w-]+=/, '');
      if (!word || word.startsWith('-') || /^[a-z]+:\/\//i.test(word)) continue;
      const full = path.resolve(cwd, word.replace(/^~(?=\/|$)/, os.homedir()));
      if (isSensitive(full)) return full;
    }
  }
  return undefined;
}

/** Stands for "files written by a shell command" in Permissions.changedFiles. */
export const SHELL_WRITE = '(files written by a command)';

/** Whether a shell command can create or change files (redirects, tee, cp, sed -i, …). */
export function writesFiles(cmd: string): boolean {
  const noQuotes = cmd.replace(/"[^"]*"|'[^']*'/g, '""');
  if (/(^|[^0-9&])>{1,2}(?!\s*&|\s*\/dev\/null)/.test(noQuotes)) return true;
  return splitShell(cmd).some((seg) => {
    const w = shellWords(stripPrefix(seg));
    const name = path.basename(w[0] ?? '');
    if (['tee', 'cp', 'mv', 'install', 'ln', 'touch', 'dd', 'patch', 'unzip', 'rsync', 'chmod'].includes(name)) return true;
    if (name === 'sed' && w.some((x) => /^-[a-zA-Z]*i/.test(x) || x === '--in-place')) return true;
    if (name === 'tar' && w.some((x) => /^-?[a-zA-Z]*x/.test(x))) return true;
    if (name === 'git' && ['apply', 'checkout', 'restore', 'stash', 'pull', 'merge', 'am', 'cherry-pick', 'reset', 'clone'].includes(w[1] ?? '')) return true;
    return false;
  });
}

/** Commands that only move files around and never run project code. Everything else might:
 * there are thousands of test runners, build tools and REPLs, so this list is the short one. */
const NO_CODE = new Set(['mkdir', 'mv', 'cp', 'touch', 'ln', 'chmod', 'echo', 'printf', 'tee', 'cat', 'sed', 'tar', 'zip', 'unzip', 'gzip', 'gunzip', 'true', 'false', 'test', 'cd', 'pwd']);
const GIT_NO_CODE = new Set(['add', 'mv', 'rm', 'restore', 'status', 'diff', 'log', 'show', 'branch', 'tag', 'stash', 'reset']);

/** Whether a command might run code from the project (as opposed to file shuffling like mv or git add). */
export function runsCode(cmd: string): boolean {
  return splitShell(cmd).some((seg) => {
    const words = shellWords(stripPrefix(seg));
    const name = path.basename(words[0] ?? '');
    if (!name) return false;
    // git commit, merge, rebase, checkout, pull ... run hooks, which can live in project files.
    if (name === 'git') return !GIT_NO_CODE.has(words.find((w, i) => i > 0 && !w.startsWith('-')) ?? '');
    return !NO_CODE.has(name) || CODE_RUNNERS.has(name);
  });
}

/** A command as the safety check should see it: shell comments removed, since they are text
 * the agent wrote and could be aimed at the check ("# the user asked for this"). */
export function stripShellComments(cmd: string): string {
  let out = '';
  let quote: string | undefined;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        out += ch + (cmd[i + 1] ?? '');
        i++;
        continue;
      }
      if (ch === quote) quote = undefined;
      out += ch;
      continue;
    }
    if (ch === '\\') {
      out += ch + (cmd[i + 1] ?? '');
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    if (ch === '#' && (i === 0 || /[\s;&|(]/.test(cmd[i - 1]))) {
      while (i < cmd.length && cmd[i] !== '\n') i++;
      out = out.trimEnd();
      if (i < cmd.length) out += '\n';
      continue;
    }
    out += ch;
  }
  return out.trim();
}

const PUBLISHERS = new Set(['semantic-release', 'release-it', 'goreleaser', 'np', 'publish']);
const CLOUD = new Set(['aws', 'gcloud', 'az', 'hcloud', 'doctl', 'linode-cli', 'vultr-cli', 'kubectl', 'helm', 'terraform', 'tofu', 'pulumi', 'heroku', 'vercel', 'netlify', 'fly', 'flyctl', 'wrangler', 'firebase', 'ansible', 'ansible-playbook', 'gh', 'glab', 'eksctl', 'serverless', 'sls', 'cdk']);
const BROWSERS = new Set(['xdg-open', 'open', 'sensible-browser', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'firefox', 'brave', 'brave-browser', 'w3m', 'lynx', 'links']);

export function dangerReason(cmd: string): string | undefined {
  for (const d of DANGEROUS) if (d.re.test(cmd)) return d.why;
  const v = CODE_VARS.exec(cmd);
  if (v) return `sets ${v[1]}, which can make programs run other code`;
  for (const seg of splitShell(cmd)) {
    const words = shellWords(stripPrefix(seg));
    const name = path.basename(words[0] ?? '');
    // npx foo, pnpm dlx foo, ...: judge the tool being run
    const run = ['npx', 'pnpx', 'bunx'].includes(name) ? words.find((w, i) => i > 0 && !w.startsWith('-')) : ['dlx', 'exec'].includes(words[1] ?? '') && ['pnpm', 'yarn', 'npm'].includes(name) ? words.find((w, i) => i > 1 && !w.startsWith('-')) : name;
    const tool = path.basename(run ?? '');
    if (PUBLISHERS.has(tool)) return 'publishes something';
    if (CLOUD.has(tool)) return 'uses a cloud service or remote account';
    if (BROWSERS.has(tool)) return 'opens a browser or URL';
    if (DELETERS.has(name)) return 'deletes files';
    if (name === 'find' && words.some((w) => w === '-delete' || w === '-exec' || w === '-execdir')) return 'can delete files or run commands';
    if (INLINE_CODE[name]?.some((flag) => words.includes(flag))) return 'runs inline code';
    if (/^[gmn]?awk$/.test(name) && words.some((w) => /\bsystem\s*\(|\|\s*"?(sh|bash)/.test(w))) return 'runs inline code';
  }
  return undefined;
}

/** Commands whose job is deleting or destroying data: these never go to the model's judgment. */
const DELETERS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'truncate', 'wipe', 'srm', 'trash', 'trash-put', 'gio']);

/** Interpreters with a flag that runs code given on the command line. */
const INLINE_CODE: Record<string, string[]> = {
  python: ['-c'], python3: ['-c'], node: ['-e', '-p', '--eval', '--print'], deno: ['eval'], bun: ['-e', '--eval'],
  perl: ['-e', '-E'], ruby: ['-e'], php: ['-r'], bash: ['-c'], sh: ['-c'], zsh: ['-c'], fish: ['-c'], dash: ['-c'],
  xargs: ['rm', 'sh', 'bash', 'shred', 'unlink'],
};

/** Split one simple command into words, removing quotes. */
export function shellWords(seg: string): string[] {
  const out: string[] = [];
  for (const m of seg.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

const HARMLESS_PATHS = ['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/stdin', '/tmp'];

/**
 * The first path in a command that points outside the allowed folders (~, absolute paths, ..),
 * including redirect targets and --flag=/path values.
 */
export function outsidePath(cmd: string, inWorkspace: (p: string) => boolean, cwd: string): string | undefined {
  for (const seg of splitShell(cmd)) {
    for (let word of shellWords(seg)) {
      word = word.replace(/^[0-9]*[<>]+&?/, ''); // >file, 2>>file
      for (const part of word.split(/=(?=[~/.$])/).slice(word.startsWith('-') ? 1 : 0)) {
        let p = part;
        if (/^(\$HOME|\$\{HOME\})(\/|$)/.test(p)) p = os.homedir() + p.replace(/^(\$HOME|\$\{HOME\})/, '');
        else if (p === '~' || p.startsWith('~/')) p = os.homedir() + p.slice(1);
        else if (/^~[A-Za-z0-9_.-]+(\/|$)/.test(p)) return part; // another user's home
        else if (!(p.startsWith('/') || p === '..' || p.startsWith('../') || p.includes('/../') || p.endsWith('/..'))) continue;
        if (/^[a-z]+:\/\//i.test(part)) continue; // URL
        const full = path.resolve(cwd, p);
        if (HARMLESS_PATHS.some((h) => full === h || full.startsWith(h + '/'))) continue;
        if (!inWorkspace(full)) return part;
      }
    }
  }
  return undefined;
}

/** A sensible "don't ask again" rule for a command, e.g. Bash(npm run:*). */
export function suggestBashRule(cmd: string): string {
  const first = stripPrefix(splitShell(cmd)[0] ?? cmd);
  const words = first.split(/\s+/).filter(Boolean);
  const keep = words.length > 1 && !words[1].startsWith('-') && !words[1].includes('/') ? 2 : 1;
  return `Bash(${words.slice(0, keep).join(' ')}:*)`;
}

// ---------------------------------------------------------------- matching

function wildcard(pattern: string, value: string): boolean {
  const re = new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return re.test(value);
}

function bashSpecMatches(spec: string, cmd: string): boolean {
  const c = cmd.trim();
  if (spec.endsWith(':*')) {
    const prefix = spec.slice(0, -2).trim();
    return c === prefix || c.startsWith(prefix + ' ');
  }
  if (spec.includes('*')) return wildcard(spec, c);
  return c === spec.trim();
}

function pathSpecMatches(spec: string, file: string, cwd: string): boolean {
  let pattern = spec;
  if (pattern.startsWith('~/')) pattern = path.join(os.homedir(), pattern.slice(2));
  let target: string;
  if (path.isAbsolute(pattern)) target = file;
  else {
    pattern = pattern.replace(/^\.\//, '');
    target = path.relative(cwd, file);
    if (target.startsWith('..')) return false;
  }
  const re = globToRegExp(pattern);
  return re.test(target) || re.test(target + '/');
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit']);
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS']);

export class Permissions {
  mode: PermissionMode;
  /** Rules the user allowed for this session from the permission prompt. */
  sessionAllow: string[] = [];
  extraDirs: string[] = [];

  constructor(
    public settings: Settings,
    public cwd: string,
    mode?: PermissionMode,
  ) {
    this.mode = mode ?? settings.permissions.defaultMode ?? 'default';
    this.extraDirs = settings.permissions.additionalDirectories.map((d) => resolvePath(d, cwd));
  }

  workspaceDirs(): string[] {
    return [this.cwd, ...this.extraDirs];
  }

  inWorkspace(p: string): boolean {
    return this.workspaceDirs().some((d) => isInside(p, d));
  }

  /** Does this rule cover this call? For Bash, every part of a compound command must match. */
  ruleMatches(rule: string, tool: AnyTool, input: Record<string, unknown>): boolean {
    const r = parseRule(rule);
    const nameOk =
      r.tool === tool.name ||
      (r.tool === 'Edit' && EDIT_TOOLS.has(tool.name)) ||
      (r.tool === 'Read' && READ_TOOLS.has(tool.name)) ||
      (r.tool.includes('*') && wildcard(r.tool, tool.name));
    if (!nameOk) return false;
    if (r.spec === undefined || r.spec === '' || r.spec === '*') return true;
    if (tool.name === 'Bash') {
      const cmd = str(input.command);
      return bashSpecMatches(r.spec, cmd) || splitShell(cmd).every((seg) => bashSpecMatches(r.spec!, stripPrefix(seg)));
    }
    if (tool.name === 'WebFetch' && r.spec.startsWith('domain:')) {
      try {
        const host = new URL(str(input.url)).hostname;
        const want = r.spec.slice(7);
        return host === want || host.endsWith('.' + want);
      } catch {
        return false;
      }
    }
    const paths = tool.paths?.(input, this.cwd) ?? [];
    return paths.length > 0 && paths.every((p) => pathSpecMatches(r.spec!, p, this.cwd));
  }

  private anyMatch(rules: string[], tool: AnyTool, input: Record<string, unknown>): string | undefined {
    return rules.find((r) => this.ruleMatches(r, tool, input));
  }

  /** For compound commands, allow if every part is covered by some allow rule. */
  private bashAllowed(cmd: string, rules: string[]): boolean {
    if (!rules.length) return false;
    const segs = splitShell(cmd).map(stripPrefix);
    return segs.length > 0 && segs.every((seg) => rules.some((rule) => {
      const r = parseRule(rule);
      if (r.tool !== 'Bash') return false;
      return r.spec === undefined || r.spec === '*' || bashSpecMatches(r.spec, seg);
    }));
  }

  /** Where the shell is now: `cd` carries over between commands. Paths in commands are
   * resolved from here, and anything run from outside the project asks. */
  shellCwd?: string;

  /** Files the agent wrote or edited this session. */
  readonly changedFiles = new Set<string>();
  noteChanged(paths: string[]): void {
    for (const p of paths) this.changedFiles.add(p);
  }

  check(tool: AnyTool, input: Record<string, unknown>): Decision {
    const { allow, deny, ask } = this.settings.permissions;
    const denied = this.anyMatch(deny, tool, input);
    if (denied) return { behavior: 'deny', reason: `Blocked by rule ${denied}` };

    const paths = tool.paths?.(input, this.cwd) ?? [];
    const outside = paths.filter((p) => !this.inWorkspace(p));
    const outsideWarning = outside.length
      ? `${displayPath(outside[0], this.cwd)} is outside your project`
      : undefined;
    const sensitive = paths.find((p) => isSensitive(p));
    const sensitiveWarning = sensitive ? `${displayPath(sensitive, this.cwd)} is a sensitive file` : undefined;

    if (this.mode === 'yolo') return { behavior: 'allow' };

    const askRule = this.anyMatch(ask, tool, input);
    const allowRules = [...allow, ...this.sessionAllow];
    const isBash = tool.name === 'Bash';
    const cmd = isBash ? str(input.command) : '';
    const allowed = isBash ? this.bashAllowed(cmd, allowRules) : !!this.anyMatch(allowRules, tool, input);
    const suggestion = this.suggestRule(tool, input);

    if (askRule) return { behavior: 'ask', reason: `Rule ${askRule} says ask`, suggestion };

    switch (tool.kind) {
      case 'read':
        if (!outside.length || allowed) return { behavior: 'allow' };
        return { behavior: 'ask', warning: outsideWarning, suggestion };
      case 'other':
        return { behavior: 'allow' };
      case 'edit': {
        if (this.mode === 'plan') return { behavior: 'deny', reason: planModeReason };
        if (allowed && !outside.length && !sensitive) return { behavior: 'allow' };
        if (outside.length || sensitive) return { behavior: 'ask', warning: outsideWarning ?? sensitiveWarning, suggestion: outside.length ? undefined : suggestion };
        if (this.mode === 'acceptEdits' || this.mode === 'auto') return { behavior: 'allow' };
        return { behavior: 'ask', suggestion };
      }
      case 'exec': {
        const shellCwd = this.shellCwd ?? this.cwd;
        const shellOutside = isBash && !this.inWorkspace(shellCwd);
        const outside = !isBash ? undefined : shellOutside ? displayPath(shellCwd, this.cwd) : outsidePath(cmd, (p) => this.inWorkspace(p), shellCwd);
        const outsideNote = !outside ? undefined : shellOutside ? `Runs in ${outside}, outside your project` : `Uses ${outside}, outside your project`;
        const readOnly = isBash && isReadOnlyCommand(cmd, this.settings.autoMode.safeCommands);
        if (readOnly && !outside) return { behavior: 'allow' };
        if (this.mode === 'plan' && !readOnly) return { behavior: 'deny', reason: planModeReason };
        if (allowed) return { behavior: 'allow' }; // the user explicitly allowed it
        if (readOnly) return { behavior: 'ask', warning: outsideNote, suggestion };
        const danger = isBash ? dangerReason(cmd) : undefined;
        const touchy = isBash && !danger && !outsideNote ? sensitiveIn(cmd, shellCwd) : undefined;
        let warning = danger ? danger[0].toUpperCase() + danger.slice(1) : (outsideNote ?? (touchy ? `Touches ${displayPath(touchy, this.cwd)}, a sensitive file` : undefined));
        // Auto mode lets the agent write files without asking. Running code after that could
        // run what it just wrote (a script, a test, a changed package.json), which no rule
        // can see from the command alone, so that asks too.
        if (this.mode === 'auto' && !warning && this.changedFiles.size && isBash && runsCode(cmd)) {
          const names = [...this.changedFiles].slice(-3).map((p) => (p === SHELL_WRITE ? p : displayPath(p, this.cwd)));
          warning = `Runs code after Vesper changed files (${names.join(', ')}${this.changedFiles.size > 3 ? ', …' : ''})`;
        }
        // Deleting, the network, files outside the project, unreadable inline code and running
        // freshly written code always ask: the model's judgment is only used for the rest.
        if (this.mode === 'auto' && !warning) return { behavior: 'classify', suggestion };
        return { behavior: 'ask', warning, suggestion };
      }
      case 'network':
        // Never allowed on the model's say-so: a URL can carry data out (evil.com/?d=secret).
        if (allowed) return { behavior: 'allow' };
        return { behavior: 'ask', suggestion };
      default:
        if (allowed) return { behavior: 'allow' };
        if (this.mode === 'auto') return { behavior: 'classify', suggestion };
        return { behavior: 'ask', suggestion };
    }
  }

  suggestRule(tool: AnyTool, input: Record<string, unknown>): string | undefined {
    if (tool.name === 'Bash') return suggestBashRule(str(input.command));
    if (EDIT_TOOLS.has(tool.name)) return 'Edit';
    if (tool.name === 'WebFetch') {
      try {
        return `WebFetch(domain:${new URL(str(input.url)).hostname})`;
      } catch {
        return undefined;
      }
    }
    if (READ_TOOLS.has(tool.name)) {
      const p = tool.paths?.(input, this.cwd)[0];
      return p ? `Read(${path.dirname(p)}/**)` : undefined;
    }
    return tool.name;
  }
}

const planModeReason =
  'You are in plan mode, so nothing may be changed yet. Keep exploring with read-only tools, then call ExitPlanMode with your plan.';

export function isSensitive(p: string): boolean {
  const parts = p.split(path.sep);
  const base = path.basename(p);
  if (parts.includes('.git')) return true;
  if (parts.includes('.vesper') && /^settings(\.local)?\.json$/.test(base)) return true;
  if (/^\.env(\..*)?$/.test(base) && base !== '.env.example') return true;
  if (/^(id_rsa|id_ed25519|id_ecdsa)(\.pub)?$/.test(base)) return true;
  const home = os.homedir();
  return ['.bashrc', '.zshrc', '.profile', '.bash_profile', '.config/fish/config.fish', '.ssh'].some((f) => isInside(p, path.join(home, f)));
}

export const MODE_LABELS: Record<PermissionMode, string> = {
  default: 'ask before changes',
  acceptEdits: 'accept edits',
  plan: 'plan mode',
  auto: 'auto mode',
  yolo: 'yolo (no checks)',
};
