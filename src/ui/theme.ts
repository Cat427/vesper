import chalk from 'chalk';

// Ember colors. Kept few so they read well on dark and light terminals.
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

export const SPINNER_FRAMES = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];

export const VERBS = [
  'Kindling', 'Stoking', 'Simmering', 'Smouldering', 'Tinkering', 'Pondering', 'Mulling', 'Brewing',
  'Forging', 'Whittling', 'Puzzling', 'Noodling', 'Crafting', 'Toasting', 'Percolating', 'Musing',
];
