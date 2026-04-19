# Workspace Recovery Runbook

The workspace was moved from `~/` (home dir as git repo) to `~/Desktop/Agents Downloads/`.
This runbook fixes everything that broke. All commands are idempotent unless noted.

---

## Section A: Claude Code Personalization Recovery

Custom commands, keybindings, and memory are stranded inside the moved tree.
These symlinks make Claude Code find them at `~/.claude/` where it looks.

```bash
# Slash commands (12 custom .md files)
ln -sfn "$HOME/Desktop/Agents Downloads/.claude/commands" ~/.claude/commands

# Keybindings
ln -sf "$HOME/Desktop/Agents Downloads/.claude/keybindings.json" ~/.claude/keybindings.json

# Settings — COPY, not symlink (Claude Code writes to this file)
cp "$HOME/Desktop/Agents Downloads/.claude/settings.json" ~/.claude/settings.json

# Memory for old project path (what Claude Code used when repo was at ~/)
mkdir -p ~/.claude/projects/-home-bobbyblowssmoke/
ln -sfn "$HOME/Desktop/Agents Downloads/.claude/projects/-home-bobbyblowssmoke/memory" \
        ~/.claude/projects/-home-bobbyblowssmoke/memory

# Memory for new project path (shares same memory dir)
mkdir -p "$HOME/.claude/projects/-home-bobbyblowssmoke-Desktop-Agents Downloads/"
ln -sfn "$HOME/Desktop/Agents Downloads/.claude/projects/-home-bobbyblowssmoke/memory" \
        "$HOME/.claude/projects/-home-bobbyblowssmoke-Desktop-Agents Downloads/memory"
```

### Verify

```bash
ls -la ~/.claude/commands/          # should show 12 .md files via symlink
ls -la ~/.claude/keybindings.json   # symlink to moved tree
```

---

## Section B: Tool PATH Fixes

Append to `~/.bashrc` (or equivalent shell rc):

```bash
# Bun — moved with the workspace
export BUN_INSTALL="$HOME/Desktop/Agents Downloads/.bun"
export PATH="$BUN_INSTALL/bin:$PATH"

# pyenv — update PYENV_ROOT if it still points to ~/.pyenv
export PYENV_ROOT="$HOME/Desktop/Agents Downloads/.pyenv"
export PATH="$PYENV_ROOT/bin:$PATH"
eval "$(pyenv init -)"
```

For Hermes, symlink into an existing PATH directory:

```bash
ln -sf "$HOME/Desktop/Agents Downloads/hermes-agent/venv/bin/hermes" \
       "$HOME/.local/bin/hermes"
```

### Verify

```bash
source ~/.bashrc
bun --version       # should print version
hermes --version    # should print version
pyenv root          # should print the Agents Downloads path
```

---

## Section C: Git Cleanup

```bash
cd "$HOME/Desktop/Agents Downloads"
git worktree prune    # clean orphaned /tmp/sweep-p2 worktree reference
```

---

## Section D: Doctor Items (System Health)

### D.0 — System Audio (PipeWire)

Diagnostic ladder — run each step, stop when audio works:

```bash
# 1. Check PipeWire is running
systemctl --user status pipewire pipewire-pulse wireplumber

# 2. Restart all audio services
systemctl --user restart pipewire pipewire-pulse wireplumber

# 3. If still broken, check for stuck ALSA devices
fuser -v /dev/snd/*

# 4. Nuclear option — full restart
systemctl --user stop pipewire pipewire-pulse wireplumber
sleep 2
systemctl --user start pipewire pipewire-pulse wireplumber
```

### D.1 — Git Stashes

There are 4 stale stashes. Drop them (oldest first to avoid index shift):

```bash
cd "$HOME/Desktop/Agents Downloads"
git stash list                  # review before dropping
git stash drop stash@{3}
git stash drop stash@{2}       # if malformed, use: git reflog delete stash@{2}
git stash drop stash@{1}
git stash drop stash@{0}
```

### D.2 — Hermes Update

```bash
cd "$HOME/Desktop/Agents Downloads/hermes-agent"
source venv/bin/activate
hermes update                   # self-update via CLI

# Manual fallback if `hermes update` fails:
git pull origin main
pip install -e .
```

### D.3 — Hookify Import Fix

Four hook scripts have a broken import path. Patch them:

```bash
cd "$HOME/Desktop/Agents Downloads"
# Identify affected files:
grep -rl "from hookify" .claude/hooks/ 2>/dev/null
# Fix each file's import (exact fix depends on current content —
# replace `from hookify.xxx` with the correct relative import)
```

---

## Section E: New Doctor Items

### E.1 — OpenCode

Current version is severely outdated (v1.4.7, latest is v1.14.18+).

```bash
yay -S opencode-bin             # AUR package, user-run
```

### E.2 — FinceptTerminal

Qt6/Python hybrid app at `FinceptTerminal/` (or `fincept-qt/`). Check build deps:

```bash
# Verify Qt6 and Python dev headers are installed
pacman -Q qt6-base python      # both should be present
# Build
cd "$HOME/Desktop/Agents Downloads/FinceptTerminal"
cmake --preset linux-release    # if CMakeLists.txt has presets
cmake --build build/
```

### E.3 — CopyQ

Transient error, resolved. No action needed.

---

## Order of Operations

1. **Section C** (git cleanup) — fast, no side effects
2. **Section B** (PATH fixes) — needed before anything that uses bun/hermes/pyenv
3. **Section A** (Claude Code recovery) — restores personalization
4. **Section D** (doctor items) — independent, do in any order
5. **Section E** (new items) — independent, do when convenient
