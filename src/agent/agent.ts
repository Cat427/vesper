// The agent loop: send the conversation to the model, run the tools it asks for (after the
// permission check), send the results back, repeat until it answers without tool calls.
import fs from 'node:fs';
import type { PermissionMode, Settings, ThinkingLevel } from '../config.js';
import { saveSetting } from '../config.js';
import type { Hooks } from '../hooks.js';
import { ApiError, LlmClient, ServerUnreachableError, estimateTokens } from '../llm/client.js';
import { parseToolArguments } from '../llm/parse.js';
import type { Message, ToolCall, Usage } from '../llm/types.js';
import type { Decision, Permissions } from '../permissions.js';
import { MODE_LABELS } from '../permissions.js';
import type { Session } from '../session.js';
import { compactMessage, repairMessages } from '../session.js';
import { toolSpecs } from '../tools/index.js';
import type { AnyTool, TodoItem, ToolContext, ToolDisplay, ToolResult } from '../tools/types.js';
import { displayPath, isBinary, resolvePath, str, truncateMiddle } from '../tools/util.js';
import { SHELL_WRITE, writesFiles } from '../permissions.js';
import { classifyAction, forJudge } from './classifier.js';
import { summarize, trimOldToolOutputs } from './compact.js';

export interface PermissionRequest {
  tool: AnyTool;
  input: Record<string, unknown>;
  label: string;
  preview?: ToolDisplay;
  warning?: string;
  reason?: string;
  suggestion?: string;
}

export type PermissionAnswer =
  | { allow: true; remember?: 'session' | 'project' }
  | { allow: false; feedback?: string };

export interface ToolCallInfo {
  id: string;
  name: string;
  label: string;
}

export interface AgentEvents {
  onText?(delta: string): void;
  onReasoning?(delta: string): void;
  /** One model response is complete. */
  onAssistantDone?(info: { text: string; reasoning: string; ms: number; usage?: Usage }): void;
  onToolPreparing?(name: string): void;
  onToolStart?(call: ToolCallInfo): void;
  onToolProgress?(id: string, text: string): void;
  onToolEnd?(call: ToolCallInfo, result: ToolResult & { denied?: boolean }): void;
  onNotice?(level: 'info' | 'warn' | 'error', text: string): void;
  onUsage?(promptTokens: number): void;
  onTodos?(todos: TodoItem[]): void;
  onModeChange?(mode: PermissionMode): void;
  onStatus?(text: string | undefined): void;
  askPermission(req: PermissionRequest): Promise<PermissionAnswer>;
  approvePlan?(plan: string): Promise<'acceptEdits' | 'default' | 'reject'>;
}

export interface AgentOptions {
  settings: Settings;
  cwd: string;
  session: Session;
  permissions: Permissions;
  hooks: Hooks;
  tools: AnyTool[];
  systemPrompt: (textTools: boolean) => string;
  events: AgentEvents;
}

export class TurnInterrupted extends Error {
  constructor() {
    super('Interrupted');
    this.name = 'AbortError';
  }
}

const MAX_STEPS = 200;

export class Agent {
  client: LlmClient;
  messages: Message[] = [];
  tools: AnyTool[];
  thinking: ThinkingLevel;
  /** Tokens the last request used (prompt side), for the context meter. */
  contextTokens = 0;
  textTools: boolean;
  private system: string | undefined;
  private pendingNotes: string[] = [];
  /** Whether the model was last told that plan mode is on. */
  private toldPlan = false;
  readonly ctx: ToolContext;
  private running?: AbortController;

  constructor(private o: AgentOptions) {
    this.client = new LlmClient(o.settings);
    this.tools = o.tools;
    this.thinking = o.settings.thinking;
    this.textTools = o.settings.toolCallFormat === 'text';
    this.ctx = {
      cwd: o.cwd,
      shellCwd: o.cwd,
      settings: o.settings,
      signal: new AbortController().signal,
      readFiles: new Map(),
      todos: [],
      setTodos: (todos) => {
        this.ctx.todos = todos;
        o.events.onTodos?.(todos);
      },
    };
  }

  get settings(): Settings {
    return this.o.settings;
  }
  get permissions(): Permissions {
    return this.o.permissions;
  }
  get session(): Session {
    return this.o.session;
  }
  set session(s: Session) {
    this.o.session = s;
  }
  get events(): AgentEvents {
    return this.o.events;
  }
  get busy(): boolean {
    return !!this.running;
  }

  systemPrompt(): string {
    this.system ??= this.o.systemPrompt(this.textTools);
    return this.system;
  }

