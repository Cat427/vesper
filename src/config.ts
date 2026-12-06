// Settings, folders and trust.
//
// Settings are merged in this order (later wins):
//   ~/.vesper/settings.json          user-wide
//   <project>/.vesper/settings.json        shared with the team (only if the folder is trusted)
//   <project>/.vesper/settings.local.json  personal, git-ignored (only if trusted)
//   command-line flags
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high' | 'max';
export const THINKING_LEVELS: ThinkingLevel[] = ['off', 'low', 'medium', 'high', 'max'];

export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'yolo';
export const PERMISSION_MODES: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'auto'];

export interface HookCommand {
  type: 'command';
  command: string;
  timeout?: number;
}
export interface HookMatcher {
  matcher?: string;
  hooks: HookCommand[];
}
export type HookEvent =
  | 'PreToolUse'
  | 'PostToolUse'
  | 'UserPromptSubmit'
  | 'Stop'
  | 'SessionStart'
  | 'PreCompact';
export type HooksConfig = Partial<Record<HookEvent, HookMatcher[]>>;

export interface McpServerConfig {
  type?: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export interface Settings {
  /** OpenAI-compatible endpoint, e.g. http://127.0.0.1:11434/v1 for Ollama. */
  baseUrl: string;
  apiKey?: string;
  /** Model name sent to the server. Empty = ask the server for its first model. */
  model?: string;
  /** Model used by auto mode to judge risky commands. Defaults to `model`. */
  classifierModel?: string;
  contextWindow: number;
  maxTokens?: number;
  temperature?: number;
  thinking: ThinkingLevel;
  /** How thinking levels are sent: reasoning_effort, chat_template_kwargs.enable_thinking, both, or none. */
  thinkingParam: 'both' | 'reasoning_effort' | 'chat_template_kwargs' | 'none';
  showThinking: boolean;
  /** Take over the whole terminal like a full-screen app; your terminal comes back as it was on exit. */
  fullscreen: boolean;
  /** The little star that sits on the input box and reacts to what Vesper is doing. */
  buddy: boolean;
  /** Inline mode only: start on a blank screen (old output moves up into the scrollback). */
  clearOnStart: boolean;
  /** native = OpenAI tool calls, text = tools described in the prompt and parsed from <tool_call> tags, auto = try native then fall back. */
  toolCallFormat: 'auto' | 'native' | 'text';
  /** Shell command that starts the model server when it can't be reached. */
  serverCommand?: string;
  autoCompact: boolean;
  /** Fraction of the context window at which the conversation is compacted. */
  autoCompactThreshold: number;
  permissions: {
    allow: string[];
    deny: string[];
    ask: string[];
    defaultMode?: PermissionMode;
    additionalDirectories: string[];
  };
  autoMode: {
    /** Ask the model to judge commands that aren't obviously safe or dangerous. */
    classifier: boolean;
    /** Extra command prefixes that auto mode treats as safe. */
    safeCommands: string[];
  };
  hooks: HooksConfig;
  mcpServers: Record<string, McpServerConfig>;
  /** plugin name -> enabled. Plugins not listed are enabled. */
  enabledPlugins: Record<string, boolean>;
  statusLine?: { command: string };
  /** Extra environment variables for the Bash tool. */
  env: Record<string, string>;
}

export const DEFAULT_SETTINGS: Settings = {
  baseUrl: 'http://127.0.0.1:8000/v1',
  contextWindow: 32768,
  thinking: 'medium',
  thinkingParam: 'both',
  showThinking: true,
  fullscreen: true,
  buddy: true,
  clearOnStart: true,
  toolCallFormat: 'auto',
  autoCompact: true,
  autoCompactThreshold: 0.8,
  permissions: { allow: [], deny: [], ask: [], additionalDirectories: [] },
  autoMode: { classifier: true, safeCommands: [] },
  hooks: {},
  mcpServers: {},
  enabledPlugins: {},
  env: {},
};

export function vesperHome(): string {
  return process.env.VESPER_HOME || path.join(os.homedir(), '.vesper');
}

export function userSettingsPath(): string {
  return path.join(vesperHome(), 'settings.json');
}

export function projectDir(cwd: string): string {
  return path.join(cwd, '.vesper');
}

export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`Could not read ${file}: ${(err as Error).message}`);
  }
}

