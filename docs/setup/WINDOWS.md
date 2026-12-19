# Windows

The Linux deployment runs Claude Code and T3 Code against a local relay
(`opencode-cc`, port 8787) that carries OpenCode Zen free-tier traffic, plus a
separate router for the local model. Windows runs the same shape:

```
T3 Code ──┐
          ├── claude-oc.exe ──┬── oc/*    ──> opencode-cc.exe :8787 ──> opencode.ai/inference
Claude ───┘                  └── local/* ──> OmniRouter ──────────────> llama.cpp / llama-swap
```

`claude-oc.exe` picks the upstream from the model id, sets the context window
from Zen's public catalogue, and keeps free-tier requests inside the tool-schema
budget. `opencode-cc.exe` owns key rotation, the Bun identity sidecar, and the
free-limit reset path. OmniRouter only has to serve the local model.

## Prerequisites

| Tool | Why | Install |
|---|---|---|
| Go 1.24+ | build both `.exe` files | `winget install GoLang.Go` |
| Bun 1.3+ | the free-tier sidecar | `powershell -c "irm bun.sh/install.ps1 \| iex"` |
| Node 22+ | reset engine, plugins, `opencode` | `winget install OpenJS.NodeJS.LTS` |
| OpenCode CLI | identity capture; not needed when captures are copied | reference build is v2.5.1, not the npm `opencode-ai` v1 line |
| Claude Code | the client | `npm install -g @anthropic-ai/claude-code` |
| T3 Code | the desktop app | normal installer |
| OmniRouter | local model only | its own installer |

`bun`, `node`, `opencode` and `claude` must all be on `PATH` for the account that
runs the relay and T3.

## Build

From the repository root:

```powershell
go build -o bin\opencode-cc.exe .
go build -o bin\claude-oc.exe .\cmd\claude-oc
```

`build.bat` additionally builds the web panel; the relay does not need it.

On first start the relay writes its Bun scripts into `<data>\native` and creates
`cpa-relay-key.json` next to `config.json`. That file's `plain_key` is the bearer
token Claude Code sends.

## Free-tier identity

