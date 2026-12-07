import { Box, Text } from 'ink';
import React from 'react';
import type { TodoItem, ToolDisplay } from '../tools/types.js';
import { renderMarkdown, wrapLines } from './markdown.js';
import { MASCOT, theme } from './theme.js';

/** Something printed for good into the scrollback. */
export type Item =
  | { kind: 'banner'; id: string; lines: { text: string; level?: 'warn' | 'info' }[]; title: string; subtitle: string; tagline: string }
  | { kind: 'user'; id: string; text: string }
  | { kind: 'assistant'; id: string; text: string; first: boolean }
  | { kind: 'thinking'; id: string; text: string; ms: number; show: boolean }
  | { kind: 'tool'; id: string; label: string; status: 'ok' | 'error' | 'denied'; summary?: string; display?: ToolDisplay; warning?: string }
  | { kind: 'notice'; id: string; level: 'info' | 'warn' | 'error'; text: string }
  | { kind: 'output'; id: string; text: string; markdown?: boolean }
  | { kind: 'bash'; id: string; command: string; output: string; code: number | null };

let n = 0;
export function itemId(): string {
  n += 1;
  return `i${n}`;
}

export function ItemView({ item, width }: { item: Item; width: number }): React.ReactElement {
  switch (item.kind) {
    case 'banner':
      return <Banner item={item} width={width - 2} />;
    case 'user':
      return (
        <Box marginTop={1} flexDirection="row">
          <Text color={theme.user}>{'› '}</Text>
          <Box flexGrow={1} flexShrink={1}>
            <Text color={theme.user}>{item.text}</Text>
          </Box>
        </Box>
      );
    case 'assistant':
      return (
        <Box flexDirection="row" marginTop={1}>
          <Text color={theme.accent}>{item.first ? '● ' : '  '}</Text>
          <Box flexGrow={1} flexShrink={1}>
            <Text>{renderMarkdown(item.text, width - 2)}</Text>
          </Box>
        </Box>
      );
    case 'thinking':
      return <Thinking text={item.text} ms={item.ms} show={item.show} />;
    case 'tool':
      return <ToolLine item={item} width={width} />;
    case 'notice':
      return (
        <Box marginTop={1}>
          <Text color={item.level === 'error' ? theme.error : item.level === 'warn' ? theme.warning : theme.dim}>
            {item.level === 'error' ? '✗ ' : item.level === 'warn' ? '⚠ ' : '  '}
            {item.text}
          </Text>
        </Box>
      );
    case 'output':
      return (
        <Box marginTop={1} paddingLeft={2}>
          <Text>{item.markdown ? renderMarkdown(item.text, width - 2) : item.text}</Text>
        </Box>
      );
    case 'bash':
      return (
        <Box marginTop={1} flexDirection="column">
          <Text>
            <Text color={theme.accent}>! </Text>
            <Text>{item.command}</Text>
          </Text>
          <Box paddingLeft={2}>
            <Text color={item.code === 0 ? undefined : theme.error}>{item.output.trimEnd() || '(no output)'}</Text>
          </Box>
        </Box>
      );
  }
}

function Banner({ item, width }: { item: Extract<Item, { kind: 'banner' }>; width: number }) {
  // The mascot needs about 50 columns next to the text; on narrow terminals it steps aside.
  const showMascot = width >= 50;
  const textWidth = Math.max(10, width - 4 - (showMascot ? MASCOT[0].line.length + 3 : 0));
  return (
    <Box flexDirection="column" marginBottom={0}>
      <Box borderStyle="round" borderColor={theme.accent} paddingX={1} flexDirection="row">
        {showMascot ? (
          <Box flexDirection="column" marginRight={3} flexShrink={0}>
            {MASCOT.map((m, i) => (
              <Text key={i} color={m.color}>
                {m.line}
              </Text>
            ))}
          </Box>
        ) : null}
        <Box flexDirection="column" justifyContent="center" flexShrink={1}>
          <Text>
            {showMascot ? null : <Text color={theme.accent}>✦ </Text>}
            <Text bold>{item.title}</Text>
          </Text>
          <Text color={theme.dim} italic wrap="truncate-end">
            {item.tagline}
          </Text>
          <Text> </Text>
          {item.subtitle.split('\n').map((l, i) => (
            <Text key={i} color={theme.dim} wrap="truncate-middle">
              {l.length > textWidth ? l.slice(0, Math.floor(textWidth / 2) - 1) + '…' + l.slice(-(Math.ceil(textWidth / 2) - 1)) : l}
            </Text>
          ))}
        </Box>
      </Box>
      {item.lines.map((l, i) => (
        <Text key={i} color={l.level === 'warn' ? theme.warning : theme.dim}>
          {wrapLines((l.level === 'warn' ? '⚠ ' : '  ') + l.text, width)}
        </Text>
      ))}
    </Box>
  );
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

function Thinking({ text, ms, show }: { text: string; ms: number; show: boolean }) {
  if (!show || !text.trim()) {
    return (
      <Box marginTop={1}>
        <Text color={theme.dim} italic>
          ∴ Thought for {formatDuration(ms)}
          {text.trim() ? ' (ctrl+o shows thinking)' : ''}
        </Text>
      </Box>
    );
  }
  return (
    <Box marginTop={1} flexDirection="column">
      <Text color={theme.dim} italic>
        ∴ Thinking ({formatDuration(ms)})
      </Text>
      <Box paddingLeft={2}>
        <Text color={theme.dim} italic>
          {text.trim()}
        </Text>
      </Box>
    </Box>
  );
}

function ToolLine({ item, width }: { item: Extract<Item, { kind: 'tool' }>; width: number }) {
  const color = item.status === 'ok' ? theme.success : item.status === 'denied' ? theme.warning : theme.error;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Box flexDirection="row">
        <Text color={color}>● </Text>
        <Box flexShrink={1}>
          <Text bold wrap="truncate-end">
            {item.label}
          </Text>
        </Box>
      </Box>
      {item.warning ? (
        <Box flexDirection="row">
          <Text color={theme.warning}>{'  ⚠  '}</Text>
          <Box flexShrink={1}>
            <Text color={theme.warning}>{item.warning}</Text>
          </Box>
        </Box>
      ) : null}
      {item.summary ? (
        <Box flexDirection="row">
          <Text color={theme.dim}>{'  ⎿  '}</Text>
          <Box flexShrink={1}>
            <Text color={item.status === 'ok' ? theme.dim : color}>{item.summary}</Text>
          </Box>
        </Box>
      ) : null}
      {item.display ? <Display display={item.display} width={width} indent={5} /> : null}
    </Box>
  );
}

