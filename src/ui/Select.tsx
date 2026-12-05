import { Box, Text, useInput } from 'ink';
import React, { useState } from 'react';
import { theme } from './theme.js';

export interface Option<T> {
  label: string;
  value: T;
  hint?: string;
  color?: string;
}

interface Props<T> {
  options: Option<T>[];
  onSelect(value: T): void;
  onCancel?(): void;
  active?: boolean;
  /** How many rows to show at once. */
  limit?: number;
  initial?: number;
}

/** Arrow keys or number keys to choose, Enter to confirm, Esc to cancel. */
export function Select<T>({ options, onSelect, onCancel, active = true, limit = 10, initial = 0 }: Props<T>): React.ReactElement {
  const [idx, setIdx] = useState(Math.min(initial, Math.max(0, options.length - 1)));
  useInput(
    (input, key) => {
      if (key.escape || (key.ctrl && input === 'c')) return onCancel?.();
      if (key.upArrow || (key.ctrl && input === 'p') || input === 'k') return setIdx((i) => (i - 1 + options.length) % options.length);
      if (key.downArrow || (key.ctrl && input === 'n') || input === 'j' || key.tab) return setIdx((i) => (i + 1) % options.length);
      if (key.pageUp) return setIdx((i) => Math.max(0, i - limit));
      if (key.pageDown) return setIdx((i) => Math.min(options.length - 1, i + limit));
      if (key.return) return options[idx] && onSelect(options[idx].value);
      const n = Number(input);
      if (options.length <= 9 && n >= 1 && n <= options.length) onSelect(options[n - 1].value);
    },
    { isActive: active },
  );
  const start = options.length <= limit ? 0 : Math.max(0, Math.min(idx - Math.floor(limit / 2), options.length - limit));
  const shown = options.slice(start, start + limit);
  const numbered = options.length <= 9;
  return (
    <Box flexDirection="column">
      {start > 0 ? <Text color={theme.dim}>  ↑ {start} more</Text> : null}
      {shown.map((o, i) => {
        const on = start + i === idx;
        return (
          <Box key={start + i} flexDirection="row">
            <Text color={on ? theme.accent : theme.dim}>{on ? '❯ ' : '  '}</Text>
            <Box flexShrink={1} flexDirection="row">
              <Text color={on ? theme.accent : o.color} bold={on} wrap="truncate-end">
                {numbered ? `${start + i + 1}. ` : ''}
                {o.label}
              </Text>
              {o.hint ? (
                <Text color={theme.dim} wrap="truncate-end">
                  {'  '}
                  {o.hint}
                </Text>
              ) : null}
            </Box>
          </Box>
        );
      })}
      {start + limit < options.length ? <Text color={theme.dim}>  ↓ {options.length - start - limit} more</Text> : null}
    </Box>
  );
}
