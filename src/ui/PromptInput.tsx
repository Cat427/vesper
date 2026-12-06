import chalk from 'chalk';
import { Box, Text, useInput, usePaste } from 'ink';
import React, { useRef, useState } from 'react';
import type { BuddyState } from './Buddy.js';
import { BuddyEdge } from './Buddy.js';
import * as E from './editor.js';
import { theme } from './theme.js';

export interface Suggestion {
  /** Text that replaces the token being typed. */
  value: string;
  label: string;
  description?: string;
  kind: 'command' | 'file';
}

export type SpecialKey = 'escape' | 'ctrlC' | 'ctrlD' | 'shiftTab' | 'ctrlO' | 'ctrlL' | 'ctrlT';

interface Props {
  state: E.EditState;
  onChange(s: E.EditState): void;
  onSubmit(text: string): void;
  onSpecialKey(key: SpecialKey): void;
  active: boolean;
  history: string[];
  getSuggestions(s: E.EditState): { start: number; items: Suggestion[] } | undefined;
  placeholder?: string;
  borderColor?: string;
  /** Show the star sitting on the box's top edge (needs width). */
  buddy?: BuddyState;
  width?: number;
}

const PASTE_COLLAPSE_CHARS = 800;
const PASTE_COLLAPSE_LINES = 12;

