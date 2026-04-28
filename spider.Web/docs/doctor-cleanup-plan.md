# Doctor Follow-Up: Full Cleanup Plan (Refined)

## Context

The `/doctor` health check surfaced three maintenance items: Hermes 100 commits behind upstream, 4 accumulated git stashes (one broken), and a hookify plugin path-resolution bug. Additionally, system audio is completely broken on CachyOS — no sound from any application (browser, music, YouTube, etc.). A previous fix attempt for audio did not work. All services and environments are otherwise healthy.

This is local-machine maintenance — the audio fix and hookify patch are system-level. The spider.Web sound stubs (`sfxXP`, `sfxLevelUp`, etc. at `index.html:3351`) were intentionally disabled, but **system audio must work first** before re-enabling them matters.

---

## Execution Order

Audio fix is the highest priority (blocks all sound). The other three items are independent of each other and of the audio fix.

```
┌──────────────────────────┐
│  0. Fix system audio     │  ← PRIORITY: blocks everything sound-related
│  (PipeWire / CachyOS)    │
└────────┬─────────────────┘
         │
         ▼
┌─────────────────┐  ┌─────────────────┐  ┌─────────────────┐
│ 1. Drop stashes │  │ 2. Update       │  │ 3. Fix hookify  │
│ (git stash drop)│  │    Hermes       │  │ (patch 4 hooks) │
└────────┬────────┘  └────────┬────────┘  └────────┬────────┘
         │                    │                     │
         └────────────────────┼─────────────────────┘
                              ▼
                   ┌──────────────────────┐
                   │  4. Verify all four  │
                   └──────────────────────┘
```

---

## 0. Fix System Audio (CachyOS / PipeWire)

**Why**: No audio output from any application — browser, music player, YouTube, etc. A previous fix attempt did not resolve it. CachyOS ships PipeWire by default as its audio server.

### Diagnostic Steps (run in order, stop when root cause is found)

```bash
# 1. Is PipeWire running?
systemctl --user status pipewire pipewire-pulse wireplumber
# All three should be active. If any are dead → start them:
#   systemctl --user enable --now pipewire pipewire-pulse wireplumber

# 2. Does ALSA see the sound card?
aplay -l
# Should list at least one card. If empty → kernel module issue (step 5)

# 3. Is the right output device selected and not muted?
wpctl status                    # WirePlumber device list
wpctl get-volume @DEFAULT_AUDIO_SINK@   # Check volume + mute state
# If muted:
#   wpctl set-mute @DEFAULT_AUDIO_SINK@ 0
# If volume is 0:
#   wpctl set-volume @DEFAULT_AUDIO_SINK@ 0.7

# 4. Quick test — play a tone
speaker-test -t sine -f 440 -l 1
# If no sound → device routing or driver issue

# 5. Check kernel sound modules
lsmod | grep snd
# Should show snd_hda_intel (or snd_sof_* for newer Intel, snd_acp_* for AMD)
# If empty:
#   sudo modprobe snd_hda_intel
#   Then recheck aplay -l

# 6. Check if PulseAudio is interfering (CachyOS should not have it)
pgrep -a pulseaudio
# If running: sudo pacman -Rns pulseaudio  (PipeWire replaces it)

# 7. Check pavucontrol for stuck routing
pavucontrol   # or pwvucontrol
# In "Output Devices" tab, check that the correct device is set as fallback
# In "Playback" tab, check that apps are routing to the right sink
```

### Common CachyOS-Specific Fixes

**A. PipeWire service trio not enabled** (most common after kernel/system update):
```bash
systemctl --user enable --now pipewire.socket pipewire-pulse.socket wireplumber
systemctl --user restart pipewire pipewire-pulse wireplumber
```

**B. ALSA UCM/firmware missing** (Intel HDA or SOF):
```bash
sudo pacman -S --needed alsa-firmware sof-firmware alsa-ucm-conf
# Reboot after installing
```

**C. Wrong default sink** (e.g. HDMI selected instead of speakers):
```bash
# List sinks
wpctl status | grep -A5 "Sinks:"
# Set the correct one as default (replace ID with the right number)
wpctl set-default <sink-id>
```

**D. PipeWire config override needed** (sample rate mismatch):
```bash
mkdir -p ~/.config/pipewire/pipewire.conf.d
cat > ~/.config/pipewire/pipewire.conf.d/99-fix.conf << 'EOF'
context.properties = {
    default.clock.rate          = 48000
    default.clock.allowed-rates = [ 44100 48000 ]
}
EOF
systemctl --user restart pipewire
```

**Verify**: `speaker-test -t sine -f 440 -l 1` produces audible tone. Then test browser audio (YouTube).

---

## 1. Clean Up Git Stashes

**Why**: 4 stashes have accumulated — one is broken (`stash@{2}` errors on `git stash show`), the rest are confirmed stale by the user. They add noise and the broken entry risks confusing future `git stash` operations.

**Commands** (drop highest index first to avoid index shift):

