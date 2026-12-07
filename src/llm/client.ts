// A small client for OpenAI-compatible chat servers (Ollama, llama.cpp, LM Studio, vLLM,
// colibri, OpenRouter…). Streaming only; tool calls are assembled from the deltas.
import { spawn } from 'node:child_process';
import type { ThinkingLevel, Settings } from '../config.js';
import { ContentSplitter, parseTextToolCalls } from './parse.js';
import type { ChatResult, Message, StreamHandlers, ToolCall, ToolSpec, Usage } from './types.js';

export class ServerUnreachableError extends Error {
  constructor(public baseUrl: string, cause: unknown) {
    super(`Can't reach the model server at ${baseUrl} (${(cause as Error)?.message ?? cause}).`);
  }
}

export class ApiError extends Error {
  constructor(public status: number, public body: string) {
    super(`Server error ${status}: ${errorText(body)}`);
  }
}

/** The server's own message from an OpenAI-style error body, or the raw body. */
export function errorText(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string; detail?: string };
    const msg = typeof j.error === 'string' ? j.error : (j.error?.message ?? j.message ?? j.detail);
    if (msg) return msg.slice(0, 500);
  } catch {
    // not JSON
  }
  return body.slice(0, 500);
}

const EFFORT: Record<ThinkingLevel, string> = {
  off: 'none',
  low: 'low',
  medium: 'medium',
  high: 'high',
  max: 'xhigh',
};

export interface ChatRequest {
  messages: Message[];
  tools?: ToolSpec[];
  thinking?: ThinkingLevel;
  maxTokens?: number;
  model?: string;
  signal?: AbortSignal;
  /** Send tools natively (true) or expect <tool_call> text (false). */
  nativeTools?: boolean;
  /** Overrides settings.temperature (e.g. 0 for the safety check). */
  temperature?: number;
}

export class LlmClient {
  constructor(public settings: Settings) {}