/** Turn "[Pasted text #1 +40 lines]" placeholders back into the pasted text. */
export function expandPastes(text: string, pastes: Map<number, string>): string {
  return text.replace(/\[Pasted text #(\d+)[^\]]*\]/g, (m, id: string) => pastes.get(Number(id)) ?? m);
}

export function PromptInput(p: Props): React.ReactElement {
  const [histIdx, setHistIdx] = useState(-1);
  const draft = useRef('');
  const [menuIdx, setMenuIdx] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const pastes = useRef(new Map<number, string>());
  const pasteCount = useRef(0);

  const s = p.state;
  const menu = menuDismissed ? undefined : p.getSuggestions(s);
  const items = menu?.items ?? [];
  const sel = items.length ? Math.min(menuIdx, items.length - 1) : 0;

  const change = (next: E.EditState) => {
    if (next.text !== s.text) {
      setMenuDismissed(false);
      setMenuIdx(0);
    }
    p.onChange(next);
  };

  const submit = (text: string) => {
    const full = expandPastes(text, pastes.current);
    pastes.current.clear();
    setHistIdx(-1);
    draft.current = '';
    p.onSubmit(full);
  };

  const accept = (item: Suggestion): E.EditState => {
    const start = menu?.start ?? s.cursor;
    const end = E.tokenAtCursor(s) ? s.cursor : s.cursor;
    const suffix = item.kind === 'command' || !item.value.endsWith('/') ? ' ' : '';
    return E.replaceRange(s, start, end, item.value + suffix);
  };

  usePaste(
    (text) => {
      const clean = text.replace(/\r\n?/g, '\n');
      const lines = clean.split('\n').length;
      if (clean.length > PASTE_COLLAPSE_CHARS || lines > PASTE_COLLAPSE_LINES) {
        pasteCount.current += 1;
        pastes.current.set(pasteCount.current, clean);
        change(E.insert(s, `[Pasted text #${pasteCount.current} +${lines} lines]`));
      } else change(E.insert(s, clean));
    },
    { isActive: p.active },
  );

  useInput(
    (input, key) => {
      if (key.ctrl && input === 'c') return p.onSpecialKey('ctrlC');
      if (key.escape) {
        if (items.length) return setMenuDismissed(true);
        return p.onSpecialKey('escape');
      }
      if (key.tab && key.shift) return p.onSpecialKey('shiftTab');
      if (key.ctrl && input === 'o') return p.onSpecialKey('ctrlO');
      if (key.ctrl && input === 'l') return p.onSpecialKey('ctrlL');
      if (key.ctrl && input === 't') return p.onSpecialKey('ctrlT');
      if (key.tab) {
        if (items.length) change(accept(items[sel]));
        return;
      }
      if (key.return) {
        if (key.shift || key.meta) return change(E.insert(s, '\n'));
        if (items.length) {
          const item = items[sel];
          const tok = E.tokenAtCursor(s);
          if (item.kind === 'command') {
            // Enter on a highlighted command runs it.
            const rest = s.text.slice(s.cursor).trim();
            if (tok && tok.token !== item.value) return submit(item.value + (rest ? ' ' + rest : ''));
          } else if (tok && tok.token !== item.value) return change(accept(item));
        }
        if (s.cursor > 0 && s.text[s.cursor - 1] === '\\') {
          return change(E.insert(E.backspace(s), '\n'));
        }
        if (!s.text.trim()) return;
        return submit(s.text);
      }
      if (input === '\n') return change(E.insert(s, '\n')); // ctrl+j
      if (key.upArrow || key.downArrow) {
        const dir = key.upArrow ? -1 : 1;
        if (items.length) {
          setMenuIdx((sel + dir + items.length) % items.length);
          return;
        }
        const moved = E.vertical(s, dir);
        if (moved) return change(moved);
        // History
        const hist = p.history;
        if (!hist.length) return;
        let idx = histIdx;
        if (idx === -1) draft.current = s.text;
        idx = Math.max(-1, Math.min(hist.length - 1, idx + (dir === -1 ? 1 : -1)));
        setHistIdx(idx);
        const text = idx === -1 ? draft.current : hist[hist.length - 1 - idx];
        p.onChange({ text, cursor: text.length });
        setMenuDismissed(true);
        return;
      }
      if (key.leftArrow) return change(key.ctrl || key.meta ? E.wordLeft(s) : E.left(s));
      if (key.rightArrow) return change(key.ctrl || key.meta ? E.wordRight(s) : E.right(s));
      if (key.home) return change(E.lineStart(s));
      if (key.end) return change(E.lineEnd(s));
      if (key.backspace) return change(key.meta || key.ctrl ? E.deleteWordBack(s) : E.backspace(s));
      if (key.delete) return change(E.del(s));
      if (key.ctrl) {
        switch (input) {
          case 'a':
            return change(E.lineStart(s));
          case 'e':
            return change(E.lineEnd(s));
          case 'b':
            return change(E.left(s));
          case 'f':
            return change(E.right(s));
          case 'w':
            return change(E.deleteWordBack(s));
          case 'u':
            return change(E.killToLineStart(s));
          case 'k':
            return change(E.killToLineEnd(s));
          case 'd':
            if (!s.text) return p.onSpecialKey('ctrlD');
            return change(E.del(s));
          default:
            return;
        }
      }
      if (key.meta && input === 'b') return change(E.wordLeft(s));
      if (key.meta && input === 'f') return change(E.wordRight(s));
      if (!input) return;
      // eslint-disable-next-line no-control-regex
      const text = input.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
      if (text) change(E.insert(s, text));
    },
    { isActive: p.active },
  );

  const lines = renderWithCursor(s, p.active);
  const perch = !!p.buddy && !!p.width;
  const prefixChar = s.text.startsWith('!') ? '!' : s.text.startsWith('#') ? '#' : '›';
  const prefixColor = prefixChar === '!' ? theme.accent : prefixChar === '#' ? theme.info : theme.user;
  return (
    <Box flexDirection="column">
      {perch ? <BuddyEdge state={p.buddy!} width={p.width!} borderColor={p.borderColor ?? theme.dim} /> : null}
      <Box borderStyle="round" borderTop={!perch} borderColor={p.borderColor ?? theme.dim} paddingX={1} flexDirection="row">
        <Text color={prefixColor} bold>
          {prefixChar}{' '}
        </Text>
        <Box flexDirection="column" flexGrow={1} flexShrink={1}>
          {!s.text && p.placeholder ? (
            <Text>
              {p.active ? chalk.inverse(p.placeholder[0]) : p.placeholder[0]}
              <Text color={theme.dim}>{p.placeholder.slice(1)}</Text>
            </Text>
          ) : (
            lines.map((l, i) => <Text key={i}>{l}</Text>)
          )}
        </Box>
      </Box>
      {items.length ? (
        <Box flexDirection="column" paddingX={2}>
          {items.slice(windowStart(sel, items.length, 8), windowStart(sel, items.length, 8) + 8).map((it) => {
            const on = it === items[sel];
            return (
              <Box key={it.kind + it.value} flexDirection="row">
                <Box width={Math.min(34, Math.max(...items.map((x) => x.label.length)) + 3)} flexShrink={0} paddingRight={2}>
                  <Text color={on ? theme.accent : undefined} bold={on} wrap="truncate-end">
                    {it.label}
                  </Text>
                </Box>
                <Box flexShrink={1}>
                  <Text color={theme.dim} wrap="truncate-end">
                    {it.description ?? ''}
                  </Text>
                </Box>
              </Box>
            );
          })}
        </Box>
      ) : null}
    </Box>
  );
}

function windowStart(sel: number, total: number, size: number): number {
  if (total <= size) return 0;
  return Math.max(0, Math.min(sel - Math.floor(size / 2), total - size));
}

function renderWithCursor(s: E.EditState, show: boolean): string[] {
  const { line, col, lines } = E.position(s);
  return lines.map((l, i) => {
    if (!show || i !== line) return l || ' ';
    const ch = l.slice(col, col + 1) || ' ';
    const chLen = /[\ud800-\udbff]/.test(ch) ? 2 : 1;
    return l.slice(0, col) + chalk.inverse(l.slice(col, col + chLen) || ' ') + l.slice(col + chLen);
  });
}
