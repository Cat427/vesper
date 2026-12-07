import { describe, expect, it } from 'vitest';
import type { Item } from '../src/ui/items.js';
import { LineCache, tailLines } from '../src/ui/Transcript.js';

describe('transcript lines', () => {
  const items: Item[] = Array.from({ length: 30 }, (_, i) => ({ kind: 'user', id: `u${i}`, text: `message ${i}` }));
  it('renders only what is needed, from the bottom', () => {
    const cache = new LineCache();
    cache.fill(items, 40, 6);
    const { lines, reachedTop } = tailLines(items, cache, 40, 6);
    expect(reachedTop).toBe(false);
    expect(lines.join('\n')).toContain('message 29');
    expect(lines.join('\n')).not.toContain('message 10');
    expect(cache.get(items[0], 40)).toBeUndefined(); // old items not rendered yet
  });
  it('re-renders at a new width and reports reaching the top', () => {
    const cache = new LineCache();
    cache.fill(items, 40, 1000);
    expect(tailLines(items, cache, 40, 1000).reachedTop).toBe(true);
    expect(cache.get(items[29], 60)).toBeUndefined();
    for (const l of cache.ensure(items[29], 25)) expect(l.replace(/\x1b\[[0-9;]*m/g, '').length).toBeLessThanOrEqual(25);
  });
});
