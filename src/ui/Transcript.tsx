// Full-screen mode: the conversation in a scrollable area above the input.
//
// Each finished item is rendered once into lines (cached per width), and only the lines that
// fit on screen are drawn, so long conversations stay fast. `offset` is how many lines the view
// is scrolled up from the bottom (0 = following the newest output).
import { Box, Text, renderToString, useStdin } from 'ink';
import React, { useEffect, useRef, useState } from 'react';
import type { Item } from './items.js';
import { ItemView } from './items.js';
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

export function Viewport({ items, cache, width, height, offset, onClamp }: { items: Item[]; cache: LineCache; width: number; height: number; offset: number; onClamp(max: number): void }) {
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
  const visible = lines.slice(Math.max(0, end - rows), Math.max(0, end));
  return (
    <Box flexDirection="column" height={height} width={width} overflow="hidden">
      <Box height={rows} flexDirection="column" overflow="hidden">
        <Text>{visible.join('\n')}</Text>
      </Box>
      {showBar ? (
        <Text backgroundColor="#2A2A3A" color={theme.accentSoft} wrap="truncate-end">
          {` ↓ ${off} ${off === 1 ? 'line' : 'lines'} below · scroll down or PgDn to go back `.padEnd(width)}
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

const MOUSE_ON = '\x1b[?1000h\x1b[?1006h';
const MOUSE_OFF = '\x1b[?1000l\x1b[?1006l';

let mouseEnabled = false;
export function setMouse(on: boolean): void {
  if (!process.stdout.isTTY || on === mouseEnabled) return;
  mouseEnabled = on;
  process.stdout.write(on ? MOUSE_ON : MOUSE_OFF);
}
// Never leave the terminal reporting mouse clicks after Vesper exits or crashes.
process.on('exit', () => setMouse(false));

/** SGR mouse reports: ESC [ < button ; col ; row M. Buttons 64/65 are wheel up/down. */
export function wheelDelta(data: string): number {
  let delta = 0;
  // eslint-disable-next-line no-control-regex
  for (const m of data.matchAll(/\x1b\[<(\d+);\d+;\d+M/g)) {
    const button = Number(m[1]) & ~(4 | 8 | 16); // ignore shift/alt/ctrl
    if (button === 64) delta += 1;
    else if (button === 65) delta -= 1;
  }
  return delta;
}

/**
 * Listen for the mouse wheel. Ink reads stdin with 'readable'; a 'data' listener receives the
 * same chunks without taking them away from Ink. Ink itself drops mouse reports, so they are
 * never typed into the prompt.
 */
export function useMouseWheel(active: boolean, onWheel: (delta: number) => void): void {
  const { stdin } = useStdin();
  const handler = useRef(onWheel);
  handler.current = onWheel;
  useEffect(() => {
    if (!active || !stdin) return;
    setMouse(true);
    const onData = (chunk: Buffer | string) => {
      const d = wheelDelta(chunk.toString());
      if (d) handler.current(d);
    };
    stdin.on('data', onData);
    return () => {
      stdin.off('data', onData);
      setMouse(false);
    };
  }, [active, stdin]);
}