Zen's free tier compares the request with the stock OpenCode client's identity
(system prompt, tool schemas, headers, session id). The relay does not synthesise
that identity; it loads captures from
`%USERPROFILE%\.local\share\opencode-native\`:

- `identity.json` — default identity, used when a model has no file
- `identity-<model>.json` — per-model identity, e.g. `identity-muse-ember-1.1-free.json`
- `sessions.json` — the accepted session-id lease

Two ways to populate it:

1. **Copy the captures** from a machine that already works. This is the only
   route that does not depend on the installed CLI version, and it is the
   recommended one for Windows. Copy the files before the first request.
2. Install OpenCode **v2.5.1** and let the relay capture at runtime. Capture runs
   `opencode --standalone run` against a local mock. A different major version
   (the npm `opencode-ai` package is the v1 line) produces a different identity,
   and the free tier rejects it: do not mix versions.

With captures in place and no CLI installed, the version probe returns
`unknown`, the relay keeps the captures instead of recapturing, and the sidecar
runs on them.

## Relay data directory

`%USERPROFILE%\.config\opencode-cc\` holds `config.json` and `env`:

`config.json`:

```json
{
  "listen_addr": "127.0.0.1:8787",
  "upstream_base": "https://opencode.ai/inference",
  "native_anthropic": true,
  "panel_token": "<random panel secret>",
  "require_api_key": true,
  "default_model": "deepseek-v4.1-flash-free",
  "model_mappings": [{"match": "*", "target": ""}],
  "bridge_default_effort": "high",
  "thinking_budget_mappings": [
    {"match": "glm-5.3-flash-free", "field": "reasoning_effort"},
    {"match": "deepseek-v4.1-flash-free", "field": "reasoning_effort", "low": 1024, "medium": 4096, "high": 8192, "max": 16384},
    {"match": "glm-", "field": "thinking", "low": 1024, "medium": 4096, "high": 8192, "max": 16384},
    {"match": "kimi-", "field": "thinking_budget", "low": 1024, "medium": 4096, "high": 8192, "max": 16384},
    {"match": "moonshot-", "field": "thinking_budget", "low": 1024, "medium": 4096, "high": 8192, "max": 16384}
  ],
  "zen_api_key": "env:OPENCODE_CC_KEY_1",
  "upstreams": [
    {"base_url": "https://opencode.ai/inference", "api_key": "env:OPENCODE_CC_KEY_1", "name": "native-opencode-1", "enabled": true},
    {"base_url": "https://opencode.ai/inference", "api_key": "env:OPENCODE_CC_KEY_2", "name": "native-opencode-2", "enabled": true},
    {"base_url": "https://opencode.ai/inference", "api_key": "env:OPENCODE_CC_KEY_3", "name": "native-opencode-3", "enabled": true},
    {"base_url": "https://opencode.ai/inference", "api_key": "env:OPENCODE_CC_KEY_4", "name": "native-opencode-4", "enabled": true},
    {"base_url": "https://opencode.ai/inference", "api_key": "env:OPENCODE_CC_KEY_5", "name": "native-opencode-5", "enabled": true}
  ]
}
```

`env` (the relay reads these names through the `env:` references):

```
BRIDGE_CLIENT_TOOL_EXTRAS=0
BRIDGE_MAX_TOOLS=32
OPENCODE_CC_KEY_1=oc_sk_...
OPENCODE_CC_KEY_2=oc_sk_...
OPENCODE_CC_KEY_3=oc_sk_...
OPENCODE_CC_KEY_4=oc_sk_...
OPENCODE_CC_KEY_5=oc_sk_...
```

A key that returns 401/403 is parked for five minutes and rotated; a 429 marks
it limited for 60 seconds. Keys may belong to different accounts. Never put a
key in the repository.

Start it at logon with `contrib/windows/run-opencode-cc.ps1` (it loads `env`
before running the exe):

```powershell
schtasks /Create /TN opencode-cc /SC ONLOGON /RL LIMITED /F /TR "powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File $env:USERPROFILE\Projects\OpenCode-CC\contrib\windows\run-opencode-cc.ps1"
```

The relay does not invent a client key. Create one once it is running and keep
it in `cpa-relay-key.json` (the wrapper and Claude Code both read `plain_key`
from there):

```powershell
$root = "$env:USERPROFILE\.config\opencode-cc"
$panel = "<the panel_token from config.json>"
$created = Invoke-RestMethod http://127.0.0.1:8787/api/keys -Method Post `
  -Headers @{ authorization = "Bearer $panel" } -ContentType "application/json" `
  -Body '{"name":"claude-code"}'
$created | ConvertTo-Json | Set-Content "$root\cpa-relay-key.json"
$created | Select-Object id, name, plain_key
```

With `require_api_key` false the token is optional; the loopback listener is
then open to every local process, so keep it true.

## claude-oc.exe

Install it somewhere on `PATH` (`%USERPROFILE%\.local\bin\claude-oc.exe` fits).

| Variable | Meaning | Default |
|---|---|---|
| `CLAUDE_OC_CLAUDE` | full path to `claude.exe` / `claude.cmd` | found on `PATH` |
| `CLAUDE_OC_RELAY_TOKEN` | relay bearer token | `plain_key` from `cpa-relay-key.json` |
| `CLAUDE_OC_LOCAL_BASE` | OmniRouter base URL | unset (local model needs it) |
| `CLAUDE_OC_LOCAL_TOKEN` | OmniRouter token | unset |
| `CLAUDE_OC_CONTEXT` | force a context window | catalogue |
| `CLAUDE_OC_CATALOG_FILE` | local catalogue JSON instead of the live fetch | live fetch |

`oc/*` requests use `http://127.0.0.1:8787`, the relay token, and the context
window from `https://opencode.ai/inference/v1/models` (cached 15 minutes under
`%LOCALAPPDATA%\opencode-cc\zen-catalog.json`). `local/*` uses OmniRouter with
32768 context, four tools, a short system prompt and low effort. Any other model
id passes through untouched.

The wrapper also rewrites `--tools default` to a lean set (the free tier measures
tool-schema bytes), adds `--strict-mcp-config`, merges the caller's `--settings`
JSON, and applies the same values to the child environment.

## Claude Code