  /** Rebuild the system prompt (after /clear, a model change, new memory…). */
  refreshSystemPrompt(): void {
    this.system = undefined;
  }

  setMode(mode: PermissionMode): void {
    if (this.permissions.mode === mode) return;
    this.permissions.mode = mode;
    // The system prompt stays the same (so the server can reuse its cache). The model hears
    // about the change with the next message, and only about where the mode ended up:
    // cycling through modes with Shift+Tab must not pile up contradicting notes.
    this.o.events.onModeChange?.(mode);
  }

  /** Text added to the next user message, e.g. "plan mode is on". */
  note(text: string): void {
    this.pendingNotes.push(text);
  }

  /** Add something to the conversation without asking the model (e.g. output of a ! command). */
  addContext(text: string): void {
    const m: Message = { role: 'user', content: text };
    this.messages.push(m);
    this.o.session.addMessage(m);
    // Two user messages in a row are fine for most servers, but answer it so roles alternate.
    const ack: Message = { role: 'assistant', content: 'Noted.' };
    this.messages.push(ack);
    this.o.session.addMessage(ack);
  }

  loadMessages(messages: Message[]): void {
    this.messages = repairMessages(messages);
    this.contextTokens = estimateTokens([{ role: 'system', content: this.systemPrompt() }, ...this.messages]);
    this.o.events.onUsage?.(this.contextTokens);
  }

  clear(): void {
    this.messages = [];
    this.contextTokens = 0;
    this.ctx.readFiles.clear();
    this.ctx.setTodos([]);
    this.refreshSystemPrompt();
    this.o.events.onUsage?.(0);
  }

  interrupt(): void {
    this.running?.abort();
  }

  /** Thinking keywords in a prompt raise the level for that one turn. */
  static thinkingFor(text: string, base: ThinkingLevel): ThinkingLevel {
    if (/\bultrathink\b/i.test(text)) return 'max';
    if (/\bthink (really |very )?hard(er)?\b|\bthink harder\b|\bthink deeply\b/i.test(text)) return base === 'max' ? 'max' : 'high';
    return base;
  }

