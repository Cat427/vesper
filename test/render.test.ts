import { renderToString } from 'ink';
import React from 'react';
import { describe, expect, it } from 'vitest';
import { ItemView } from '../src/ui/items.js';

// eslint-disable-next-line no-control-regex
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

const SAMPLES = [
  'app.py is a tiny script that defines two functions — `greet(name)` prints "hi {name}!" and `farewell(name)` prints "bye {name}" — and then calls both with the hardcoded name "bob", so running it just prints a greeting. I\'d **take the name** from a command-line argument (e.g. `sys.argv`), add an `if __name__ == "__main__":` guard, and consider using return values or a logger instead of print.',
  '## Steps\n\n1. First do the thing with a fairly long description that will need to wrap around several times on narrow screens\n2. Then `run --the --command` and check the *output* carefully\n   - a nested point that is also quite long and should wrap with a hanging indent under its bullet\n\n> A quote that is long enough to wrap onto more than one line when the terminal is small.',
  '```ts\nconst someVeryLongVariableName = await doSomethingWithAVeryLongFunctionName(argumentNumberOne, argumentNumberTwo);\n```',
  '| Column | Another column with a long header |\n|---|---|\n| a value | a much longer value that has to be cut down to fit |',
  'averyveryveryveryveryveryveryveryveryveryveryveryveryveryveryveryverylongwordwithoutanyspacesatall and more',
];

describe('rendering never exceeds the terminal width', () => {
  for (const width of [24, 40, 61, 80, 100, 137]) {
    it(`at ${width} columns`, () => {
      for (const text of SAMPLES) {
        const out = renderToString(React.createElement(ItemView, { item: { kind: 'assistant', id: 'x', text, first: true }, width }), { columns: width });
        for (const line of out.split('\n')) {
          expect([...strip(line)].length, `line: ${strip(line)}`).toBeLessThanOrEqual(width);
        }
      }
    });
  }
});
