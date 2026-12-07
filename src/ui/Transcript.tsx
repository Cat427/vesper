// Full-screen mode: the conversation in a scrollable area above the input.
//
// Each finished item is rendered once into lines (cached per width), and only the lines that
// fit on screen are drawn, so long conversations stay fast. `offset` is how many lines the view
// is scrolled up from the bottom (0 = following the newest output).
import { Box, Text, renderToString, useStdin } from 'ink';
import React, { useEffect, useRef, useState } from 'react';
import type { Item } from './items.js';
import { ItemView } from './items.js';
import type { MouseEvent, Selection } from './selection.js';
import { highlight, parseMouse, selectedRange } from './selection.js';
import { theme } from './theme.js';

export class LineCache {
  private cache = new Map<string, string[]>();
  private width = 0;

  /** Lines of an item, or undefined if not rendered yet (see fill). */
  get(item: Item, width: number): string[] | undefined {
    if (width !== this.width) return undefined;
    return this.cache.get(item.id);
  }

  /**
   * Render the items needed to show `need` lines from the bottom. Runs outside React's render
   * phase (in an effect), because renderToString starts a separate render. Returns true if
   * anything new was rendered.
   */
  fill(items: Item[], width: number, need: number): boolean {
    if (width !== this.width) {
      this.cache.clear();
      this.width = width;
    }
    let count = 0;
    let changed = false;
    for (let i = items.length - 1; i >= 0 && count < need; i--) {
      let lines = this.cache.get(items[i].id);
      if (!lines) {
        lines = this.render(items[i], width);
        this.cache.set(items[i].id, lines);
        changed = true;
      }
      count += lines.length;
    }
    return changed;
  }

  /** Lines of an item at this width, rendering it now if needed (call from effects only). */
  ensure(item: Item, width: number): string[] {
    if (width !== this.width) {
      this.cache.clear();
      this.width = width;
    }
    let lines = this.cache.get(item.id);
    if (!lines) {
      lines = this.render(item, width);
      this.cache.set(item.id, lines);
    }
    return lines;
  }

  render(item: Item, width: number): string[] {
    const out = renderToString(<ItemView item={item} width={width} />, { columns: width });
    return out.split('\n');
  }
}

/** Collect the last `need` lines from the cache, bottom up. */
export function tailLines(items: Item[], cache: LineCache, width: number, need: number): { lines: string[]; reachedTop: boolean } {
  const chunks: string[][] = [];
  let count = 0;
  let i = items.length - 1;
  for (; i >= 0 && count < need; i--) {
    const l = cache.get(items[i], width);
    if (!l) continue; // rendered on the next frame
    chunks.unshift(l);
    count += l.length;
  }
  return { lines: chunks.flat(), reachedTop: i < 0 };
}

/** What the viewport shows, so mouse positions can be turned into transcript lines. */
export interface ViewGeometry {
  lines: string[];
  /** Index (in lines) of the first row on screen. */
  top: number;
  /** Rows of transcript on screen. */
  rows: number;
}

export function Viewport({ items, cache, width, height, offset, onClamp, selection, geometry }: { items: Item[]; cache: LineCache; width: number; height: number; offset: number; onClamp(max: number): void; selection?: Selection; geometry?: React.RefObject<ViewGeometry | undefined> }) {
  const [, setVersion] = useState(0);
  const need = height + offset + 1;
  useEffect(() => {
    if (height <= 0) return;
    // renderToString runs its own layout pass; the layout engine isn't re-entrant, so this
    // must run on a clean stack, never inside Ink's own render or layout.
    const t = setTimeout(() => {
      if (cache.fill(items, width, need)) setVersion((v) => v + 1);
    }, 0);
    return () => clearTimeout(t);
  }, [items, width, need, height, cache]);

  const { lines, reachedTop } = tailLines(items, cache, width, need);
  const max = Math.max(0, lines.length - height);
  const off = reachedTop ? Math.min(offset, max) : offset;
  useClamp(reachedTop && offset > max, max, onClamp);
  if (height <= 0) return null;
  const showBar = off > 0;
  const rows = showBar ? height - 1 : height;
  const end = lines.length - off;
  const top = Math.max(0, end - rows);
  let visible = lines.slice(top, Math.max(0, end));
  if (geometry) geometry.current = { lines, top, rows: visible.length };
  if (selection) {
    visible = visible.map((l, i) => {
      const r = selectedRange(selection, lines.length - 1 - (top + i));
      return r ? highlight(l, r[0], Math.min(r[1], width)) : l;
    });
  }
  return (
    <Box flexDirection="column" height={height} width={width} overflow="hidden">
      <Box height={rows} flexDirection="column" overflow="hidden">
        <Text>{visible.join('\n')}</Text>
      </Box>
      {showBar ? (
        <Text backgroundColor="#2A2A3A" color={theme.accentSoft} wrap="truncate-end">
          {` ↓ ${off} ${off === 1 ? 'line' : 'lines'} below · PgDn `.padEnd(width)}
        </Text>
      ) : null}
    </Box>
  );
}

function useClamp(needed: boolean, max: number, onClamp: (max: number) => void) {
  useEffect(() => {
    if (needed) onClamp(max);
  }, [needed, max, onClamp]);
}

// ---------------------------------------------------------------- mouse wheel

// 1000: clicks and wheel, 1002: movement while a button is held (dragging), 1006: SGR format.
const MOUSE_ON = '\x1b[?1000h\x1b[?1002h\x1b[?1006h';
const MOUSE_OFF = '\x1b[?1002l\x1b[?1000l\x1b[?1006l';

let mouseEnabled = false;
export function setMouse(on: boolean): void {
  if (!process.stdout.isTTY || on === mouseEnabled) return;
  mouseEnabled = on;
  process.stdout.write(on ? MOUSE_ON : MOUSE_OFF);
}
// Never leave the terminal reporting mouse clicks after Vesper exits or crashes.
process.on('exit', () => setMouse(false));

/**
 * Listen for the mouse. Ink reads stdin with 'readable'; a 'data' listener receives the
 * same chunks without taking them away from Ink. Ink itself drops mouse reports, so they are
 * never typed into the prompt.
 */
export function useMouse(active: boolean, onMouse: (e: MouseEvent) => void): void {
  const { stdin } = useStdin();
  const handler = useRef(onMouse);
  handler.current = onMouse;
  useEffect(() => {
    if (!active || !stdin) return;
    setMouse(true);
    const onData = (chunk: Buffer | string) => {
      for (const e of parseMouse(chunk.toString())) handler.current(e);
    };
    stdin.on('data', onData);
    return () => {
      stdin.off('data', onData);
      setMouse(false);
    };
  }, [active, stdin]);
}
