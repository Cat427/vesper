# hello-vesper

An example plugin showing everything a Vesper plugin can contain:

| Folder | What it adds |
|---|---|
| `commands/review.md` | `/review [focus]`, which reviews your uncommitted changes |
| `skills/commit-message/` | a skill the model loads when asked to write a commit message |
| `hooks/hooks.json` | logs every edit to `.vesper/edits.log` |
| `tools/word-count.mjs` | a `WordCount` tool written in JavaScript |

Try it: `vesper plugin install ./examples/plugins/hello-vesper`
