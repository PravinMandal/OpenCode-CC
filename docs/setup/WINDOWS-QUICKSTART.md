# Windows quick-start — give this file to your agent

Paste the prompt at the bottom into T3 Code / Claude Code on Windows. The
agent collects exactly two things from you, then everything else is automatic:

1. Your OpenCode Zen API key(s) — **any number** (1, 2, 3, 5…).
2. Your Telegram bot token + chat id (optional; enables the phone IP-reset).
3. Optionally, your local router's base URL/token/model id — only if you want
   the local `local/<model>` entry. VansRouter, OmniRouter and CLI Proxy API
   all work the same way here.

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
free models (oc/deepseek-v4.1-flash-free, oc/muse-ember-1.1-free) plus one
optional local model through my local router.

FIRST: read docs/setup/WINDOWS-QUICKSTART.md in this repo completely.
Then read docs/setup/WINDOWS.md for the failure-recovery section.

ASK ME FOR, AND ONLY FOR:
  1. My OpenCode Zen API key(s) — any number, 1 is enough. Keys look like oc_sk_...
  2. My Telegram bot token and chat id (optional — skip if I say so).
  3. My local router base URL, token and model id (optional — skip if I say so).
Do not guess these. If I don't answer, stop and ask again.

THEN RUN, in PowerShell from the repo root:
  $env:OPENCODE_CC_KEYS = "<my keys, comma separated>"
  $env:TELEGRAM_BOT_TOKEN = "<token>"       # only if given
  $env:TELEGRAM_CHAT_ID = "<chat id>"       # only if given
  $env:CLAUDE_OC_LOCAL_BASE = "<base url>"  # only if given
  $env:CLAUDE_OC_LOCAL_TOKEN = "<token>"    # only if given
  powershell -NoProfile -ExecutionPolicy Bypass -File .\contrib\windows\setup-windows.ps1

Prerequisites bun + node must be on PATH first (winget install Oven-sh.Bun
OpenJS.NodeJS if missing). Do NOT install Go unless the repo root has no
opencode-cc.exe/claude-oc.exe, and do NOT install opencode-ai from npm — the
npm line is v1 and breaks the free tier. The identity captures in
contrib/windows/identity/ are public (no keys inside) and are installed by
the script; no OpenCode CLI is needed.

VERIFY (report pass/fail with the exact reply or HTTP status):
  claude --model oc/deepseek-v4.1-flash-free -p "Reply with exactly DS-OK"
  claude --model oc/muse-ember-1.1-free -p "Reply with exactly MUSE-OK"
  claude --model local/<my-local-model> -p "Reply with exactly LOCAL-OK"   # if local was configured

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

## After setup

- Pick models in Claude/T3: `oc/deepseek-v4.1-flash-free` (default),
  `oc/muse-ember-1.1-free`, `local/<your-model>`.
- Plain terminal OpenCode: add the `zen` provider from
  [the Muse-in-plain-OpenCode section of NATIVE_FREE_TIER.md](NATIVE_FREE_TIER.md#muse-ember-in-plain-opencode).
- Phone IP-reset: if Telegram was configured, your phone needs an automation
  (e.g. MacroDroid) that reacts to the `network-reset` message by toggling
  mobile data. Without it the relay logs the 429 and retries next request.
- More keys later: edit `%USERPROFILE%\.config\opencode-cc\env` (add
  `OPENCODE_CC_KEY_N=…`) and add a matching upstream entry in `config.json`.
  Unset `env:` entries are skipped, so partial pools are safe.
