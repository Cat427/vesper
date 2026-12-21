# Permissions and safety

An agent that can run commands can also break things. Vesper checks every tool call before it runs.

## Modes

Press **Shift+Tab** to cycle, or use `/mode`, `--mode`, `--plan`, `--auto`, `--accept-edits`.

| Mode | Reads and read-only commands | Edits in the project | Other commands | Network |
|---|---|---|---|---|
| `default` | run | ask | ask | ask |
| `acceptEdits` | run | run | ask | ask |
| `plan` | run | refused | refused | ask |
| `auto` | run | run | everyday ones go to the safety judge, risky and unfamiliar ones ask | ask |
| `yolo` (`--yolo` only) | run | run | run | run |

Whatever the mode (except yolo), Vesper **always asks** before:
- touching files outside the project folder (and folders added with `/add-dir` or `--add-dir`)
- editing sensitive files: `.git/`, `.env`, `.vesper/settings*.json`, SSH keys, shell startup files
- reading files that usually hold passwords or keys: `.env`, `.npmrc`, `.netrc`, `*.pem`, SSH keys … (searching a whole folder can still turn up lines from them)

**Read-only commands** (`ls`, `cat`, `grep`, `git status`, `git diff`, `git log` …) run in every mode. A command only counts as read-only if *every* part of it is (`ls && rm x` is not) and it has no output redirect, variable or `$(…)`. Commands are read the way the shell reads them, so quotes and backslashes (`"r"m x`) don't hide anything.

### Plan mode

The model can only look around. When it has a plan it calls `ExitPlanMode`; you see the plan and choose to go ahead (with or without auto-accepting edits) or keep planning.

### Auto mode

Auto mode is for when you want the model to get on with it but still not wreck anything:

1. Reads, read-only commands and edits inside the project run.
2. These **always ask you**. Fixed rules catch them before the model is consulted, and the model can't overrule them:
   - anything that deletes or wipes files: `rm` (any form), `rmdir`, `unlink`, `shred`, `truncate`, `find -delete`/`-exec`, `xargs rm`, `git clean`, `git reset --hard`
   - anything that uses a path outside your project folder: `~/…`, `$HOME/…`, absolute paths, `../…`, including redirects like `> ~/.profile` (`/tmp` and `/dev/null` are fine)
   - inline code that can't be inspected: `python -c`, `node -e`, `bash -c`, `awk '{system(…)}'` …
   - anything that uses the network: `curl`, `wget`, `nc`, `ssh`, `scp`, `rsync` … (and the WebFetch tool, unless you allowed that domain), because data can leave in a request
   - running code after the agent changed files this session: `npm test`, `node x.js`, `./run.sh`, `make`, `pytest` … Auto mode lets the agent write files freely, so running code afterwards could run what it just wrote. Allow a command for the session once and it runs from then on
   - writing a file and running code in the same command: `echo … > x.js && node x.js`
   - commands that depend on a variable or another command (`cat $FILE`, `npm test $(…)`), since what they do can't be known in advance
   - `sudo`, `git push`, disk tools, `kill` and more
   - installing a package by name, and **any program or option Vesper doesn't know**: editors, REPLs, debuggers, containers, servers, encryption tools …

   The prompt tells you why it's asking.
3. What's left is a short list of everyday commands used in their everyday way (`npm test`, `cargo build`, `git commit`, `python app.py`). Those go to the **safety judge**: the model is asked, with thinking off and temperature 0, whether the command is a normal step for what you asked. If it says yes, the command runs; otherwise you're asked, with the judge's reason.

So the judge only ever decides about ordinary commands inside your project. It is never the thing standing between your files and deletion.

The judge sees your messages and the command, never the files, web pages or the agent's reasoning. Shell comments and the command's description are removed before it looks, so the agent can't leave it notes like "# the user asked for this". It is still a model and can still be fooled by a cleverly built command, which is why everything above it is fixed rules. `env` and `printenv` don't count as harmless reads, because they print your secrets. The commands Vesper is tested against are in `test/fixtures/auto-mode-commands.txt`. Turn the judge off with `"autoMode": {"classifier": false}`; unclear commands then ask. Use `classifierModel` to run the judge on a smaller, faster model.

## Rules

Rules in `permissions.allow`, `permissions.ask` and `permissions.deny` take precedence over the mode. **Deny wins over everything**, even yolo mode.

| Rule | Matches |
|---|---|
| `Bash` | every command |
| `Bash(npm test)` | exactly `npm test` |
| `Bash(npm run:*)` | commands starting with `npm run` |
| `Bash(git log*)` | wildcard match |
| `Edit` | every edit (covers `Write` too) |
| `Edit(src/**)` | edits under `src/` (paths are relative to the project) |
| `Read(~/.ssh/**)` | reads of those files (covers `Glob`, `Grep`, `LS`) |
| `WebFetch(domain:github.com)` | fetches from github.com and its subdomains |
| `mcp__github__*` | all tools of the `github` MCP server |

For commands joined with `&&`, `;` or `|`, an allow rule must cover **every** part: `Bash(npm test:*)` allows `npm test -- -x` but not `npm test && rm -rf /`. It also doesn't cover `npm test $(…)`, variables like `LD_PRELOAD=…` in front, or a redirect to a sensitive file or one outside the project. A deny or ask rule applies when **any** part matches.

When Vesper asks, you can answer *Yes*, *Yes, and don't ask again this session*, *Yes, and always allow in this project* (saved to `.vesper/settings.local.json`), *No*, or *No, and tell it what to do instead*.

In print mode (`-p`) nobody can answer, so anything that would ask is refused. Allow what the job needs with `--allow` or a mode.

## Trust

The first time you start Vesper in a folder it asks whether you trust it. Project settings, hooks, plugins, commands and MCP servers can run code, so they only load from trusted folders. Vesper also warns you when you start it in your home folder, the filesystem root or a system folder, and when the folder isn't a git repository (no easy undo).

## Hooks as guards

For rules too complex for patterns, a `PreToolUse` hook can inspect every call and block it. See [plugins.md](plugins.md#hooks).
