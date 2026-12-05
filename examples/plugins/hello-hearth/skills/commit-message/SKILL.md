---
name: commit-message
description: Write a git commit message for the current changes in the project's style.
---
# Writing a commit message

1. Run `git diff --staged` (or `git diff` if nothing is staged) and `git log --oneline -10` to see the project's style.
2. Write a subject line of at most 60 characters, in the imperative ("Add", "Fix", not "Added").
3. If the change needs explaining, add a blank line and a short body saying *why*, not *what*.
4. Show the message to the user. Only commit if they ask you to.
