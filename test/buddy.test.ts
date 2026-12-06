import stringWidth from 'string-width';
import { describe, expect, it } from 'vitest';
import type { Mood } from '../src/ui/Buddy.js';
import { EXTRA_WIDTH, SLEEP_AFTER_MS, STAR_WIDTH, buddyFrame, moodAt } from '../src/ui/Buddy.js';

const MOODS: Mood[] = ['idle', 'listening', 'thinking', 'talking', 'working', 'alert', 'hello', 'done', 'oops', 'interrupted', 'wake', 'sleep'];

describe('star buddy', () => {
  it('every frame keeps its exact width, so the border never shifts', () => {
    for (const mood of MOODS) {
      for (let t = 0; t < 10_000; t += 37) {
        const f = buddyFrame(mood, t);
        expect(stringWidth(f.body), `${mood} body @${t}`).toBe(STAR_WIDTH);
        expect(stringWidth(f.top), `${mood} top @${t}`).toBe(STAR_WIDTH + EXTRA_WIDTH);
        expect(f.next).toBeGreaterThan(0);
      }
    }
  });

  it('blinks now and then while idle', () => {
    const faces = new Set<string>();
    for (let t = 0; t < 5000; t += 50) faces.add(buddyFrame('idle', t).body);
    expect(faces.size).toBe(2);
  });

  it('picks the mood from activity, recent events and quiet time', () => {
    const now = 1_000_000;
    expect(moodAt({ activity: 'idle', lastActive: now }, now)).toBe('idle');
    expect(moodAt({ activity: 'working', lastActive: now }, now)).toBe('working');
    expect(moodAt({ activity: 'idle', event: { kind: 'done', at: now - 500 }, lastActive: now }, now)).toBe('done');
    expect(moodAt({ activity: 'idle', event: { kind: 'done', at: now - 60_000 }, lastActive: now }, now)).toBe('idle');
    expect(moodAt({ activity: 'idle', lastActive: now - SLEEP_AFTER_MS - 1 }, now)).toBe('sleep');
    // A greeting never hides real work or a question.
    expect(moodAt({ activity: 'talking', event: { kind: 'hello', at: now }, lastActive: now }, now)).toBe('talking');
    expect(moodAt({ activity: 'alert', event: { kind: 'done', at: now }, lastActive: now }, now)).toBe('alert');
    // Busy work never looks like a nap.
    expect(moodAt({ activity: 'thinking', lastActive: now - SLEEP_AFTER_MS - 1 }, now)).toBe('thinking');
  });
});
