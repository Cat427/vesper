# Contributing to Hearth

Thanks for helping! Bug reports, model compatibility notes and pull requests are all welcome.

## Setup

```sh
git clone https://github.com/YOUR-NAME/hearth.git
cd hearth
npm install
npm run dev -- --help     # run from source with tsx
npm run build             # bundle to dist/cli.js
npm test                  # unit and end-to-end tests (no GPU needed)
npm run typecheck
```

The tests use a fake OpenAI-compatible server (`test/fake-server.ts`) that plays back scripted replies, including tool calls, thinking and slow streaming. To test the real thing, point Hearth at your own model server and run `/doctor`.

## Guidelines

- **Keep it working with small local models.** Short, clear tool descriptions; tolerant parsing of what models send back; no features that need a 200K context window.
- **Safety first.** Anything that touches the permission system (`src/permissions.ts`) needs tests in `test/permissions.test.ts`. When unsure, ask the user.
- **The terminal must not break.** No line may be wider than the terminal (`test/render.test.ts` checks this), and the live area must stay shorter than the screen.
- **Plain language** in messages and docs. Many users are new to the command line.
- Write tests for bug fixes. Keep pull requests focused.

## Reporting model compatibility

If a model or server misbehaves (tool calls not recognized, thinking shown as text, errors), open an issue with:
- server and version (Ollama 0.x, llama.cpp build, …) and the model
- the output of `/doctor`
- what you expected and what happened

## Layout

See "How it works" in the [README](README.md). `AGENTS.md` describes the codebase for coding agents, including Hearth itself.
