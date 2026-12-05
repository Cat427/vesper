// A tiny OpenAI-compatible server that plays back scripted replies, for tests.
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export type Reply =
  | {
      text?: string;
      reasoning?: string;
      toolCalls?: { name: string; args: Record<string, unknown> }[];
      usage?: { prompt_tokens: number; completion_tokens: number };
      /** Milliseconds between streamed chunks, to test slow models. */
      delayMs?: number;
    }
  | { status: number; body: string };

export interface FakeServer {
  url: string;
  requests: Record<string, unknown>[];
  close(): Promise<void>;
}

export async function startFakeServer(replies: Reply[] | ((req: Record<string, unknown>) => Reply)): Promise<FakeServer> {
  const requests: Record<string, unknown>[] = [];
  let i = 0;
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'fake-model' }] }));
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      requests.push(parsed);
      const reply = typeof replies === 'function' ? replies(parsed) : (replies[i++] ?? { text: '(no more scripted replies)' });
      if ('status' in reply) {
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(reply.body);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta: Record<string, unknown>, finish: string | null = null) =>
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      const pause = () => (reply.delayMs ? new Promise((r) => setTimeout(r, reply.delayMs)) : undefined);
      let closed = false;
      res.on('close', () => (closed = true));
      for (const piece of chunks(reply.reasoning ?? '', 7)) {
        if (closed) return;
        send({ reasoning_content: piece });
        await pause();
      }
      for (const piece of chunks(reply.text ?? '', 5)) {
        if (closed) return;
        send({ content: piece });
        await pause();
      }
      (reply.toolCalls ?? []).forEach((c, idx) => {
        const args = JSON.stringify(c.args);
        send({ tool_calls: [{ index: idx, id: `call_${idx}_${i}`, type: 'function', function: { name: c.name, arguments: '' } }] });
        for (const piece of chunks(args, 9)) send({ tool_calls: [{ index: idx, function: { arguments: piece } }] });
      });
      send({}, reply.toolCalls?.length ? 'tool_calls' : 'stop');
      if (reply.usage) res.write(`data: ${JSON.stringify({ choices: [], usage: reply.usage })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

function chunks(s: string, n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n));
  return out;
}
