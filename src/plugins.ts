// Plugins and other extensions.
//
// A plugin is a folder in ~/.hearth/plugins/<name> (or .hearth/plugins/<name> in a trusted
// project) containing any of:
//   plugin.json            {"name", "version", "description"}   (.claude-plugin/plugin.json also works)
//   commands/*.md          slash commands
//   skills/*/SKILL.md      skills
//   hooks/hooks.json       {"hooks": {"PostToolUse": [...]}}
//   .mcp.json              {"mcpServers": {...}}
//   tools/*.js | *.mjs     JavaScript tools (see docs/plugins.md)
// ${HEARTH_PLUGIN_ROOT} (or ${CLAUDE_PLUGIN_ROOT}) in hook and MCP commands is the plugin folder.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { HooksConfig, McpServerConfig, Settings } from './config.js';
import { hearthHome, mergeSettings, projectDir, readJson } from './config.js';
import type { CustomCommand } from './custom-commands.js';
import { loadCommandsFrom } from './custom-commands.js';
import type { Skill } from './skills.js';
import { loadSkillsFrom } from './skills.js';
import type { AnyTool } from './tools/types.js';

export interface PluginInfo {
  name: string;
  version?: string;
  description?: string;
  dir: string;
  enabled: boolean;
  scope: 'user' | 'project';
  contents: string[];
}

export interface Extensions {
  commands: CustomCommand[];
  skills: Skill[];
  hooks: HooksConfig;
  mcpServers: Record<string, McpServerConfig>;
  tools: AnyTool[];
  plugins: PluginInfo[];
  errors: string[];
}

export function userPluginsDir(): string {
  return path.join(hearthHome(), 'plugins');
}

interface Manifest {
  name?: string;
  version?: string;
  description?: string;
  hooks?: HooksConfig;
  mcpServers?: Record<string, McpServerConfig>;
}

function readManifest(dir: string): Manifest {
  for (const f of ['plugin.json', '.hearth-plugin/plugin.json', '.claude-plugin/plugin.json']) {
    const m = readJson<Manifest>(path.join(dir, f));
    if (m) return m;
  }
  return {};
}

