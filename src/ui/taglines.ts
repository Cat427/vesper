// The line under "Vesper" in the welcome box. It follows the time of day, and a new one is
// picked every time Vesper starts (and after /clear).

const BY_TIME: { from: number; to: number; lines: string[] }[] = [
  {
    // 5:00 to 11:59
    from: 5,
    to: 12,
    lines: [
      'good morning, let\'s build something',
      'coffee first, then code',
      'fresh sky, fresh code',
      'early start? the stars are proud of you',
      'morning! what are we making today?',
      'up with the sun, ready when you are',
    ],
  },
  {
    // 12:00 to 16:59
    from: 12,
    to: 17,
    lines: [
      'good afternoon, ready when you are',
      'bright skies, clean commits',
      'stars still shine at noon, you just can\'t see them',
      'afternoon focus mode: on',
      'post-lunch debugging, let\'s go',
      'halfway through the day, plenty of time to ship',
    ],
  },
  {
    // 17:00 to 20:59: Vesper's hour
    from: 17,
    to: 21,
    lines: [
      'your evening star for code',
      'the first star is out',
      'good evening, what are we making?',
      'dusk is the best time to ship',
      'golden hour for your code',
      'the sky is turning orange, so is the spinner',
    ],
  },
  {
    // 21:00 to 23:59
    from: 21,
    to: 24,
    lines: [
      'night owl hours, let\'s go',
      'the stars are out, and so are the bugs',
      'quiet night, good code',
      'one more feature before bed?',
      'shining bright tonight',
      'cozy night, cozy code',
    ],
  },
  {
    // 0:00 to 4:59
    from: 0,
    to: 5,
    lines: [
      'still up? me too',
      'late-night coding, no judgment',
      'the 2am fix is the best fix (test it anyway)',
      'it\'s late, commit often',
      'just you, me and the stars',
      'remember to sleep sometime',
    ],
  },
];

/** Lines for particular days; one of these is used about a third of the time when it applies. */
const SPECIAL: { when: (d: Date) => boolean; lines: string[] }[] = [
  { when: (d) => d.getDay() === 5 && d.getHours() >= 15, lines: ['it\'s Friday, maybe don\'t deploy', 'Friday evening: ship it or sleep on it?'] },
  { when: (d) => d.getDay() === 1 && d.getHours() < 12, lines: ['Monday again. you\'ve got this'] },
  { when: (d) => (d.getDay() === 0 || d.getDay() === 6) && d.getHours() >= 9, lines: ['weekend project? the best kind', 'coding on the weekend, for fun this time'] },
  { when: (d) => d.getMonth() === 11 && d.getDate() >= 24 && d.getDate() <= 26, lines: ['happy holidays from your little star'] },
  { when: (d) => d.getMonth() === 0 && d.getDate() === 1, lines: ['happy new year! new year, new repo?'] },
  { when: (d) => d.getMonth() === 9 && d.getDate() === 31, lines: ['spooky bugs tonight'] },
];

export function taglinesFor(d: Date): string[] {
  const h = d.getHours();
  return BY_TIME.find((b) => h >= b.from && h < b.to)!.lines;
}

export function pickTagline(d = new Date(), random: () => number = Math.random): string {
  const special = SPECIAL.filter((s) => s.when(d)).flatMap((s) => s.lines);
  if (special.length && random() < 0.34) return special[Math.floor(random() * special.length)];
  const lines = taglinesFor(d);
  return lines[Math.floor(random() * lines.length)];
}