```bash
git stash drop stash@{3}   # WIP: Full Anthropic integration (old, has .exe binaries)
git stash drop stash@{2}   # filter-branch: rewrite (broken, not a stash-like commit)
git stash drop stash@{1}   # pre-joedev-full-retrieve (3 stale sf-prod Apex files)
git stash drop stash@{0}   # pre-session-dirt (redundant — matches current working tree)
```

**Safety**: Run `git stash list` before and after. If `stash@{2}` refuses to drop (since it's malformed), use `git reflog delete refs/stash@{2}` as fallback.

**Verify**: `git stash list` returns empty.

---

## 2. Update Hermes Agent

**Why**: 100 commits behind upstream. The `hermes update` command handles the pull + rebuild.

```bash
cd /home/bobbyblowssmoke/hermes-agent
source venv/bin/activate
hermes update
```

**If `hermes update` fails** (e.g. merge conflicts on customized files):
```bash
git fetch origin
git log --oneline HEAD..origin/main | head -5   # see what's incoming
git pull --rebase origin main                    # or manual merge if conflicts
pip install -e .                                 # reinstall after source update
```

**Verify**: `hermes --version` shows new version, no "commits behind" warning.

---

## 3. Fix Hookify Import Error

### Root Cause

When Claude Code runs hooks from the plugin cache:
```
.claude/plugins/cache/claude-code-plugins/hookify/0.1.0/
```

`CLAUDE_PLUGIN_ROOT` = `.../hookify/0.1.0`. The hook scripts compute:
```python
parent_dir = os.path.dirname(PLUGIN_ROOT)   # → .../hookify/
sys.path.insert(0, parent_dir)
from hookify.core.config_loader import load_rules  # expects .../hookify/hookify/core/
```

Python resolves `hookify.core` as `.../hookify/hookify/core/` — but the code lives at `.../hookify/0.1.0/core/`. The version directory breaks the package-as-namespace assumption.

### Fix

Patch all 4 hook scripts to add `PLUGIN_ROOT` itself to `sys.path` as a fallback, so `from core.config_loader import load_rules` works when the namespaced import fails.

**Files** (all under `.claude/plugins/cache/claude-code-plugins/hookify/0.1.0/hooks/`):
- `pretooluse.py`
- `posttooluse.py`
- `userpromptsubmit.py`
- `stop.py`

**Patch pattern** — find the existing import block in each file and wrap it:

```python
# BEFORE (broken):
parent_dir = os.path.dirname(PLUGIN_ROOT)
sys.path.insert(0, parent_dir)
from hookify.core.config_loader import load_rules

# AFTER (with fallback):
parent_dir = os.path.dirname(PLUGIN_ROOT)
sys.path.insert(0, parent_dir)
try:
    from hookify.core.config_loader import load_rules
except ImportError:
    sys.path.insert(0, PLUGIN_ROOT)
    from core.config_loader import load_rules
```

Apply the same pattern to every `from hookify.<module>` import in each file (not just `config_loader` — check each file for additional hookify-namespaced imports).

**Note**: This patches the local cache. The patch will be overwritten on plugin update. If the upstream hookify plugin fixes the path resolution, the try/except becomes a harmless no-op.

**Verify**: Trigger any tool call and confirm no `ImportError: No module named 'hookify'` in hook output.

---

## 4. Dirty Files — No Action

45 dirty files break down as:
- **1 staged** (`.gitignore`) + **22 modified** spider.Web files — active `post-core-cleanup` branch work
- **22 untracked** — dotfiles (`.cache/`, `.cargo/`, `.pyenv/`) and project dirs (`sf-prod/`, `hermes-agent/`) deliberately outside the whitelist `.gitignore`

These are expected state. Committing the spider.Web changes is a separate task.

---

## 5. OpenCode Update Failure — Deferred

User reports OpenCode failing to update to v1.14.18. Awaiting error output. Will add fix steps once error is shared. **No action in this plan.**

---

## Verification Checklist

```bash
# 0. System audio works
speaker-test -t sine -f 440 -l 1   # expect: audible tone
# Then play any YouTube video in browser

# 1. Stashes gone
git stash list                      # expect: empty

# 2. Hermes current
hermes --version                    # expect: no "behind" warning

# 3. Hookify working
# Trigger any Claude Code tool call, then check:
# - No "Hookify import error: No module named 'hookify'" in output
# - Hook effects (if any configured rules) apply correctly
```

---

## Follow-up: spider.Web Sound Effects

Once system audio is confirmed working, the `sfxXP`/`sfxLevelUp`/`sfxAchievement`/`sfxCombo` stubs in `spider.Web/src/agentic_hub/static/index.html:3351-3355` can be implemented with Web Audio API (`AudioContext` + `OscillatorNode` for synth bleeps, or `fetch` + `decodeAudioData` for sample-based SFX). This would also need a volume slider added to the Settings panel's APPEARANCE fieldset and a `sfx_volume` field in `preferences.py:DEFAULT_PREFS`. **This is a separate task** — not part of this cleanup plan.

---

## Scope Note

This plan is **local machine maintenance only**. The audio fix and hookify patches are system-level. No files in the Spider-Web repository are modified by items 0–3. No commits or PRs result from this cleanup work.