function substituteRoot<T>(value: T, root: string): T {
  return JSON.parse(
    JSON.stringify(value).replace(/\$\{(HEARTH|CLAUDE)_PLUGIN_ROOT\}/g, root.replace(/\\/g, '\\\\').replace(/"/g, '\\"')),
  ) as T;
}

export function listPlugins(cwd: string, trusted: boolean, settings: Pick<Settings, 'enabledPlugins'>): PluginInfo[] {
  const roots: [string, 'user' | 'project'][] = [[userPluginsDir(), 'user']];
  if (trusted) roots.push([path.join(projectDir(cwd), 'plugins'), 'project']);
  const out: PluginInfo[] = [];
  for (const [root, scope] of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      const dir = path.join(root, e.name);
      const m = readManifest(dir);
      const name = m.name || e.name;
      const contents = ['commands', 'skills', 'hooks', 'tools', '.mcp.json'].filter((p) => fs.existsSync(path.join(dir, p)));
      if (m.hooks) contents.push('hooks');
      if (m.mcpServers) contents.push('mcp');
      out.push({
        name,
        version: m.version,
        description: m.description,
        dir,
        enabled: settings.enabledPlugins[name] !== false,
        scope,
        contents: [...new Set(contents.map((c) => (c === '.mcp.json' ? 'mcp' : c)))],
      });
    }
  }
  return out;
}

export async function loadExtensions(cwd: string, trusted: boolean, settings: Settings): Promise<Extensions> {
  const ext: Extensions = {
    commands: [],
    skills: [],
    hooks: settings.hooks,
    mcpServers: { ...settings.mcpServers },
    tools: [],
    plugins: [],
    errors: [],
  };
  // Your own commands and skills.
  ext.commands.push(...loadCommandsFrom(path.join(hearthHome(), 'commands'), 'user'));
  ext.skills.push(...loadSkillsFrom(path.join(hearthHome(), 'skills'), 'user'));
  if (trusted) {
    ext.commands.push(...loadCommandsFrom(path.join(projectDir(cwd), 'commands'), 'project'));
    ext.skills.push(...loadSkillsFrom(path.join(projectDir(cwd), 'skills'), 'project'));
    const projectMcp = readJsonSafe<{ mcpServers?: Record<string, McpServerConfig> }>(path.join(cwd, '.mcp.json'), ext.errors);
    if (projectMcp?.mcpServers) Object.assign(ext.mcpServers, projectMcp.mcpServers);
  }

  ext.plugins = listPlugins(cwd, trusted, settings);
  for (const p of ext.plugins) {
    if (!p.enabled) continue;
    const m = readManifest(p.dir);
    ext.commands.push(...loadCommandsFrom(path.join(p.dir, 'commands'), `plugin:${p.name}`));
    ext.skills.push(...loadSkillsFrom(path.join(p.dir, 'skills'), `plugin:${p.name}`));
    const hooksFile = readJsonSafe<{ hooks?: HooksConfig }>(path.join(p.dir, 'hooks', 'hooks.json'), ext.errors);
    for (const h of [m.hooks, hooksFile?.hooks]) {
      if (h) ext.hooks = mergeSettings(ext.hooks, substituteRoot(h, p.dir));
    }
    const mcpFile = readJsonSafe<{ mcpServers?: Record<string, McpServerConfig> }>(path.join(p.dir, '.mcp.json'), ext.errors);
    for (const servers of [m.mcpServers, mcpFile?.mcpServers]) {
      if (servers) Object.assign(ext.mcpServers, substituteRoot(servers, p.dir));
    }
    const toolsDir = path.join(p.dir, 'tools');
    if (fs.existsSync(toolsDir)) {
      for (const f of fs.readdirSync(toolsDir).filter((f) => /\.(m?js)$/.test(f))) {
        try {
          ext.tools.push(...(await loadJsTools(path.join(toolsDir, f), p.name)));
        } catch (e) {
          ext.errors.push(`Plugin ${p.name}: could not load tools/${f}: ${(e as Error).message}`);
        }
      }
    }
  }
  return ext;
}

function readJsonSafe<T>(file: string, errors: string[]): T | undefined {
  try {
    return readJson<T>(file);
  } catch (e) {
    errors.push((e as Error).message);
    return undefined;
  }
}

/** A JS tool module exports a tool, a list of tools, or a function returning them. */
async function loadJsTools(file: string, plugin: string): Promise<AnyTool[]> {
  const mod = (await import(pathToFileURL(file).href)) as { default?: unknown; tools?: unknown };
  let value = mod.default ?? mod.tools;
  if (typeof value === 'function') value = await (value as () => unknown)();
  const list = Array.isArray(value) ? value : [value];
  return list.map((t) => {
    const tool = t as Partial<AnyTool>;
    if (!tool || typeof tool.name !== 'string' || typeof tool.run !== 'function') {
      throw new Error('each tool needs a name and a run(input, context) function');
    }
    return {
      parameters: { type: 'object', properties: {} },
      label: (input: Record<string, unknown>) => `${tool.name}(${JSON.stringify(input).slice(0, 60)})`,
      ...tool,
      // Plugin tools ask for permission like commands do, unless they say they only read.
      kind: tool.kind === 'read' ? 'read' : 'external',
      description: `${tool.description ?? ''} (from plugin ${plugin})`.trim(),
    } as AnyTool;
  });
}

// ---------------------------------------------------------------- install / remove

export function installPlugin(source: string): { ok: boolean; message: string } {
  const dir = userPluginsDir();
  fs.mkdirSync(dir, { recursive: true });
  const local = path.resolve(source);
  if (fs.existsSync(local) && fs.statSync(local).isDirectory()) {
    const name = readManifest(local).name || path.basename(local);
    const target = path.join(dir, name);
    if (fs.existsSync(target)) return { ok: false, message: `A plugin named ${name} is already installed.` };
    fs.symlinkSync(local, target, 'dir');
    return { ok: true, message: `Linked ${name} from ${local}. Changes in that folder apply right away.` };
  }
  const repo = /^[\w.-]+\/[\w.-]+$/.test(source) ? `https://github.com/${source}.git` : source;
  const guess = path.basename(repo).replace(/\.git$/, '');
  const target = path.join(dir, guess);
  if (fs.existsSync(target)) return { ok: false, message: `A plugin named ${guess} is already installed.` };
  const r = spawnSync('git', ['clone', '--depth', '1', repo, target], { encoding: 'utf8' });
  if (r.status !== 0) return { ok: false, message: `git clone failed:\n${r.stderr}` };
  const name = readManifest(target).name || guess;
  return { ok: true, message: `Installed ${name} into ${target}. Read its files before you use it: plugins can run code.` };
}

export function removePlugin(name: string): { ok: boolean; message: string } {
  const target = path.join(userPluginsDir(), name);
  if (!fs.existsSync(target) && !fs.lstatSync(target, { throwIfNoEntry: false })) return { ok: false, message: `No plugin named ${name} in ${userPluginsDir()}.` };
  const st = fs.lstatSync(target);
  if (st.isSymbolicLink()) fs.unlinkSync(target);
  else fs.rmSync(target, { recursive: true, force: true });
  return { ok: true, message: `Removed ${name}.` };
}
