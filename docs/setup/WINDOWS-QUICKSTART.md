# Windows quick-start — give this file to your agent

Paste the prompt at the bottom into T3 Code / Claude Code on Windows. The
agent collects exactly two things from you, then everything else is automatic:

1. Your OpenCode Zen API key(s) — **any number** (1, 2, 3, 5…).
2. Your Telegram bot token + chat id (optional; enables the phone IP-reset).

That is all. The two free Zen models need nothing else. A local router
(VansRouter / OmniRouter / CLI Proxy API) is only wired if you volunteer its
base URL/token/model id unprompted — the agent must never ask for them.

No Go build and no OpenCode install are required when the prebuilt binaries
ship in the repo root. Bun + Node are the only hard prerequisites.

---

## What the installer writes

| Path | What |
|---|---|
| `%USERPROFILE%\.local\bin\opencode-cc.exe`, `claude-oc.exe` | relay + Claude launcher |
| `%USERPROFILE%\.config\opencode-cc\config.json` | relay, one upstream per Zen key |
| `%USERPROFILE%\.config\opencode-cc\env` | `OPENCODE_CC_KEY_1..N`, bridge knobs, reset vars |
| `%USERPROFILE%\.local\share\opencode-native\identity*.json` | free-tier captures shipped in `contrib/windows/identity/` |
| `%USERPROFILE%\.config\opencode\telegram-alert.json` | Telegram token/chat (shared by plugin + reset engine) |
| `%USERPROFILE%\.config\opencode\plugins\…`, `scripts\request-reset-windows.mjs` | alert/prune plugins + reset engine |
| `%USERPROFILE%\.claude\settings.json` | merged (never clobbered): relay URL + generated client key |
| `%USERPROFILE%\.t3\userdata\settings.json` | merged (if present): `binaryPath` → `claude-oc.exe` + three custom models |
| Scheduled task `opencode-cc` | starts the relay at logon |

Every edited file is backed up first as `<file>.bak-YYYYMMDD-HHMMSS`.

## The prompt to paste