  get model(): string {
    return this.settings.model ?? '';
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'content-type': 'application/json' };
    if (this.settings.apiKey) h.authorization = `Bearer ${this.settings.apiKey}`;
    return h;
  }

  private url(p: string): string {
    return this.settings.baseUrl.replace(/\/+$/, '') + p;
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    let res: Response;
    try {
      res = await fetch(this.url('/models'), { headers: this.headers(), signal: signal ?? AbortSignal.timeout(5000) });
    } catch (err) {
      throw new ServerUnreachableError(this.settings.baseUrl, err);
    }
    if (!res.ok) throw new ApiError(res.status, await res.text());
    const data = (await res.json()) as { data?: { id: string }[]; models?: { name: string }[] };
    if (data.data) return data.data.map((m) => m.id);
    if (data.models) return data.models.map((m) => m.name);
    return [];
  }

  /** Fill in the model name from the server if the user didn't set one. */
  async resolveModel(): Promise<string> {
    if (this.settings.model) return this.settings.model;
    const models = await this.listModels();
    if (!models.length) throw new Error('Server lists no models. Set one with --model');
    this.settings.model = models[0];
    return models[0];
  }

  /** Start the configured server command and wait for it to answer. */
  async startServer(onStatus?: (s: string) => void, timeoutMs = 180_000): Promise<boolean> {
    const cmd = this.settings.serverCommand;
    if (!cmd) return false;
    onStatus?.(`Starting server: ${cmd}`);
    const child = spawn(process.env.SHELL || 'sh', ['-c', cmd], { detached: true, stdio: 'ignore' });
    child.unref();
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      try {
        await this.listModels(AbortSignal.timeout(2000));
        return true;
      } catch {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    return false;
  }

  /** After a 404: if the model name is what the server doesn't know, say so and list what it has. */
  private async checkModel(model: string): Promise<void> {
    let models: string[];
    try {
      models = await this.listModels(AbortSignal.timeout(3000));
    } catch {
      return;
    }
    if (models.length && !models.includes(model)) {
      throw new Error(`The server has no model "${model}". It has: ${models.join(', ')}. Pick one with /model.`);
    }
  }

  async chat(req: ChatRequest, handlers: StreamHandlers = {}): Promise<ChatResult> {
    if (!req.model && !this.settings.model) await this.resolveModel();
    const body: Record<string, unknown> = {
      model: req.model ?? this.model,
      messages: req.messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.maxTokens ?? this.settings.maxTokens) body.max_tokens = req.maxTokens ?? this.settings.maxTokens;
    const temperature = req.temperature ?? this.settings.temperature;
    if (temperature !== undefined) body.temperature = temperature;
    if (req.tools?.length && req.nativeTools !== false) body.tools = req.tools;
    const level = req.thinking ?? this.settings.thinking;
    const tp = this.settings.thinkingParam;
    if (tp === 'both' || tp === 'reasoning_effort') body.reasoning_effort = EFFORT[level];
    if (tp === 'both' || tp === 'chat_template_kwargs') body.chat_template_kwargs = { enable_thinking: level !== 'off' };

    let res: Response;
    try {
      res = await fetch(this.url('/chat/completions'), {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: req.signal,
      });
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
      throw new ServerUnreachableError(this.settings.baseUrl, (err as { cause?: unknown }).cause ?? err);
    }
    if (!res.ok || !res.body) {
      const text = await res.text();
      if (res.status === 404 && body.model) await this.checkModel(String(body.model));
      throw new ApiError(res.status, text);
    }

    let content = '';
    let reasoning = '';
    let usage: Usage | undefined;
    let finishReason: string | undefined;
    const calls: { id: string; name: string; args: string }[] = [];
    const splitter = new ContentSplitter(
      (t) => {
        content += t;
        handlers.onText?.(t);
      },
      (t) => {
        reasoning += t;
        handlers.onReasoning?.(t);
      },
    );

    for await (const data of sseEvents(res.body, req.signal)) {
      if (data === '[DONE]') break;
      let chunk: StreamChunk;
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      if (chunk.error) throw new ApiError(500, JSON.stringify(chunk.error));
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const d = choice.delta ?? {};
      const r = d.reasoning_content ?? d.reasoning;
      if (r) {
        reasoning += r;
        handlers.onReasoning?.(r);
      }
      if (d.content) splitter.push(d.content);
      for (const tc of d.tool_calls ?? []) {
        const i = tc.index ?? calls.length;
        if (!calls[i]) {
          calls[i] = { id: tc.id ?? '', name: '', args: '' };
        }
        const c = calls[i];
        if (tc.id) c.id = tc.id;
        if (tc.function?.name) {
          const first = !c.name;
          c.name += tc.function.name;
          if (first) handlers.onToolCallStart?.(c.name);
        }
        if (tc.function?.arguments) c.args += tc.function.arguments;
      }
    }
    splitter.end();

    let toolCalls: ToolCall[] = calls
      .filter((c) => c && c.name)
      .map((c, i) => ({
        id: c.id || `call_${Date.now().toString(36)}_${i}`,
        type: 'function' as const,
        function: { name: c.name, arguments: c.args },
      }));
    if (!toolCalls.length && splitter.toolText) {
      toolCalls = parseTextToolCalls(splitter.toolText);
      for (const c of toolCalls) handlers.onToolCallStart?.(c.function.name);
    }
    return { content, reasoning, toolCalls, usage, finishReason };
  }
}

interface StreamChunk {
  error?: unknown;
  usage?: Usage;
  choices?: {
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
    };
  }[];
}

/** Yields the `data:` payloads of a server-sent-events stream. */
export async function* sseEvents(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const onAbort = () => reader.cancel().catch(() => {});
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (signal?.aborted) {
        const e = new Error('Interrupted');
        e.name = 'AbortError';
        throw e;
      }
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.search(/\r?\n\r?\n/)) >= 0) {
        const event = buf.slice(0, nl);
        buf = buf.slice(nl).replace(/^\r?\n\r?\n/, '');
        const data = event
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).replace(/^ /, ''))
          .join('\n');
        if (data) yield data;
      }
    }
    const tail = buf.trim();
    if (tail.startsWith('data:')) yield tail.slice(5).trim();
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

/** Rough token estimate for when the server doesn't report usage. */
export function estimateTokens(messages: Message[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += (m.content ?? '').length + 8;
    if (m.role === 'assistant' && m.tool_calls) {
      for (const c of m.tool_calls) chars += c.function.name.length + c.function.arguments.length;
    }
  }
  return Math.ceil(chars / 3.5);
}
