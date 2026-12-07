// What is on the screen right now, and drawing a selection highlight on top of it.
//
// Selecting in the conversation area works on Vesper's own transcript lines (see selection.ts).
// The area below it (prompts, permission questions, warnings, the status line) is drawn by Ink,
// so here we read Ink's last frame and paint the highlight over it after each frame.
//
// Ink doesn't export its instances; the map lives in its own module, which the package's
// exports map hides. If a future Ink moves it, currentFrame returns nothing and only the
// conversation area stays selectable.
import stripAnsi from 'strip-ansi';
import stringWidth from 'string-width';
import type { Selection } from './selection.js';
import { highlight, selectedRange } from './selection.js';

// Loaded at run time from wherever `ink` resolves, so it is the very module Ink itself uses
// (Ink stays a separate package in the bundle; a static import would make a second copy).
let instances: WeakMap<object, unknown> | undefined;
try {
  const url = new URL('./instances.js', import.meta.resolve('ink'));
  instances = ((await import(url.href)) as { default: WeakMap<object, unknown> }).default;
} catch {
  instances = undefined;
}

/** The rows of the last frame Ink drew to stdout, with colors. */
export function currentFrame(stdout: NodeJS.WriteStream = process.stdout): string[] | undefined {
  const ink = instances?.get(stdout) as { lastOutput?: unknown } | undefined;
  return typeof ink?.lastOutput === 'string' ? ink.lastOutput.split('\n') : undefined;
}

const listeners = new Set<() => void>();
/** Pass to render()'s onRender: runs after Ink has written a frame. */
export function notifyFrame(): void {
  for (const l of listeners) l();
}
export function onFrame(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/**
 * A selection in screen rows (`line` in Selection terms counts from the bottom of the frame,
 * so the same helpers work). Paints it over the screen and restores rows it no longer covers.
 */
export class ScreenHighlight {
  private painted = new Set<number>();

  constructor(private write: (s: string) => void = (s) => process.stdout.write(s)) {}

  paint(frame: string[], sel: Selection | undefined): void {
    const rows = new Set<number>();
    if (sel) {
      for (let row = 0; row < frame.length; row++) if (selectedRange(sel, frame.length - 1 - row)) rows.add(row);
    }
    let out = '';
    for (const row of new Set([...rows, ...this.painted])) {
      const line = frame[row] ?? '';
      const r = sel && selectedRange(sel, frame.length - 1 - row);
      const shown = r ? highlight(line, r[0], Math.min(r[1], stringWidth(line))) : line;
      // Rewrite the whole row: highlighted, or as Ink drew it (removing an old highlight).
      out += `\x1b[${row + 1};1H${shown}\x1b[0m`;
    }
    this.painted = rows;
    // Save and restore the cursor: Ink draws the next frame relative to where it left it.
    if (out) this.write(`\x1b7${out}\x1b8`);
  }
}

/** Plain text of a frame row, for copying. */
export function plainRow(frame: string[], row: number): string {
  return stripAnsi(frame[row] ?? '');
}
