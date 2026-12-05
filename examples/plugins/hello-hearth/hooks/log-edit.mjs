// Appends every file Hearth edits to .hearth/edits.log in the project.
import fs from 'node:fs';
import path from 'node:path';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const event = JSON.parse(input);
const file = event.tool_input?.file_path ?? '?';
fs.mkdirSync(path.join(event.cwd, '.hearth'), { recursive: true });
fs.appendFileSync(path.join(event.cwd, '.hearth', 'edits.log'), `${new Date().toISOString()} ${event.tool_name} ${file}\n`);
