import type { TodoItem, Tool, ToolResult } from './types.js';
import { toolError } from './types.js';
import { str, truncateMiddle } from './util.js';

// ---------------------------------------------------------------- TodoWrite

interface TodoInput {
  todos: TodoItem[];
}

export const TodoTool: Tool<TodoInput> = {
  name: 'TodoWrite',
  kind: 'other',
  description:
    'Keep a checklist for multi-step work. Send the whole list each time. Mark one item in_progress while you work on it and completed as soon as it is done. Use it for tasks with 3 or more steps.',
  parameters: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            content: { type: 'string' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
          },
          required: ['content', 'status'],
        },
      },
    },
    required: ['todos'],
  },
  label: () => 'Update todos',
  async run(input, ctx): Promise<ToolResult> {
    if (!Array.isArray(input.todos)) return toolError('todos must be a list.');
    const todos: TodoItem[] = input.todos.map((t) => ({
      content: str(t?.content),
      status: (['pending', 'in_progress', 'completed'] as const).includes(t?.status) ? t.status : 'pending',
    }));
    ctx.setTodos(todos);
    const done = todos.filter((t) => t.status === 'completed').length;
    return {
      output: 'Todo list updated. Keep going with the current item.',
      summary: `${done}/${todos.length} done`,
      display: { kind: 'todos', todos },
    };
  },
};

// ---------------------------------------------------------------- WebFetch

interface FetchInput {
  url: string;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|header|footer|pre|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<h([1-6])[^>]*>/gi, (_m, n: string) => '\n' + '#'.repeat(Number(n)) + ' ')
    .replace(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

export const WebFetchTool: Tool<FetchInput> = {
  name: 'WebFetch',
  kind: 'network',
  description: 'Download a web page and return it as plain text. Only http and https URLs.',
  parameters: {
    type: 'object',
    properties: { url: { type: 'string', description: 'The full URL.' } },
    required: ['url'],
  },
  label: (i) => `WebFetch(${str(i.url)})`,
  async run(input, ctx): Promise<ToolResult> {
    let url: URL;
    try {
      url = new URL(str(input.url));
    } catch {
      return toolError('That is not a valid URL.');
    }
    if (!['http:', 'https:'].includes(url.protocol)) return toolError('Only http and https URLs are supported.');
    try {
      const res = await fetch(url, {
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]),
        headers: { 'user-agent': 'vesper-agent (+https://github.com/)', accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5' },
        redirect: 'follow',
      });
      const type = res.headers.get('content-type') ?? '';
      const raw = await res.text();
      const text = type.includes('html') ? htmlToText(raw) : raw;
      const body = truncateMiddle(text, 40_000);
      return {
        output: `HTTP ${res.status} ${url.href}\n\n${body}`,
        isError: !res.ok,
        summary: `HTTP ${res.status}, ${Math.round(raw.length / 1024)} KB`,
      };
    } catch (e) {
      return toolError(`Fetch failed: ${(e as Error).message}`);
    }
  },
};

// ---------------------------------------------------------------- ExitPlanMode

interface PlanInput {
  plan: string;
}

export const ExitPlanModeTool: Tool<PlanInput> = {
  name: 'ExitPlanMode',
  kind: 'other',
  description:
    'In plan mode, call this when your plan is ready. Pass the plan as markdown. The user approves it (and you can start making changes) or tells you what to change.',
  parameters: {
    type: 'object',
    properties: { plan: { type: 'string', description: 'The plan, in markdown.' } },
    required: ['plan'],
  },
  label: () => 'Plan ready',
  async run(input, ctx): Promise<ToolResult> {
    if (!ctx.approvePlan) return { output: 'Not in plan mode; go ahead.' };
    const ok = await ctx.approvePlan(str(input.plan));
    if (ok) return { output: 'The user approved the plan. You can now make changes. Start working through it.', summary: 'Plan approved' };
    return { output: 'The user did not approve the plan. Stay in plan mode and ask what they want changed.', isError: true, summary: 'Plan not approved' };
  },
};
