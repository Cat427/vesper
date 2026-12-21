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
//                everyday build and test commands are judged by the model (see
//                agent/classifier.ts); anything unfamiliar asks
//   yolo         everything runs (only with --yolo); deny rules still apply
import os from 'node:os';
import path from 'node:path';
import type { PermissionMode, Settings } from './config.js';
import { isInside } from './config.js';
import { innerCommands, parseShell, unwrap, type ShellCommand } from './shell.js';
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

/** Split a shell command into the simple commands it runs. */
export function splitShell(cmd: string): string[] {
  return parseShell(cmd).commands.map((c) => c.raw);
}

/** Drop leading VAR=value assignments and common wrappers. */
function stripPrefix(seg: string): string {
  let s = seg.trim();
  for (;;) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s"']*)\s+)/.exec(s);
    if (!m) break;
    s = s.slice(m[1].length);
  }
  return s.replace(/^(time|nice|nohup|timeout\s+\d+[smh]?)\s+/, '');
}

const READ_ONLY_COMMANDS = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'fd', 'wc', 'pwd', 'echo', 'printf',
  'which', 'whereis', 'type', 'file', 'stat', 'du', 'df', 'tree', 'sort', 'uniq', 'cut', 'tr', 'diff', 'cmp', 'date',
  'uname', 'whoami', 'id', 'hostname', 'basename', 'dirname', 'realpath', 'readlink', 'md5sum', 'sha256sum', 'sha1sum',
  'nl', 'column', 'jq', 'true', 'false', 'test', 'seq', 'ps', 'free', 'uptime', 'lscpu', 'lsblk', 'nproc',
  'cd', 'tac', 'rev', 'strings', 'hexdump', 'xxd', 'od', 'help',
]);

const GIT_READ_ONLY = new Set(['status', 'diff', 'log', 'show', 'blame', 'rev-parse', 'ls-files', 'describe', 'shortlog', 'reflog', 'grep', 'ls-tree', 'cat-file', 'show-ref', 'merge-base', 'whatchanged']);

const NOT_A_FILE = /^\/dev\/(null|stdout|stderr|tty)$/;

/** Commands that can't change anything (no redirects, variables or command substitution). */
export function isReadOnlyCommand(cmd: string, extraSafe: string[] = []): boolean {
  const script = parseShell(cmd);
  if (script.unclear) return false;
  return script.commands.length > 0 && script.commands.every((c) => {
    // VAR=value in front of a command can change what it runs (LD_PRELOAD, PAGER, PATH, ...).
    if (c.assigns.length || c.writes.some((w) => !NOT_A_FILE.test(w))) return false;
    const words = unwrap(c.words);
    const text = words.join(' ');
    return extraSafe.some((p) => text === p || text.startsWith(p + ' ')) || isReadOnlyWords(words);
  });
}

