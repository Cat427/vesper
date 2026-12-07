import chalk from 'chalk';

// Dusk colors: the evening sky. Kept few so they read well on dark and light terminals.
export const theme = {
  accent: '#E8833A',
  accentSoft: '#F2B27A',
  user: '#9CA3AF',
  success: '#4ADE80',
  error: '#F87171',
  warning: '#FBBF24',
  info: '#60A5FA',
  dim: 'gray',
  plan: '#2DD4BF',
  auto: '#A78BFA',
  edits: '#C084FC',
  diffAdd: '#22C55E',
  diffRemove: '#EF4444',
  diffAddBg: '#12301F',
  diffRemoveBg: '#3A1717',
} as const;

export const c = {
  accent: chalk.hex(theme.accent),
  bold: chalk.bold,
  dim: chalk.gray,
  italic: chalk.italic,
  code: chalk.hex('#F2B27A'),
  link: chalk.hex(theme.info).underline,
  heading: chalk.bold.hex(theme.accentSoft),
  error: chalk.hex(theme.error),
  warning: chalk.hex(theme.warning),
  success: chalk.hex(theme.success),
  add: chalk.hex(theme.diffAdd),
  remove: chalk.hex(theme.diffRemove),
};

/** A twinkling star. */
export const SPINNER_FRAMES = ['·', '✧', '✦', '✶', '✷', '✶', '✦', '✧'];

/** Vesper's mascot, a little evening star. One color per row: pale gold fading to dusk orange. */
export const MASCOT: { line: string; color: string }[] = [
  { line: '      █      ', color: '#FFE7A8' },
  { line: '   ▄▄███▄▄   ', color: '#FFD27A' },
  { line: '▀███ ███ ███▀', color: '#FBB45E' },
  { line: '   ▀▀███▀▀   ', color: '#F29A4E' },
  { line: '      █      ', color: '#E8833A' },
];

/** Shown while the model works. Cheesy on purpose. */
export const VERBS = [
  'Stargazing', 'Twinkling', 'Orbiting', 'Moonwalking', 'Stardusting', 'Glimmering', 'Shimmering', 'Daydreaming',
  'Nightdreaming', 'Wishing on a star', 'Charting constellations', 'Gazing', 'Glowing', 'Drifting', 'Beaming',
  'Sparkling', 'Counting stars', 'Catching starlight', 'Consulting the cosmos', 'Aligning planets', 'Reading the sky',
  'Waxing poetic', 'Moonlighting', 'Dusking', 'Twilighting', 'Stargazing harder', 'Making a wish', 'Shooting for the moon',
  'Launching', 'Spacing out', 'Going full orbit', 'Gravitating', 'Nebulizing', 'Comet-chasing', 'Supernova-ing',
  'Pondering the void', 'Lighting up', 'Tinkering', 'Noodling', 'Puzzling', 'Brewing', 'Cooking', 'Crafting', 'Conjuring',
  'Scheming', 'Untangling', 'Mulling', 'Percolating', 'Vibing', 'Rummaging', 'Spelunking', 'Whittling', 'Doodling',
  'Hatching a plan', 'Chewing on it', 'Connecting the dots', 'Squinting at the code', 'Herding semicolons',
];

/** Shown under the spinner, one per turn. */
export const TIPS = [
  'Press Esc to stop Vesper at any time.',
  '/btw asks a side question while Vesper works.',
  'Shift+Tab switches modes: ask, accept edits, plan and auto.',
  'Type @ and a file name to attach a file. Tab completes it.',
  'Start a message with ! to run a shell command yourself.',
  'Start a message with # to save a note to AGENTS.md.',
  '"think hard" or "ultrathink" for harder problems.',
  '/think sets the thinking level.',
  'vesper -c continues the last conversation.',
  'vesper -r picks a conversation to resume.',
  '/compact frees up context.',
  '/context shows context usage.',
  '/plan plans before changing anything.',
  'Ctrl+O toggles thinking.',
  'Ctrl+T toggles the todo list.',
  'Type while Vesper works to queue a message.',
  '/init writes an AGENTS.md.',
  'Put your own slash commands in ~/.vesper/commands/ as markdown files.',
  'Rules like Bash(npm test:*) allow commands for good.',
  '/doctor checks your setup.',
  'Large pastes are folded into [Pasted text]; they are sent in full.',
  'Shift+Enter, Alt+Enter or Ctrl+J add a new line.',
  'vesper -p "question" answers once and exits.',
  'Plugins can add commands, skills, hooks and tools: /plugin.',
  '/model switches models.',
  'Drag to select and copy text. Double-click copies a word.',
  'Scroll with the wheel or PgUp/PgDn.',
  'vesper --inline skips full screen.',
  'Leave the star alone and it naps.',
];
