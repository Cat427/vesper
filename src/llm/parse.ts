// Helpers that make many different local servers look the same.
import type { ToolCall } from './types.js';

/**
 * Splits a streamed `content` field into visible text, reasoning and hidden tool-call text.
 *
 * Servers without a reasoning parser send thinking inline as <think>…</think>, and servers
 * without a tool parser send <tool_call>{json}</tool_call>. Tags can be cut across chunks,
 * so text that could be the start of a tag is held back until we know.
 */
export class ContentSplitter {
  private buf = '';
  private mode: 'text' | 'think' | 'tool' = 'text';
  private seenText = false;
  /** Raw text of every <tool_call> block, for parseTextToolCalls. */
  toolText = '';

  constructor(
    private onText: (s: string) => void,
    private onReasoning: (s: string) => void,
  ) {}

  push(chunk: string): void {
    this.buf += chunk;
    this.drain(false);
  }

  end(): void {
    this.drain(true);
  }

  private drain(final: boolean): void {
    for (;;) {
      if (this.mode === 'text') {
        const open = this.findTag(['<think>', '<tool_call>']);
        if (open) {
          this.emitText(this.buf.slice(0, open.index));
          this.buf = this.buf.slice(open.index + open.tag.length);
          this.mode = open.tag === '<think>' ? 'think' : 'tool';
          if (this.mode === 'tool') this.toolText += '<tool_call>';
          continue;
        }
        // Some templates open the think block in the prompt, so only "</think>" arrives.
        const close = this.buf.indexOf('</think>');
        if (close >= 0 && !this.seenText) {
          this.onReasoning(this.buf.slice(0, close));
          this.buf = this.buf.slice(close + '</think>'.length);
          continue;
        }
        const keep = final ? 0 : partialTagLength(this.buf, ['<think>', '<tool_call>', '</think>']);
        this.emitText(this.buf.slice(0, this.buf.length - keep));
        this.buf = this.buf.slice(this.buf.length - keep);
        return;
      }
      const closeTag = this.mode === 'think' ? '</think>' : '</tool_call>';
      const idx = this.buf.indexOf(closeTag);
      if (idx >= 0) {
        this.emitInner(this.buf.slice(0, idx));
        if (this.mode === 'tool') this.toolText += closeTag;
        this.buf = this.buf.slice(idx + closeTag.length);
        this.mode = 'text';
        continue;
      }
      const keep = final ? 0 : partialTagLength(this.buf, [closeTag]);
      this.emitInner(this.buf.slice(0, this.buf.length - keep));
      this.buf = this.buf.slice(this.buf.length - keep);
      return;
    }
  }

  private emitText(s: string): void {
    if (!s) return;
    if (!this.seenText && s.trim() === '') return; // drop leading blank lines after </think>
    this.seenText = true;
    this.onText(s);
  }

  private emitInner(s: string): void {
    if (!s) return;
    if (this.mode === 'think') this.onReasoning(s);
    else this.toolText += s;
  }

  private findTag(tags: string[]): { index: number; tag: string } | undefined {
    let best: { index: number; tag: string } | undefined;
    for (const tag of tags) {
      const i = this.buf.indexOf(tag);
      if (i >= 0 && (!best || i < best.index)) best = { index: i, tag };
    }
    return best;
  }
}

/** Length of the longest suffix of `s` that is a proper prefix of one of `tags`. */
export function partialTagLength(s: string, tags: string[]): number {
  let best = 0;
  for (const tag of tags) {
    for (let n = Math.min(tag.length - 1, s.length); n > best; n--) {
      if (s.endsWith(tag.slice(0, n))) {
        best = n;
        break;
      }
    }
  }
  return best;
}

let callCounter = 0;
export function newCallId(): string {
  callCounter += 1;
  return `call_${Date.now().toString(36)}_${callCounter}`;
}

/**
 * Parses tool calls a model wrote as text. Accepts the Hermes/Qwen format
 *   <tool_call>{"name": "Read", "arguments": {...}}</tool_call>
 * and the Qwen3-Coder XML format
 *   <tool_call><function=Read><parameter=file_path>x</parameter></function></tool_call>
 */
export function parseTextToolCalls(text: string): ToolCall[] {
  const calls: ToolCall[] = [];
  const re = /<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g;
  for (const m of text.matchAll(re)) {
    const body = m[1].trim();
    if (!body) continue;
    const fn = /<function=([^>\s]+)>([\s\S]*?)(?:<\/function>|$)/.exec(body);
    if (fn) {
      const args: Record<string, unknown> = {};
      for (const p of fn[2].matchAll(/<parameter=([^>\s]+)>([\s\S]*?)<\/parameter>/g)) {
        const raw = p[2].replace(/^\n/, '').replace(/\n$/, '');
        args[p[1]] = coerce(raw);
      }
      calls.push({ id: newCallId(), type: 'function', function: { name: fn[1], arguments: JSON.stringify(args) } });
      continue;
    }
    const obj = parseLooseJson(body);
    if (obj && typeof obj === 'object' && typeof (obj as { name?: unknown }).name === 'string') {
      const o = obj as { name: string; arguments?: unknown; parameters?: unknown };
      const args = o.arguments ?? o.parameters ?? {};
      calls.push({
        id: newCallId(),
        type: 'function',
        function: { name: o.name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
      });
    }
  }
  return calls;
}

function coerce(raw: string): unknown {
  const t = raw.trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try {
      return JSON.parse(t);
    } catch {
      /* keep as string */
    }
  }
  return raw;
}

/** JSON.parse that tolerates code fences and trailing junk, which small models often add. */
export function parseLooseJson(text: string): unknown {
  let t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try {
    return JSON.parse(t);
  } catch {
    /* try harder */
  }
  const start = t.indexOf('{');
  if (start < 0) return undefined;
  let depth = 0;
  let inStr = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      t = t.slice(start, i + 1);
      try {
        return JSON.parse(t);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** Tool-call arguments as an object, repairing the common ways local models break JSON. */
export function parseToolArguments(args: string): Record<string, unknown> {
  if (!args || !args.trim()) return {};
  const v = parseLooseJson(args);
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  throw new Error(`The tool arguments are not valid JSON: ${args.slice(0, 200)}`);
}
