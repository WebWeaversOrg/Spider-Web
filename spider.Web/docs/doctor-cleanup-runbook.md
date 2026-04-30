# /doctor Cleanup — Runbook

Tight command list for the four `/doctor` maintenance items. Companion to `doctor-cleanup-plan.md` (which carries the diagnostic reasoning, failure modes, and rollback notes). All four items are independent and parallelizable — no ordering. Audio only gates the spider.Web sfx stubs, which are out of scope here.

None of these steps touch this repository; everything is local-machine maintenance.

## 1 — Drop stashes (spider.Web)

```bash
cd /home/bobbyblowssmoke/Desktop/Agents\ Downloads/spider.Web
git stash list                               # before
git stash drop stash@{3}                     # WIP Anthropic integration (.exe binaries)
git stash drop stash@{2}                     # filter-branch rewrite — broken
git stash drop stash@{1}                     # pre-joedev-full-retrieve
git stash drop stash@{0}                     # pre-session-dirt
# fallback if stash@{2} refuses:
# git reflog delete refs/stash@{2}
git stash list                               # verify: empty
```

## 2 — Update hermes-agent

```bash
cd /home/bobbyblowssmoke/hermes-agent
source venv/bin/activate
git fetch origin
git log --oneline HEAD..origin/main | head    # peek incoming
git pull --rebase origin main
pip install -e .
hermes --version                              # verify
```

## 3 — Fix hookify import (one symlink)

```bash
ln -s 0.1.0 ~/.claude/plugins/cache/claude-code-plugins/hookify/hookify
```

`hookify/hookify/` now resolves into the version directory, so `from hookify.core.config_loader import load_rules` works as-is. Survives plugin updates as long as `0.1.0/` exists; if the upstream layout changes, drop the symlink.

Verify: trigger any Claude Code tool call — no `ImportError: No module named 'hookify'` in hook output.

## 4 — Fix system audio (PipeWire / CachyOS)

Diagnostic ladder, stop at first hit:

```bash
systemctl --user status pipewire pipewire-pulse wireplumber
aplay -l
wpctl status
wpctl get-volume @DEFAULT_AUDIO_SINK@
speaker-test -t sine -f 440 -l 1
lsmod | grep snd
pgrep -a pulseaudio
```

Common fixes (apply the one that matches):

```bash
# A. Trio not enabled
systemctl --user enable --now pipewire.socket pipewire-pulse.socket wireplumber
systemctl --user restart pipewire pipewire-pulse wireplumber

# B. Missing UCM/firmware (reboot after)
sudo pacman -S --needed alsa-firmware sof-firmware alsa-ucm-conf

# C. Wrong default sink
wpctl set-default <sink-id>

# D. PulseAudio stuck around
sudo pacman -Rns pulseaudio

# E. Sample-rate mismatch
mkdir -p ~/.config/pipewire/pipewire.conf.d
cat > ~/.config/pipewire/pipewire.conf.d/99-fix.conf <<'EOF'
context.properties = {
    default.clock.rate          = 48000
    default.clock.allowed-rates = [ 44100 48000 ]
}
EOF
systemctl --user restart pipewire
```

Verify: `speaker-test -t sine -f 440 -l 1` audible, then a YouTube clip in browser.

## Out of scope

- **Dirty files** (45 reported) — expected: active `post-core-cleanup` work + deliberately-untracked dotfiles/project dirs.
- **OpenCode v1.14.18 update failure** — deferred until error output is captured.
- **spider.Web sfx stubs** (`sfxXP`/`sfxLevelUp`/`sfxAchievement`/`sfxCombo` at `src/agentic_hub/static/index.html:3164`, volume slider, `sfx_volume` pref) — separate task, gated only on step 4 succeeding.
- **Task 5 ticker → action bar** — sf-prod work, lives outside this repo.