```
You are setting up this Windows machine with the OpenCode-CC stack from this
repo: Claude Code / T3 Code -> local relay (127.0.0.1:8787) -> OpenCode Zen
free models (oc/deepseek-v4.1-flash-free, oc/muse-ember-1.1-free).

FIRST: read docs/setup/WINDOWS-QUICKSTART.md in this repo completely.
Then read docs/setup/WINDOWS.md for the failure-recovery section.

ASK ME FOR, AND ONLY FOR:
  1. My OpenCode Zen API key(s) — any number, 1 is enough. Keys look like oc_sk_...
  2. My Telegram bot token and chat id (optional — if I say I don't have them,
     skip Telegram entirely; never prompt for anything else).
Do not guess these. If I don't answer, stop and ask again. Never ask me for a
local-router URL/token/model — if I volunteer one, wire it via
CLAUDE_OC_LOCAL_BASE / CLAUDE_OC_LOCAL_TOKEN / -LocalModelId; otherwise pass
-SkipLocal. Same for Telegram: if I decline, pass -SkipTelegram.

CHECKPOINTS (work in order; report pass/fail with one line of evidence each):

1. Prerequisites — bun --version and node --version must succeed. If missing:
     winget install --id Oven-sh.Bun -e; winget install --id OpenJS.NodeJS.LTS -e
   then re-open PowerShell and re-check. Report both versions.

2. Install — from the repo root, PowerShell:
     $env:OPENCODE_CC_KEYS = "<my keys, comma separated>"
     $env:TELEGRAM_BOT_TOKEN = "<token>"       # only if given
     $env:TELEGRAM_CHAT_ID = "<chat id>"       # only if given
     powershell -NoProfile -ExecutionPolicy Bypass -File .\contrib\windows\setup-windows.ps1 -SkipLocal
   Add -SkipTelegram when I declined Telegram; add the CLAUDE_OC_LOCAL_* env
   vars and drop -SkipLocal only when I volunteered local values.
   Expected tail of output: "relay healthy", "relay client key ready",
   "Claude settings merged". Do NOT install Go unless the repo root has no
   opencode-cc.exe/claude-oc.exe, and do NOT install opencode-ai from npm —
   the npm line is v1 and breaks the free tier. The identity captures in
   contrib/windows/identity/ are public (no keys inside) and are installed by
   the script; no OpenCode CLI is needed.

3. Models — verify through Claude itself, report the exact reply:
     claude --model oc/deepseek-v4.1-flash-free -p "Reply with exactly DS-OK"    -> DS-OK
     claude --model oc/muse-ember-1.1-free -p "Reply with exactly MUSE-OK"       -> MUSE-OK
     claude --model local/<volunteered-model> -p "Reply with exactly LOCAL-OK"   # only if volunteered

4. Phone reset (only when Telegram was configured) — the installer pushed
   contrib\windows\phone\* to /data/local/tmp/ over ADB. Walk me through the
   MacroDroid macro in the "Phone IP-reset" section of this file (trigger:
   Telegram notification with text exactly "network-reset"; action: Shizuku
   shell script `sh /data/local/tmp/opencode-reset.sh`), confirm Shizuku is
   running with MacroDroid granted, then test once: send the bot
   "network-reset" and confirm mobile data cycles and the public IP changes.
   Report the before/after IPs as evidence. Never fake this — if the macro
   does not fire, say so with the exact notification/macro settings you used.

5. Reboot survival — the installer registered a logon scheduled task
   "opencode-cc". Tell me to reboot, then verify without starting anything
   by hand:
     Invoke-WebRequest http://127.0.0.1:8787/healthz   -> 200
     powershell -File .\contrib\windows\setup-windows.ps1 -SkipLocal -VerifyOnly
   (add -SkipTelegram if Telegram was declined). Expected: DS-OK + MUSE-OK.

NON-NEGOTIABLES:
  - Never commit, upload, print, or paste my keys/tokens anywhere. Before
    finishing run: git grep -n "oc_sk_\|AAHVo\|sk-" in this repo (expect only
    fixture strings in tests, no real keys) and confirm git status is clean.
  - Never add AI attribution (Co-Authored-By, "Generated with") to anything.
  - Back up every settings file before editing (the installer does this).
  - Never select the local model as your own model.
  - A 429 FreeUsageLimitError is transient: retry, do not abandon the task.
  - Two repair attempts per failure, then stop and report the exact output.
```

If the agent environment cannot run PowerShell interactively, run the
installer non-interactively with the env vars above and `-SkipLocal`
(plus `-SkipTelegram` when declined) — no prompt will appear.

## After setup

- Pick models in Claude/T3: `oc/deepseek-v4.1-flash-free` (default),
  `oc/muse-ember-1.1-free`, `local/<your-model>`.
