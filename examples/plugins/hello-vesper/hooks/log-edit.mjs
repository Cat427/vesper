// Appends every file Vesper edits to .vesper/edits.log in the project.
import fs from 'node:fs';
import path from 'node:path';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const event = JSON.parse(input);
const file = event.tool_input?.file_path ?? '?';
fs.mkdirSync(path.join(event.cwd, '.vesper'), { recursive: true });
fs.appendFileSync(path.join(event.cwd, '.vesper', 'edits.log'), `${new Date().toISOString()} ${event.tool_name} ${file}\n`);
