import fs from 'node:fs';
import path from 'node:path';
import { Box, Static, Text, useApp, useBoxMetrics, useInput, useStdout, useWindowSize } from 'ink';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import wrapAnsi from 'wrap-ansi';
import type { Agent, PermissionAnswer, PermissionRequest } from '../agent/agent.js';
import { askBtw } from '../agent/btw.js';
import { loadMemory } from '../agent/prompt.js';
import type { CommandContext, UsageStats } from '../commands.js';
import { allCommands, findCommand } from '../commands.js';
import type { PermissionMode, ThinkingLevel } from '../config.js';
import { PERMISSION_MODES } from '../config.js';
import { expandCommand } from '../custom-commands.js';
import type { Hooks } from '../hooks.js';
import { ServerUnreachableError } from '../llm/client.js';
import type { McpManager } from '../mcp.js';
import { MODE_LABELS } from '../permissions.js';
import type { Extensions } from '../plugins.js';
import { Session, loadSession } from '../session.js';
import { exec } from '../tools/bash.js';
import type { TodoItem } from '../tools/types.js';
import { truncateMiddle } from '../tools/util.js';
import type { EditState } from './editor.js';
import type { Item } from './items.js';
import { ItemView, Todos, formatDuration, itemId } from './items.js';
import { renderMarkdown, splitFinishedBlocks } from './markdown.js';
import { PermissionPrompt, PlanPrompt } from './PermissionPrompt.js';
import type { SpecialKey, Suggestion } from './PromptInput.js';
import { PromptInput } from './PromptInput.js';
import type { Option } from './Select.js';
import { Select } from './Select.js';
import { FileIndex, appendHistory, transcriptToItems } from './support.js';
import { pickTagline } from './taglines.js';
import type { Activity, BuddyEvent } from './Buddy.js';
import { BUDDY_MIN_WIDTH, SLEEP_AFTER_MS } from './Buddy.js';
import type { MouseEvent, Pos, Selection } from './selection.js';
import { copyToClipboard, isEmpty, selectedText, wordAt } from './selection.js';
import { ScreenHighlight, currentFrame, onFrame } from './screen.js';
import type { ViewGeometry } from './Transcript.js';
import { LineCache, Viewport, setMouse, useMouse } from './Transcript.js';
import { SPINNER_FRAMES, TIPS, VERBS, theme } from './theme.js';

export interface AppProps {
  agent: Agent;
  cwd: string;
  trusted: boolean;
  extensions: Extensions;
  mcp: McpManager;
  hooks: Hooks;
  settingsSources: string[];
  initialItems: Item[];
  initialPrompt?: string;
  history: string[];
  allowYolo: boolean;
  /** Take over the whole terminal (alternate screen) with its own scrolling. */
  fullscreen: boolean;
  clearInk(): void;
  onExit(): void;
}

interface LiveTool {
  id: string;
  label: string;
  progress: string;
}

interface Picker {
  title: string;
  options: Option<unknown>[];
  initial?: number;
  resolve(v: unknown): void;
}

