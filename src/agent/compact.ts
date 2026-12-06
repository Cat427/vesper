// Keeping the conversation inside a small context window.
//
// 1. trimOldToolOutputs: cheap. Long outputs of old tool calls are replaced by a note.
// 2. summarize: the model writes a summary of the whole conversation, which replaces it.
import type { LlmClient } from '../llm/client.js';
import type { Message } from '../llm/types.js';

const TRIMMED = '[Old tool output removed to save space. Run the tool again if you need it.]';

/** Replace long tool outputs, except the most recent `keep`, with a short note. Returns how many were cut. */
export function trimOldToolOutputs(messages: Message[], keep = 6, minChars = 1500): number {
  const toolIdx = messages.map((m, i) => (m.role === 'tool' ? i : -1)).filter((i) => i >= 0);
  let cut = 0;
  for (const i of toolIdx.slice(0, Math.max(0, toolIdx.length - keep))) {
    const m = messages[i] as Extract<Message, { role: 'tool' }>;
    if (m.content.length > minChars && m.content !== TRIMMED) {
      messages[i] = { ...m, content: TRIMMED };
      cut++;
    }
  }
  return cut;
}

const SUMMARY_PROMPT = `Write a summary of the conversation above so the work can continue without it. Include:
1. What the user asked for, in their words where it matters, and every instruction or preference they gave.
2. What has been done: files read, created or changed (with paths) and the important details of each change.
3. Important facts learned about the code, errors hit and how they were fixed.
4. What is still to do, and the exact next step.
Be specific and complete but don't pad. Write plain markdown with no preamble.`;

export async function summarize(
  client: LlmClient,
  messages: Message[],
  system: string,
  instructions: string | undefined,
  signal?: AbortSignal,
  onText?: (t: string) => void,
): Promise<string> {
  const merged = flattenConversation(messages);
  const ask = SUMMARY_PROMPT + (instructions ? `\n\nThe user also asked: ${instructions}` : '');
  if (merged.length && merged[merged.length - 1].role === 'user') {
    (merged[merged.length - 1] as { content: string }).content += `\n\n---\n${ask}`;
  } else merged.push({ role: 'user', content: ask });
  const r = await client.chat(
    {
      messages: [{ role: 'system', content: system }, ...merged],
      thinking: 'off',
      maxTokens: 4000,
      signal,
    },
    { onText },
  );
  const text = r.content.trim();
  if (!text) throw new Error('The model returned an empty summary.');
  return text;
}

/**
 * The conversation as plain alternating user/assistant text: tool calls and results become
 * text, so it works on any server, and runs of the same role are merged (some chat templates
 * insist on alternation).
 */
export function flattenConversation(messages: Message[], perMessage = 4000): Message[] {
  const flat: Message[] = [];
  for (const m of messages) {
    if (m.role === 'tool') flat.push({ role: 'user', content: `[tool result]\n${m.content.slice(0, perMessage)}` });
    else if (m.role === 'assistant') {
      const calls = (m.tool_calls ?? []).map((c) => `[called ${c.function.name} ${c.function.arguments.slice(0, 500)}]`).join('\n');
      flat.push({ role: 'assistant', content: [m.content ?? '', calls].filter(Boolean).join('\n') || '(no text)' });
    } else if (m.role === 'user') flat.push({ role: 'user', content: m.content.slice(0, perMessage * 2) });
  }
  const merged: Message[] = [];
  for (const m of flat) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role && (m.role === 'user' || m.role === 'assistant')) {
      (prev as { content: string }).content += '\n\n' + (m.content ?? '');
    } else merged.push({ ...m } as Message);
  }
  return merged;
}
