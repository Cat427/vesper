// Conversations are saved as JSON lines in ~/.hearth/projects/<folder>/<id>.jsonl,
// one file per session, appended as the conversation goes. --continue picks the newest
// one for this folder; --resume shows a list.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hearthHome } from './config.js';
import type { Message } from './llm/types.js';
import { VERSION } from './version.js';

export type SessionEntry =
  | { type: 'meta'; id: string; cwd: string; created: string; version: string }
  | { type: 'message'; message: Message; ts: string }
  | { type: 'tool_result'; id: string; summary?: string; isError?: boolean }
  | { type: 'compact'; summary: string; ts: string }
  | { type: 'title'; title: string };

export function projectSessionsDir(cwd: string): string {
  const slug = path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');
  return path.join(hearthHome(), 'projects', slug);
}

export class Session {
  readonly id: string;
  readonly file: string;
  private started = false;

  constructor(
    public cwd: string,
    id?: string,
  ) {
    this.id = id ?? crypto.randomUUID();
    this.file = path.join(projectSessionsDir(cwd), `${this.id}.jsonl`);
    this.started = fs.existsSync(this.file);
  }

  private write(entry: SessionEntry): void {
    if (!this.started) {
      this.started = true;
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const meta: SessionEntry = { type: 'meta', id: this.id, cwd: this.cwd, created: new Date().toISOString(), version: VERSION };
      fs.appendFileSync(this.file, JSON.stringify(meta) + '\n');
    }
    fs.appendFileSync(this.file, JSON.stringify(entry) + '\n');
  }

  addMessage(message: Message): void {
    this.write({ type: 'message', message, ts: new Date().toISOString() });
  }

  addToolResult(id: string, summary: string | undefined, isError: boolean | undefined): void {
    this.write({ type: 'tool_result', id, summary, isError });
  }

  addCompact(summary: string): void {
    this.write({ type: 'compact', summary, ts: new Date().toISOString() });
  }

  setTitle(title: string): void {
    this.write({ type: 'title', title });
  }
}

export interface LoadedSession {
  id: string;
  messages: Message[];
  /** All messages ever, for showing the transcript (compaction drops old ones from `messages`). */
  transcript: Message[];
  toolResults: Map<string, { summary?: string; isError?: boolean }>;
  title?: string;
}

export function loadSession(file: string): LoadedSession {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  let id = path.basename(file, '.jsonl');
  let messages: Message[] = [];
  const transcript: Message[] = [];
  const toolResults = new Map<string, { summary?: string; isError?: boolean }>();
  let title: string | undefined;
  for (const line of lines) {
    let e: SessionEntry;
    try {
      e = JSON.parse(line);
    } catch {
      continue; // a torn last line after a crash
    }
    if (e.type === 'meta') id = e.id;
    else if (e.type === 'message') {
      messages.push(e.message);
      transcript.push(e.message);
    } else if (e.type === 'tool_result') toolResults.set(e.id, { summary: e.summary, isError: e.isError });
    else if (e.type === 'compact') messages = [compactMessage(e.summary)];
    else if (e.type === 'title') title = e.title;
  }
  return { id, messages: repairMessages(messages), transcript, toolResults, title };
}

export function compactMessage(summary: string): Message {
  return {
    role: 'user',
    content: `This conversation was compacted to save space. Summary of everything so far:\n\n${summary}\n\nContinue from here.`,
  };
}

/** If the session ended mid-turn, answer dangling tool calls so the history is valid again. */
export function repairMessages(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    out.push(m);
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const answered = new Set<string>();
      let j = i + 1;
      while (j < messages.length && messages[j].role === 'tool') {
        answered.add((messages[j] as { tool_call_id: string }).tool_call_id);
        out.push(messages[j]);
        j++;
      }
      for (const c of m.tool_calls) {
        if (!answered.has(c.id)) out.push({ role: 'tool', tool_call_id: c.id, content: 'The session ended before this tool ran.' });
      }
      i = j - 1;
    }
  }
  return out;
}

export interface SessionInfo {
  id: string;
  file: string;
  modified: Date;
  title: string;
  messageCount: number;
}

export function listSessions(cwd: string): SessionInfo[] {
  const dir = projectSessionsDir(cwd);
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return [];
  }
  const out: SessionInfo[] = [];
  for (const f of files) {
    const file = path.join(dir, f);
    try {
      const st = fs.statSync(file);
      const text = fs.readFileSync(file, 'utf8');
      let title = '';
      let firstPrompt = '';
      let count = 0;
      for (const line of text.split('\n')) {
        if (!line) continue;
        try {
          const e = JSON.parse(line) as SessionEntry;
          if (e.type === 'title') title = e.title;
          if (e.type === 'message') {
            count++;
            if (!firstPrompt && e.message.role === 'user') firstPrompt = e.message.content;
          }
        } catch {
          /* skip */
        }
      }
      if (!count) continue;
      out.push({
        id: path.basename(f, '.jsonl'),
        file,
        modified: st.mtime,
        title: (title || firstPrompt || '(empty)').replace(/\s+/g, ' ').slice(0, 100),
        messageCount: count,
      });
    } catch {
      /* unreadable */
    }
  }
  return out.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

export function findSession(cwd: string, idOrPrefix: string): SessionInfo | undefined {
  return listSessions(cwd).find((s) => s.id === idOrPrefix || s.id.startsWith(idOrPrefix));
}
