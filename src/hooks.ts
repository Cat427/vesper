// Hooks run your own shell commands at points in the agent's work.
//
// Each hook gets a JSON object on stdin (event name, session id, tool name and input, …).
//   exit 0  -> carry on. For UserPromptSubmit and SessionStart, stdout is added as context.
//   exit 2  -> block. stderr is shown to the model (PreToolUse) or the user (UserPromptSubmit).
//   other   -> a warning is shown, work carries on.
// A hook may also print JSON: {"decision":"block","reason":"…"} or, for PreToolUse,
// {"permissionDecision":"allow"|"deny"|"ask","reason":"…"}.
import { spawn } from 'node:child_process';
import type { HookEvent, HooksConfig } from './config.js';

export interface HookOutcome {
  blocked: boolean;
  reason?: string;
  /** Extra text for the model (UserPromptSubmit / SessionStart / PostToolUse). */
  context?: string;
  permission?: 'allow' | 'deny' | 'ask';
  warnings: string[];
}

export function matches(matcher: string | undefined, toolName: string | undefined): boolean {
  if (!matcher || matcher === '*' || toolName === undefined) return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(toolName);
  } catch {
    return matcher === toolName;
  }
}

export class Hooks {
  constructor(
    private config: HooksConfig,
    private cwd: string,
    private sessionId: () => string,
  ) {}

  has(event: HookEvent): boolean {
    return (this.config[event]?.length ?? 0) > 0;
  }

  list(): { event: HookEvent; matcher: string; command: string }[] {
    const out: { event: HookEvent; matcher: string; command: string }[] = [];
    for (const [event, matchers] of Object.entries(this.config) as [HookEvent, NonNullable<HooksConfig[HookEvent]>][]) {
      for (const m of matchers ?? []) for (const h of m.hooks) out.push({ event, matcher: m.matcher ?? '*', command: h.command });
    }
    return out;
  }

  async run(event: HookEvent, payload: Record<string, unknown>, toolName?: string): Promise<HookOutcome> {
    const outcome: HookOutcome = { blocked: false, warnings: [] };
    const matchers = (this.config[event] ?? []).filter((m) => matches(m.matcher, toolName));
    const contexts: string[] = [];
    for (const m of matchers) {
      for (const h of m.hooks) {
        if (h.type !== 'command' || !h.command) continue;
        const input = JSON.stringify({ hook_event_name: event, session_id: this.sessionId(), cwd: this.cwd, ...payload });
        const r = await runHook(h.command, input, this.cwd, (h.timeout ?? 60) * 1000);
        const parsed = tryJson(r.stdout);
        if (r.code === 2) {
          outcome.blocked = true;
          outcome.reason = r.stderr.trim() || r.stdout.trim() || `Blocked by hook: ${h.command}`;
        } else if (r.code !== 0) {
          outcome.warnings.push(`Hook "${h.command}" failed (exit ${r.code}): ${r.stderr.trim().slice(0, 300)}`);
        } else if (parsed) {
          if (parsed.decision === 'block') {
            outcome.blocked = true;
            outcome.reason = String(parsed.reason ?? 'Blocked by hook');
          }
          const pd = parsed.permissionDecision ?? (parsed.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision;
          if (pd === 'allow' || pd === 'deny' || pd === 'ask') {
            outcome.permission = pd;
            if (pd === 'deny') outcome.reason = String(parsed.reason ?? parsed.permissionDecisionReason ?? 'Denied by hook');
          }
          if (typeof parsed.additionalContext === 'string') contexts.push(parsed.additionalContext);
        } else if (r.stdout.trim() && (event === 'UserPromptSubmit' || event === 'SessionStart' || event === 'PostToolUse')) {
          contexts.push(r.stdout.trim());
        }
        if (outcome.blocked) break;
      }
      if (outcome.blocked) break;
    }
    if (contexts.length) outcome.context = contexts.join('\n');
    return outcome;
  }
}

function tryJson(s: string): Record<string, unknown> | undefined {
  const t = s.trim();
  if (!t.startsWith('{')) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

function runHook(command: string, input: string, cwd: string, timeout: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.env.SHELL?.endsWith('fish') ? '/bin/sh' : process.env.SHELL || '/bin/sh', ['-c', command], {
      cwd,
      env: { ...process.env, HEARTH_PROJECT_DIR: cwd },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b: Buffer) => (stdout += b));
    child.stderr.on('data', (b: Buffer) => (stderr += b));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: String(e) });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