export function Display({ display, width, indent = 0, maxLines = 40 }: { display: ToolDisplay; width: number; indent?: number; maxLines?: number }) {
  if (display.kind === 'diff') return <DiffView patch={display.patch} width={width - indent} indent={indent} maxLines={maxLines} />;
  if (display.kind === 'todos') return <Todos todos={display.todos} indent={indent} />;
  return (
    <Box paddingLeft={indent}>
      <Text color={theme.dim}>{display.text}</Text>
    </Box>
  );
}

export function Todos({ todos, indent = 0 }: { todos: TodoItem[]; indent?: number }) {
  return (
    <Box flexDirection="column" paddingLeft={indent}>
      {todos.map((t, i) => (
        <Text key={i} color={t.status === 'completed' ? theme.dim : t.status === 'in_progress' ? theme.accent : undefined} strikethrough={t.status === 'completed'}>
          {t.status === 'completed' ? '☒ ' : t.status === 'in_progress' ? '▸ ' : '☐ '}
          {t.content}
        </Text>
      ))}
    </Box>
  );
}

/** A unified diff with line numbers and red/green lines. */
export function DiffView({ patch, width, indent = 0, maxLines = 40 }: { patch: string; width: number; indent?: number; maxLines?: number }) {
  const rows: { kind: 'add' | 'del' | 'ctx' | 'gap'; num?: number; text: string }[] = [];
  let oldN = 0;
  let newN = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('Index:') || line.startsWith('===') || line.startsWith('---') || line.startsWith('+++')) continue;
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (h) {
      if (rows.length) rows.push({ kind: 'gap', text: '…' });
      oldN = Number(h[1]);
      newN = Number(h[2]);
      continue;
    }
    if (line.startsWith('\\')) continue;
    if (line.startsWith('+')) rows.push({ kind: 'add', num: newN++, text: line.slice(1) });
    else if (line.startsWith('-')) rows.push({ kind: 'del', num: oldN++, text: line.slice(1) });
    else if (line.startsWith(' ')) {
      rows.push({ kind: 'ctx', num: newN, text: line.slice(1) });
      oldN++;
      newN++;
    }
  }
  const shown = rows.slice(0, maxLines);
  const numWidth = String(Math.max(0, ...shown.map((r) => r.num ?? 0))).length;
  return (
    <Box flexDirection="column" paddingLeft={indent} width={Math.max(20, width + indent)}>
      {shown.map((r, i) =>
        r.kind === 'gap' ? (
          <Text key={i} color={theme.dim}>
            {' '.repeat(numWidth)} …
          </Text>
        ) : (
          <Text
            key={i}
            wrap="truncate-end"
            color={r.kind === 'add' ? theme.diffAdd : r.kind === 'del' ? theme.diffRemove : undefined}
            backgroundColor={r.kind === 'add' ? theme.diffAddBg : r.kind === 'del' ? theme.diffRemoveBg : undefined}
            dimColor={r.kind === 'ctx'}
          >
            {String(r.num ?? '').padStart(numWidth)} {r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' '} {r.text.replace(/\t/g, '  ')}
          </Text>
        ),
      )}
      {rows.length > shown.length ? <Text color={theme.dim}>… {rows.length - shown.length} more lines</Text> : null}
    </Box>
  );
}