export function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deep merge where arrays are concatenated (so permission rules from every level apply). */
export function mergeSettings<T>(base: T, over: unknown): T {
  if (!isPlainObject(over)) return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over)) {
    const cur = out[k];
    if (Array.isArray(cur) && Array.isArray(v)) out[k] = [...new Set([...cur, ...v])];
    else if (isPlainObject(cur) && isPlainObject(v)) out[k] = mergeSettings(cur, v);
    else if (v !== undefined) out[k] = v;
  }
  return out as T;
}

export interface LoadedSettings {
  settings: Settings;
  sources: string[];
  errors: string[];
}

export function loadSettings(cwd: string, trusted: boolean, overrides: Partial<Settings> = {}): LoadedSettings {
  let settings: Settings = structuredClone(DEFAULT_SETTINGS);
  const sources: string[] = [];
  const errors: string[] = [];
  const files = [userSettingsPath()];
  if (trusted) {
    files.push(path.join(projectDir(cwd), 'settings.json'), path.join(projectDir(cwd), 'settings.local.json'));
  }
  for (const file of files) {
    try {
      const data = readJson<Partial<Settings>>(file);
      if (data) {
        settings = mergeSettings(settings, data);
        sources.push(file);
      }
    } catch (err) {
      errors.push((err as Error).message);
    }
  }
  if (process.env.VESPER_BASE_URL) settings.baseUrl = process.env.VESPER_BASE_URL;
  if (process.env.VESPER_MODEL) settings.model = process.env.VESPER_MODEL;
  if (process.env.VESPER_API_KEY) settings.apiKey = process.env.VESPER_API_KEY;
  settings = mergeSettings(settings, overrides);
  return { settings, sources, errors };
}

/** Write one key into the user (or project-local) settings file. */
export function saveSetting(scope: 'user' | 'local', cwd: string, update: Record<string, unknown>): string {
  const file = scope === 'user' ? userSettingsPath() : path.join(projectDir(cwd), 'settings.local.json');
  const cur = readJson<Record<string, unknown>>(file) ?? {};
  writeJson(file, mergeSettings(cur, update));
  return file;
}

// ---------------------------------------------------------------- trust

interface TrustFile {
  trusted: string[];
}

function trustPath(): string {
  return path.join(vesperHome(), 'trusted-folders.json');
}

/** A folder is trusted if it or one of its parents was trusted. */
export function isTrusted(cwd: string): boolean {
  const data = readJsonSafe<TrustFile>(trustPath());
  const dirs = data?.trusted ?? [];
  const target = path.resolve(cwd);
  // Trusting your home folder or / covers only that folder, not every project inside it.
  const broad = (d: string) => d === os.homedir() || d === path.parse(d).root;
  return dirs.some((d) => target === d || (!broad(d) && target.startsWith(d.endsWith(path.sep) ? d : d + path.sep)));
}

export function trustFolder(cwd: string): void {
  const data = readJsonSafe<TrustFile>(trustPath()) ?? { trusted: [] };
  const dir = path.resolve(cwd);
  if (!data.trusted.includes(dir)) data.trusted.push(dir);
  writeJson(trustPath(), data);
}

function readJsonSafe<T>(file: string): T | undefined {
  try {
    return readJson<T>(file);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- directory warnings

export interface DirectoryWarning {
  level: 'warn' | 'info';
  text: string;
}

/** Warnings about the folder Vesper was started in. */
export function directoryWarnings(cwd: string): DirectoryWarning[] {
  const out: DirectoryWarning[] = [];
  const dir = path.resolve(cwd);
  const home = os.homedir();
  if (dir === path.parse(dir).root) {
    out.push({ level: 'warn', text: 'You started Vesper in the root of the filesystem. It can see your whole system from here. Start it inside a project folder instead.' });
  } else if (dir === home) {
    out.push({ level: 'warn', text: 'You started Vesper in your home folder. It can read and change everything in it. Start it inside a project folder instead (cd my-project && vesper).' });
  } else if (['/etc', '/usr', '/bin', '/boot', '/var', '/sys', '/proc'].some((p) => dir === p || dir.startsWith(p + '/'))) {
    out.push({ level: 'warn', text: `You started Vesper in a system folder (${dir}). Changes here can break your system.` });
  }
  if (!findUp(dir, '.git')) {
    out.push({ level: 'info', text: 'This folder is not a git repository, so there is no easy undo for file changes. Run `git init` first if you want one.' });
  }
  return out;
}

export function findUp(start: string, name: string): string | undefined {
  let dir = path.resolve(start);
  for (;;) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** True if `p` is inside `dir` (or is `dir`). */
export function isInside(p: string, dir: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
