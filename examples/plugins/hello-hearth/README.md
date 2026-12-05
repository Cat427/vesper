# hello-hearth

An example plugin showing everything a Hearth plugin can contain:

| Folder | What it adds |
|---|---|
| `commands/review.md` | `/review [focus]`, which reviews your uncommitted changes |
| `skills/commit-message/` | a skill the model loads when asked to write a commit message |
| `hooks/hooks.json` | logs every edit to `.hearth/edits.log` |
| `tools/word-count.mjs` | a `WordCount` tool written in JavaScript |

Try it: `hearth plugin install ./examples/plugins/hello-hearth`