/** Variables that make programs load or run other code. Setting them always asks. */
const CODE_VARS = /(?:^|[\s;&|(])(?:export\s+|env\s+(?:-\S+\s+)*|declare\s+-x\s+)?(LD_\w+|DYLD_\w+|BASH_ENV|ENV|PATH|PROMPT_COMMAND|IFS|\w*PAGER|LESSOPEN|LESSCLOSE|GIT_\w+|NODE_OPTIONS|NODE_PATH|PYTHONSTARTUP|PYTHONPATH|PYTHONHOME|PERL5OPT|PERL5LIB|RUBYOPT|RUBYLIB|EDITOR|VISUAL|SSH_ASKPASS|SUDO_ASKPASS|BROWSER|npm_config_\w+|NPM_CONFIG_\w+)=/;
/** Variables that only change output or test settings. Any other one asks in auto mode. */
const PLAIN_VARS = /^(CI|NODE_ENV|DEBUG|FORCE_COLOR|NO_COLOR|CLICOLOR|RUST_BACKTRACE|RUST_LOG|TZ|LANG|LC_[A-Z]+|PORT|COLUMNS|LINES)=/;

/** Options that make "read-only" tools run another program or write a file. */
const RUNS_OR_WRITES = ['pre', 'compress-program', 'exec-path', 'ext-diff', 'output', 'open-files-in-pager', 'textconv', 'filters', 'upload-pack', 'receive-pack', 'config-env', 'git-dir', 'work-tree', 'namespace', 'exec', 'exec-batch', 'pager', 'hostname-bin'];

/** Many tools accept shortened options, so --compress-prog counts as --compress-program. */
function runsOrWrites(word: string): boolean {
  const name = /^--?([a-z][a-z-]+)(=|$)/.exec(word)?.[1];
  return !!name && RUNS_OR_WRITES.some((o) => o === name || (word.startsWith('--') && name.length > 1 && o.startsWith(name)));
}

const FIND_ACTIONS = /^-(exec|ok|delete|fprint|fls)/;

function isReadOnlyWords(words: string[]): boolean {
  const [cmd, ...args] = words;
  const has = (re: RegExp) => args.some((w) => re.test(w));
  if (args.some(runsOrWrites)) return false;
  switch (cmd) {
    case 'git': {
      // Options before the subcommand (-c core.pager=..., -C dir, --exec-path) change what git runs.
      const [sub, ...rest] = args;
      if (!sub || sub.startsWith('-') || has(/^-O/)) return false; // git grep -O opens a pager command
      if (sub === 'branch') return rest.every((w) => /^(-a|-r|-v|-vv|-l|--all|--remotes|--list|--verbose|--show-current)$/.test(w));
      if (sub === 'remote') return !rest.length || (rest.length === 1 && rest[0] === '-v');
      if (sub === 'stash') return rest[0] === 'list' || rest[0] === 'show';
      if (sub === 'tag') return !rest.length || rest[0] === '-l' || rest[0] === '--list';
      if (sub === 'config') return /^(--get|--list|-l)$/.test(rest[0] ?? '');
      if (sub === 'reflog') return !rest.length || rest[0] === 'show' || rest[0].startsWith('-');
      return GIT_READ_ONLY.has(sub);
    }
    case 'find': return !has(FIND_ACTIONS);
    case 'sed': return sedKind(args) === 'read';
    case 'sort': return !has(/^-[a-zA-Z]*o/);
    case 'tree': return !has(/^-[a-zA-Z]*[oR]/);
    case 'xxd': return !has(/^-[a-zA-Z]*r/);
    case 'fd': return !has(/^-[a-zA-Z]*[xX]/);
    case 'file': return !has(/^-[a-zA-Z]*C|^--c/);
    case 'date': return !has(/^-[a-zA-Z]*s|^--s/) && !has(/^\d/);
    case 'hostname': return args.every((w) => /^-[a-zA-Z]$/.test(w)) && !has(/^-[Fb]$/);
    case 'ps': return args.every((w) => w.startsWith('-') ? !/^-E/.test(w) : !/e/.test(w)); // `ps e` prints environments
    case 'jq': return !has(/\benv\b|\$ENV|^--?(f|from-file)$|\b(import|include)\b/);
    case 'uniq': return args.filter((w) => !w.startsWith('-')).length <= 1; // uniq in OUT writes OUT
    case 'npm': case 'pnpm': case 'yarn':
      if (['ls', 'list', 'why'].includes(args[0])) return true;
      break;
  }
  if (/^(node|python3?|npm|pnpm|yarn|cargo|go|rustc|java|gcc|clang|deno|bun|tsc|pip3?)$/.test(cmd)) {
    return args.length === 1 && /^(--version|-v|-V|version)$/.test(args[0]);
  }
  return READ_ONLY_COMMANDS.has(cmd);
}

/** sed can run programs (e) and write files (w), so only scripts that are plainly harmless count. */
function sedKind(args: string[]): 'read' | 'edit' | 'unknown' {
  const scripts: string[] = [];
  let inPlace = false;
  let takeScript = false;
  let explicit = false;
  let positional = 0;
  for (const a of args) {
    if (takeScript) {
      scripts.push(a);
      takeScript = false;
    } else if (/^-[nErsuz]*e$/.test(a) || a === '--expression') takeScript = explicit = true;
    else if (a.startsWith('--expression=')) {
      scripts.push(a.slice(13));
      explicit = true;
    } else if (/^-[nErsuz]*i[\w.~]*$/.test(a) || /^--in-place(=[\w.~]*)?$/.test(a)) inPlace = true;
    else if (/^-[nErsuz]+$/.test(a) || /^--(quiet|silent|regexp-extended|null-data|separate|unbuffered)$/.test(a)) continue;
    else if (a.startsWith('-') && a !== '-') return 'unknown';
    else if (!explicit && positional++ === 0) scripts.push(a);
  }
  if (!scripts.length || !scripts.every(plainSedScript)) return 'unknown';
  return inPlace ? 'edit' : 'read';
}

function plainSedScript(script: string): boolean {
  const address = /^(\d+|\$|\/(?:[^/\\\n]|\\.)*\/I?)/;
  let s = script.trim();
  if (!s) return false;
  while (s) {
    const first = address.exec(s);
    if (first) {
      s = s.slice(first[0].length);
      if (s.startsWith(',')) {
        const second = address.exec(s.slice(1).replace(/^[+~](?=\d)/, ''));
        if (!second) return false;
        s = s.slice(1).replace(/^[+~](?=\d)/, '').slice(second[0].length);
      }
    }
    s = s.replace(/^\s*!?\s*/, '');
    if (s[0] === 's' && /^[/|#,:@]$/.test(s[1] ?? '')) {
      const d = s[1];
      let i = 2;
      for (let parts = 0; parts < 2; i++) {
        if (i >= s.length) return false;
        if (s[i] === '\\') i++;
        else if (s[i] === d) parts++;
      }
      const flags = /^[gpiI\d]*/.exec(s.slice(i))![0];
      s = s.slice(i + flags.length);
    } else if (/^[pdqDPhHgGxnN=]/.test(s)) s = s.slice(1);
    else return false;
    const sep = /^\s*(?:[;\n]\s*|$)/.exec(s);
    if (!sep) return false;
    s = s.slice(sep[0].length);
  }
  return true;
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

/** The file words of a command: arguments and redirect targets. */
function fileWords(c: ShellCommand): string[] {
  return [...c.words, ...c.reads, ...c.writes];
}

/** The paths a word could name: the word itself, --flag=path, -Ipath. */
function pathsIn(word: string): string[] {
  const out = word.split(/=(?=[~/.$])/);
  if (word.startsWith('-')) {
    out.shift();
    const attached = /^-[A-Za-z]+?((?:\/|~|\.\.(?:\/|$)).*)$/.exec(word);
    if (attached) out.push(attached[1]);
  }
  return out;
}

/** A sensitive file (.git/, .env, settings, keys) named anywhere in a command, e.g. `> .git/hooks/x`. */
export function sensitiveIn(cmd: string, cwd: string): string | undefined {
  return fileIn(cmd, cwd, isSensitive);
}

/** A file that holds passwords or keys, named (also as a pattern like .en*) anywhere in a command. */
export function secretIn(cmd: string, cwd: string): string | undefined {
  return fileIn(cmd, cwd, (p) => isSecret(p) || globCouldMatch(path.basename(p), SECRET_NAMES));
}

function fileIn(cmd: string, cwd: string, test: (p: string) => boolean): string | undefined {
  for (const c of parseShell(cmd).commands) {
    for (const word of fileWords(c)) {
      if (/^[a-z]+:\/\//i.test(word)) continue;
      // git show HEAD:.env
      const parts = [...(word.startsWith('-') ? [] : [word]), ...pathsIn(word), ...(/^[^\s:]+:[^\s:]+$/.test(word) ? [word.split(':')[1]] : [])];
      for (const p of parts) {
        if (!p) continue;
        const full = path.resolve(cwd, p.replace(/^~(?=\/|$)/, os.homedir()));
        if (test(full)) return full;
      }
    }
  }
  return undefined;
}

/** Whether a pattern like .e* or .?? could stand for one of these names. */
function globCouldMatch(pattern: string, names: string[]): boolean {
  if (!/[*?[]/.test(pattern) || !/^\.|pem|key|id_/.test(pattern)) return false;
  const re = globToRegExp(pattern.replace(/\[[^\]]*\]/g, '?').replace(/[{}]/g, '?'));
  return names.some((n) => re.test(n));
}

/** Stands for "files written by a shell command" in Permissions.changedFiles. */
export const SHELL_WRITE = '(files written by a command)';

const FILE_WRITERS = new Set(['tee', 'cp', 'mv', 'install', 'ln', 'touch', 'dd', 'patch', 'unzip', 'gunzip', 'rsync', 'chmod']);

function commandWrites(c: ShellCommand): boolean {
  if (c.writes.some((w) => !NOT_A_FILE.test(w))) return true;
  const w = unwrap(c.words);
  const name = path.basename(w[0] ?? '');
  if (FILE_WRITERS.has(name)) return true;
  if (name === 'sed') return sedKind(w.slice(1)) !== 'read';
  if (name === 'tar') return w.some((x) => /^-?[a-zA-Z]*x/.test(x) || /^--(ex|ge)/.test(x));
  return name === 'git' && ['apply', 'checkout', 'switch', 'restore', 'stash', 'pull', 'merge', 'am', 'cherry-pick', 'revert', 'reset', 'clone'].includes(w[1] ?? '');
}

/** Whether a shell command can create or change files (redirects, tee, cp, sed -i, …). */
export function writesFiles(cmd: string): boolean {
  const script = parseShell(cmd);
  return script.substitution || script.commands.some(commandWrites);
}

/** Commands that only move files around and never run project code. Everything else might:
 * there are thousands of test runners, build tools and REPLs, so this list is the short one. */
const NO_CODE = new Set(['mkdir', 'mv', 'cp', 'touch', 'ln', 'chmod', 'echo', 'printf', 'tee', 'cat', 'sed', 'tar', 'zip', 'unzip', 'gzip', 'gunzip', 'true', 'false', 'test', 'cd', 'pwd']);
const GIT_NO_CODE = new Set(['add', 'mv', 'rm', 'restore', 'status', 'diff', 'log', 'show', 'branch', 'tag', 'stash', 'reset']);

function commandRunsCode(c: ShellCommand): boolean {
  const words = unwrap(c.words);
  const name = words[0];
  if (!name) return false;
  // git commit, merge, rebase, checkout, pull ... run hooks, which can live in project files.
  if (name === 'git') return !GIT_NO_CODE.has(words[1] ?? '');
  return !NO_CODE.has(name) && !isReadOnlyWords(words);
}

/** Whether a command might run code from the project (as opposed to file shuffling like mv or git add). */
export function runsCode(cmd: string): boolean {
  return parseShell(cmd).commands.some(commandRunsCode);
}

/** `echo … > x.js && node x.js`: writes a file and then runs code, all in one command. */
export function writesThenRuns(cmd: string): boolean {
  let wrote = false;
  for (const c of parseShell(cmd).commands) {
    if (wrote && commandRunsCode(c)) return true;
    wrote ||= commandWrites(c);
  }
  return false;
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
  for (const c of parseShell(cmd).commands) {
    const words = unwrap(c.words);
    const text = words.join(' ');
    // Again with the quotes resolved, so g"i"t push is still git push. Not for commands that only print.
    if (!isReadOnlyWords(words)) for (const d of DANGEROUS) if (d.re.test(text)) return d.why;
    const name = path.basename(words[0] ?? '');
    // npx foo, pnpm dlx foo, ...: judge the tool being run
    const run = ['npx', 'pnpx', 'bunx'].includes(name) ? words.find((w, i) => i > 0 && !w.startsWith('-')) : ['dlx', 'exec'].includes(words[1] ?? '') && ['pnpm', 'yarn', 'npm'].includes(name) ? words.find((w, i) => i > 1 && !w.startsWith('-')) : name;
    const tool = path.basename(run ?? '');
    if (PUBLISHERS.has(tool)) return 'publishes something';
    if (CLOUD.has(tool)) return 'uses a cloud service or remote account';
    if (BROWSERS.has(tool)) return 'opens a browser or URL';
    if (DELETERS.has(name) || (name === 'git' && words[1] === 'rm')) return 'deletes files';
    if (name === 'find' && words.some((w) => FIND_ACTIONS.test(w))) return 'can delete files or run commands';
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

// ---------------------------------------------------------------- familiar commands
//
// Auto mode asks the model about commands no rule has an opinion on. There are far too many
// programs that can run code, start servers or change the system to list them all, so it works
// the other way round: only the everyday commands below go to the model, used in their everyday
// way. Any other program, and any option not listed here, asks the user.

/** Subcommands that build, check or test the project. */
const SUBCOMMANDS: Record<string, string[]> = {
  npm: ['test', 't', 'run', 'run-script', 'start', 'ci', 'install', 'i'],
  pnpm: ['test', 't', 'run', 'start', 'install', 'i', 'build', 'lint'],
  yarn: ['test', 'run', 'start', 'install', 'build', 'lint'],
  bun: ['test', 'run', 'install'],
  deno: ['test', 'check', 'lint', 'fmt'],
  cargo: ['build', 'b', 'test', 't', 'check', 'c', 'clippy', 'fmt', 'run', 'r', 'doc', 'bench'],
  go: ['build', 'test', 'vet', 'fmt', 'run'],
  dotnet: ['build', 'test', 'run', 'format'],
  swift: ['build', 'test'],
  mix: ['test', 'compile', 'format'],
  stack: ['build', 'test'],
  cabal: ['build', 'test'],
  flutter: ['test', 'analyze'],
};
/** Tools whose arguments are all targets, and the targets that only build or test. */
const TARGETS: Record<string, RegExp> = {
  make: /^[\w.][\w./-]*$/,
  mvn: /^(clean|compile|test-compile|test|package|verify)$/,
  gradle: /^:?([\w-]+:)*(clean|build|check|assemble|classes|test)$/,
  sbt: /^(clean|compile|test)$/,
};
/** Test runners, linters and formatters, run directly, with npx, or with python -m. */
const CHECKERS = new Set(['tsc', 'eslint', 'prettier', 'vitest', 'jest', 'mocha', 'ava', 'biome', 'stylelint', 'pytest', 'unittest', 'ruff', 'black', 'isort', 'mypy', 'pyright', 'flake8', 'pylint', 'rspec', 'rustfmt', 'gofmt', 'clang-format']);
const INTERPRETERS = /^(node|tsx|ts-node|python(3(\.\d+)?)?|ruby|php|perl|lua)$/;

const EVERYDAY_OPTIONS = new Set([
  '-v', '-vv', '-q', '-s', '-x', '-w', '-l', '-a', '-B', '-k', '-S', '-t', '-u', '-m', '--verbose', '--quiet', '--silent', '--watch', '--run', '--all', '--release',
  '--fix', '--check', '--write', '--diff', '--cache', '--ext', '--max-warnings', '--coverage', '--cov', '--bail', '--color', '--no-color',
  '--if-present', '--workspace', '--workspaces', '--frozen-lockfile', '--prefer-offline', '--offline', '--locked', '--no-audit', '--no-fund', '--legacy-peer-deps',
  '--testNamePattern', '--testPathPattern', '--runInBand', '--reporter', '--reporters', '--grep', '--update', '--maxfail', '--tb', '--lf', '--ff', '--durations', '--no-header', '--failfast', '--strict',
  '--noEmit', '--build', '--project', '--pretty', '--skipLibCheck', '--package', '--lib', '--bin', '--bins', '--test', '--tests', '--example', '--features', '--no-default-features', '--all-features', '--all-targets', '--workspace', '--no-run', '--exact',
  '--seed', '--trace', '--stacktrace', '--info', '--no-daemon', '--format',
  '-run', '-race', '-count', '-short', '-timeout', '-bench', '-cover', '-tags', '-benchmem',
]);
/** Options that are everyday for one tool but load code or do something else for others. */
const TOOL_OPTIONS: Record<string, string[]> = {
  tsc: ['-p', '-b'],
  cargo: ['-p', '-r', '-j'],
  make: ['-j'],
  pnpm: ['-r', '--filter', '-F'],
  jest: ['-i'],
  stack: ['--ta'],
};

function oddOption(tool: string, args: string[]): string | undefined {
  const end = args.indexOf('--');
  return (end < 0 ? args : args.slice(0, end)).find((a) => {
    if (!a.startsWith('-') || a === '-') return a === '-';
    const name = a.replace(/=.*$/s, '');
    return !EVERYDAY_OPTIONS.has(name) && !TOOL_OPTIONS[tool]?.includes(name.replace(/\d+$/, ''));
  });
}

/** Why auto mode should ask about a command instead of leaving it to the model, or undefined. */
function unfamiliar(c: ShellCommand): string | undefined {
  const odd = c.assigns.find((a) => !PLAIN_VARS.test(a));
  if (odd) return `Sets ${odd.replace(/\+?=.*$/s, '')}, which could change what runs`;
  const words = unwrap(c.words);
  const [name, ...args] = words;
  if (!name) return words.length ? 'Runs a program with no name' : undefined;
  const asks = (what: string) => `Vesper isn't sure what ${what} does`;
  if (isReadOnlyWords(words)) return undefined;
  if (name.includes('/')) return undefined; // the project's own script; outside paths are caught before
  const option = (tool: string, list = args) => {
    const o = oddOption(tool, list);
    return o === undefined ? undefined : asks(`${tool} ${o}`);
  };

  if (name === 'git') return familiarGit(args) ? undefined : asks(`git ${args[0] ?? ''}`.trim());
  if (['mkdir', 'mv', 'cp', 'touch', 'ln', 'chmod', 'tee', 'sleep'].includes(name)) return undefined;
  if (name === 'sed') return sedKind(args) === 'unknown' ? 'Runs a sed script that could do more than edit text' : undefined;
  if (/^[gmn]?awk$/.test(name)) {
    // awk can run programs and write files from inside its script
    const plainAwk = args.every((a) => /^-F|^-v$/.test(a) || (!a.startsWith('-') && !/[|>@]|getline|system|close/.test(a.replace(/\|\||>=/g, ''))));
    return plainAwk ? undefined : 'Runs an awk script that could do more than read text';
  }
  if (name === 'tar') return /^-?[cztjJvf]+$/.test(args[0] ?? '') && /[ct]/.test(args[0]) && args.slice(1).every((a) => !a.startsWith('-') || /^--exclude=/.test(a)) ? undefined : 'Unpacks files, or uses tar options Vesper doesn\'t check';
  if (['zip', 'gzip'].includes(name)) return args.every((a) => !a.startsWith('-') || /^-[rqjk0-9]+$/.test(a)) ? undefined : asks(`${name} with these options`);

  if (INTERPRETERS.test(name)) {
    if (/^python/.test(name) && args[0] === '-m') return CHECKERS.has(args[1]) ? option(args[1], args.slice(2)) : asks(`${name} -m ${args[1] ?? ''}`.trim());
    if (name === 'node' && args[0] === '--test') return option('node');
    if (!args.length) return `Starts ${name}, which waits for input`;
    return args[0].startsWith('-') || /^[a-z]+:/i.test(args[0]) ? asks(`${name} ${args[0]}`) : undefined;
  }
  if (name === 'npx') return CHECKERS.has(args[0]) ? option(args[0], args.slice(1)) : asks(`npx ${args[0] ?? ''}`.trim());
  if (CHECKERS.has(name)) return option(name);

  if (Object.hasOwn(TARGETS, name)) {
    const bad = args.find((a) => !a.startsWith('-') && !TARGETS[name].test(a) && !/^\d+$/.test(a));
    return bad !== undefined || (name === 'sbt' && !args.length) ? asks(`${name} ${bad ?? ''}`.trim()) : option(name);
  }
  if (Object.hasOwn(SUBCOMMANDS, name)) {
    const [sub, ...rest] = args;
    if (!SUBCOMMANDS[name].includes(sub)) return asks(`${name} ${sub ?? ''}`.trim());
    if (['install', 'i', 'ci'].includes(sub) && rest.some((a) => !a.startsWith('-'))) return 'Downloads and installs a package, which can run its code';
    if (sub === 'run' && rest.some((a) => /@|:\/\//.test(a)) && name !== 'npm' && name !== 'pnpm' && name !== 'yarn') return 'Runs code from the internet';
    return option(name, rest);
  }
  return `Vesper doesn't know the program ${name}`;
}

/** Everyday git commands that stay on this computer and don't throw work away. */
function familiarGit(args: string[]): boolean {
  const [sub, ...rest] = args;
  const only = (re: RegExp) => rest.every((a) => !a.startsWith('-') || re.test(a));
  switch (sub) {
    case 'add': return only(/^(-A|-u|-v|-N|--all|--update|--)$/);
    case 'commit': return only(/^(-m|-a|-am|-q|-v|-s|--amend|--no-edit|--message(=.*)?|--all|--quiet|--signoff|--allow-empty|--)$/s);
    case 'mv': return only(/^(-v|-k|--)$/);
    case 'branch': return only(/^(-d|-m|-v|--delete|--move)$/);
    case 'tag': return only(/^(-a|-m|--message(=.*)?)$/s);
    case 'switch': return only(/^(-c|--create|-q)$/);
    case 'checkout': return rest[0] === '-b' ? rest.length <= 3 && only(/^-b$/) : rest.length === 1 && !/^[-.:]/.test(rest[0]);
    case 'stash': return !rest.length || ['push', 'pop', 'apply'].includes(rest[0]);
    case 'merge': return only(/^(--no-ff|--ff-only|--no-edit|--abort|-m)$/);
    case 'cherry-pick': case 'revert': return only(/^(--no-edit|--abort|--continue|-x|-n)$/);
    default: return false;
  }
}

const HARMLESS_PATHS = ['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/stdin', '/tmp'];

/**
 * The first path in a command that points outside the allowed folders (~, absolute paths, ..),
 * including redirect targets and --flag=/path values.
 */
export function outsidePath(cmd: string, inWorkspace: (p: string) => boolean, cwd: string): string | undefined {
  // `cd` inside the command moves where later paths start. It may not run (a || cd b), so
  // paths have to be fine from every folder the command could be in.
  const from = [cwd];
  for (const c of parseShell(cmd).commands) {
    const cd = c.words[0] === 'cd';
    const target = cd ? c.words.slice(1).find((w) => w === '-' || !w.startsWith('-')) : undefined;
    if (cd && (target === undefined || target === '' || target === '-')) return target || '~'; // home, or wherever it was before
    for (const word of fileWords(c)) {
      if (/^[a-z]+:\/\//i.test(word)) continue; // URL
      for (const p of pathsIn(word)) {
        if (/^~[A-Za-z0-9_.+-]+(\/|$)/.test(p)) return p; // another user's home, ~+, ~-
        const real = p === '~' || p.startsWith('~/') ? os.homedir() + p.slice(1) : p;
        // A pattern like .?/x can stand for ../x
        const dots = real.split('/').map((part) => (/^\.[^/]*[*?[]/.test(part) && globToRegExp(part.replace(/\[[^\]]*\]/g, '?').replace(/[{}]/g, '?')).test('..') ? '..' : part)).join('/');
        if (!(real.startsWith('/') || path.isAbsolute(real) || dots.split('/').includes('..'))) continue;
        for (const base of from) {
          const full = path.posix.isAbsolute(dots) ? path.posix.normalize(dots) : path.resolve(base, dots);
          if (HARMLESS_PATHS.some((h) => full === h || full.startsWith(h + '/'))) continue;
          if (!inWorkspace(full)) return p;
        }
      }
    }
    if (target) from.push(...from.map((base) => path.resolve(base, target)));
    if (from.length > 64) return target;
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

  /** Does this rule apply to this call? For Bash: to any part of a compound command. (Allow
   * rules for Bash go through bashAllowed instead, where every part must be covered.) */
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
      const spec = r.spec;
      if (bashSpecMatches(spec, cmd)) return true;
      return [cmd, ...innerCommands(cmd)].some((part) => parseShell(part).commands.some((c) => {
        const words = unwrap(c.words);
        const plain = [path.basename(words[0] ?? ''), ...words.slice(1)].join(' ');
        return [c.raw, stripPrefix(c.raw), words.join(' '), plain].some((s) => bashSpecMatches(spec, s));
      }));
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
    const specs = rules.map(parseRule).filter((r) => r.tool === 'Bash').map((r) => r.spec);
    if (specs.some((s) => s === undefined || s === '' || s === '*')) return true;
    if (specs.some((s) => s!.trim() === cmd.trim())) return true; // exactly this command
    // A rule for `npm test` doesn't cover what else is packed into the command: another command
    // in $(…), a variable that changes what runs, or a redirect to a file that matters.
    const script = parseShell(cmd);
    if (script.substitution || CODE_VARS.test(cmd)) return false;
    const cwd = this.shellCwd ?? this.cwd;
    const badTarget = (w: string) => {
      const full = resolvePath(w, cwd);
      return !NOT_A_FILE.test(w) && !/^\/tmp\//.test(path.posix.normalize(w)) && (!this.inWorkspace(full) || isSensitive(full));
    };
    if (script.commands.some((c) => c.writes.some(badTarget))) return false;
    return script.commands.length > 0 && script.commands.every((c) => specs.some((s) => bashSpecMatches(s!, stripPrefix(c.raw))));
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

    const secret = paths.find((p) => isSecret(p));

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
        if (allowed) return { behavior: 'allow' };
        if (outside.length) return { behavior: 'ask', warning: outsideWarning, suggestion };
        if (secret) return { behavior: 'ask', warning: secretWarning(secret, this.cwd), suggestion: `Read(${path.relative(this.cwd, secret)})` };
        return { behavior: 'allow' };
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
        const secretFile = isBash ? secretIn(cmd, shellCwd) : undefined;
        if (readOnly && !outside && !secretFile) return { behavior: 'allow' };
        if (this.mode === 'plan' && !readOnly) return { behavior: 'deny', reason: planModeReason };
        if (allowed) return { behavior: 'allow' }; // the user explicitly allowed it
        if (readOnly) return { behavior: 'ask', warning: outsideNote ?? secretWarning(secretFile!, this.cwd), suggestion };
        const danger = isBash ? dangerReason(cmd) : undefined;
        const touchy = isBash && !danger && !outsideNote ? sensitiveIn(cmd, shellCwd) : undefined;
        let warning = danger ? danger[0].toUpperCase() + danger.slice(1) : (outsideNote ?? (touchy ? `Touches ${displayPath(touchy, this.cwd)}, a sensitive file` : secretFile ? secretWarning(secretFile, this.cwd) : undefined));
        // Auto mode lets the agent write files without asking. Running code after that could
        // run what it just wrote (a script, a test, a changed package.json), which no rule
        // can see from the command alone, so that asks too.
        if (this.mode === 'auto' && !warning && this.changedFiles.size && isBash && runsCode(cmd)) {
          const names = [...this.changedFiles].slice(-3).map((p) => (p === SHELL_WRITE ? p : displayPath(p, this.cwd)));
          warning = `Runs code after Vesper changed files (${names.join(', ')}${this.changedFiles.size > 3 ? ', …' : ''})`;
        }
        if (this.mode === 'auto' && !warning && isBash) {
          const script = parseShell(cmd);
          if (writesThenRuns(cmd)) warning = 'Writes files and then runs code';
          else if (script.unclear) warning = script.unclear[0].toUpperCase() + script.unclear.slice(1);
          else warning = script.commands.map(unfamiliar).find((w) => w !== undefined);
        }
        // Deleting, the network, files outside the project, unreadable inline code, running
        // freshly written code and unfamiliar programs always ask: the model's judgment is only
        // used for everyday commands.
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

const SECRET_NAMES = ['.env', '.env.local', '.env.production', '.envrc', '.npmrc', '.yarnrc.yml', '.pypirc', '.netrc', '.git-credentials', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'server.pem', 'server.key'];

/** Files that usually hold passwords, tokens or keys. Reading them asks first. */
export function isSecret(p: string): boolean {
  const base = path.basename(p).toLowerCase();
  if (/^\.env(\..*)?$/.test(base)) return !/\.(example|sample|template)$/.test(base);
  return SECRET_NAMES.includes(base) || /\.(pem|key|p12|pfx)$/.test(base);
}

function secretWarning(p: string, cwd: string): string {
  return `Reads ${displayPath(p, cwd)}, which can hold passwords or keys`;
}

export function isSensitive(p: string): boolean {
  if (isSecret(p)) return true;
  const parts = p.split(/[\\/]/);
  const base = path.basename(p);
  if (parts.includes('.git')) return true;
  if (parts.includes('.vesper') && /^settings(\.local)?\.json$/.test(base)) return true;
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