export function App(props: AppProps): React.ReactElement {
  const { agent, cwd } = props;
  const app = useApp();
  const { stdout } = useStdout();
  const { columns, rows } = useWindowSize();
  const width = Math.max(20, columns);

  const [items, setItems] = useState<Item[]>(props.initialItems);
  const [staticKey, setStaticKey] = useState(0);
  const [input, setInput] = useState<EditState>({ text: '', cursor: 0 });
  const [busy, setBusy] = useState(false);
  const [liveText, setLiveText] = useState('');
  const [liveReasoning, setLiveReasoning] = useState('');
  const [tools, setTools] = useState<LiveTool[]>([]);
  const [preparing, setPreparing] = useState<string>();
  const [status, setStatus] = useState<string>();
  const [permission, setPermission] = useState<{ req: PermissionRequest; resolve(a: PermissionAnswer): void }>();
  const [plan, setPlan] = useState<{ plan: string; resolve(a: 'acceptEdits' | 'default' | 'reject'): void }>();
  const [picker, setPicker] = useState<Picker>();
  const [mode, setModeState] = useState<PermissionMode>(agent.permissions.mode);
  const [thinking, setThinkingState] = useState<ThinkingLevel>(agent.thinking);
  const [model, setModelState] = useState(agent.settings.model ?? '');
  const [contextTokens, setContextTokens] = useState(agent.contextTokens);
  const [todos, setTodos] = useState<TodoItem[]>([]);
  const [showTodos, setShowTodos] = useState(true);
  const [showThinking, setShowThinking] = useState(agent.settings.showThinking);
  const [queue, setQueue] = useState<string[]>([]);
  const [hint, setHint] = useState<string>();
  const [history, setHistory] = useState(props.history);
  const [customStatus, setCustomStatus] = useState<string>();
  const [btw, setBtw] = useState<{ question: string; answer: string; done: boolean; error?: string }>();
  const btwAbort = useRef<AbortController | undefined>(undefined);
  const btwOpen = useRef(false);
  // Full-screen scrolling: lines scrolled up from the bottom.
  const [offset, setOffset] = useState(0);
  const offsetRef = useRef(0);
  offsetRef.current = offset;
  const lineCache = useMemo(() => new LineCache(), []);
  const viewportRef = useRef(null);
  const viewport = useBoxMetrics(viewportRef);
  const [suspended, setSuspended] = useState(false);
  // The star on the input box: a short reaction to the last thing that happened, and when.
  const [buddyEvent, setBuddyEvent] = useState<{ kind: BuddyEvent; at: number } | undefined>(() => ({ kind: 'hello', at: Date.now() }));
  const [lastActive, setLastActive] = useState(() => Date.now());
  const lastActiveRef = useRef(lastActive);
  const react = useCallback((kind: BuddyEvent) => setBuddyEvent({ kind, at: Date.now() }), []);

  const pending = useRef('');
  const askedWhy = useRef<{ label: string; why: string } | undefined>(undefined);
  const firstBlock = useRef(true);
  const reasoning = useRef('');
  const reasoningStart = useRef<number | undefined>(undefined);
  const showThinkingRef = useRef(showThinking);
  const turnStart = useRef(0);
  const outChars = useRef(0);
  const queueRef = useRef<string[]>([]);
  const busyRef = useRef(false);
  const usage = useRef<UsageStats>({ promptTokens: 0, completionTokens: 0, requests: 0, generatingMs: 0 });
  const escAt = useRef(0);
  const ctrlCAt = useRef(0);
  const files = useMemo(() => new FileIndex(cwd), [cwd]);

  const add = useCallback((...more: Item[]) => setItems((xs) => [...xs, ...more]), []);
  const notice = useCallback((level: 'info' | 'warn' | 'error', text: string) => add({ kind: 'notice', id: itemId(), level, text }), [add]);

  const flashHint = useCallback((text: string) => {
    setHint(text);
    setTimeout(() => setHint((h) => (h === text ? undefined : h)), 2500);
  }, []);

  // ------------------------------------------------------------ streaming into the transcript

  const finishThinking = useCallback(() => {
    if (!reasoning.current.trim()) {
      reasoning.current = '';
      reasoningStart.current = undefined;
      return;
    }
    add({ kind: 'thinking', id: itemId(), text: reasoning.current, ms: Date.now() - (reasoningStart.current ?? Date.now()), show: showThinkingRef.current });
    reasoning.current = '';
    reasoningStart.current = undefined;
    setLiveReasoning('');
  }, [add]);

  const flushText = useCallback(() => {
    const text = pending.current.trim();
    if (text) {
      add({ kind: 'assistant', id: itemId(), text: pending.current.trimEnd().replace(/^\n+/, ''), first: firstBlock.current });
      firstBlock.current = false;
    }
    pending.current = '';
    setLiveText('');
  }, [add]);

  useEffect(() => {
    const ev = agent.events;
    ev.onText = (delta) => {
      finishThinking();
      setPreparing(undefined);
      outChars.current += delta.length;
      pending.current += delta;
      // Print finished paragraphs/blocks for good; only the unfinished tail stays live.
      const [done, rest] = splitFinishedBlocks(pending.current);
      if (done.trim()) {
        add({ kind: 'assistant', id: itemId(), text: done.trimEnd().replace(/^\n+/, ''), first: firstBlock.current });
        firstBlock.current = false;
        pending.current = rest;
      }
      setLiveText(pending.current);
    };
    ev.onReasoning = (delta) => {
      reasoningStart.current ??= Date.now();
      reasoning.current += delta;
      outChars.current += delta.length;
      setLiveReasoning(reasoning.current);
    };
    ev.onAssistantDone = (info) => {
      finishThinking();
      flushText();
      firstBlock.current = true;
      const u = usage.current;
      u.requests += 1;
      u.generatingMs += info.ms;
      u.promptTokens += info.usage?.prompt_tokens ?? 0;
      u.completionTokens += info.usage?.completion_tokens ?? Math.ceil((info.text.length + info.reasoning.length) / 3.5);
    };
    ev.onToolPreparing = (name) => setPreparing(name);
    ev.onToolStart = (call) => {
      setPreparing(undefined);
      setTools((ts) => [...ts, { id: call.id, label: call.label, progress: '' }]);
    };
    ev.onToolProgress = (id, text) =>
      setTools((ts) => ts.map((t) => (t.id === id ? { ...t, progress: (t.progress + text).split('\n').slice(-4).join('\n').slice(-1000) } : t)));
    ev.onToolEnd = (call, r) => {
      setPreparing(undefined);
      setTools((ts) => ts.filter((t) => t.id !== call.id));
      const status = r.denied ? 'denied' : r.isError ? 'error' : 'ok';
      const display = call.name === 'TodoWrite' ? undefined : r.display;
      // Keep the reason Vesper asked (e.g. "Deletes files") with the command, so it can be read and copied later.
      const asked = askedWhy.current;
      askedWhy.current = undefined;
      const warning = asked && asked.label === call.label ? asked.why : undefined;
      add({ kind: 'tool', id: itemId(), label: call.label, status, summary: r.summary ?? (r.isError ? r.output.split('\n')[0].slice(0, 200) : undefined), display, warning });
    };
    ev.onNotice = notice;
    ev.onUsage = (n) => setContextTokens(n);
    ev.onTodos = (t) => setTodos(t);
    ev.onModeChange = (m) => setModeState(m);
    ev.onStatus = (s) => setStatus(s);
    ev.askPermission = (req) =>
      new Promise((resolve) => {
        finishThinking();
        flushText();
        const why = req.warning ?? req.reason;
        askedWhy.current = why ? { label: req.label, why } : undefined;
        setPermission({ req, resolve });
      });
    ev.approvePlan = (planText) =>
      new Promise((resolve) => {
        add({ kind: 'output', id: itemId(), text: `**Plan**\n\n${planText}`, markdown: true });
        setPlan({ plan: planText, resolve });
      });
  }, [agent, add, notice, finishThinking, flushText]);

  // ------------------------------------------------------------ running prompts

  const runPrompt = useCallback(
    async (text: string, display?: string) => {
      add({ kind: 'user', id: itemId(), text: display ?? text });
      busyRef.current = true;
      setBusy(true);
      turnStart.current = Date.now();
      outChars.current = 0;
      firstBlock.current = true;
      let outcome: BuddyEvent = 'done';
      try {
        await agent.runTurn(text);
      } catch (e) {
        const err = e as Error;
        outcome = err.name === 'AbortError' ? 'interrupted' : 'oops';
        finishThinking();
        flushText();
        if (err.name === 'AbortError') notice('warn', 'Interrupted');
        else if (e instanceof ServerUnreachableError)
          notice('error', `${err.message}\nIs it running? /doctor can help.`);
        else notice('error', err.message);
      } finally {
        finishThinking();
        flushText();
        setTools([]);
        setPreparing(undefined);
        setPermission(undefined);
        setPlan(undefined);
        busyRef.current = false;
        setBusy(false);
        react(outcome);
      }
      const next = queueRef.current.shift();
      setQueue([...queueRef.current]);
      if (next !== undefined) void submitRef.current(next);
    },
    [agent, add, notice, finishThinking, flushText, react],
  );

  const pick = useCallback(<T,>(title: string, options: Option<T>[], initial?: number) => {
    return new Promise<T | undefined>((resolve) => {
      setPicker({ title, options: options as Option<unknown>[], initial, resolve: resolve as (v: unknown) => void });
    });
  }, []);

  const exit = useCallback(() => {
    setMouse(false);
    agent.interrupt();
    void props.mcp.closeAll();
    app.exit();
    props.onExit();
  }, [agent, app, props]);

  const resetScreen = useCallback(
    (newItems: Item[]) => {
      setOffset(0);
      if (props.fullscreen) {
        setItems(newItems);
        return;
      }
      props.clearInk();
      stdout.write('\x1b[2J\x1b[3J\x1b[H');
      setItems(newItems);
      setStaticKey((k) => k + 1);
    },
    [props, stdout],
  );

  const askSide = useCallback(
    (question: string) => {
      const q = question.trim();
      if (!q) {
        notice('info', 'Usage: /btw <question>');
        return;
      }
      btwAbort.current?.abort();
      const ac = new AbortController();
      btwAbort.current = ac;
      btwOpen.current = true;
      setBtw({ question: q, answer: '', done: false });
      askBtw(agent.client, agent.messages, q, agent.settings.contextWindow, (t) => {
        if (!ac.signal.aborted) setBtw((b) => (b ? { ...b, answer: b.answer + t } : b));
      }, ac.signal)
        .then(() => {
          if (!ac.signal.aborted) setBtw((b) => (b ? { ...b, done: true } : b));
        })
        .catch((e: Error) => {
          if (!ac.signal.aborted) setBtw((b) => (b ? { ...b, done: true, error: e.message } : b));
        });
    },
    [agent, notice],
  );

  const closeBtw = useCallback(() => {
    btwAbort.current?.abort();
    btwAbort.current = undefined;
    btwOpen.current = false;
    setBtw(undefined);
  }, []);

  const commandContext = useCallback(
    (args: string): CommandContext => ({
      agent,
      cwd,
      args,
      trusted: props.trusted,
      extensions: props.extensions,
      mcp: props.mcp,
      hooks: props.hooks,
      memory: loadMemory(cwd),
      settingsSources: props.settingsSources,
      usage: usage.current,
      print: (text, markdown) => add({ kind: 'output', id: itemId(), text, markdown }),
      notice,
      pick,
      submit: (prompt, display) => void runPrompt(prompt, display),
      clearConversation: () => {
        agent.clear();
        agent.session = new Session(cwd);
        setTodos([]);
        resetScreen(freshBanner(items));
        notice('info', 'New conversation. /resume brings back the old one.');
      },
      resume: (file) => {
        const s = loadSession(file);
        agent.clear();
        agent.loadMessages(s.messages);
        agent.session = new Session(cwd, s.id);
        resetScreen([...freshBanner(items), ...transcriptToItems(s.transcript, s.toolResults, agent.tools)]);
        notice('info', 'Resumed');
      },
      setThinking: (level) => {
        agent.thinking = level;
        setThinkingState(level);
      },
      setMode: (m) => {
        agent.setMode(m);
        setModeState(m);
      },
      setModel: (m) => {
        agent.settings.model = m;
        agent.refreshSystemPrompt();
        setModelState(m);
      },
      reloadMemory: () => agent.refreshSystemPrompt(),
      suspend: async (fn) => {
        // Stop listening for the mouse while another program (the editor) has the terminal.
        setSuspended(true);
        await new Promise((r) => setTimeout(r, 20));
        try {
          await app.suspendTerminal(fn);
        } finally {
          setSuspended(false);
        }
      },
      btw: askSide,
      exit,
    }),
    [agent, cwd, props, add, notice, pick, runPrompt, resetScreen, items, exit, app, askSide],
  );

  const submit = useCallback(
    async (raw: string) => {
      const text = raw.trimEnd();
      if (!text.trim()) return;
      setInput({ text: '', cursor: 0 });
      setOffset(0);
      if (history[history.length - 1] !== text) {
        setHistory((h) => [...h, text]);
        appendHistory(cwd, text);
      }
      // /btw runs right away, even while the agent works, and stays out of the conversation.
      const side = /^\/btw(?:\s+([\s\S]*))?$/.exec(text);
      if (side) {
        askSide(side[1] ?? '');
        return;
      }
      if (busyRef.current) {
        queueRef.current.push(text);
        setQueue([...queueRef.current]);
        return;
      }
      if (text.startsWith('/')) {
        const [, name, args = ''] = /^\/(\S+)\s*([\s\S]*)$/.exec(text) ?? [];
        const builtin = findCommand(name ?? '');
        if (builtin) {
          add({ kind: 'user', id: itemId(), text });
          try {
            busyRef.current = true;
            setBusy(true);
            turnStart.current = Date.now();
            await builtin.run(commandContext(args));
          } catch (e) {
            notice('error', (e as Error).message);
          } finally {
            busyRef.current = false;
            setBusy(false);
            setStatus(undefined);
          }
          return;
        }
        const custom = props.extensions.commands.find((c) => c.name === name);
        if (custom) {
          const prompt = await expandCommand(custom, args, cwd, props.trusted || custom.source === 'user' || custom.source.startsWith('plugin:'));
          return runPrompt(prompt, text);
        }
        notice('warn', `Unknown command /${name}`);
        return;
      }
      if (text.startsWith('!')) {
        const cmd = text.slice(1).trim();
        if (!cmd) return;
        busyRef.current = true;
        setBusy(true);
        turnStart.current = Date.now();
        const r = await exec(cmd, { cwd: agent.ctx.shellCwd, env: agent.settings.env, timeout: 600_000 });
        busyRef.current = false;
        setBusy(false);
        const out = truncateMiddle(r.stdout, 20_000);
        add({ kind: 'bash', id: itemId(), command: cmd, output: out, code: r.code });
        agent.addContext(`<bash-input>${cmd}</bash-input>\n<bash-output exit="${r.code}">\n${out}\n</bash-output>\n(The user ran this command themselves; this is for your information.)`);
        return;
      }
      if (text.startsWith('#') && !text.startsWith('##')) {
        const note = text.slice(1).trim();
        const file = path.join(cwd, 'AGENTS.md');
        const prefix = fs.existsSync(file) ? (fs.readFileSync(file, 'utf8').endsWith('\n') ? '' : '\n') : '# Notes for coding agents\n\n';
        fs.appendFileSync(file, `${prefix}- ${note}\n`);
        agent.note(`The user added this note to AGENTS.md; follow it: ${note}`);
        notice('info', `Saved to ${file}`);
        return;
      }
      return runPrompt(text);
    },
    [agent, cwd, history, props, add, notice, runPrompt, commandContext],
  );
  const submitRef = useRef(submit);
  submitRef.current = submit;

  // First prompt from the command line.
  useEffect(() => {
    if (props.initialPrompt) void submitRef.current(props.initialPrompt);
    if (!agent.settings.model) {
      agent.client
        .resolveModel()
        .then((m) => {
          setModelState(m);
          agent.refreshSystemPrompt();
        })
        .catch(() => {
          /* reported on first use */
        });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Custom status line command.
  useEffect(() => {
    const cmd = agent.settings.statusLine?.command;
    if (!cmd) return;
    let stop = false;
    const tick = async () => {
      const input = JSON.stringify({ model, cwd, session_id: agent.session.id, mode, thinking, context_tokens: contextTokens, context_window: agent.settings.contextWindow });
      const r = await exec(`printf '%s' '${input.replace(/'/g, "'\\''")}' | ${cmd}`, { cwd, timeout: 5000 });
      if (!stop) setCustomStatus(r.stdout.split('\n')[0]?.trim() || undefined);
    };
    void tick();
    const t = setInterval(tick, 10_000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [agent, cwd, model, mode, thinking, contextTokens]);

  // When the width changes, terminals re-wrap old lines and the live area can't be erased
  // cleanly any more. Clear the screen and print the conversation again at the new width.
  const lastWidth = useRef(columns);
  useEffect(() => {
    if (columns === lastWidth.current) return;
    if (props.fullscreen) {
      lastWidth.current = columns; // the alternate screen is redrawn whole; lines re-render at the new width
      return;
    }
    const t = setTimeout(() => {
      lastWidth.current = columns;
      props.clearInk();
      stdout.write('\x1b[2J\x1b[3J\x1b[H');
      setStaticKey((k) => k + 1);
    }, 150);
    return () => clearTimeout(t);
  }, [columns, props, stdout]);

  // ------------------------------------------------------------ keys

  const onSpecialKey = useCallback(
    (key: SpecialKey) => {
      const now = Date.now();
      switch (key) {
        case 'escape':
          if (selectionRef.current || screenSelRef.current) {
            setSelection(undefined);
            setScreenSel(undefined);
            return;
          }
          // Esc closes a /btw answer first, without stopping the main task.
          if (btwOpen.current) {
            closeBtw();
            return;
          }
          if (busyRef.current) {
            agent.interrupt();
            return;
          }
          if (input.text) {
            if (now - escAt.current < 800) setInput({ text: '', cursor: 0 });
            else flashHint('Esc again to clear');
            escAt.current = now;
          }
          return;
        case 'ctrlC':
          if (busyRef.current) {
            agent.interrupt();
            return;
          }
          if (input.text) {
            setInput({ text: '', cursor: 0 });
            return;
          }
          if (now - ctrlCAt.current < 2000) return exit();
          ctrlCAt.current = now;
          flashHint('Ctrl+C again to quit');
          return;
        case 'ctrlD':
          return exit();
        case 'shiftTab': {
          const modes: PermissionMode[] = props.allowYolo ? [...PERMISSION_MODES, 'yolo'] : PERMISSION_MODES;
          const next = modes[(modes.indexOf(agent.permissions.mode) + 1) % modes.length];
          agent.setMode(next);
          setModeState(next);
          return;
        }
        case 'ctrlO': {
          const v = !showThinkingRef.current;
          showThinkingRef.current = v;
          setShowThinking(v);
          flashHint(v ? 'Thinking shown' : 'Thinking hidden');
          return;
        }
        case 'ctrlT':
          setShowTodos((v) => !v);
          return;
        case 'ctrlL':
          if (props.fullscreen) {
            setOffset(0);
            return;
          }
          setItems((xs) => {
            props.clearInk();
            stdout.write('\x1b[2J\x1b[3J\x1b[H');
            setStaticKey((k) => k + 1);
            return xs;
          });
          return;
      }
    },
    [agent, input.text, exit, flashHint, props, stdout],
  );

  const commands = useMemo(() => allCommands(props.extensions.commands), [props.extensions.commands]);
  const getSuggestions = useCallback(
    (s: EditState): { start: number; items: Suggestion[] } | undefined => {
      if (s.text.startsWith('/') && !/\s/.test(s.text.slice(0, s.cursor))) {
        const q = s.text.slice(1, s.cursor).toLowerCase();
        const matches = commands
          .filter((c) => c.name.startsWith(q) || c.aliases?.some((a) => a.startsWith(q)) || (q.length > 1 && c.name.includes(q)))
          .sort((a, b) => Number(!a.name.startsWith(q)) - Number(!b.name.startsWith(q)));
        if (!matches.length || (matches.length === 1 && matches[0].name === q)) return undefined;
        return {
          start: 0,
          items: matches.map((c) => ({ value: '/' + c.name, label: '/' + c.name + (c.argHint ? ' ' + c.argHint : ''), description: c.description, kind: 'command' })),
        };
      }
      let i = s.cursor;
      while (i > 0 && !/\s/.test(s.text[i - 1])) i--;
      const token = s.text.slice(i, s.cursor);
      if (token.startsWith('@')) {
        const found = files.search(token.slice(1));
        if (!found.length) return undefined;
        return { start: i, items: found.map((f) => ({ value: '@' + f, label: f, kind: 'file' })) };
      }
      return undefined;
    },
    [commands, files],
  );

  // ------------------------------------------------------------ layout

  // ------------------------------------------------------------ scrolling (full-screen)

  const scrollBy = useCallback((delta: number) => setOffset((o) => Math.max(0, o + delta)), []);
  // Selecting text with the mouse: drag to select, double-click for a word. Copied on release.
  const [selection, setSelection] = useState<Selection>();
  const selectionRef = useRef<Selection | undefined>(undefined);
  selectionRef.current = selection;
  const geometry = useRef<ViewGeometry | undefined>(undefined);
  // Where the current drag started; a ref because press and release can arrive in one chunk.
  const dragAnchor = useRef<Pos | undefined>(undefined);
  // Below the conversation (prompts, warnings, status) selection works on screen rows instead:
  // `line` counts from the bottom of Ink's last frame, and the highlight is painted over it.
  const [screenSel, setScreenSel] = useState<Selection>();
  const screenSelRef = useRef<Selection | undefined>(undefined);
  screenSelRef.current = screenSel;
  const screenAnchor = useRef<Pos | undefined>(undefined);
  const screenHighlight = useMemo(() => new ScreenHighlight(), []);
  useEffect(() => {
    if (!props.fullscreen) return;
    const paint = () => {
      const f = currentFrame();
      if (f) screenHighlight.paint(f, screenSelRef.current);
    };
    paint();
    return onFrame(paint);
  }, [props.fullscreen, screenHighlight, screenSel]);
  /** Rows above this belong to the conversation area. */
  const bottomStart = viewport.height;
  const screenPos = (e: MouseEvent, frame: string[]): Pos => {
    const row = Math.max(bottomStart, Math.min(frame.length - 1, e.y - 1));
    const col = e.y - 1 < bottomStart ? 0 : e.y - 1 >= frame.length ? width : Math.max(0, Math.min(width - 1, e.x - 1));
    return { line: frame.length - 1 - row, col };
  };
  const lastClick = useRef<{ at: number; pos: Pos } | undefined>(undefined);
  const posAt = (e: MouseEvent, clamp: boolean): Pos | undefined => {
    const g = geometry.current;
    if (!g || !g.rows) return undefined;
    let row = e.y - 1;
    let col = Math.max(0, Math.min(width - 1, e.x - 1));
    if (row < 0 || row >= g.rows) {
      if (!clamp) return undefined;
      // Dragged past the edge: select to the start of the top row or the end of the bottom row.
      col = row < 0 ? 0 : width;
      row = row < 0 ? 0 : g.rows - 1;
    }
    return { line: g.lines.length - 1 - (g.top + row), col };
  };
  const copySelection = (sel: Selection, lines = geometry.current?.lines) => {
    if (!lines) return;
    const text = selectedText(lines, sel);
    if (!text.trim()) return;
    copyToClipboard(text);
    flashHint(`Copied ${text.length} ${text.length === 1 ? 'character' : 'characters'}`);
  };
  useMouse(props.fullscreen && !suspended, (e) => {
    if (e.kind === 'wheel') return scrollBy(e.delta * 3);
    if (e.button !== 0) return;
    const frame = currentFrame();
    if (e.kind === 'press' && frame && e.y - 1 >= bottomStart) {
      // Below the conversation.
      setSelection(undefined);
      dragAnchor.current = undefined;
      const pos = screenPos(e, frame);
      const now = Date.now();
      const prev = lastClick.current;
      lastClick.current = { at: now, pos: { ...pos, line: -1 - pos.line } };
      if (prev && now - prev.at < 400 && prev.pos.line === -1 - pos.line && prev.pos.col === pos.col) {
        const [a, b] = wordAt(frame[frame.length - 1 - pos.line] ?? '', pos.col);
        const word = { anchor: { line: pos.line, col: a }, focus: { line: pos.line, col: b } };
        screenAnchor.current = undefined;
        setScreenSel(word);
        copySelection(word, frame);
        return;
      }
      screenAnchor.current = pos;
      setScreenSel({ anchor: pos, focus: pos });
      return;
    }
    if (screenAnchor.current && frame && (e.kind === 'drag' || e.kind === 'release')) {
      const sel = { anchor: screenAnchor.current, focus: screenPos(e, frame) };
      if (e.kind === 'drag') return setScreenSel(sel);
      screenAnchor.current = undefined;
      if (isEmpty(sel)) return setScreenSel(undefined);
      setScreenSel(sel);
      copySelection(sel, frame);
      return;
    }
    if (e.kind === 'press') {
      setScreenSel(undefined);
      const pos = posAt(e, false);
      if (!pos) return setSelection(undefined);
      const now = Date.now();
      const prev = lastClick.current;
      lastClick.current = { at: now, pos };
      if (prev && now - prev.at < 400 && prev.pos.line === pos.line && prev.pos.col === pos.col) {
        const g = geometry.current!;
        const [a, b] = wordAt(g.lines[g.lines.length - 1 - pos.line] ?? '', pos.col);
        const word = { anchor: { line: pos.line, col: a }, focus: { line: pos.line, col: b } };
        dragAnchor.current = undefined;
        setSelection(word);
        copySelection(word);
        return;
      }
      dragAnchor.current = pos;
      setSelection({ anchor: pos, focus: pos });
      return;
    }
    const anchor = dragAnchor.current;
    if (!anchor) return;
    if (e.kind === 'drag') {
      // Dragging past the top or bottom scrolls.
      const g = geometry.current;
      if (g && e.y <= 1) scrollBy(1);
      else if (g && e.y > g.rows) scrollBy(-1);
      const pos = posAt(e, true);
      if (pos) setSelection({ anchor, focus: pos });
      return;
    }
    if (e.kind === 'release') {
      dragAnchor.current = undefined;
      const pos = posAt(e, true);
      const sel = { anchor, focus: pos ?? anchor };
      if (isEmpty(sel)) return setSelection(undefined);
      setSelection(sel);
      copySelection(sel);
    }
  });
  useInput(
    (_input, key) => {
      const page = Math.max(1, viewport.height - 2);
      if (key.pageUp) scrollBy(page);
      else if (key.pageDown) scrollBy(-page);
    },
    { isActive: props.fullscreen },
  );
  // While scrolled up, new output must not move what you're reading.
  const seen = useRef(new Set(items.map((i) => i.id)));
  useEffect(() => {
    const fresh = items.filter((i) => !seen.current.has(i.id));
    for (const i of fresh) seen.current.add(i.id);
    if (!props.fullscreen || offsetRef.current === 0 || !fresh.length) return;
    // Deferred for the same reason as in Viewport: rendering lines needs a clean stack.
    const t = setTimeout(() => {
      const added = fresh.reduce((n, i) => n + lineCache.ensure(i, width).length, 0);
      setOffset((o) => (o > 0 ? o + added : o));
    }, 0);
    return () => clearTimeout(t);
  }, [items, props.fullscreen, lineCache, width]);

  const overlay = !!(permission || plan || picker);

  // Anything happening keeps the star awake; typing after a long quiet spell startles it.
  useEffect(() => {
    const now = Date.now();
    if (input.text && now - lastActiveRef.current > SLEEP_AFTER_MS) react('wake');
    lastActiveRef.current = now;
    setLastActive(now);
  }, [input.text, busy, items.length, overlay, react]);
  const activity: Activity = overlay
    ? 'alert'
    : busy
      ? tools.length || preparing
        ? 'working'
        : liveText.trim()
          ? 'talking'
          : 'thinking'
      : btw && !btw.done
        ? 'thinking'
        : input.text
          ? 'listening'
          : 'idle';
  const showBuddy = agent.settings.buddy && width >= BUDDY_MIN_WIDTH;
  const maxLiveRows = Math.max(4, rows - 10);
  const liveLines = useMemo(() => {
    if (!liveText.trim()) return [];
    const rendered = wrapAnsi(renderMarkdown(liveText, width - 2), width - 2, { hard: true, trim: false }).split('\n');
    // Leave room for the spinner + tip, running tools and an open /btw box.
    const btwRows = btw ? Math.max(4, Math.floor(maxLiveRows / 2)) + 4 : 0;
    return rendered.slice(-Math.max(3, maxLiveRows - 5 - tools.length * 2 - btwRows));
  }, [liveText, width, maxLiveRows, tools.length, btw]);

  const ctxPct = Math.round((contextTokens / agent.settings.contextWindow) * 100);
  const modeColor = { default: theme.dim, acceptEdits: theme.edits, plan: theme.plan, auto: theme.auto, yolo: theme.error }[mode];
  const modeText = mode === 'default' ? '? for shortcuts' : `${{ acceptEdits: '⏵⏵', plan: '⏸', auto: '◉', yolo: '⚠' }[mode]} ${MODE_LABELS[mode]} on`;

  const bottom = (
  <Box flexDirection="column" width={width}>
    {liveReasoning && !liveText ? <LiveThinking text={liveReasoning} start={reasoningStart.current} width={width} show={showThinking} /> : null}
    {liveLines.length ? (
      <Box flexDirection="row" marginTop={1}>
        <Text color={theme.accent}>{firstBlock.current ? '● ' : '  '}</Text>
        <Text>{liveLines.join('\n')}</Text>
      </Box>
    ) : null}
    {tools.map((t) => (
      <Box key={t.id} flexDirection="column" marginTop={1}>
        <Box flexDirection="row">
          <Spinner color={theme.accent} />
          <Text bold wrap="truncate-end">
            {' '}
            {t.label}
          </Text>
        </Box>
        {t.progress.trim() ? (
          <Box paddingLeft={5}>
            <Text color={theme.dim} wrap="truncate-end">
              {t.progress.trimEnd()}
            </Text>
          </Box>
        ) : null}
      </Box>
    ))}
    {permission ? (
      <PermissionPrompt
        req={permission.req}
        width={width}
        maxRows={maxLiveRows}
        onAnswer={(a) => {
          setPermission(undefined);
          permission.resolve(a);
        }}
      />
    ) : null}
    {plan ? (
      <PlanPrompt
        plan={plan.plan}
        width={width}
        maxRows={maxLiveRows}
        onAnswer={(a) => {
          setPlan(undefined);
          if (a !== 'reject') setModeState(a);
          plan.resolve(a);
        }}
      />
    ) : null}
    {picker ? (
      <Box flexDirection="column" borderStyle="round" borderColor={theme.accent} paddingX={1} marginTop={1}>
        <Text bold>{picker.title}</Text>
        <Box marginTop={1}>
          <Select
            options={picker.options}
            initial={picker.initial}
            limit={Math.max(3, Math.min(12, maxLiveRows - 6))}
            onSelect={(v) => {
              setPicker(undefined);
              picker.resolve(v);
            }}
            onCancel={() => {
              setPicker(undefined);
              picker.resolve(undefined);
            }}
          />
        </Box>
        <Text color={theme.dim}>↑↓ choose · Enter select · Esc cancel</Text>
      </Box>
    ) : null}
    {busy && !overlay ? (
      <Working start={turnStart.current} chars={outChars} status={status ?? (preparing ? `Writing ${preparing} call` : undefined)} />
    ) : null}
    {showTodos && todos.length && (busy || todos.some((t) => t.status !== 'completed')) ? (
      <Box marginTop={busy ? 0 : 1} paddingLeft={2} flexDirection="column">
        <Todos todos={todos} />
      </Box>
    ) : null}
    {btw ? <BtwBox btw={btw} width={width} maxRows={Math.max(4, Math.floor(maxLiveRows / 2))} /> : null}
    {queue.length ? (
      <Box flexDirection="column" marginTop={1}>
        {queue.map((q, i) => (
          <Text key={i} color={theme.dim} wrap="truncate-end">
            ⏎ queued: {q}
          </Text>
        ))}
      </Box>
    ) : null}
    <Box marginTop={showBuddy ? 0 : 1} flexDirection="column">
      <PromptInput
        buddy={showBuddy ? { activity, event: buddyEvent, lastActive } : undefined}
        width={width}
        state={input}
        onChange={setInput}
        onSubmit={(t) => void submit(t)}
        onSpecialKey={onSpecialKey}
        active={!overlay}
        history={history}
        getSuggestions={getSuggestions}
        placeholder={busy ? 'Type to queue a message…' : columns >= 80 ? 'Ask anything · / commands · @ files · ! shell · # remember' : 'Ask anything · / for commands'}
        borderColor={mode === 'plan' ? theme.plan : mode === 'yolo' ? theme.error : theme.dim}
      />
      <Box flexDirection="row" justifyContent="space-between" paddingX={1}>
        <Box flexShrink={1}>
          <Text color={hint ? theme.warning : modeColor} wrap="truncate-end">
            {hint ?? (input.text === '?' ? '/help for commands and keys' : modeText)}
          </Text>
        </Box>
        <Box flexShrink={0} marginLeft={2}>
          <Text color={theme.dim} wrap="truncate-start">
            {customStatus ?? `${model || 'no model'} · think ${thinking} · `}
            {customStatus ? null : <Text color={ctxPct > 80 ? theme.error : ctxPct > 60 ? theme.warning : theme.dim}>{ctxPct}% context</Text>}
          </Text>
        </Box>
      </Box>
    </Box>
  </Box>
  );

  if (props.fullscreen) {
    return (
      <Box flexDirection="column" height={rows} width={width}>
        <Box ref={viewportRef} flexGrow={1} flexShrink={1} overflow="hidden" flexDirection="column">
          <Viewport items={items} cache={lineCache} width={width} height={viewport.height} offset={offset} onClamp={(m) => setOffset(m)} selection={selection} geometry={geometry} />
        </Box>
        <Box flexShrink={0} flexDirection="column">
          {bottom}
        </Box>
      </Box>
    );
  }

  return (
    <>
      <Static key={staticKey} items={items}>
        {(item) => (
          <Box key={item.id} width={width} flexDirection="column">
            <ItemView item={item} width={width} />
          </Box>
        )}
      </Static>
      {bottom}
    </>
  );
}

/** The welcome box again, with a new tagline for the current time. */
function freshBanner(items: Item[]): Item[] {
  const b = items[0];
  return b?.kind === 'banner' ? [{ ...b, id: itemId(), tagline: pickTagline() }] : [];
}

function BtwBox({ btw, width, maxRows }: { btw: { question: string; answer: string; done: boolean; error?: string }; width: number; maxRows: number }) {
  const body = btw.error
    ? btw.error
    : btw.answer.trim()
      ? renderMarkdown(btw.answer.trim(), width - 4)
      : '';
  const lines = body ? body.split('\n') : [];
  const shown = lines.length > maxRows ? ['…', ...lines.slice(-(maxRows - 1))] : lines;
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.auto} paddingX={1} marginTop={1}>
      <Text color={theme.auto} wrap="truncate-end">
        /btw {btw.question}
      </Text>
      {shown.length ? <Text color={btw.error ? theme.error : undefined}>{shown.join('\n')}</Text> : null}
      <Box flexDirection="row">
        {btw.done ? null : <Spinner color={theme.auto} />}
        <Text color={theme.dim}>{btw.done ? 'esc to close' : ' answering…'}</Text>
      </Box>
    </Box>
  );
}

function Spinner({ color }: { color: string }) {
  const [i, setI] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setI((x) => (x + 1) % SPINNER_FRAMES.length), 120);
    return () => clearInterval(t);
  }, []);
  return <Text color={color}>{SPINNER_FRAMES[i]}</Text>;
}

