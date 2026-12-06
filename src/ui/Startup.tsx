import { Box, Text } from 'ink';
import React from 'react';
import type { DirectoryWarning } from '../config.js';
import type { SessionInfo } from '../session.js';
import { timeAgo } from '../commands.js';
import { Select } from './Select.js';
import { theme } from './theme.js';

export type TrustChoice = 'always' | 'once' | 'no';

export function TrustDialog({ cwd, warnings, onDone }: { cwd: string; warnings: DirectoryWarning[]; onDone(c: TrustChoice): void }) {
  const risky = warnings.some((w) => w.level === 'warn');
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={risky ? theme.warning : theme.accent} paddingX={1}>
      <Text bold>Trust this folder?</Text>
      <Text color={theme.dim}>{cwd}</Text>
      <Box marginY={1} flexDirection="column">
        <Text>Vesper can read, edit and run files here.</Text>
      </Box>
      {warnings
        .filter((w) => w.level === 'warn')
        .map((w, i) => (
          <Text key={i} color={theme.warning}>
            ⚠ {w.text}
          </Text>
        ))}
      <Box marginTop={1}>
        <Select<TrustChoice>
          options={[
            { label: 'Yes', value: 'always', hint: risky ? '(not recommended)' : undefined },
            { label: 'Just this once', value: 'once' },
            { label: 'No', value: 'no' },
          ]}
          initial={risky ? 1 : 0}
          onSelect={onDone}
          onCancel={() => onDone('no')}
        />
      </Box>
    </Box>
  );
}

export function ResumePicker({ sessions, onDone }: { sessions: SessionInfo[]; onDone(file: string | undefined): void }) {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.accent} paddingX={1}>
      <Text bold>Resume a conversation</Text>
      <Box marginTop={1}>
        <Select
          options={sessions.map((s) => ({ label: s.title, value: s.file, hint: `${timeAgo(s.modified)} · ${s.messageCount} msgs` }))}
          onSelect={(f) => onDone(f)}
          onCancel={() => onDone(undefined)}
          limit={12}
        />
      </Box>
      <Text color={theme.dim}>↑↓ choose · Enter resume · Esc start fresh</Text>
    </Box>
  );
}
