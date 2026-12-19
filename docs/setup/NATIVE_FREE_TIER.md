# Native free-tier transport

This documents the free-model lane in `opencode-cc` as of November 2026. It
replaces the separate DS Flash helper service and the fixed `:18790` listener.

Windows setup lives in [WINDOWS.md](WINDOWS.md).

## Why a Bun hop exists at all

Zen's free tier gates requests on client identity, not only on the request body.
Measured on 2026-11-08 with an identical body, key and headers: a request
carrying an established session id returned `200`, while the same request with
a fresh id returned `429 FreeUsageLimitError`. The free tier leases quota to a
session id. The earlier 2026-11-01 measurement (Bun `200`; Go, Node, Python and
curl `429`) was consistent with this: each non-Bun replay used a fresh id, so
it was denied regardless of its TLS stack.

A byte-for-byte replay that Bun completes successfully is rejected from Go when
it carries a fresh id, so the transport cannot be ported into the Go proxy
without also reproducing the session lease. `opencode-cc` therefore keeps
exactly one Bun hop and hides it: it starts the process itself on an ephemeral
loopback port, passes it an admission token, restarts it on exit, and stops it
on shutdown. There is no fixed port and no second service to manage.

## Shape of the deployment

```text
OpenCode CLI / T3 OpenCode ──────────────► https://opencode.ai  (direct, no CPA)

Claude Code / T3 (`oc/*`) ───────────────► CLIProxyAPI :8317 ──► opencode-cc :8787 ──┬──► Zen (paid)
                                                                           └──► Bun sidecar (free)
                                                                                ephemeral loopback port
Codex CLI (`cx/*`) ──────────────────────► CLIProxyAPI :8317 ──► Codex OAuth
Codex CLI (`ag/*`) ──────────────────────► CLIProxyAPI :8317 ──► Antigravity OAuth
Local LFM3 ──────────────────────────────► CLIProxyAPI :8317 ──► local LFM3 :8320
```

- OpenCode never references CPA. Its provider config must stay direct.
- Codex CLI uses CPA as its provider, but its selected model determines the
  backend: `cx/*` uses Codex OAuth, while `ag/*` uses Antigravity OAuth.
- CPA's `claude` group routes `oc/*` models to one `opencode-cc` provider; do
  not add a second provider for that same upstream, or CPA may round-robin
  between them unpredictably.
- Local LFM3 has its own CPA route and does not pass through `opencode-cc`.
- `opencode-cc` decides per request from the Zen model catalogue: a free model
  goes to the sidecar on whichever protocol the catalogue recommends for it
  (chat completions or Responses), everything else uses the hardened Go
  transport.

## Session affinity, account identity, and recovery

Free-tier behavior is not fully documented by OpenCode. Local probes show that
an accepted session id can matter, while successful phone-IP changes have also
restored access in some incidents. The generic `FreeUsageLimitError` does not
identify whether the cause is exhausted IP/account/session quota or a rejected
request shape. Treat the exact quota scope as empirical, not a contract.

The sidecar therefore:

1. derives the lease scope from the **account identity** (the captured
   workspace/org header) and client session headers for same-account keys, so
   rotating an expired key belonging to the same account does not discard an
   established lease. A key that hits `Workspace access denied` is learned as
   foreign and moved to its own `cred:<fingerprint>` lease lane;
2. captures the stock OpenCode request shape once per account. Captures contain
   workspace/org headers as well as the system prompt and tools; sending a new
   account's bearer with the previous account's captured workspace produces
   `Workspace access denied`. A key change alone does not recapture. On a
   workspace denial the sidecar drops the captured org/workspace headers for
   that key, takes a key-scoped lease, and retries once; it does not recapture
   the stock shape for a key from another account. The first attempt for a
   newly configured foreign key still carries the captured headers, so the
   denial is the discovery step. The bridge never waits on a per-request
   credential poll. A capture that lands while the account changes is only
   adopted if the file it wrote is newer than the capture started;
3. accepts the key selected by the Go credential pool on the authenticated
   loopback leg (`x-bridge-credential`). With no header it falls back to the
   active OpenCode database credential for standalone use. The inbound public
   `Authorization` is stripped before this leg, so a client key never leaks
   into the sidecar;
4. persists `scope -> {id, at, goodAt, cred}` and a small pool of recently
   accepted ids in `~/.local/share/opencode-native/sessions.json` (durable
   write + fsync, atomic rename, `0600`, capped at 512 scopes) so a service
   restart reuses the lease instead of losing it;
5. keeps the id for 24 hours of inactivity by default, refreshing the mapping
   at most every five minutes;
6. tries at most two recently accepted ids before invoking the shared reset
   engine once. The former default walked all 16 ids, producing up to 17 rapid
   identical 429s before egress recovery. After a successful reset, it retries
   once and, if needed, mints one fresh id for one final attempt;
7. caches a failed shape briefly only for the same model/request dimensions,
   account identity, **credential** and last successful egress reset. The lease
   and captured identity remain account-scoped, but the shape-failure cache is
   key-scoped: a key rotated in after a 429 must make a real attempt instead of
   inheriting the exhausted key's cached 429.

`BRIDGE_SESSION_ID` pins one id for smoke tests or recovery. It must match the
stock shape `^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$` and must not be the all-hex
spoof shape Zen rejects; anything else is logged as
`session_override_rejected` and not sent upstream. `BRIDGE_SESSION_STORE`
overrides the file path.

A fresh install has no leased id and cannot create one until the free window
reopens; `BRIDGE_SESSION_ID` can seed a known-leased id for a smoke test. Do
not delete `sessions.json` during a restart: the file is the lease record, not
a cache. A corrupt store is logged (`session_store_load_failed`) and treated as
empty rather than silently replaced.

The upstream chat API is stateless and the body carries the whole conversation,
so the id is an affinity/quota handle only, not a server-side conversation key.
This is an observed property of the free lane, not a documented guarantee.

### Long sessions and request-time pruning

The free tier also rejects a request whose prompt does not fit the window's
remaining token budget. Long agent runs accumulate tool output faster than
anything else, and a 100k+ token prompt can be rejected even when the model's
native context window is larger.

The sidecar prunes **at request time** in `transport.mjs`. Budgets scale with
the model's catalogue context window, which the Go transport passes to the
sidecar as `x-oc-model-context` on every free-lane request:

- context >= 500k: newest 24 tool results verbatim, up to 256k chars kept;
- context >= 120k: newest 16, up to 128k chars kept;
- smaller/unknown: newest 8 (or `BRIDGE_PRUNE_KEEP_RESULTS`), up to 64k chars;
- older results are replaced with the first 600 characters plus a marker;
- if the kept results still exceed the char budget, the oldest kept ones are
  trimmed until the rest fits (never below three);
- the same budgets apply to the Responses lane's `function_call_output`
  items, and the conversation-gate rebuild scales too (80 messages / 192k
  chars at >= 500k context, otherwise 40 / 96k). The Responses rebuild
  operates on `input` items; before this it only understood chat `messages`
  and silently no-oped for that lane.
- the client's stored conversation is untouched, and the model can re-run a
  tool when it needs the full output.

A single fixed budget (8 results / 64k for every model) was a silent nerf for
large-window models: a 1M-context model lost its earlier tool outputs exactly
like a 32k local model. Kill switch: `BRIDGE_PRUNE_TOOL_RESULTS=0`. Tuning:
`BRIDGE_PRUNE_KEEP_RESULTS`, `BRIDGE_PRUNE_KEEP_CHARS`,
`BRIDGE_PRUNE_PREVIEW_CHARS`. Pruning is logged as `context_pruned` with the
result count and characters removed (and `lane: "responses"` for that lane).

### Streaming visibility and key stickiness (2026-12-19)

Measured end-to-end (raw `:8787`, CPA `:8317`, and `claude-t3`) after a
"T3 shows zero deltas for Muse" report:

- The Responses lane at Zen delivers its SSE in one burst when generation
  completes (no per-token drip, reasoning summary empty, only
  `encrypted_content`). Identity-encoded requests do not change this; it is
  upstream behaviour, not proxy buffering — direct `:8787` and CPA timings
  match. First-token latency for these models *is* generation time.
- What the proxy controls now: reasoning deltas, when a model provides
  them, are forwarded to Anthropic clients as `thinking` blocks (with the
  item's `encrypted_content` as the signature) instead of being dropped; a
  summary present only at `output_item.done` is synthesized into one block.
  A 5s Anthropic `ping` keepalive covers quiet phases after upstream
  headers arrive, so harness idle timers do not fire mid-reasoning.
- Pooled-key selection now has a stable fallback hint
  (`conversation:<hash>` over system prefix + tool names + first user text)
  for clients/proxies that strip metadata/cache-control. Previously such
  requests round-robined to a different pooled account on every step,
  losing provider prompt cache and churning per-credential leases.
- Upstream request-start pacing is per credential, not one global queue
  serializing every conversation and key behind each other.
- `BRIDGE_MAX_TOOLS` in the shipped Linux env was `13`, below the canonical
  tool set size, silently truncating runnable tools in canonical order.
  The cap is a safety bound: keep it above the canonical set size (32).

## Free-model detection

`internal/proxy.IsFreeModel` is intentionally generic:

- any model whose name contains `-free` (namespace stripped first), or
- `big-pickle`.

No model list is pinned. A new free model works as soon as Zen serves it,
without an `opencode-cc` release.

## Tool-surface gate

Zen also gates the free lane on the tool set. Measured on 2026-11-02:

- the stock OpenCode 13 tools are the canonical prefix and are accepted;
- 19 total tools (13 canonical + 6 client tools) fail with
  `FreeUsageLimitError`, and the same turn at 13 tools returns 200;
- 20 total tools also fail. This is not a simple count: an unfamiliar tool name
  makes the request look like an unknown client.

The sidecar therefore:

1. replaces the client's tool list with the captured canonical tools;
2. **always sends the full captured 13-tool list**, even when the client
   cannot run a tool (today: Code Mode's `execute` for T3's Claude Code lane,
   which declares no execution tool). Pruning even one entry was measured to
   break the shape fingerprint: the request still returned
   `FreeUsageLimitError` while quota was available. A system note right after
   the captured prompt names the tools the client cannot run. If the model
   still calls one, the Go layer drops the call rather than sending an
   undeclared tool name to the client; the streaming Anthropic lane also emits
   a visible notice so the turn does not end silently;
3. suppresses client-only tools and logs `tools_suppressed` once per distinct
   tool-name set;
4. keeps the client's tools executable by translating the canonical call back
   to the declared tool name and argument keys (`shell`→`Bash`, `read`→`Read`,
   `skill`→`Skill`, `path`→`file_path`, …);
5. falls back to `Bash` + `rg` when the client does not declare `Grep`/`Glob`;
6. emits a visible text notice when a call cannot be resolved, instead of
   ending the turn silently.

`BRIDGE_CLIENT_TOOL_EXTRAS=1` appends client tools for deliberate experiments,
but that shape is known to be rejected by the free tier and is not the default.

`BRIDGE_KEEP_DEAD_TOOLS=0` is a debugging escape hatch that restores the old
pruned shape. Do not set it in production: the free-tier gate fingerprints the
complete stock tool set, and the pruned shape produced fake quota 429s. With the
default keep-all shape the sidecar logs `tools_unavailable_noted` (the client
cannot run a tool, but the tool is still sent); `tools_unavailable_pruned`
appears only when the kill switch actually removed one and should never be seen
in production.

The sidecar prepends the captured stock system prompt and substitutes today's
date at request time (the capture embeds its own date, so an identity captured
yesterday would otherwise be rejected). Non-canonical client system messages
are kept after the captured prompt; the stock block stays first.

## Protocol selection (catalogue-driven)

Zen serves its catalogue on two wire APIs, `/v1/chat/completions` and
`/v1/responses`, and a given model may support only one of them. Which one is
not a property of the model's name: it is published per model as
`recommended_api` (with the concrete endpoints under `api.<protocol>.base_url`).

`opencode-cc` reads `https://opencode.ai/inference/v1/models` at startup and
every 30 minutes, caches `recommended_api`, limits and reasoning efforts, and
routes every request from that record:

- `proxy.ProtocolForModel` is the single routing decision used by
  `/v1/messages`, `/v1/responses` and `/v1/chat/completions`;
- the Anthropic bridge and the Responses passthrough both post to the protocol
  the catalogue names, never to a hardcoded path;
- the reasoning-effort scale for a model without a hand-probed family row comes
  from `capabilities.reasoning.effort` (with `none`/`max` filtered, because some
  models advertise names they then reject);
- the sidecar receives the matching lane. `/v1/chat/completions` keeps the
  existing canonicalisation; `/v1/responses` rebuilds the same stock identity in
  the Responses dialect — the captured prompt as the first `developer` input
  item, the canonical toolset as flat function tools, then the caller's own
  system items and history.

Consequences worth knowing:

- A newly released Zen model works without a code change, including a model
  that only exists on `/v1/responses`. Nothing keys off a model name.
- The legacy prefix tables (`IsResponsesNativeModel`, `IsNativeAnthropicModel`)
  remain only as the cold-catalogue fallback. If the catalogue fetch fails,
  routing still works for the families those tables know.
- A model that the catalogue does not know is treated as chat, which is the
  conservative translation path.
- A catalogue family the relay cannot speak yet (`systemone`, used by
  `jev-1.13-free`) is skipped by the client sync tool with an explicit message
  rather than listed as a model that would fail per request.
- Captures record the protocol and endpoint they were taken from
  (`protocol`, `endpoint`). A capture taken on chat still supplies the canonical
  prompt for the Responses lane; the sidecar converts its tool list to the flat
  shape.
- A pooled key that belongs to a different workspace than the capture gets a
  `workspace access denied` 403. The sidecar learns that key as *foreign*,
  drops the captured `x-opencode-org-id`/`x-opencode-workspace-id`/
  `x-opencode-project` headers for it (the bearer key then selects the
  workspace upstream), gives it its own session lease and retries.

## Exposing a new free model to Claude Code and T3

The pickers are intentionally curated to three entries: DeepSeek V4.1 Flash,
Muse Ember 1.1, and local LFM3 Omni. `opencode-cc` still serves any catalogue
model; narrowing the pickers does not narrow the relay.

Two clients keep their own static lists and reject a model they do not know
(`CPA`: `unknown provider for model oc/<id>`; T3: the model is absent from the
picker):

- CLIProxyAPI's `api-keys.claude[].models` (the `opencode-cc` provider);
- T3's `providerInstances.claudeAgent.config.customModels`.

`scripts/sync-zen-models` reads the same catalogue and adds the missing free
models to both, preserving the rest of each file and writing a timestamped
backup on `--apply`. It is opt-in: running it widens the pickers beyond the
curated three, so run it only when you want that, and prune the lists again to
go back.

```bash
scripts/sync-zen-models                 # dry run: list what is missing
scripts/sync-zen-models --apply         # update CPA
scripts/sync-zen-models --apply --t3    # also update T3 (close T3 first)
```

CPA reads its config at startup, so restart it after `--apply`
(`systemctl --user restart cliproxyapi`), then restart T3. The launchers
(`claude-t3`, `localmodelhelper`) do not need this: they read the catalogue
directly, take the model's context window from it, and route any `oc/*` model.

## GLM compatibility

Zen replaced the legacy `prompt_cache_retention` field with
`prompt_cache_options`. DeepSeek tolerates the old name, but GLM rejects the
whole request with `unsupported_parameter`. The sidecar normalises the old
field to `prompt_cache_options: { mode: "implicit" }` before forwarding.

## Operations

| Item | Value |
|---|---|
| Owner | `opencode-cc.service` (systemd user unit) |
| Public port | `127.0.0.1:8787` |
| Sidecar port | ephemeral, discover with `journalctl --user -u opencode-cc` or `ss -ltnp` |
| Sidecar auth | random per-process token in `x-bridge-token`; loopback alone is not trusted |
| Data staged at | `<data-dir>/native/transport.mjs` and `capture.mjs` |
| Identity | `~/.local/share/opencode-native/identity.json` (shared with older installs) |
| Logs | `journalctl --user -u opencode-cc -f` |
| Retired | `opencode-native.service`, `opencode-cc-ds-flash.service`, `:18790`, `:18791` |

Keep `TimeoutStopSec` at **30 seconds or more**. The Go server drains active
HTTP requests for up to 15 seconds, then gives its Bun sidecar up to 8 seconds
to exit. A shorter systemd timeout can SIGKILL both processes mid-request.
The sidecar health response separates process liveness (`alive`) from identity
readiness (`ok`); `alive: true, ok: false` is normal while a first identity
capture is still running and must not trigger a watchdog restart.
CLIProxyAPI has no public `/health` or `/api/hello` route; use an authenticated
`GET /v1/models` to verify its model API. CPA also provides `/healthz` for a
lightweight liveness check. T3's periodic `HEAD /api/hello` probe is not a CPA
health check and returns 404; it does not indicate that model requests failed.

Useful checks:

```bash
systemctl --user is-active opencode-cc
ss -ltnp | grep -E ':(8787|18790|18791)\b'
curl --noproxy '*' -sS http://127.0.0.1:8787/api/health
journalctl --user -u opencode-cc --since '5 min ago' | grep native
```

The inbound public client key never reaches the sidecar. The Go layer
authenticates the client at the public listener, then sets
`x-bridge-credential` to the selected pool key on the loopback leg. In
standalone mode with no header, the sidecar resolves the live OpenCode
credential itself. The public `Authorization` is not forwarded.

## Configuration

All knobs are optional environment variables read by the sidecar:

| Variable | Default | Purpose |
|---|---|---|
| `BRIDGE_CLIENT_TOOL_EXTRAS` | unset | `1` = append client tools (not recommended; the free tier rejects the shape) |
| `BRIDGE_MAX_TOOLS` | `19` | tool-surface safety cap; keep it **above** the canonical set size (shipped env: `32`) so it never truncates runnable tools |
| `BRIDGE_PRUNE_KEEP_CHARS` | unset | pins the tool-result pruning char budget (otherwise scaled by catalogue context) |
| `BRIDGE_CLIENT_TOOL_PRIORITY` | `ToolSearch,DeferredToolPlaceholder,ReportFindings,ScheduleWakeup,Workflow,ListAgents` | extras preference order |
| `BRIDGE_MAX_TOOL_CHARS` | `38000` | hard character cap for the tool surface |
| `BRIDGE_MIN_START_GAP_MS` | `400` | spacing between request starts |
| `BRIDGE_HEADER_TIMEOUT_MS` | `240000` | first-attempt upstream header deadline |
| `BRIDGE_TRANSPORT_RETRY_BUDGET_MS` | `30000` | extra budget shared by transport retries (a header timeout is never retried) |
| `BRIDGE_MAX_AGGREGATE_BYTES` | `16777216` | cap for a buffered non-stream response |
| `BRIDGE_MAX_INFLIGHT` | `8` | concurrent requests |
| `BRIDGE_TRACE_DIR` | unset | dump normalized request bodies for diagnosis |
| `BRIDGE_RESET_SCRIPT` | `~/.config/opencode/scripts/request-reset.mjs` | shared egress reset engine |
| `BRIDGE_RESET_SOURCE` | `opencode-cc` | reset-engine source name |
| `BRIDGE_RESET_COOLDOWN_MS` | `60000` | minimum gap between automatic resets |
| `BRIDGE_RESET_TIMEOUT_MS` | `600000` | hard limit for one reset-engine run |
| `BRIDGE_RESET_SHARED_WAIT_MS` | `660000` | wait for a foreign reset lock (above the 600s stale threshold) |
| `BRIDGE_RESET_LOCK_STALE_MS` | `600000` | age at which a live-but-hung reset lock is reclaimed |
| `BRIDGE_SESSION_TTL_MS` | `86400000` | inactivity before a session id (and its lease) is rotated |
| `BRIDGE_SESSION_STORE` | `~/.local/share/opencode-native/sessions.json` | durable session-id store |
| `BRIDGE_SESSION_ID` | unset | pin one upstream session id (smoke tests, recovery) |
| `BRIDGE_LEASE_POOL_TTL_MS` | `86400000` | age after which an accepted id leaves the fallback pool |
| `BRIDGE_LEASE_POOL_LIMIT` | `16` | maximum accepted ids kept in the fallback pool |
| `BRIDGE_LEASE_FALLBACK_ATTEMPTS` | `2` | pool ids tried before a reset |
| `BRIDGE_SHAPE_FAILURE_TTL_MS` | `600000` | how long an unpassable request shape skips radio resets |
| `BRIDGE_GATE_PROBE_TIMEOUT_MS` | `20000` | deadline for the canonical 429 triage probe |
| `BRIDGE_GATE_PROBE_CACHE_MS` | `300000` | how long a probe verdict is trusted per credential+model |
| `BRIDGE_GATE_KEEP_MESSAGES` | `40` | newest messages kept by a conversation rebuild |
| `BRIDGE_GATE_REBUILD_MAX_CHARS` | `96000` | content budget for a rebuilt conversation |
| `BRIDGE_GATE_CONVERSATION_CACHE_MS` | `1800000` | how long a rebuilt conversation stays rebuilt |
| `BRIDGE_CAPTURE_MODEL_TIMEOUT_MS` | derived | per-model identity capture timeout |
| `BRIDGE_RESET_STATE` / `BRIDGE_RESET_LOCK` | the engine defaults | override only for tests |
| `BRIDGE_NODE` | `node` | interpreter for the reset engine |
| `OPENCODE_CC_BUN` | autodetect | Bun executable |

### Quota handling

A non-quota 429 is returned to the caller as-is. A free-tier
`FreeUsageLimitError` is ambiguous: it can reflect genuine quota, a
per-request shape mismatch, or a per-conversation state gate. The sidecar
therefore runs a **triage** before any key or egress action:

1. It sends a minimal canonical probe (`"ping"`) through the same
   `normalize()` path — stock system prompt, full 13-tool list, stock headers,
   stream shape — on the same credential with a fresh session id. The result is
   cached for five minutes per `credential|model` and single-flighted.
2. If the probe also fails, the class is **quota**. The existing lease
   fallback, one-egress-reset-per-request, credential rotation and four-attempt
   policy is unchanged.
3. If the probe passes and the request carries off-canonical extras (a client
   system message, `BRIDGE_CLIENT_TOOL_EXTRAS` tools, or a tool list that lost
   canonical entries), the class is **shape**. The request is rebuilt on the
   canonical system prompt and the complete canonical tool list, then retried
   once on the same key.
4. If the probe passes otherwise, the class is **conversation**. The sidecar
   rebuilds the dialogue: newest user-bounded window, canonical system prompt,
   a compaction note, message-content truncation to a 96k-character budget
   (messages are kept so tool-call pairs stay valid), and a fresh session id.
   It retries once and caches the conversation for 30 minutes so the next turn
   does not pay the probe again.
5. If the probe times out or errors, the class is **unknown** and the real 429
   is surfaced. An inconclusive probe is never proof of quota.

Recovery is bounded: at most one shape repair and one conversation rebuild per
request; after that the 429 is surfaced with the precise class. A 429 for
`shape`, `conversation` or `unknown` must never trigger key cycling or an
egress reset — neither changes the request or the conversation.

The Go free lane treats only an unclassified free-limit 429 as **limited, never
dead**, and cycles the configured keys:

1. the request starts on the current key; the sidecar attempts its own
   triage (probe, shape repair or conversation rebuild) for that key;
2. if the attempt still returns a labeled quota 429, the Go layer marks that
   key limited for 60 seconds and retries with the next key in cyclic order
   (`key1 → key2 → … → key5 → key1`). A 429 carrying `x-oc-gate: shape`,
   `conversation` or `unknown` is surfaced immediately;
3. every quota key attempt asks the sidecar to recover, but the shared reset
   engine is single-flight: requests inside its cooldown join or wait for one
   radio cycle instead of starting another. "A reset per key" means each key is
   tried with a reset request, not that five radios cycle for one request;
4. after a full pass over the pool, the lane backs off exponentially (5 s,
   10 s, 20 s, capped at 30 s) and starts the next pass. The cycle repeats
   until the request succeeds, its context is cancelled, a 3-minute wall-clock
   budget expires, or the 40-attempt ceiling is reached. The budget and ceiling
   keep a permanently limited IP from pinning an in-flight slot forever; in
   normal operation a pass is long enough to clear the reset cooldown.

Keys from different accounts do not permanently inherit the captured
account's `x-opencode-org-id` / `x-opencode-workspace-id`. The first attempt for
a newly configured key still carries the captured headers (that is how the
mismatch is discovered); a `403 Workspace access denied` then drops those
headers for that credential and moves it to a key-scoped lease lane. Leases are
key-scoped, so one account's session id is never replayed with another
account's key.

The sidecar adds diagnostic headers to a 429:

- `x-oc-native: 1`
- `x-oc-reset: manual` (non-quota 429), `failed` (reset failed, budget
  expired, or disabled), `shape` (request/conversation gate; no egress reset
  was run), or `skipped` (legacy: the caller sent `x-bridge-no-reset`; the
  current Go lane never does)
- `x-oc-gate: shape` (per-request fingerprint mismatch), `conversation`
  (conversation-state gate), or `unknown` (probe inconclusive). Omitted for
  genuine quota, which keeps the existing cycle contract.
- `x-oc-reset-source: opencode-cc`
- `retry-after` is deliberately **not** forwarded: the upstream value can be
  hours long and would lock local clients out. `x-oc-reset` describes the local
  recovery state instead.

The shape-failure cache is scoped by credential, account, egress and the last
successful reset time, so a rotated key makes a real attempt and a reset that
actually changed the egress is retried. The probe cache is cleared after a
successful quota reset, so the next 429 is triaged again rather than inheriting
the earlier verdict.

`/health` reports `quota.automaticRecovery: true`, the reset source, cooldown,
`gate` counters (`shape`, `conversation`, `quota`, `unknown`, repair counts,
probe pass/fail/error), and `lease.pool`, `lease.lastGoodAgeMs`,
`lease.fallbackAttempts` for diagnosis. The engine still owns the radio, the
lock, the cooldown and the reset state; the sidecar only asks it to act.

## Migration from the fixed-port helper

1. Stop and disable `opencode-native.service`.
2. Remove `~/.config/systemd/user/opencode-cc.service.d/ds-flash.conf` (the
   `OPENCODE_CC_DS_FLASH_FETCH_URL` drop-in).
3. `systemctl --user daemon-reload`.
4. Install the new `opencode-cc` binary and restart only `opencode-cc.service`.
5. Confirm `ss -ltnp` shows `:8787` and no `:18790`/`:18791`.
6. Confirm the journal says `native free-tier transport on 127.0.0.1:<port>`.

`OPENCODE_CC_DS_FLASH_FETCH_URL` is no longer read; a stale drop-in is inert
but should be removed so the next operator is not misled.

## Rollback

Back up the binary, units and config before deploying. To roll back:

```bash
systemctl --user stop opencode-cc.service
install -m 0755 <backup>/opencode-cc ~/.local/bin/opencode-cc
# Restore units/config from the backup, then:
systemctl --user daemon-reload
systemctl --user start opencode-cc.service
```

The old code path required `OPENCODE_CC_DS_FLASH_FETCH_URL` plus a running
Bun helper. If that is the rollback target, restore the helper unit and drop-in
together; starting either half alone leaves free models broken.

## Verification

Run one request per client shape. A health response proves nothing.

```bash
KEY=<cpa-client-key>
for model in oc/deepseek-v4.1-flash-free oc/glm-5.3-flash-free; do
  for shape in messages chat/completions responses; do
    body='{"model":"'$model'","max_tokens":16,"messages":[{"role":"user","content":"Reply with exactly OK"}]}'
    [ "$shape" = responses ] && body='{"model":"'$model'","input":"Reply with exactly OK","max_output_tokens":16}'
    curl --noproxy '*' -sS -o /dev/null -w "$model $shape %{http_code}\n" \
      "http://127.0.0.1:8317/v1/$shape" \
      -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d "$body"
  done
done

codex exec --profile cliproxyapi-glm-free --skip-git-repo-check "Reply with exactly GLM-OK"
codex exec --profile cliproxyapi-deepseek-free --skip-git-repo-check "Reply with exactly DS-OK"
```

For T3 Claude, the configured binary is `~/.local/bin/claude-t3`
(`install -m 0755 scripts/claude-t3 ~/.local/bin/claude-t3`). It rewrites
`--tools default` to a lean set and adds `--strict-mcp-config` for free models;
local models get a four-tool set, a short system prompt, low effort and their
context hint. Free models keep the catalogue's context window, and paid models
pass through untouched.

## Model metadata

`https://opencode.ai/inference/v1/models` is the authority for context, output
and effort levels; the relay and both launchers read it. Values observed on
2026-12-15:

| Model | Context | Max output | Notes |
|---|---|---|---|
| `oc/deepseek-v4.1-flash-free` | 200,000 | 32,000 | canonical `deepseek-v4.1-flash-1214` |
| `oc/muse-ember-1.1-free` | 1,048,576 | 270,000 | Responses API only; effort minimal…max |
| `oc/nemotron-3.5-lightning-free` | 262,144 | 32,768 | chat; example of an uncaptured model |
| `ag/gemini-3.8-flash-high` | 1,048,576 | 65,536 | effort baked into the ID |
| `cx/gpt-6-luna` | 500,000 curated (1,000,000 max) | 128,000 | Codex profile uses the 500k middle |
| `local/lfm3-omni-2b` | 32,768 | 4,096 | llama-swap, CPU |

Claude Code derives its assumed window from the model ID and `behavesAs`, so a
free row that behaves as a larger model makes Claude Code send contexts Zen
rejects. `~/.claude/settings.json` therefore points DeepSeek at a 200k profile
(`claude-opus-4-6`) and leaves Muse unaliased. The launchers also override the
window from the catalogue: T3 exports a global
`CLAUDE_CODE_MAX_CONTEXT_TOKENS=200000`, and `claude-t3` replaces it with the
model's real value (Muse 1,048,576, Nemotron 262,144, DeepSeek 200,000).
`CLAUDE_CODE_MAX_CONTEXT_TOKENS` is still ignored for a model ID Claude Code
resolves to a known model, which is why the `behavesAs` mapping has to be right.

### Muse Ember in plain `opencode`

The `opencode` CLI's own picker is not the relay's list. Measured 2026-12-19 on
OpenCode v2.5.1:

- Its compiled catalogue has no `muse-ember-1.1-free`; the build's free
  chat-completions set is five models, and the model is Responses-API-only.
  The refreshed `models-dev:v7:catalog` row in
  `~/.local/share/opencode/opencode.db` and the stale
  `~/.cache/opencode/models.json` file do contain the model, but the builtin
  `opencode` provider does not expose it. Adding it under
  `provider.opencode.models` (deprecated) or `providers.opencode.models` is
  ignored for availability.
- The credential `opencode auth login` stores in the DB `credential` table
  (integration `opencode`, label "OpenCode Console") is an `oc_sk_` key with a
  narrow entitlement: `/inference/v1/models` returns 37 models and no
  `muse-ember-1.1-free`. The five pooled keys in
  `~/.config/opencode-cc/env` return 98–135 models each and include it.

A custom provider in `~/.config/opencode/opencode.json` using the same
Responses package as the catalogue works, direct to Zen with no relay:

```json
"providers": {
  "zen": {
    "name": "OpenCode Zen (entitled key)",
    "package": "@opencode/ai/providers/openai/responses",
    "settings": {
      "baseURL": "https://opencode.ai/inference/openai/v1",
      "apiKey": "<one of OPENCODE_CC_KEY_1..5>"
    },
    "models": {
      "muse-ember-1.1-free": {
        "modelID": "muse-ember-1.1-free",
        "type": "chat",
        "name": "Muse Ember 1.1 Free",
        "family": "muse-ember-free",
        "package": "@opencode/ai/providers/openai/responses",
        "capabilities": {"tools": true, "input": ["text", "image", "video", "pdf"], "output": ["text"], "temperature": true},
        "cost": [{"input": 0, "output": 0, "cache": {"read": 0, "write": 0}}],
        "limit": {"context": 1048576, "output": 270000}
      }
    }
  }
}
```

The model runs without `variants`; copy the `variants` array from the refreshed
cache entry if effort selection is wanted. `opencode models` then lists
`zen/muse-ember-1.1-free`, and both `opencode run --model
zen/muse-ember-1.1-free` and `--standalone` reply. Keep `opencode.json` at
mode 600 since it now holds a live key. The builtin
`opencode/deepseek-v4.1-flash-free` continues to work through the stored
Console credential, and switching `OPENCODE_API_KEY` to a pooled key adds the
`opencode-go/*` models.

## Known limits

- The sidecar needs a recent `opencode` on `PATH` to recap its identity when
  the installed version changes.
- A very large client tool surface is trimmed, not rejected. The client may
  lose access to tools it declared; the canonical six client slots are kept in
  client order, so important tools belong first.
- Free-tier eligibility is an upstream policy, not a property of this proxy.
  A 200 today does not promise a 200 tomorrow.
