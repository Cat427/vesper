// /btw: a quick side question while the agent works. It sees the conversation so far but
// can't use tools, and neither the question nor the answer is added to the conversation.
import type { LlmClient } from '../llm/client.js';
import type { Message } from '../llm/types.js';
import { flattenConversation } from './compact.js';

const SYSTEM = `You answer a quick side question from the user while a coding agent works on their task in the background. You can see the conversation so far, but you cannot use tools, read files or run commands; answer from what you know and what the conversation shows. Be brief and direct: a few sentences or a short list. If the answer depends on something you can't see, say so.`;

export async function askBtw(
  client: LlmClient,
  history: Message[],
  question: string,
  contextWindow: number,
  onText: (t: string) => void,
  signal: AbortSignal,
): Promise<string> {
  // Keep the most recent part of the conversation, within about 40% of the context window.
  const budget = Math.floor(contextWindow * 3.5 * 0.4);
  const flat = flattenConversation(history, 2000);
  let transcript = flat.map((m) => `${m.role === 'user' ? 'USER' : 'AGENT'}: ${m.content}`).join('\n\n');
  if (transcript.length > budget) transcript = '…\n' + transcript.slice(-budget);
  const messages: Message[] = [
    { role: 'system', content: SYSTEM },
    {
      role: 'user',
      content: `${transcript ? `The conversation so far:\n\n<conversation>\n${transcript}\n</conversation>\n\n` : ''}My side question: ${question}`,
    },
  ];
  const r = await client.chat({ messages, thinking: 'low', maxTokens: 1500, signal }, { onText });
  return r.content;
}
