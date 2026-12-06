// The little star that sits on the top edge of the input box and reacts to what's going on.
//
// It's drawn as part of the box's top border: its tip pokes up into the row above, its body
// (with a face) sits in the border line itself. Each frame is a pure function of the mood and
// the clock, so it's easy to test, and the component only wakes up when the picture changes.
import chalk from 'chalk';
import { Box, Text } from 'ink';
import React, { useEffect, useState } from 'react';
import { SPINNER_FRAMES, theme } from './theme.js';

/** What Vesper is doing right now, as the App sees it. */
export type Activity = 'idle' | 'listening' | 'thinking' | 'talking' | 'working' | 'alert';
/** Short moments that play for a few seconds and then fade back to the activity. */
export type BuddyEvent = 'hello' | 'done' | 'oops' | 'interrupted' | 'wake';
export type Mood = Activity | BuddyEvent | 'sleep';

export interface BuddyState {
  activity: Activity;
  event?: { kind: BuddyEvent; at: number };
  /** When something last happened (typing, a reply...). Long quiet means a nap. */
  lastActive: number;
}

const EVENT_MS: Record<BuddyEvent, number> = { hello: 2600, done: 3000, oops: 4000, interrupted: 2500, wake: 1200 };
export const SLEEP_AFTER_MS = 120_000;

export function moodAt(s: BuddyState, now: number): Mood {
  // Reactions only play while nothing else is going on; real work and questions come first.
  const calm = s.activity === 'idle' || s.activity === 'listening';
  if (calm && s.event && now - s.event.at < EVENT_MS[s.event.kind]) return s.event.kind;
  if (s.activity !== 'idle') return s.activity;
  return now - s.lastActive > SLEEP_AFTER_MS ? 'sleep' : 'idle';
}

/** The star is 9 columns wide; EXTRA columns to its right hold a "!", "zZ", sparkles... */
export const STAR_WIDTH = 9;
export const EXTRA_WIDTH = 4;

const TIP = '#FFE7A8';
const BODY = '#FBB45E';
const ARM = '#F29A4E';
const FACE_FG = '#3B2412';

export interface Frame {
  /** Row above the border: the star's tip plus the extras. STAR_WIDTH + EXTRA_WIDTH visible columns. */
  top: string;
  /** In the border line: arms, body and face. STAR_WIDTH visible columns. */
  body: string;
  /** Milliseconds until the picture changes (for scheduling the next redraw). */
  next: number;
}

interface Pose {
  face: string; // 3 columns
  left?: '▀' | '▄';
  right?: '▀' | '▄';
  extra?: string; // up to EXTRA_WIDTH columns
  extraColor?: string;
  next: number;
}

function pose(mood: Mood, t: number): Pose {
  // t = ms since the mood started; frame counters below step on fixed periods.
  const step = (ms: number) => Math.floor(t / ms);
  const until = (ms: number) => ms - (t % ms);
  switch (mood) {
    case 'hello': {
      const up = step(300) % 2 === 0;
      return { face: '^ᴗ^', left: up ? '▀' : '▄', extra: ' hi!', extraColor: theme.accentSoft, next: until(300) };
    }
    case 'done': {
      const sparkle = ['  ✦', ' ✧ ', '  ✶', ' ✦ '][step(350) % 4];
      return { face: '^ᴗ^', left: step(350) % 2 ? '▄' : '▀', right: step(350) % 2 ? '▀' : '▄', extra: sparkle, extraColor: TIP, next: until(350) };
    }
    case 'oops':
      return { face: '>_<', left: '▄', right: '▄', extra: step(500) % 2 ? '  ;' : ' ;', extraColor: theme.info, next: until(500) };
    case 'interrupted':
      return { face: '•_•', extra: ' ...', extraColor: theme.dim, next: Infinity };
    case 'wake':
      return { face: '°o°', left: '▀', right: '▀', extra: ' !', extraColor: theme.accentSoft, next: Infinity };
    case 'alert': {
      // Something needs your answer: wide eyes and a blinking "!".
      const on = step(500) % 2 === 0;
      return { face: '°o°', left: '▀', right: '▀', extra: on ? ' !' : '', extraColor: theme.warning, next: until(500) };
    }
    case 'thinking': {
      const dots = ['', ' .', ' ..', ' ...'][step(400) % 4];
      const glance = step(2400) % 2 === 0;
      return { face: glance ? '•.•' : '-.•', extra: dots, extraColor: theme.dim, next: until(400) };
    }
    case 'talking': {
      // Mouth moves while the reply streams in; not perfectly regular, so it looks less robotic.
      const open = [1, 0, 1, 1, 0, 0, 1, 0][step(180) % 8];
      return { face: open ? '•o•' : '•ᴗ•', next: until(180) };
    }
    case 'working': {
      // Busy with tools: arms going, a little sparkle spinning beside it.
      const flap = step(250) % 2 === 0;
      const spark = SPINNER_FRAMES[step(120) % SPINNER_FRAMES.length];
      return { face: '•ᴗ•', left: flap ? '▀' : '▄', right: flap ? '▄' : '▀', extra: ' ' + spark, extraColor: theme.accent, next: until(120) };
    }
    case 'listening':
      // You're typing: it looks pleased and waits. Still blinks now and then.
      return blink(t, 'ᵔᴗᵔ', '-ᴗ-');
    case 'sleep': {
      const z = ['  z', ' zᶻ', 'zᶻ ', 'ᶻ  '][step(700) % 4];
      return { face: '-ᴗ-', left: '▄', right: '▄', extra: z, extraColor: theme.dim, next: until(700) };
    }
    case 'idle':
    default:
      return blink(t, '•ᴗ•', '-ᴗ-');
  }
}

