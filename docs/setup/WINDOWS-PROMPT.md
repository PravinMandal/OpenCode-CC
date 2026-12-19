You are setting up this Windows machine with the OpenCode-CC stack from this
repo: Claude Code / T3 Code -> local relay (127.0.0.1:8787) -> OpenCode Zen
free models (oc/deepseek-v4.1-flash-free, oc/muse-ember-1.1-free), plus the
phone IP-reset so a free-limit 429 rotates the public IP automatically.

FIRST: read docs/setup/WINDOWS-QUICKSTART.md in this repo completely,
including the "Phone IP-reset" section. Then read docs/setup/WINDOWS.md
for failure recovery.

ASK ME FOR, AND ONLY FOR:
  1. My OpenCode Zen API key(s) — any number, 1 is enough. Keys look like oc_sk_...
  2. My Telegram bot token and chat id (optional — if I say I don't have them,
     skip Telegram and the phone parts entirely; never prompt for anything else).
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
   Expected tail: "relay healthy", "relay client key ready",
   "Claude settings merged", and (when Telegram is set and a phone is on
   ADB) "phone reset files pushed". Do NOT install Go unless the repo root
   has no opencode-cc.exe/claude-oc.exe, and do NOT install opencode-ai from
   npm — the npm line is v1 and breaks the free tier. The identity captures
   in contrib/windows/identity/ are public (no keys inside) and are installed
   by the script; no OpenCode CLI is needed.

3. Models — verify through Claude itself, report the exact reply:
     claude --model oc/deepseek-v4.1-flash-free -p "Reply with exactly DS-OK"    -> DS-OK
     claude --model oc/muse-ember-1.1-free -p "Reply with exactly MUSE-OK"       -> MUSE-OK
     claude --model local/<volunteered-model> -p "Reply with exactly LOCAL-OK"   # only if volunteered

4. Phone reset (only when Telegram was configured) — the installer pushed
   contrib\windows\phone\* to /data/local/tmp/ over ADB. Walk me through the
   MacroDroid macro in the "Phone IP-reset" section of WINDOWS-QUICKSTART.md
   (trigger: Telegram notification with text exactly "network-reset"; action:
   Shizuku shell script `sh /data/local/tmp/opencode-reset.sh`), confirm
   Shizuku is running with MacroDroid granted, notification access and
   battery exemption allowed, then test once: record the public IP, send the
   bot "network-reset", confirm mobile data cycles and the IP changes.
   Report before/after IPs as evidence. Never fake this — if the macro does
   not fire, say so with the exact notification/macro settings you used.
   Remind me: Shizuku must be reopened after a phone reboot, and the bot chat
   must stay closed/muted-off on the phone or no notification fires.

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