  /** Attach files mentioned as @path to the message. */
  expandMentions(text: string): string {
    const attachments: string[] = [];
    for (const m of text.matchAll(/(?:^|\s)@("[^"]+"|[^\s"]+)/g)) {
      const raw = m[1].replace(/^"|"$/g, '').replace(/[,.;:!?)]+$/, '');
      const file = resolvePath(raw, this.o.cwd);
      let st: fs.Stats;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        const entries = fs.readdirSync(file, { withFileTypes: true }).slice(0, 200);
        attachments.push(`<folder path="${displayPath(file, this.o.cwd)}">\n${entries.map((e) => e.name + (e.isDirectory() ? '/' : '')).join('\n')}\n</folder>`);
      } else if (st.size < 256_000) {
        const buf = fs.readFileSync(file);
        if (isBinary(buf)) continue;
        const lines = buf.toString('utf8').split('\n');
        const numbered = lines.map((l, i) => `${i + 1}\t${l}`).join('\n');
        attachments.push(`<file path="${displayPath(file, this.o.cwd)}">\n${truncateMiddle(numbered, 60_000)}\n</file>`);
        this.ctx.readFiles.set(file, st.mtimeMs);
      }
    }
    return attachments.length ? `${text}\n\n${attachments.join('\n\n')}` : text;
  }

  /** Run one user turn to completion. Throws TurnInterrupted if the user pressed Esc. */
  async runTurn(input: string, opts: { thinking?: ThinkingLevel } = {}): Promise<void> {
    const ac = new AbortController();
    this.running = ac;
    this.ctx.signal = ac.signal;
    try {
      await this.turn(input, ac.signal, opts.thinking ?? Agent.thinkingFor(input, this.thinking));
    } finally {
      this.running = undefined;
      this.o.events.onStatus?.(undefined);
      if (ac.signal.aborted) this.closeInterruptedTurn();
    }
  }

  /** After Esc, answer any unanswered tool calls and end on an assistant message. */
  private closeInterruptedTurn(): void {
    const fixed = repairMessages(this.messages);
    for (const m of fixed.slice(this.messages.length)) this.o.session.addMessage(m);
    this.messages = fixed;
    const last = this.messages[this.messages.length - 1];
    if (last && last.role !== 'assistant') this.push({ role: 'assistant', content: '[Interrupted by the user]' });
  }

  private async turn(input: string, signal: AbortSignal, thinking: ThinkingLevel): Promise<void> {
    const ev = this.o.events;
    let text = input;
    if (this.o.hooks.has('UserPromptSubmit')) {
      const h = await this.o.hooks.run('UserPromptSubmit', { prompt: input });
      h.warnings.forEach((w) => ev.onNotice?.('warn', w));
      if (h.blocked) {
        ev.onNotice?.('warn', `Blocked by hook: ${h.reason}`);
        return;
      }
      if (h.context) text += `\n\n<hook-context>\n${h.context}\n</hook-context>`;
    }
    text = this.expandMentions(text);
    const plan = this.permissions.mode === 'plan';
    if (plan !== this.toldPlan) {
      this.pendingNotes.push(
        plan
          ? 'Plan mode is ON. Do not change anything: explore with read-only tools, then call ExitPlanMode with your plan.'
          : `Plan mode is OFF (mode: ${MODE_LABELS[this.permissions.mode]}). You may make changes.`,
      );
      this.toldPlan = plan;
    }
    if (this.pendingNotes.length) {
      text += `\n\n<system-note>\n${this.pendingNotes.join('\n')}\n</system-note>`;
      this.pendingNotes = [];
    }
    this.push({ role: 'user', content: text });

    for (let step = 0; step < MAX_STEPS; step++) {
      if (signal.aborted) throw new TurnInterrupted();
      await this.fitContext(signal);
      const started = Date.now();
      let streamed = '';
      let reasoning = '';
      ev.onStatus?.(step === 0 ? undefined : 'Thinking');
      const result = await this.request(
        {
          messages: [{ role: 'system', content: this.systemPrompt() }, ...this.messages],
          tools: toolSpecs(this.tools),
          thinking,
          signal,
          nativeTools: !this.textTools,
        },
        {
          onText: (t) => {
            streamed += t;
            ev.onText?.(t);
          },
          onReasoning: (t) => {
            reasoning += t;
            ev.onReasoning?.(t);
          },
          onToolCallStart: (name) => ev.onToolPreparing?.(name),
        },
      );
      if (result.usage?.prompt_tokens) this.contextTokens = result.usage.prompt_tokens + (result.usage.completion_tokens ?? 0);
      else this.contextTokens = estimateTokens([{ role: 'system', content: this.systemPrompt() }, ...this.messages]) + Math.ceil(result.content.length / 3.5);
      ev.onUsage?.(this.contextTokens);
      ev.onAssistantDone?.({ text: streamed, reasoning, ms: Date.now() - started, usage: result.usage });

      const calls = result.toolCalls;
      this.push({ role: 'assistant', content: result.content || (calls.length ? null : ''), ...(calls.length ? { tool_calls: calls } : {}) });

      if (!calls.length) {
        if (result.finishReason === 'length') ev.onNotice?.('warn', 'Cut off (token limit)');
        if (this.o.hooks.has('Stop')) {
          const h = await this.o.hooks.run('Stop', { last_message: result.content });
          if (h.blocked && h.reason) {
            this.push({ role: 'user', content: `<hook-feedback>\n${h.reason}\n</hook-feedback>` });
            continue;
          }
        }
        return;
      }

      let stop = false;
      for (const call of calls) {
        if (stop || signal.aborted) {
          this.pushToolResult(call, { output: 'Not run: the user interrupted.', isError: true });
          continue;
        }
        const r = await this.runToolCall(call, signal);
        if (r === 'stop') stop = true;
      }
      if (signal.aborted) throw new TurnInterrupted();
      if (stop) return;
    }
    ev.onNotice?.('warn', `Stopped after ${MAX_STEPS} steps.`);
  }

  private async request(req: Parameters<LlmClient['chat']>[0], handlers: Parameters<LlmClient['chat']>[1]) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.client.chat(req, handlers);
      } catch (e) {
        if (e instanceof ServerUnreachableError && attempt === 0 && this.settings.serverCommand) {
          this.o.events.onStatus?.('Starting the model server');
          if (await this.client.startServer((s) => this.o.events.onNotice?.('info', s))) continue;
        }
        if (e instanceof ApiError && attempt === 0 && !this.textTools && this.settings.toolCallFormat === 'auto' && e.status >= 400 && e.status < 500 && /tool/i.test(e.body)) {
          this.o.events.onNotice?.('info', 'Switched to text tool calls');
          this.textTools = true;
          this.refreshSystemPrompt();
          this.messages = toTextToolHistory(this.messages);
          req.messages = [{ role: 'system', content: this.systemPrompt() }, ...this.messages];
          req.nativeTools = false;
          continue;
        }
        throw e;
      }
    }
  }

  private push(m: Message): void {
    this.messages.push(m);
    this.o.session.addMessage(m);
  }

  private pushToolResult(call: ToolCall, r: ToolResult): void {
    const limit = Math.floor(this.settings.contextWindow * 3.5 * 0.3);
    const content = truncateMiddle(r.isError ? `Error: ${r.output}` : r.output, limit);
    if (this.textTools) {
      this.push({ role: 'user', content: `<tool_response name="${call.function.name}">\n${content}\n</tool_response>` });
    } else {
      this.push({ role: 'tool', tool_call_id: call.id, name: call.function.name, content });
    }
    this.o.session.addToolResult(call.id, r.summary, r.isError);
  }

  /** Returns 'stop' if the user refused and the turn should end. */
  private async runToolCall(call: ToolCall, signal: AbortSignal): Promise<'ok' | 'stop'> {
    const ev = this.o.events;
    const tool = this.tools.find((t) => t.name === call.function.name);
    const fallbackInfo: ToolCallInfo = { id: call.id, name: call.function.name, label: call.function.name };
    if (!tool) {
      const r = { output: `There is no tool named "${call.function.name}". Available tools: ${this.tools.map((t) => t.name).join(', ')}.`, isError: true };
      ev.onToolEnd?.(fallbackInfo, r);
      this.pushToolResult(call, r);
      return 'ok';
    }
    let input: Record<string, unknown>;
    try {
      input = parseToolArguments(call.function.arguments);
    } catch (e) {
      const r = { output: (e as Error).message + ' Send the call again with valid JSON arguments.', isError: true };
      ev.onToolEnd?.(fallbackInfo, r);
      this.pushToolResult(call, r);
      return 'ok';
    }
    let label: string;
    try {
      label = tool.label(input);
    } catch {
      label = tool.name;
    }
    const info: ToolCallInfo = { id: call.id, name: tool.name, label };

    // 1. PreToolUse hooks may block, allow or force a question.
    let hookPermission: 'allow' | 'deny' | 'ask' | undefined;
    if (this.o.hooks.has('PreToolUse')) {
      const h = await this.o.hooks.run('PreToolUse', { tool_name: tool.name, tool_input: input }, tool.name);
      h.warnings.forEach((w) => ev.onNotice?.('warn', w));
      if (h.blocked || h.permission === 'deny') {
        const r = { output: `A hook blocked this: ${h.reason}`, isError: true, summary: `Blocked by hook: ${h.reason}`, denied: true };
        ev.onToolEnd?.(info, r);
        this.pushToolResult(call, r);
        return 'ok';
      }
      hookPermission = h.permission;
    }

    // 2. Permission check.
    this.o.permissions.shellCwd = this.ctx.shellCwd;
    let decision: Decision = hookPermission === 'allow' ? { behavior: 'allow' } : this.o.permissions.check(tool, input);
    if (hookPermission === 'ask' && decision.behavior !== 'deny') decision = { behavior: 'ask', reason: 'A hook asked to confirm' };
    if (decision.behavior === 'classify') {
      ev.onStatus?.('Checking safety');
      const v = await classifyAction(this.client, this.settings.classifierModel, this.messages, { tool: tool.name, input: forJudge(tool.name, input) }, this.o.cwd, signal);
      decision = v.decision === 'allow' ? { behavior: 'allow', reason: v.reason } : { behavior: 'ask', reason: `Auto mode: ${v.reason}`, suggestion: decision.suggestion };
      ev.onStatus?.(undefined);
    }
    if (decision.behavior === 'deny') {
      const r = { output: decision.reason, isError: true, summary: decision.reason, denied: true };
      ev.onToolEnd?.(info, r);
      this.pushToolResult(call, r);
      return 'ok';
    }
    if (decision.behavior === 'ask') {
      let preview: ToolDisplay | undefined;
      try {
        preview = await tool.preview?.(input, this.ctx);
      } catch {
        /* no preview */
      }
      const answer = await ev.askPermission({ tool, input, label, preview, warning: decision.warning, reason: decision.reason, suggestion: decision.suggestion });
      if (!answer.allow) {
        const r = {
          output: answer.feedback
            ? `The user said no to this action and said: ${answer.feedback}`
            : 'The user said no to this action. Stop and wait for them to tell you how to continue.',
          isError: true,
          summary: answer.feedback ? `Refused: ${answer.feedback}` : 'Refused',
          denied: true,
        };
        ev.onToolEnd?.(info, r);
        this.pushToolResult(call, r);
        return answer.feedback ? 'ok' : 'stop';
      }
      if (answer.remember && decision.suggestion) {
        if (answer.remember === 'session') this.o.permissions.sessionAllow.push(decision.suggestion);
        else {
          this.settings.permissions.allow.push(decision.suggestion);
          saveSetting('local', this.o.cwd, { permissions: { allow: [decision.suggestion] } });
        }
      }
    }

    // 3. Run it.
    ev.onToolStart?.(info);
    if (signal.aborted) throw new TurnInterrupted();
    this.ctx.onProgress = (t) => ev.onToolProgress?.(call.id, t);
    this.ctx.approvePlan = this.permissions.mode === 'plan' && ev.approvePlan
      ? async (plan) => {
          const a = await ev.approvePlan!(plan);
          if (a === 'reject') return false;
          this.permissions.mode = a;
          this.toldPlan = false; // the tool result tells the model
          ev.onModeChange?.(a);
          return true;
        }
      : undefined;
    let result: ToolResult;
    try {
      result = await tool.run(input, this.ctx);
    } catch (e) {
      result = { output: `The tool failed: ${(e as Error).message}`, isError: true };
    }
    this.ctx.onProgress = undefined;
    // Remember what the agent changed: in auto mode, running code afterwards asks first.
    if (tool.kind === 'edit') this.permissions.noteChanged(tool.paths?.(input, this.o.cwd) ?? []);
    else if (tool.name === 'Bash' && writesFiles(str(input.command))) this.permissions.noteChanged([SHELL_WRITE]);

    // 4. PostToolUse hooks can add feedback for the model.
    if (this.o.hooks.has('PostToolUse')) {
      const h = await this.o.hooks.run('PostToolUse', { tool_name: tool.name, tool_input: input, tool_response: { output: result.output, is_error: !!result.isError } }, tool.name);
      h.warnings.forEach((w) => ev.onNotice?.('warn', w));
      if (h.blocked && h.reason) result = { ...result, output: `${result.output}\n\n<hook-feedback>\n${h.reason}\n</hook-feedback>` };
      else if (h.context) result = { ...result, output: `${result.output}\n\n<hook-context>\n${h.context}\n</hook-context>` };
    }
    ev.onToolEnd?.(info, result);
    this.pushToolResult(call, result);
    return 'ok';
  }

  /** Before each request, make sure the conversation fits. */
  private async fitContext(signal: AbortSignal): Promise<void> {
    const window = this.settings.contextWindow;
    const est = Math.max(this.contextTokens, estimateTokens([{ role: 'system', content: this.systemPrompt() }, ...this.messages]));
    if (est > window * 0.6) {
      const cut = trimOldToolOutputs(this.messages);
      if (cut) this.contextTokens = estimateTokens([{ role: 'system', content: this.systemPrompt() }, ...this.messages]);
    }
    if (this.settings.autoCompact && this.contextTokens > window * this.settings.autoCompactThreshold) {
      this.o.events.onNotice?.('info', `Context ${Math.round((this.contextTokens / window) * 100)}% full, summarizing…`);
      await this.compact(undefined, signal);
    }
  }

  async compact(instructions?: string, signal?: AbortSignal): Promise<string> {
    if (this.messages.length < 2) throw new Error('Nothing to compact yet.');
    if (this.o.hooks.has('PreCompact')) await this.o.hooks.run('PreCompact', { trigger: instructions === undefined ? 'auto' : 'manual' });
    this.o.events.onStatus?.('Summarizing the conversation');
    // Keep the last user request verbatim if we are in the middle of a turn.
    const copy = this.messages.map((m) => ({ ...m })) as Message[];
    trimOldToolOutputs(copy, 2, 800);
    const summary = await summarize(this.client, copy, 'You summarize coding sessions accurately.', instructions, signal);
    this.messages = [compactMessage(summary)];
    this.o.session.addCompact(summary);
    // The summary is a user message; answer it so the next user message doesn't follow a user message.
    this.push({ role: 'assistant', content: 'Understood. I have the summary and will continue from there.' });
    this.contextTokens = estimateTokens([{ role: 'system', content: this.systemPrompt() }, ...this.messages]);
    this.o.events.onUsage?.(this.contextTokens);
    this.o.events.onStatus?.(undefined);
    return summary;
  }
}

/** Convert native tool-call history into the text format, for servers that reject tools. */
function toTextToolHistory(messages: Message[]): Message[] {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const calls = m.tool_calls
        .map((c) => `<tool_call>\n${JSON.stringify({ name: c.function.name, arguments: safeParse(c.function.arguments) })}\n</tool_call>`)
        .join('\n');
      return { role: 'assistant', content: [m.content ?? '', calls].filter(Boolean).join('\n') };
    }
    if (m.role === 'tool') return { role: 'user', content: `<tool_response name="${m.name ?? ''}">\n${m.content}\n</tool_response>` };
    return m;
  });
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