- Plain terminal OpenCode: add the `zen` provider from
  [the Muse-in-plain-OpenCode section of NATIVE_FREE_TIER.md](NATIVE_FREE_TIER.md#muse-ember-in-plain-opencode).
- Phone IP-reset: if Telegram was configured, your phone needs the MacroDroid
  macro below. Without it the relay logs the 429 and retries next request.
- More keys later: edit `%USERPROFILE%\.config\opencode-cc\env` (add
  `OPENCODE_CC_KEY_N=…`) and add a matching upstream entry in `config.json`.
  Unset `env:` entries are skipped, so partial pools are safe.

## Phone IP-reset (MacroDroid + Shizuku) — required for automatic 429 recovery

How it works on the reference phone (verified live, Xiaomi/Android 16):
the relay’s reset engine sends a Telegram message whose text is **exactly**
`network-reset` → MacroDroid’s notification trigger matches that exact text →
MacroDroid runs a Shizuku-backed shell script → `svc data disable; sleep 1;
svc data enable` cycles the cellular PDN → the phone hotspot hands the laptop
a new public IPv4 **and** IPv6 /64 → the engine verifies both changed.

The exact text matters: `network-reset 02:31` does **not** fire the macro.
`telegram-alert.json` therefore uses `message: "network-reset"` with
`appendTimestamp: false`. The Telegram chat must post a real notification
(not muted, not DND, chat not open) or MacroDroid never sees it.

Phone files (shipped in `contrib/windows/phone/`, pushed by the installer):

| File on phone | Purpose |
|---|---|
| `/data/local/tmp/rish_shizuku.dex` | Shizuku shell loader (rish) |
| `/data/local/tmp/opencode-reset.sh` | `RISH_APPLICATION_ID=com.arlosoft.macrodroid`, runs the `svc data` cycle via Shizuku app_process |
| `/data/local/tmp/shizuku-watchdog.sh` | restarts `shizuku_server` every 30s if it dies |

Macro to create in MacroDroid (one-time, ~2 minutes):

1. Install **Shizuku** and **MacroDroid** (and Telegram). Start Shizuku
   (Wireless debugging / USB), grant MacroDroid Shizuku permission.
2. MacroDroid → Add macro:
   - **Trigger:** Notification received → Application: Telegram →
     Text contains/content is exactly `network-reset`.
   - **Action:** Shell script (Shizuku) → run
     `sh /data/local/tmp/opencode-reset.sh`.
3. Allow MacroDroid: notification access, battery-optimization exemption,
   Shizuku permission. Keep Telegram notifications ON for the bot chat and
   never leave that chat open on the phone.
4. Test: send the bot `network-reset` from the configured chat; the phone’s
   mobile data should cycle ~1s and the laptop’s public IP should change
   within ~10s. The reset engine exits 0 only when IPv4 (and IPv6 /64 when
   present) actually changed.

Phone reboot caveat: Shizuku stops on reboot — reopen Shizuku once after a
reboot (the watchdog keeps it alive while running, it cannot survive power-off).

## Phone IP-reset (MacroDroid + Shizuku) — required for automatic 429 recovery

How it works on the reference phone (verified live, Xiaomi/Android 16):
the relay’s reset engine sends a Telegram message whose text is **exactly**
`network-reset` → MacroDroid’s notification trigger matches that exact text →
MacroDroid runs a Shizuku-backed shell script → `svc data disable; sleep 1;
svc data enable` cycles the cellular PDN → the phone hotspot hands the laptop
a new public IPv4 **and** IPv6 /64 → the engine verifies both changed.

The exact text matters: `network-reset 02:31` does **not** fire the macro.
`telegram-alert.json` therefore uses `message: "network-reset"` with
`appendTimestamp: false`. The Telegram chat must post a real notification
(not muted, not DND, chat not open) or MacroDroid never sees it.

Phone files (shipped in `contrib/windows/phone/`, pushed by the installer):

| File on phone | Purpose |
|---|---|
| `/data/local/tmp/rish_shizuku.dex` | Shizuku shell loader (rish) |
| `/data/local/tmp/opencode-reset.sh` | `RISH_APPLICATION_ID=com.arlosoft.macrodroid`, runs the `svc data` cycle via Shizuku app_process |
| `/data/local/tmp/shizuku-watchdog.sh` | restarts `shizuku_server` every 30s if it dies |

Macro to create in MacroDroid (one-time, ~2 minutes):

1. Install **Shizuku** and **MacroDroid** (and Telegram). Start Shizuku
   (Wireless debugging / USB), grant MacroDroid Shizuku permission.
2. MacroDroid → Add macro:
   - **Trigger:** Notification received → Application: Telegram →
     Text contains/content is exactly `network-reset`.
   - **Action:** Shell script (Shizuku) → run
     `sh /data/local/tmp/opencode-reset.sh`.
3. Allow MacroDroid: notification access, battery-optimization exemption,
   Shizuku permission. Keep Telegram notifications ON for the bot chat and
   never leave that chat open on the phone.
4. Test: send the bot `network-reset` from the configured chat; the phone’s
   mobile data should cycle ~1s and the laptop’s public IP should change
   within ~10s. The reset engine exits 0 only when IPv4 (and IPv6 /64 when
   present) actually changed.

Phone reboot caveat: Shizuku stops on reboot — reopen Shizuku once after a
reboot (the watchdog keeps it alive while running, it cannot survive power-off).
