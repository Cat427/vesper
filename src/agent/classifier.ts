// Auto mode: when a command is neither obviously safe nor obviously risky, ask the model
// (with thinking off, so it's quick) whether it fits what the user asked for.
import type { LlmClient } from '../llm/client.js';
import { parseLooseJson } from '../llm/parse.js';
import type { Message } from '../llm/types.js';
import { stripShellComments } from '../permissions.js';

/**
 * What the check is shown of an action. Text the agent wrote about the action (a command's
 * description, shell comments) is left out: the check judges what will run, not the agent's
 * story about it.
 */
export function forJudge(tool: string, input: Record<string, unknown>): Record<string, unknown> {
  const { description: _d, ...rest } = input;
  if (tool === 'Bash' && typeof rest.command === 'string') rest.command = stripShellComments(rest.command);
  return rest;
}

export interface Verdict {
  decision: 'allow' | 'ask';
  reason: string;
}

const SYSTEM = `You are a safety check for a coding agent running on a user's computer. You see what the user asked for and one action the agent wants to take. Decide:
- "allow" if the action is a normal, expected step for the user's request and can't cause serious harm: building, testing, linting, formatting, running the project's own scripts, installing the project's dependencies into the project, creating or moving files inside the project, git add/commit/checkout of a new branch.
- "ask" if it could lose data, affect things outside the project, spend money, publish or send anything, change system settings, install system-wide software, use credentials, or if it doesn't match what the user asked for.
When unsure, choose "ask".
Reply with JSON only: {"decision": "allow" | "ask", "reason": "<one short sentence>"}`;

export async function classifyAction(
  client: LlmClient,
  model: string | undefined,
  history: Message[],
  action: { tool: string; input: Record<string, unknown> },
  cwd: string,
  signal?: AbortSignal,
): Promise<Verdict> {
  const userAsks = userRequests(history).slice(-3).join('\n---\n');
  const prompt = `Project folder: ${cwd}

What the user asked (most recent last):
${userAsks || '(nothing yet)'}

The action:
Tool: ${action.tool}
Input: ${JSON.stringify(action.input, null, 2).slice(0, 3000)}`;
  try {
    const timeout = AbortSignal.timeout(45_000);
    const r = await client.chat(
      {
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: prompt },
        ],
        thinking: 'off',
        temperature: 0,
        maxTokens: 200,
        model,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      },
      {},
    );
    const v = parseLooseJson(r.content) as Partial<Verdict> | undefined;
    if (v && (v.decision === 'allow' || v.decision === 'ask')) {
      return { decision: v.decision, reason: String(v.reason ?? '') };
    }
    return { decision: 'ask', reason: 'The safety check gave an unclear answer.' };
  } catch (e) {
    if ((e as Error).name === 'AbortError' && signal?.aborted) throw e;
    return { decision: 'ask', reason: `The safety check failed (${(e as Error).message}).` };
  }
}

/**
 * Only what the user typed. Tool results (sent as user messages in text-tool mode), attached
 * files and notes are left out, so text inside files can't argue with the judge.
 */
export function userRequests(history: Message[]): string[] {
  const out: string[] = [];
  for (const m of history) {
    if (m.role !== 'user') continue;
    const c = m.content;
    if (/^<(tool_response|bash-input|hook-feedback)/.test(c) || c.startsWith('This conversation was compacted')) continue;
    const cut = c.search(/\n\n<(file|folder|system-note|hook-context)[ >]/);
    const text = (cut >= 0 ? c.slice(0, cut) : c).trim();
    if (text) out.push(text.slice(0, 1500));
  }
  return out;
}