`%USERPROFILE%\.claude\settings.json`:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:8787",
    "ANTHROPIC_AUTH_TOKEN": "<cpa-relay-key.json plain_key>",
    "ANTHROPIC_MODEL": "oc/deepseek-v4.1-flash-free",
    "ANTHROPIC_CUSTOM_MODEL_OPTION": "local/lfm3-omni-2b",
    "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY": "0"
  },
  "model": "oc/deepseek-v4.1-flash-free",
  "modelPicker": {
    "replaceBuiltInOptions": true,
    "options": [
      {"model": "oc/deepseek-v4.1-flash-free", "label": "DeepSeek V4.1 Flash 1214 Free", "description": "200k context · 32k output · low/high/max reasoning", "behavesAs": "claude-opus-4-6"},
      {"model": "oc/muse-ember-1.1-free", "label": "Muse Ember 1.1 Free", "description": "1M context · 270k output · low/medium/high/xhigh/max reasoning"},
      {"model": "local/lfm3-omni-2b", "label": "LFM3 Omni 2B (local)", "description": "Local CPU · 32k context · text + images + audio in"}
    ]
  }
}
```

Pointing the base URL at the relay means plain `claude` works with DeepSeek. For
Muse, `claude-oc --model oc/muse-ember-1.1-free` overrides the base URL, token
and context. Directing everything through OmniRouter also works if it can alias
`oc/*` to `http://127.0.0.1:8787`; the wrapper route needs no OmniRouter support
for the Zen models.

## T3 Code

Locate the settings file (usually `%APPDATA%\t3\userdata\settings.json`).

```json
{
  "providerInstances": {
    "claudeAgent": {
      "driver": "claudeAgent",
      "displayName": "Claude",
      "enabled": true,
      "usageAccess": "allowed",
      "config": {
        "binaryPath": "C:\\Users\\<you>\\.local\\bin\\claude-oc.exe",
        "customModels": [
          {"slug": "oc/deepseek-v4.1-flash-free", "name": "DeepSeek V4.1 Flash 1214 Free", "description": "200k context, 32k output tokens", "capabilities": {"optionDescriptors": [
            {"id": "effort", "label": "Reasoning", "type": "select", "currentValue": "max", "options": [{"id": "low", "label": "Low"}, {"id": "high", "label": "High"}, {"id": "max", "label": "Max", "isDefault": true}]},
            {"id": "contextWindow", "label": "Context Window", "type": "select", "currentValue": "200k", "options": [{"id": "200k", "label": "200k", "isDefault": true}]}
          ]}},
          {"slug": "oc/muse-ember-1.1-free", "name": "Muse Ember 1.1 Free", "description": "1M context, 270k output tokens", "capabilities": {"optionDescriptors": [
            {"id": "effort", "label": "Reasoning", "type": "select", "currentValue": "max", "options": [{"id": "low", "label": "Low"}, {"id": "medium", "label": "Medium"}, {"id": "high", "label": "High"}, {"id": "xhigh", "label": "XHigh"}, {"id": "max", "label": "Max", "isDefault": true}]},
            {"id": "contextWindow", "label": "Context Window", "type": "select", "currentValue": "1m", "options": [{"id": "1m", "label": "1M", "isDefault": true}]}
          ]}},
          {"slug": "local/lfm3-omni-2b", "name": "LFM3 Omni 2B (local)", "description": "Local CPU · 32k context · 4k output · text/image/audio input", "capabilities": {"optionDescriptors": [
            {"id": "effort", "label": "Reasoning", "type": "select", "currentValue": "low", "options": [{"id": "low", "label": "Low", "isDefault": true}]},
            {"id": "contextWindow", "label": "Context Window", "type": "select", "currentValue": "32k", "options": [{"id": "32k", "label": "32k", "isDefault": true}]}
          ]}}
        ]
      }
    }
  },
  "providerModelPreferences": {
    "claudeAgent": {
      "modelOrder": [
        "oc/deepseek-v4.1-flash-free",
        "oc/muse-ember-1.1-free",
        "local/lfm3-omni-2b"
      ]
    }
  }
}
```

Never leave an `oc/*` id in `hiddenModels`; T3 hides new catalogue models by
default and an id that is both hidden and ordered disappears from the picker.
T3 may rewrite this file on exit, so edit it while T3 is closed.

## Local model

`local/lfm3-omni-2b` needs OmniRouter to expose an Anthropic-compatible endpoint
whose upstream is llama.cpp/llama-swap carrying the LFM3 model. Set
`CLAUDE_OC_LOCAL_BASE` and `CLAUDE_OC_LOCAL_TOKEN` for the account that runs T3.
The model id is forwarded unchanged, so OmniRouter must map it.

## Free-limit reset

`scripts/request-reset-windows.mjs` is the Windows reset engine. It posts the
configured trigger to Telegram, waits for the public address to change, and
returns the relay's exit codes (`0` ok/skip, `2` busy, `3` refused, `4` budget,
`5` no config, `6` disabled, `7` dry run). Install:

```powershell
Copy-Item scripts\request-reset-windows.mjs "$env:USERPROFILE\.config\opencode\scripts\"
New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\opencode" | Out-Null
```

`%USERPROFILE%\.config\opencode\telegram-alert.json`:

```json
{
  "token": "<bot token>",
  "chatIDs": ["<chat id>"],
  "message": "network-reset",
  "appendTimestamp": false,
  "cooldownSeconds": 120,
  "alertPatterns": ["free usage limit", "Free models work in opencode", "FreeUsageLimitError"]
}
```

The phone side is a MacroDroid (or equivalent) rule that reacts to that message
by toggling mobile data, which changes the hotspot's public address. Nothing on
Windows talks to the phone directly.

Point the relay and the OpenCode plugin at the Windows engine. Both processes
need the variable, so use the user environment (a new terminal and a relay
restart pick it up); the relay env loader also expands `%VAR%` if you prefer the
file:

```powershell
setx BRIDGE_RESET_SCRIPT "$env:USERPROFILE\.config\opencode\scripts\request-reset-windows.mjs"
setx OPENCODE_RESET_SCRIPT "$env:USERPROFILE\.config\opencode\scripts\request-reset-windows.mjs"
setx BRIDGE_NODE "node"
```

The relay sets `RESET_ALLOW_AUTOMATIC=1` itself. Manual runs:

```powershell
node "$env:USERPROFILE\.config\opencode\scripts\request-reset-windows.mjs" --dry-run
node "$env:USERPROFILE\.config\opencode\scripts\request-reset-windows.mjs"
```

`--dry-run` sends the Telegram message and stops before verification (exit 7).

## OpenCode plugins

Copy `contrib/opencode/plugins/telegram-usage-alert` and
`contrib/opencode/plugins/context-prune` into
`%USERPROFILE%\.config\opencode\plugins\`. The first sends the Telegram alert and
joins the reset lock when an OpenCode direct session hits a free-limit error;
the second prunes old tool output so long threads stay inside the free window.

OpenCode on Windows reads `%USERPROFILE%\.config\opencode\opencode.json`. Copy
the Linux `opencode.json` selectively; it contains absolute Linux paths.

## Verification

```powershell
# relay up, sidecar ready
Invoke-RestMethod http://127.0.0.1:8787/healthz

# relay answers Anthropic clients with the oc/ prefix
$key = (Get-Content "$env:USERPROFILE\.config\opencode-cc\cpa-relay-key.json" | ConvertFrom-Json).plain_key
Invoke-RestMethod http://127.0.0.1:8787/v1/messages -Method Post `
  -Headers @{ authorization = "Bearer $key"; "anthropic-version" = "2023-06-01" } `
  -ContentType "application/json" `
  -Body '{"model":"oc/deepseek-v4.1-flash-free","max_tokens":8,"messages":[{"role":"user","content":"Reply OK"}]}'

# wrapper picks the right upstream and window
$env:CLAUDE_OC_CLAUDE = "C:\path\to\claude.cmd"
claude-oc --model oc/muse-ember-1.1-free -p "Reply with exactly MUSE-OK"
claude-oc --model oc/deepseek-v4.1-flash-free -p "Reply with exactly DS-OK"
claude-oc --model local/lfm3-omni-2b -p "Reply with exactly LOCAL-OK"
```

Expected: HTTP 200 from `/healthz`, a `content` array from `/v1/messages`, and
the three exact replies. A `429 FreeUsageLimitError` is a quota/IP condition, not
a configuration error: the relay rotates keys and runs the reset engine.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `spawn bun ENOENT` | Bun not on the service account's `PATH` | install Bun, restart the task |
| `FreeUsageLimitError` on every model | relay not running or wrong base URL | check `:8787/healthz`, then the caller's `ANTHROPIC_BASE_URL` |
| `unknown provider for model` | a router in front of the relay has no alias for the id | add the alias or point the wrapper straight at `:8787` |
| Muse answers with a 200k window | `--settings` env did not win | the wrapper also sets the process env; confirm `CLAUDE_CODE_MAX_CONTEXT_TOKENS` in the child |
| T3 picker shows models you hid | stale `hiddenModels` | remove the id, close T3 before editing |
| Reset exits 5 | no `telegram-alert.json` | create it, 0600 |
| Reset exits 6 | `reset.disabled` exists | delete `%USERPROFILE%\.local\share\opencode\reset.disabled` |
