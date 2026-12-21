# Vesper

A terminal coding agent for local models (OpenAI-compatible servers), written in TypeScript with Ink (React for terminals).

## Commands

- `npm install`: installs and builds `dist/cli.js`
- `npm run build`: bundle with esbuild (`scripts/build.mjs`)
- `npm run dev -- <args>`: run from source with tsx
- `npm test`: vitest; one file: `npx vitest run test/permissions.test.ts`; one test: add `-t "name"`
- `npm run typecheck`: `tsc --noEmit` (TypeScript 7)

## Layout

- `src/cli.tsx`: argument parsing, trust dialog, resume picker, print mode (`-p`), `plugin`/`config` subcommands
- `src/agent/agent.ts`: the agent loop; emits events (`AgentEvents`) that the UI or print mode handle
- `src/llm/`: streaming client; `parse.ts` splits `<think>`/`<tool_call>` text and repairs JSON
- `src/tools/`: built-in tools; each is a `Tool` with `kind` (read/edit/exec/network/other/external), `label`, `paths`, `preview`, `run`
- `src/shell.ts`: reads a shell command into words, redirects and variables, the way bash would
- `src/permissions.ts`: modes and rules; `check()` returns allow/deny/ask/classify
- `src/ui/App.tsx`: the interactive UI. Two modes: full-screen (default; alternate screen, `src/ui/Transcript.tsx` renders finished items to cached lines and shows a scrollable window of them) and inline (`--inline`; finished output goes into Ink's `<Static>`, printed once). In both, only the unfinished tail of the stream is live.

## Conventions

- ESM with `.js` import suffixes, strict TypeScript, no default exports in `src/`.
- User-facing text is short plain English; avoid jargon.
- Any change to permissions or the shell analysis needs tests.
- Rendered lines must never exceed the terminal width: wrap with `wrapLines` in `src/ui/markdown.ts`.
- The system prompt must stay stable during a session (servers cache the prompt prefix). Tell the model about changes with `agent.note()` instead.
- Never call `renderToString` during Ink's render or layout (the layout engine isn't re-entrant and crashes); run it from a `setTimeout`, as `Transcript.tsx` does.
