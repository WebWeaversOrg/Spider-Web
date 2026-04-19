Commit staged changes with a well-crafted message.

## Steps

1. Run `git status` and `git diff --cached` to understand what is staged.
2. If nothing is staged, tell me and stop.
3. Draft a concise commit message (1-2 sentences) that focuses on the **why**, not the what. Follow conventional style: lowercase, imperative mood, no trailing period.
4. Show me the proposed message and wait for approval before committing.
5. When committing, append this trailer on its own line after a blank line:

```
Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>
```

6. After the commit succeeds, run `git status` to confirm a clean working tree.
