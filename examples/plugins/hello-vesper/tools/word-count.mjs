// A JavaScript tool. Export one tool, a list, or a function returning them.
import fs from 'node:fs';
import path from 'node:path';

export default {
  name: 'WordCount',
  description: 'Count the lines, words and characters in a text file.',
  kind: 'read', // read-only tools don't ask for permission
  parameters: {
    type: 'object',
    properties: { file_path: { type: 'string', description: 'The file to count.' } },
    required: ['file_path'],
  },
  label: (input) => `WordCount(${input.file_path})`,
  paths: (input, cwd) => [path.resolve(cwd, input.file_path)],
  async run(input, ctx) {
    const text = fs.readFileSync(path.resolve(ctx.cwd, input.file_path), 'utf8');
    const lines = text.split('\n').length;
    const words = text.split(/\s+/).filter(Boolean).length;
    return { output: `${lines} lines, ${words} words, ${text.length} characters`, summary: `${words} words` };
  },
};