/** Open eyes most of the time, a quick blink every few seconds. */
function blink(t: number, open: string, shut: string): Pose {
  const PERIOD = 4200;
  const BLINK = 220;
  const into = t % PERIOD;
  const shutNow = into >= PERIOD - BLINK;
  return { face: shutNow ? shut : open, next: shutNow ? PERIOD - into : PERIOD - BLINK - into };
}

export function buddyFrame(mood: Mood, t: number): Frame {
  const p = pose(mood, t);
  const tip = chalk.hex(TIP)('▄█▄');
  const arm = chalk.hex(ARM);
  const face = chalk.bgHex(BODY).hex(FACE_FG).bold(p.face);
  const extra = (p.extra ?? '').padEnd(EXTRA_WIDTH).slice(0, EXTRA_WIDTH);
  const paintExtra = p.extraColor ? (p.extraColor === 'gray' ? chalk.gray : chalk.hex(p.extraColor)) : (s: string) => s;
  return {
    top: '   ' + tip + '   ' + paintExtra(extra),
    body: ' ' + arm(p.left ?? '▀') + chalk.hex(BODY)('█') + face + chalk.hex(BODY)('█') + arm(p.right ?? '▀') + ' ',
    next: Math.max(16, Math.min(p.next, 60_000)),
  };
}

/** How long a mood has been going: events count from when they happened. */
function moodStart(s: BuddyState, mood: Mood, since: number): number {
  if (s.event && mood === s.event.kind) return s.event.at;
  if (mood === 'sleep') return s.lastActive + SLEEP_AFTER_MS;
  return since;
}

function paint(color: string): (s: string) => string {
  return color.startsWith('#') ? chalk.hex(color) : color === 'gray' ? chalk.gray : (s) => s;
}

/**
 * The top edge of the input box with the star sitting on it: two rows. The input box below
 * draws its other three sides itself (borderTop={false}).
 */
export function BuddyEdge({ state, width, borderColor }: { state: BuddyState; width: number; borderColor: string }) {
  const [, redraw] = useState(0);
  const [since, setSince] = useState(() => Date.now());
  const now = Date.now();
  const mood = moodAt(state, now);
  // Restart the mood clock whenever the activity changes, so animations begin at frame 0.
  const [lastActivity, setLastActivity] = useState(state.activity);
  if (lastActivity !== state.activity) {
    setLastActivity(state.activity);
    setSince(now);
  }
  const frame = buddyFrame(mood, Math.max(0, now - moodStart(state, mood, since)));
  // An event ending or a nap starting changes the mood without new props, so wake up for those too.
  const eventLeft = state.event && mood === state.event.kind ? EVENT_MS[state.event.kind] - (now - state.event.at) : Infinity;
  const napIn = state.activity === 'idle' && mood !== 'sleep' ? state.lastActive + SLEEP_AFTER_MS - now + 1 : Infinity;
  const wait = Math.min(frame.next, eventLeft > 0 ? eventLeft + 1 : Infinity, napIn > 0 ? napIn : Infinity);
  useEffect(() => {
    const t = setTimeout(() => redraw((x) => x + 1), wait);
    return () => clearTimeout(t);
  });

  const line = paint(borderColor);
  // ╭────────── star ───╮  : the star sits near the right, the extras need the 4 columns after it.
  const left = Math.max(0, width - 2 - STAR_WIDTH - (EXTRA_WIDTH - 1));
  const right = width - 2 - STAR_WIDTH - left;
  return (
    <Box flexDirection="column" width={width}>
      <Text wrap="truncate-end">{' '.repeat(1 + left) + frame.top}</Text>
      <Text wrap="truncate-end">{line('╭' + '─'.repeat(left)) + frame.body + line('─'.repeat(right) + '╮')}</Text>
    </Box>
  );
}

/** Narrow terminals don't have room for it. */
export const BUDDY_MIN_WIDTH = 40;
