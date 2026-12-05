import type { Settings } from '../config.js';

export interface TodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

/** What a tool shows in the transcript besides its one-line summary. */
export type ToolDisplay =
  | { kind: 'text'; text: string }
  | { kind: 'diff'; path: string; patch: string; added: number; removed: number }
  | { kind: 'todos'; todos: TodoItem[] };

export interface ToolResult {
  /** Text sent back to the model. */
  output: string;
  isError?: boolean;
  /** Short line shown under the tool call, e.g. "Read 120 lines". */
  summary?: string;
  display?: ToolDisplay;
}

export interface ToolContext {
  cwd: string;
  /** Folder the Bash tool is in; `cd` in one command carries to the next. */
  shellCwd: string;
  settings: Settings;
  signal: AbortSignal;
  /** Files the model has read this session, with their mtime then. Editing needs a fresh read. */
  readFiles: Map<string, number>;
  todos: TodoItem[];
  setTodos(todos: TodoItem[]): void;
  /** Ask the user to approve a plan (ExitPlanMode). Resolves to true if approved. */
  approvePlan?(plan: string): Promise<boolean>;
  /** Progress output from long tools (Bash). */
  onProgress?(text: string): void;
}

/** other = harmless bookkeeping (todos, skills); external = MCP and plugin tools, which ask by default. */
export type ToolKind = 'read' | 'edit' | 'exec' | 'network' | 'other' | 'external';

export interface Tool<I = Record<string, unknown>> {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  kind: ToolKind;
  /** One-line label, e.g. Read(src/app.ts). */
  label(input: I): string;
  /** Files the call touches, for the working-directory check. */
  paths?(input: I, cwd: string): string[];
  /** A preview for the permission prompt (diff of an edit, etc.). */
  preview?(input: I, ctx: ToolContext): Promise<ToolDisplay | undefined>;
  run(input: I, ctx: ToolContext): Promise<ToolResult>;
}

// Tools are registered with their own input types; the registry erases them.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = Tool<any>;

export function toolError(output: string): ToolResult {
  return { output, isError: true, summary: output.split('\n')[0].slice(0, 120) };
}
