import { Box, Text, useInput } from 'ink';
import React, { useState } from 'react';
import type { PermissionAnswer, PermissionRequest } from '../agent/agent.js';
import { str } from '../tools/util.js';
import { Display } from './items.js';
import { renderMarkdown } from './markdown.js';
import { Select } from './Select.js';
import { theme } from './theme.js';

type Choice = 'yes' | 'session' | 'project' | 'no' | 'feedback';

function title(req: PermissionRequest): string {
  switch (req.tool.name) {
    case 'Bash':
      return 'Run this command?';
    case 'Edit':
      return 'Make this edit?';
    case 'Write':
      return 'Write this file?';
    case 'WebFetch':
      return 'Fetch this page?';
    default:
      return `Use ${req.tool.name}?`;
  }
}

export function PermissionPrompt({ req, width, maxRows, onAnswer }: { req: PermissionRequest; width: number; maxRows: number; onAnswer(a: PermissionAnswer): void }) {
  const [typing, setTyping] = useState(false);
  const [feedback, setFeedback] = useState('');

  useInput(
    (input, key) => {
      if (key.escape) return setTyping(false);
      if (key.return) return onAnswer({ allow: false, feedback: feedback.trim() || undefined });
      if (key.backspace || key.delete) return setFeedback((f) => f.slice(0, -1));
      if (input && !key.ctrl && !key.meta) setFeedback((f) => f + input.replace(/[\r\n]/g, ' '));
    },
    { isActive: typing },
  );

  const options: { label: string; value: Choice; hint?: string }[] = [{ label: 'Yes', value: 'yes' }];
  if (req.suggestion) {
    options.push({ label: `Yes, and don't ask again this session for ${req.suggestion}`, value: 'session' });
    options.push({ label: `Yes, and always allow ${req.suggestion} in this project`, value: 'project' });
  }
  options.push({ label: 'No', value: 'no', hint: '(esc)' });
  options.push({ label: 'No, and tell it what to do instead', value: 'feedback' });

  const onSelect = (v: Choice) => {
    if (v === 'yes') onAnswer({ allow: true });
    else if (v === 'session') onAnswer({ allow: true, remember: 'session' });
    else if (v === 'project') onAnswer({ allow: true, remember: 'project' });
    else if (v === 'no') onAnswer({ allow: false });
    else setTyping(true);
  };

  // Leave room for the options so a big diff never pushes the prompt off screen.
  const previewRows = Math.max(4, maxRows - options.length - 8);
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.accent} paddingX={1} marginTop={1}>
      <Text bold color={theme.accent}>
        {title(req)}
      </Text>
      <Box marginY={1} flexDirection="column">
        {req.tool.name === 'Bash' ? (
          <Box flexDirection="column" paddingLeft={2}>
            <Text>{clipLines(str(req.input.command), previewRows)}</Text>
            {req.input.description ? <Text color={theme.dim}>{str(req.input.description)}</Text> : null}
          </Box>
        ) : req.preview ? (
          <Display display={req.preview} width={width - 4} maxLines={previewRows} />
        ) : (
          <Text>{req.label}</Text>
        )}
      </Box>
      {req.warning ? <Text color={theme.warning}>⚠ {req.warning}</Text> : null}
      {req.reason ? <Text color={theme.dim}>{req.reason}</Text> : null}
      {typing ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>What should it do instead? (Enter to send, empty just stops)</Text>
          <Box borderStyle="round" borderColor={theme.dim} paddingX={1}>
            <Text>
              {feedback}
              <Text inverse> </Text>
            </Text>
          </Box>
        </Box>
      ) : (
        <Box marginTop={1}>
          <Select options={options} onSelect={onSelect} onCancel={() => onAnswer({ allow: false })} />
        </Box>
      )}
    </Box>
  );
}

function clipLines(text: string, max: number): string {
  const lines = text.split('\n');
  if (lines.length <= max) return text;
  return [...lines.slice(0, max - 1), `… ${lines.length - max + 1} more lines`].join('\n');
}

export function PlanPrompt({ plan, width, maxRows, onAnswer }: { plan: string; width: number; maxRows: number; onAnswer(a: 'acceptEdits' | 'default' | 'reject'): void }) {
  const rendered = renderMarkdown(plan, width - 4).split('\n');
  const max = Math.max(5, maxRows - 9);
  const shown = rendered.length > max ? [...rendered.slice(0, max), `… ${rendered.length - max} more lines (the full plan is in the transcript)`] : rendered;
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.plan} paddingX={1} marginTop={1}>
      <Text bold color={theme.plan}>
        Here is the plan. Go ahead?
      </Text>
      <Box marginY={1}>
        <Text>{shown.join('\n')}</Text>
      </Box>
      <Select<'acceptEdits' | 'default' | 'reject'>
        options={[
          { label: 'Yes, and accept edits automatically', value: 'acceptEdits' },
          { label: 'Yes, but ask before each edit', value: 'default' },
          { label: 'No, keep planning', value: 'reject', hint: '(esc)' },
        ]}
        onSelect={onAnswer}
        onCancel={() => onAnswer('reject')}
      />
    </Box>
  );
}