function Working({ start, chars, status }: { start: number; chars: React.RefObject<number>; status?: string }) {
  const [, tick] = useState(0);
  const first = useMemo(() => Math.floor(Math.random() * VERBS.length), []);
  const tip = useMemo(() => TIPS[Math.floor(Math.random() * TIPS.length)], []);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 500);
    return () => clearInterval(t);
  }, []);
  const elapsed = Date.now() - start;
  // Local models can take a while: pick a new word every 8 seconds.
  const verb = VERBS[(first + Math.floor(elapsed / 8000)) % VERBS.length];
  const tokens = Math.round((chars.current ?? 0) / 3.5);
  return (
    <Box marginTop={1} flexDirection="column">
      <Box flexDirection="row">
        <Spinner color={theme.accent} />
        <Text color={theme.accent}> {status ?? verb}…</Text>
        <Text color={theme.dim} wrap="truncate-end">
          {' '}
          ({formatDuration(elapsed)}
          {tokens ? ` · ↓ ${tokens >= 1000 ? (tokens / 1000).toFixed(1) + 'k' : tokens} tokens` : ''} · esc to interrupt)
        </Text>
      </Box>
      <Box paddingLeft={2}>
        <Text color={theme.dim} wrap="truncate-end">
          ⎿ Tip: {tip}
        </Text>
      </Box>
    </Box>
  );
}

function LiveThinking({ text, start, width, show }: { text: string; start?: number; width: number; show: boolean }) {
  const lines = wrapAnsi(text.trim(), width - 4, { hard: true }).split('\n');
  const tail = lines.slice(-3);
  return (
    <Box marginTop={1} flexDirection="column">
      <Text color={theme.dim} italic>
        ∴ Thinking{start ? ` (${formatDuration(Date.now() - start)})` : ''}…
      </Text>
      {show ? (
        <Box paddingLeft={2}>
          <Text color={theme.dim} italic>
            {tail.join('\n')}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}
