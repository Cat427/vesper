// Skills: folders with a SKILL.md (name + description in frontmatter, instructions in the body).
// Only the names and descriptions go into the system prompt; the model loads a skill's full
// instructions with the Skill tool when it needs them. That keeps small context windows free.
import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from './frontmatter.js';
import type { Tool } from './tools/types.js';
import { toolError } from './tools/types.js';
import { str } from './tools/util.js';

export interface Skill {
  name: string;
  description: string;
  dir: string;
  file: string;
  source: string;
}

export function loadSkillsFrom(dir: string, source: string): Skill[] {
  const out: Skill[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const file = path.join(dir, e.name, 'SKILL.md');
    if (!fs.existsSync(file)) continue;
    const { data } = parseFrontmatter(fs.readFileSync(file, 'utf8'));
    out.push({
      name: data.name || e.name,
      description: data.description || '(no description)',
      dir: path.join(dir, e.name),
      file,
      source,
    });
  }
  return out;
}

export function makeSkillTool(skills: Skill[]): Tool<{ name: string }> {
  return {
    name: 'Skill',
    kind: 'read',
    description:
      'Load the full instructions of one of the available skills (listed in the system prompt). Call it before doing a task that a skill covers, then follow the instructions.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: 'The skill name.' } },
      required: ['name'],
    },
    label: (i) => `Skill(${str(i.name)})`,
    async run(input) {
      const skill = skills.find((s) => s.name === str(input.name));
      if (!skill) return toolError(`No skill named "${str(input.name)}". Available: ${skills.map((s) => s.name).join(', ') || 'none'}.`);
      const { body } = parseFrontmatter(fs.readFileSync(skill.file, 'utf8'));
      return {
        output: `Skill "${skill.name}" (files are in ${skill.dir}):\n\n${body.trim()}`,
        summary: `Loaded skill ${skill.name}`,
      };
    },
  };
}
