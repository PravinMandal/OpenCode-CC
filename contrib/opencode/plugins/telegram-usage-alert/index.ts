import { Plugin } from "@opencode/plugin"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createDeduper, DEFAULT_ALERT_PATTERNS, detect, loadConfig, log, type Alert, type AlertConfig, type ProviderError } from "./notify.ts"

const EVENT_TYPES = [
  "session.execution.failed",
  "session.execution.interrupted",
  "session.execution.succeeded",
  "session.step.failed",
  "session.retry.scheduled",
] as const

/**
 * OpenCode 2.2.5 caps one step at ten retries (`Schedule.recurs(10)`). This
 * plugin's own budget is deliberately shorter: four retries at 30s, 1m, 2m and
 * 3m. After the fourth retry fails, the hook returns `{retry:false}` so
 * OpenCode stops the step, and the terminal event is not resumed. A real new
 * user turn starts a new step (`attempt === 2`) and gets a fresh four-retry
 * budget; a step started by the plugin's own synthetic resume continues the
 * existing budget instead of resetting it.
 */
// User-chosen recovery ladder. The user changed the policy on 2026-11-08 from
// an indefinite ladder to exactly four attempts. Do not flatten or lengthen it
// without the user's explicit instruction: the four rungs give the phone radio
// time to reconnect, and stopping after the fourth prevents a burst of resets
// from burning through fresh IPs forever.
const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 180_000] as const
const RETRY_BUDGET = RETRY_DELAYS_MS.length
// How long a synthetic resume is considered the owner of the next attempt-2
// step when the completion event is lost. The synthetic prompt is queued
// immediately, so its step normally starts seconds later and its completion
// (`session.execution.succeeded` / `.interrupted`) clears this marker first. The
// time bound is only a fallback for a dropped event stream; it stops a stale
// flag from hiding a much later user turn.
const SYNTHETIC_STEP_WINDOW_MS = 30_000
// Checkpoint leases only need to collapse duplicate plugin instances racing on
// the same event. They must not outlive the incident: the rung keys are reused
// by the next incident, and a long lease would silently suppress its messages.
// Five seconds covers the duplicate-instance race; a new incident that starts
// inside that window may lose only its matching rung, never the whole ladder.
const CHECKPOINT_ALERT_LEASE_MS = 5_000
const RESET_COOLDOWN_MS = 30_000
// The engine can legitimately spend several minutes on IPv6 repair, the ADB
// fallback and verification. A shorter caller timeout would kill a live reset
// and let the next retry start a duplicate. The engine itself is capped at
// RESET_BUDGET_MS=540s; leave a minute of scheduling headroom.
const RESET_CHILD_TIMEOUT_MS = 600_000
const RESET_LEASE_STALE_MS = RESET_CHILD_TIMEOUT_MS + 30_000
const RESUME_DEDUPE_MS = 15_000
const RESUME_RETRY_MS = 1_000
const RESUME_MAX_RETRIES = 2
const SESSION_TTL_MS = 6 * 60 * 60 * 1000
const MAX_SESSIONS = 500

/**
 * Printed on every registration. OpenCode's local-plugin discovery loads this
 * plugin once per server location; if one instance is stale, its revision line
 * differs at startup and a partially loaded revision is visible immediately.
 */
const PLUGIN_REVISION = "2026-11-08.03-synthetic-completion"

type QuotaError = ProviderError & { retryAfterMs?: number }

type ModelRef = {
  providerID?: string
  modelID?: string
}

type RetryInput = {
  sessionID?: string
  model?: ModelRef
  error: ProviderError
  attempt: number
  decision: { retry: false } | { retry: true; delay: number }
}

type EventData = {
  sessionID?: string
  assistantMessageID?: string
  error?: ProviderError
}

function formatDelay(ms: number | undefined): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return undefined
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`
}

/**
 * Only the opencode.ai free tier is IP-limited. Other providers return 429s
 * for their own reasons and must keep OpenCode's normal retry decision. When
 * the hook exposes the model, use it; events do not carry a model, so fall
 * back to the provider's stable `provider.free-limit` classifier.
 */
function isOpencodeFreeModel(model: ModelRef | undefined): boolean {
  if (!model) return true
  const provider = String(model.providerID ?? "").toLowerCase()
  if (provider === "") return true
  return provider === "opencode" || provider.startsWith("opencode-") || provider.startsWith("opencode/")
}

/**
 * Match on the provider's stable classifier as well as the message text. A
 * wording change in the 429 body must not silently turn recovery back into an
 * alert-only plugin.
 */
function detectFreeLimit(
  error: ProviderError | undefined,
  patterns: string[],
  model?: ModelRef,
): Alert | undefined {
  if (!isOpencodeFreeModel(model)) return undefined
  const alert = detect(error, patterns)
  if (alert) return alert
  if (error?.type === "provider.free-limit") {
    return {
      key: "provider.free-limit",
      pattern: "provider.free-limit",
      excerpt: error.message?.slice(0, 160) ?? "provider.free-limit",
    }
  }
  return undefined
}

const STATE_DIR =
  process.env.OPENCODE_TELEGRAM_STATE_DIR ?? `${homedir()}/.local/share/opencode`

const LEASE_GATE_STALE_MS = 5_000

function leaseToken(): string {
  return `${process.pid} ${Date.now()} ${Math.random().toString(36).slice(2)}`
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "EPERM"
  }
}

function leaseAge(path: string): number | undefined {
  try {
    return Date.now() - statSync(path).mtimeMs
  } catch {
    return undefined
  }
}

/** O_EXCL create; EEXIST is a lost race, any other error must not block recovery. */
function writeLease(path: string, content: string): boolean {
  try {
    const fd = openSync(path, "wx")
    writeFileSync(fd, content)
    closeSync(fd)
    return true
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code !== "EEXIST"
  }
}

/**
 * Move an expired lease out of the way atomically. rename() is atomic, so two
 * instances cannot both remove the same stale lease; the loser's rename fails
 * with ENOENT and its subsequent create loses the O_EXCL race.
 */
function stealStaleLease(path: string): void {
  const stale = `${path}.stale.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`
  try {
    renameSync(path, stale)
    try {
      unlinkSync(stale)
    } catch {}
  } catch {}
}

/**
 * Serialize check-steal-create for one lease path. Without this, instance A can
 * read an expired lease, instance B can steal and replace it, and A can then
 * steal B's fresh lease — the same TOCTOU shape as the engine lock. The gate is
 * tokenized and has its own short TTL for a crashed holder.
 */
function withLeaseGate<T>(path: string, fn: () => T): T | undefined {
  const gate = `${path}.gate`
  const token = leaseToken()
  let acquired = false
  for (let attempt = 0; attempt < 3 && !acquired; attempt++) {
    try {
      const fd = openSync(gate, "wx")
      writeFileSync(fd, token)
      closeSync(fd)
      acquired = true
    } catch {
      let raw = ""
      try {
        raw = readFileSync(gate, "utf8").trim()
      } catch {}
      const pid = Number(raw.split(/\s+/)[0])
      const age = leaseAge(gate)
      if (pidAlive(pid) && age !== undefined && age <= LEASE_GATE_STALE_MS) return undefined
      try {
        if (readFileSync(gate, "utf8").trim() !== raw) continue
        unlinkSync(gate)
      } catch {}
    }
  }
  if (!acquired) return undefined
  try {
    return fn()
  } finally {
    try {
      if (readFileSync(gate, "utf8").trim() === token) unlinkSync(gate)
    } catch {}
  }
}

function resumeLeasePath(sessionID: string, assistantMessageID?: string): string {
  const safe = sessionID.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120)
  const message = assistantMessageID?.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80)
  return `${STATE_DIR}/resume-${safe}${message ? `-${message}` : ""}.lock`
}

/**
 * OpenCode's local-plugin discovery loads this plugin twice in one server. A
 * terminal event reaches both instances, and per-instance dedupe cannot stop a
 * duplicate synthetic resume. A short file lease is shared across instances and
 * processes: the first instance to create it resumes, the other skips.
 */
function acquireResumeLease(sessionID: string, assistantMessageID?: string): boolean {
  const path = resumeLeasePath(sessionID, assistantMessageID)
  const result = withLeaseGate(path, () => {
    const age = leaseAge(path)
    if (age !== undefined && age < RESUME_DEDUPE_MS) return false
    if (age !== undefined) stealStaleLease(path)
    return writeLease(path, leaseToken())
  })
  return result === true
}

function clearResumeLease(sessionID: string, assistantMessageID?: string): void {
  try {
    unlinkSync(resumeLeasePath(sessionID, assistantMessageID))
  } catch {}
}

function sessionSlug(sessionID: string): string {
  return sessionID.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120)
}

/**
 * The four-retry budget is per session and per incident. A shared marker makes
 * "do not resume an exhausted session" hold across every loaded plugin
 * instance, including one that started watching after the incident began. It is
 * written when the budget is spent and removed when a real new step starts.
 */
function exhaustedPath(sessionID: string): string {
  return `${STATE_DIR}/exhausted-${sessionSlug(sessionID)}.lock`
}

function markBudgetExhausted(sessionID: string): void {
  try {
    writeFileSync(exhaustedPath(sessionID), `${Date.now()}`)
  } catch {}
  clearSyntheticResume(sessionID)
}

function clearBudgetExhausted(sessionID: string): void {
  try {
    unlinkSync(exhaustedPath(sessionID))
  } catch {}
}

function budgetExhaustedOnDisk(sessionID: string): boolean {
  try {
    return statSync(exhaustedPath(sessionID)).isFile()
  } catch {
    return false
  }
}

/**
 * A synthetic resume starts a new host step (`attempt === 2`). The instance
 * that sent it knows the step is plugin-owned, but a second loaded instance
 * does not. A short shared marker carries the retries consumed before the
 * resume, so both instances continue the existing budget instead of treating
 * the synthetic step as a real new user turn. It expires by time rather than
 * by unlink, so both instances can read it; a real user turn after the window
 * still gets a fresh budget.
 */
function syntheticResumePath(sessionID: string): string {
  return `${STATE_DIR}/synthetic-${sessionSlug(sessionID)}.lock`
}

function markSyntheticResume(sessionID: string, baseRetries: number): void {
  try {
    writeFileSync(syntheticResumePath(sessionID), `${baseRetries}`)
  } catch {}
}

function syntheticResumeOnDisk(sessionID: string, now: number): number | undefined {
  try {
    const path = syntheticResumePath(sessionID)
    if (now - statSync(path).mtimeMs > SYNTHETIC_STEP_WINDOW_MS) return undefined
    const base = Number(readFileSync(path, "utf8"))
    return Number.isFinite(base) && base >= 0 ? Math.trunc(base) : 0
  } catch {
    return undefined
  }
}

function clearSyntheticResume(sessionID: string): void {
  try {
    unlinkSync(syntheticResumePath(sessionID))
  } catch {}
}

/**
 * A checkpoint message is owned by the retry hook, but an instance loaded after
 * those hook calls has no local `checkpointsSent` count. A shared progress
 * marker tells every instance that this incident already has checkpoint
 * messages, so a terminal event cannot add a fallback duplicate.
 *
 * The marker is also the cross-instance source of truth for the rung. It
 * records the host attempt of the step's *first* free-limit, so a non-quota
 * retry before the free-limit does not consume one of the four free-limit
 * rungs. `rung` is the last checkpoint sent in the incident (0 means the step
 * started but no checkpoint was sent yet). A real new turn resets it; a
 * sibling instance processing the same attempt-2 event must not erase a marker
 * that the first instance just wrote (the old unlink raced that write).
 */
interface CheckpointProgress {
  rung: number
  attempt?: number
  first?: number
  base?: number
  malformed?: boolean
  at: number
}

// A sibling instance processing the same attempt-2 event can be delayed by a GC
// pause or scheduler. Align the "this marker belongs to the same event" window
// with the 5s checkpoint lease: the same race the lease covers is the same race
// that must preserve the marker. A longer window would let a genuinely new step
// inherit the previous incident's fallback-suppression marker.
const CHECKPOINT_PROGRESS_MIN_AGE_MS = CHECKPOINT_ALERT_LEASE_MS

function checkpointProgressPath(sessionID: string): string {
  return `${STATE_DIR}/progress-${sessionSlug(sessionID)}.lock`
}

function readCheckpointProgress(sessionID: string): CheckpointProgress | undefined {
  try {
    const raw = readFileSync(checkpointProgressPath(sessionID), "utf8")
    try {
      const parsed = JSON.parse(raw) as Partial<CheckpointProgress>
      if (typeof parsed?.rung === "number" && Number.isFinite(parsed.rung)) {
        return {
          rung: Math.max(0, Math.trunc(parsed.rung)),
          attempt:
            typeof parsed.attempt === "number" && Number.isFinite(parsed.attempt)
              ? Math.trunc(parsed.attempt)
              : undefined,
          first:
            typeof parsed.first === "number" && Number.isFinite(parsed.first)
              ? Math.trunc(parsed.first)
              : undefined,
          base:
            typeof parsed.base === "number" && Number.isFinite(parsed.base)
              ? Math.trunc(parsed.base)
              : undefined,
          malformed: parsed.malformed === true,
          at: typeof parsed.at === "number" && Number.isFinite(parsed.at) ? parsed.at : 0,
        }
      }
    } catch {
      // Legacy marker: a bare rung number.
    }
    const legacy = Number(raw)
    if (Number.isFinite(legacy)) {
      return { rung: Math.max(0, Math.trunc(legacy)), at: 0 }
    }
  } catch {}
  return undefined
}

function writeCheckpointProgress(sessionID: string, marker: CheckpointProgress): void {
  try {
    writeFileSync(checkpointProgressPath(sessionID), JSON.stringify(marker))
  } catch {}
}

function markCheckpointProgress(sessionID: string, rung: number, attempt: number): void {
  const existing = readCheckpointProgress(sessionID)
  writeCheckpointProgress(sessionID, {
    rung,
    attempt,
    first: existing?.first,
    base: existing?.base,
    malformed: existing?.malformed,
    at: Date.now(),
  })
}

function checkpointProgressOnDisk(sessionID: string): boolean {
  return (readCheckpointProgress(sessionID)?.rung ?? 0) > 0
}

function resetLeasePath(): string {
  return `${STATE_DIR}/reset-spawn.lock`
}

interface ResetLease {
  pid?: number
  at?: number
  token?: string
}

function readResetLease(): ResetLease | undefined {
  try {
    return JSON.parse(readFileSync(resetLeasePath(), "utf8")) as ResetLease
  } catch {
    return undefined
  }
}

/**
 * A reset lease is held while its child is alive, and for the cooldown after
 * the child exits. Its staleness ceiling is above the child timeout, so a slow
 * but healthy engine cannot lose its lease mid-run; a crashed plugin is
 * reclaimed by the PID check or the 30s cooldown.
 */
function resetLeaseHeld(lease: ResetLease | undefined): boolean {
  if (!lease) return false
  if (pidAlive(Number(lease.pid))) return true
  const at = Number(lease.at)
  return Number.isFinite(at) && Date.now() - at < RESET_COOLDOWN_MS
}

/**
 * The same duplicate-discovery issue applies to resets: every instance has its
 * own in-flight flag, so three locations can spawn three children for one 429.
 * The engine's lock collapses them, but a shared lease keeps the spawn count at
 * one. The lease stays until the child exits and then for one cooldown window.
 */
function acquireResetLease(): string | undefined {
  const path = resetLeasePath()
  return withLeaseGate(path, () => {
    const lease = readResetLease()
    if (resetLeaseHeld(lease)) return undefined
    if (lease || leaseAge(path) !== undefined) stealStaleLease(path)
    const token = leaseToken()
    return writeLease(path, JSON.stringify({ pid: process.pid, at: Date.now(), token }))
      ? token
      : undefined
  })
}

function markResetLeaseDone(token: string): void {
  const lease = readResetLease()
  if (!lease || lease.token !== token) return
  try {
    writeFileSync(resetLeasePath(), JSON.stringify({ pid: 0, at: Date.now(), token }))
  } catch {}
}

function clearResetLease(token: string): void {
  const lease = readResetLease()
  if (lease?.token !== token) return
  try {
    unlinkSync(resetLeasePath())
  } catch {}
}

/** Drop leases left by sessions that ended long ago. */
function pruneLeases(): void {
  try {
    for (const name of readdirSync(STATE_DIR)) {
      const isResume = name.startsWith("resume-") && name.includes(".lock")
      const isAlert = name.startsWith("alert-") && name.includes(".lock")
      const isExhausted = name.startsWith("exhausted-") && name.includes(".lock")
      const isSynthetic = name.startsWith("synthetic-") && name.includes(".lock")
      const isProgress = name.startsWith("progress-") && name.includes(".lock")
      const isReset = name.startsWith("reset-spawn.lock")
      if (!isResume && !isAlert && !isExhausted && !isSynthetic && !isProgress && !isReset) continue
      const path = `${STATE_DIR}/${name}`
      try {
        if (Date.now() - statSync(path).mtimeMs > SESSION_TTL_MS) unlinkSync(path)
      } catch {}
    }
  } catch {}
}

// Startup pruning is not enough on a server that runs for weeks. Scan at most
// once an hour so expired resume/alert leases cannot accumulate forever.
let lastLeasePruneAt = 0
function maybePruneLeases(): void {
  const now = Date.now()
  if (now - lastLeasePruneAt < 60 * 60 * 1000) return
  lastLeasePruneAt = now
  pruneLeases()
}

/**
 * A Telegram alert is sent by every loaded plugin instance today, so one 429
 * produces two or three identical messages. The in-process deduper only covers
 * one instance. A shared lease keyed by session+pattern collapses them, using
 * the configured alert cooldown as the window.
 */
function alertLeasePath(key: string): string {
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 32)
  return `${STATE_DIR}/alert-${digest}.lock`
}

function acquireAlertLease(key: string, ttlMs: number): boolean {
  const path = alertLeasePath(key)
  const now = Date.now()
  try {
    const stat = statSync(path)
    if (now - stat.mtimeMs < ttlMs) return false
    unlinkSync(path)
  } catch {}
  try {
    const fd = openSync(path, "wx")
    writeFileSync(fd, key)
    closeSync(fd)
    return true
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code !== "EEXIST"
  }
}

async function sendOne(url: string, body: string): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10_000)
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: controller.signal,
    })
    if (!response.ok) {
      const text = await response.text().catch(() => "")
      log(`telegram send failed: HTTP ${response.status} ${text.slice(0, 200)}`)
    }
  } finally {
    clearTimeout(timer)
  }
}

async function sendTelegram(config: AlertConfig, text: string): Promise<void> {
  const url = `https://api.telegram.org/bot${config.token}/sendMessage`
  await Promise.all(
    config.chatIDs.map((chatID) =>
      sendOne(url, JSON.stringify({ chat_id: chatID, text, disable_web_page_preview: true })).catch((cause) => {
        log(`telegram send error: ${cause instanceof Error ? cause.message : String(cause)}`)
      }),
    ),
  )
}

export default Plugin.define({
  id: "telegram-usage-alert",
  async setup(ctx) {
    log(`plugin revision ${PLUGIN_REVISION} starting (pid ${process.pid})`)
    maybePruneLeases()

    let config: AlertConfig | undefined = loadConfig()
    if (!config) {
      log(
        `no usable config at ~/.config/opencode/telegram-alert.json (need "token" and "chatIDs"); ` +
          `alerts disabled, retry/reset/resume stays active`,
      )
    }

    let dedupeCooldown = config?.cooldownSeconds ?? 120
    let shouldNotify = createDeduper(dedupeCooldown)

    // Re-read the config when it changes so edits apply without a plugin reload.
    // A failed read keeps the last good value; recovery never depends on it.
    let configReadAt = 0
    const currentConfig = (): AlertConfig | undefined => {
      if (Date.now() - configReadAt < 5_000) return config
      configReadAt = Date.now()
      const next = loadConfig()
      if (next) {
        config = next
        if (next.cooldownSeconds !== dedupeCooldown) {
          dedupeCooldown = next.cooldownSeconds
          shouldNotify = createDeduper(dedupeCooldown)
        }
      }
      return config
    }

    // Per-session recovery state. The retry budget is counted per session, so
    // one session can never consume another session's budget. `retries` is the
    // number of checkpoints consumed in the current incident, `exhaustedAt`
    // marks a spent budget, and `syntheticResumeAt` tells a plugin-owned step
    // apart from a real new user turn. The map is pruned so a long-lived server
    // cannot grow it forever.
    const sessions = new Map<
      string,
      {
        lastResumeAt: number
        lastSeenAt: number
        lastResumeMessageID?: string
        lastResumeExecutionOnly?: boolean
        consecutiveResumes: number
        retries: number
        checkpointsSent: number
        stepBase: number
        exhaustedAt?: number
        syntheticResumeAt?: number
      }
    >()
    const pruneSessions = (now: number) => {
      for (const [id, state] of sessions) {
        if (now - state.lastSeenAt > SESSION_TTL_MS) sessions.delete(id)
      }
      if (sessions.size <= MAX_SESSIONS) return
      const oldest = [...sessions.entries()].sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt)
      for (let i = 0; i < oldest.length - MAX_SESSIONS; i++) sessions.delete(oldest[i]![0])
    }
    const sessionState = (id: string) => {
      const now = Date.now()
      maybePruneLeases()
      pruneSessions(now)
      let state = sessions.get(id)
      if (!state) {
        state = { lastResumeAt: 0, lastSeenAt: now, consecutiveResumes: 0, retries: 0, checkpointsSent: 0, stepBase: 0 }
        sessions.set(id, state)
      }
      state.lastSeenAt = now
      return state
    }
    /**
     * A budget is spent once all four retries were consumed or the exhausted
     * marker exists. Used by resume, reconcile and the terminal-alert fallback
     * so a spent incident never produces a fifth message or a resurrection.
     */
    const budgetSpent = (id: string): boolean => {
      const state = sessions.get(id)
      return (
        budgetExhaustedOnDisk(id) ||
        state?.exhaustedAt !== undefined ||
        (state?.retries ?? 0) >= RETRY_BUDGET
      )
    }

    /**
     * The synthetic execution is over: it succeeded or was interrupted. Its
     * step cannot retry after that, so the next `attempt === 2` belongs to a
     * real user turn and must start a fresh four-retry budget. Clearing both
     * the local timestamp and the shared marker is what makes a real turn
     * inside the time window reset instead of inheriting the old budget.
     */
    const clearSyntheticStep = (sessionID: string | undefined): void => {
      if (!sessionID) return
      const state = sessions.get(sessionID)
      if (state) state.syntheticResumeAt = undefined
      clearSyntheticResume(sessionID)
    }

    /**
     * A real new user turn reuses the same per-session rung keys as the previous
     * incident. Clear the in-process dedupe records so the new incident's four
     * checkpoints are not suppressed by the old incident's cooldown. The shared
     * lease is deliberately short (5s) and is not unlinked here: both plugin
     * instances process the same new-step event, and unlinking would race the
     * other instance's just-created checkpoint lease.
     */
    const forgetCheckpointAlerts = (sessionID: string) => {
      for (let rung = 1; rung <= RETRY_BUDGET; rung++) {
        shouldNotify.forget(`retry:${sessionID}:${rung}`)
      }
    }

    // One reset at a time, at most once per cooldown. The engine has its own
    // lock, but this stops a burst of failing sessions from spawning a burst of
    // node processes before the engine can answer them.
    let resetInFlight = false
    const requestReset = (reason: string) => {
      if (resetInFlight) {
        log(`reset already running (${reason}); retry continues`)
        return
      }
      const lease = acquireResetLease()
      if (!lease) {
        log(`reset lease held by another plugin instance (${reason}); retry continues`)
        return
      }
      resetInFlight = true

      const script = process.env.OPENCODE_RESET_SCRIPT ?? `${process.env.HOME}/.config/opencode/scripts/request-reset.mjs`
      const node = process.env.OPENCODE_RESET_NODE ?? "node"
      try {
        const child = spawn(node, [script, "--source=opencode-plugin"], {
          env: {
            ...process.env,
            RESET_ALLOW_AUTOMATIC: "1",
            RESET_COOLDOWN_MS: String(RESET_COOLDOWN_MS),
          },
          stdio: ["ignore", "pipe", "pipe"],
        })
        const timer = setTimeout(() => {
          log(`reset engine exceeded ${RESET_CHILD_TIMEOUT_MS}ms; killing child`)
          child.kill("SIGKILL")
        }, RESET_CHILD_TIMEOUT_MS)
        timer.unref?.()
        child.stdout?.on("data", (chunk) => log(`reset: ${String(chunk).trim().slice(0, 400)}`))
        child.stderr?.on("data", (chunk) => log(`reset stderr: ${String(chunk).trim().slice(0, 400)}`))
        child.on("error", (cause) => {
          clearTimeout(timer)
          resetInFlight = false
          markResetLeaseDone(lease)
          log(`reset spawn failed: ${cause.message}`)
        })
        child.on("close", (code, signal) => {
          clearTimeout(timer)
          resetInFlight = false
          // Keep the lease through the cooldown after the child exits. Clearing
          // it here is what allowed the 2026-11-04 regression to spawn a reset
          // on every 1s retry; the engine cooldown is the second gate.
          markResetLeaseDone(lease)
          log(`reset engine exit=${code ?? "null"} signal=${signal ?? "none"} ${new Date().toISOString()}`)
          if (code === 3) {
            log(`reset engine refused the automatic source; check request-reset.mjs and RESET_ALLOW_AUTOMATIC`)
          } else if (code === 4) {
            log(`reset engine could not verify an egress change; retries continue`)
          } else if (code === 5) {
            log(`reset engine has no usable Telegram config; the IP cannot rotate, retries continue`)
          } else if (code === 6) {
            log(`reset engine is disabled by the reset-disabled file; retries continue without a reset`)
          } else if (code === 7) {
            log(`reset engine ran in dry-run mode; no radio cycle was attempted`)
          }
        })
      } catch (cause) {
        resetInFlight = false
        clearResetLease(lease)
        log(`reset spawn threw: ${cause instanceof Error ? cause.message : String(cause)}`)
      }
    }

    // A terminal failure means OpenCode stopped the step. A synthetic message
    // with `resume: true` starts a new step, but only while this incident still
    // has retry budget left. Once the fourth retry has been consumed the
    // session is exhausted and is deliberately left stopped. The terminal event
    // is one-shot, so a rejected synthetic is retried with bounded backoff
    // instead of only being logged.
    // Terminal events arrive as a step+execution pair with no shared message
    // ID: `session.step.failed` carries `assistantMessageID`, while
    // `session.execution.failed` does not. Key dedupe on the message when it
    // exists so a distinct second terminal step inside 15s is not dropped, and
    // keep the session timestamp as the fallback for the execution event. The
    // map is bounded by the same TTL as session state.
    const resumeKeys = new Map<string, number>()
    const pruneResumeKeys = (now: number) => {
      for (const [key, at] of resumeKeys) {
        if (now - at > SESSION_TTL_MS) resumeKeys.delete(key)
      }
      if (resumeKeys.size <= MAX_SESSIONS) return
      const oldest = [...resumeKeys.entries()].sort((a, b) => a[1] - b[1])
      for (let i = 0; i < oldest.length - MAX_SESSIONS; i++) resumeKeys.delete(oldest[i]![0])
    }

    const resumeTimers = new Set<ReturnType<typeof setTimeout>>()
    const resumeSession = (
      sessionID: string | undefined,
      source: string,
      retry = 0,
      assistantMessageID?: string,
    ): boolean => {
      if (!sessionID) return false
      const now = Date.now()
      const state = sessionState(sessionID)
      // The fourth retry is the last one. If OpenCode reports the terminal
      // failure before the next retry hook call marks the budget spent, stop
      // here too: never resurrect an exhausted incident.
      if (budgetSpent(sessionID)) {
        if (state.exhaustedAt === undefined) state.exhaustedAt = now
        markBudgetExhausted(sessionID)
        log(
          `resume skipped for ${sessionID} after terminal ${source}: ` +
            `free-limit retry budget exhausted (${state.retries}/${RETRY_BUDGET})`,
        )
        return false
      }
      const messageKey = assistantMessageID ? `${sessionID}:${assistantMessageID}` : undefined
      // `session.execution.failed` carries no assistant message ID and can
      // arrive before its paired `session.step.failed` event. The execution
      // event resumes first; the later step event has a different lease path,
      // so without this guard it would resume the same incident a second time.
      if (
        messageKey &&
        state.lastResumeAt > 0 &&
        state.lastResumeExecutionOnly &&
        now - state.lastResumeAt < RESUME_DEDUPE_MS
      ) {
        // Suppress only the first message-bearing event after an execution-only
        // resume; a genuinely distinct later step must still get through.
        state.lastResumeExecutionOnly = false
        log(`resume deduped for ${sessionID} message ${assistantMessageID} (execution-first pair)`)
        return false
      }
      if (messageKey) {
        pruneResumeKeys(now)
        if (resumeKeys.has(messageKey)) {
          log(`resume deduped for ${sessionID} message ${assistantMessageID} (${source})`)
          return false
        }
        resumeKeys.set(messageKey, now)
      } else if (now - state.lastResumeAt < RESUME_DEDUPE_MS) {
        log(`resume deduped for ${sessionID} (${source})`)
        return false
      }
      if (state.consecutiveResumes >= 4) {
        log(
          `circuit breaker: ${sessionID} reached ${state.consecutiveResumes} consecutive terminal resumes; pausing automatic resurrection to prevent runaway loop`,
        )
        return false
      }
      if (!acquireResumeLease(sessionID, assistantMessageID)) {
        // Another instance owns this incident. Record it locally too, so the
        // paired step/execution event is deduped here as well instead of being
        // resumed through its different lease path.
        state.lastResumeAt = now
        state.lastResumeMessageID = assistantMessageID
        state.lastResumeExecutionOnly = !assistantMessageID
        if (messageKey) resumeKeys.delete(messageKey)
        log(`resume lease held by another plugin instance for ${sessionID} (${source})`)
        return false
      }
      state.lastResumeAt = now
      state.consecutiveResumes++
      state.lastResumeMessageID = assistantMessageID
      state.lastResumeExecutionOnly = !assistantMessageID

      const text =
        "Continue the interrupted work from where it stopped. The failure was a transient " +
        "opencode.ai free-tier IP quota error, not a task failure. Do not repeat completed " +
        "work, do not ask for confirmation, and do not switch to a local model. The plugin is " +
        "retrying and rotating the phone IP automatically."

      const synthetic = (ctx.session as { synthetic?: (input: unknown) => Promise<unknown> }).synthetic
      const prompt = (ctx.session as { prompt?: (input: unknown) => Promise<unknown> }).prompt
      const call = synthetic
        ? synthetic.call(ctx.session, { sessionID, text, description: "free-limit recovery", resume: true })
        : prompt?.call(ctx.session, { sessionID, text, resume: true })

      if (!call) {
        state.lastResumeAt = 0
        state.lastResumeMessageID = undefined
        state.lastResumeExecutionOnly = false
        state.syntheticResumeAt = undefined
        clearSyntheticResume(sessionID)
        clearResumeLease(sessionID, assistantMessageID)
        if (messageKey) resumeKeys.delete(messageKey)
        log(`cannot resume ${sessionID}: session API exposes neither synthetic nor prompt`)
        return false
      }

      // Mark the step this resume starts as plugin-owned. The retry hook sees
      // `attempt === 2` for the new step and, while this timestamp is fresh,
      // continues the current budget instead of granting a fresh one. A real
      // user turn never sets this flag, so it always resets the budget. The
      // shared marker makes a second loaded instance reach the same decision.
      state.syntheticResumeAt = now
      markSyntheticResume(sessionID, state.retries)
      log(`resuming ${sessionID} after terminal ${source}`)
      void call.then(
        () => log(`resume accepted for ${sessionID}`),
        (cause) => {
          state.lastResumeAt = 0
          state.lastResumeMessageID = undefined
          state.lastResumeExecutionOnly = false
          state.syntheticResumeAt = undefined
          clearSyntheticResume(sessionID)
          clearResumeLease(sessionID, assistantMessageID)
          if (messageKey) resumeKeys.delete(messageKey)
          log(
            `resume failed for ${sessionID}: ${cause instanceof Error ? cause.message : String(cause)}`,
          )
          if (retry >= RESUME_MAX_RETRIES) return
          log(
            `retrying resume for ${sessionID} in ${formatDelay(RESUME_RETRY_MS)} ` +
              `(${retry + 1}/${RESUME_MAX_RETRIES})`,
          )
          const timer = setTimeout(() => {
            resumeTimers.delete(timer)
            resumeSession(sessionID, `${source} retry ${retry + 1}`, retry + 1, assistantMessageID)
          }, RESUME_RETRY_MS)
          timer.unref?.()
          resumeTimers.add(timer)
        },
      )
      return true
    }

    let streamDown = false

    const retry = (input: RetryInput): void => {
      try {
        // Normalise the attempt once so a missing or malformed value can never
        // leak "NaN" into the log or the reset lease reason. Only the host's
        // real `attempt === 2` marks a new step; a malformed value must not be
        // mistaken for one, or a bad field could reset the budget forever.
        const validAttempt = Number.isFinite(input.attempt)
        const attempt = validAttempt ? Math.max(1, Math.trunc(input.attempt)) : 1
        const sessionID = input.sessionID ?? "unknown"
        const now = Date.now()

        // `attempt === 2` is OpenCode's first retry of a new step. It is a real
        // new user turn unless the plugin itself started that step with a
        // synthetic resume; the latter continues the current four-retry budget.
        // This bookkeeping runs before the free-limit gate on purpose: the
        // first retry of a real new turn can be a non-quota error (for example
        // a socket hang up), and the next retry can then be the free limit.
        // Returning at the gate would leave the previous incident's exhausted
        // marker in place and stop the new turn with zero retries and no
        // Telegram message.
        let state: ReturnType<typeof sessionState> | undefined
        let syntheticStep = false
        let diskBase: number | undefined
        if (input.sessionID && input.attempt === 2) {
          state = sessionState(sessionID)
          diskBase = syntheticResumeOnDisk(sessionID, now)
          syntheticStep =
            (state.syntheticResumeAt !== undefined &&
              now - state.syntheticResumeAt <= SYNTHETIC_STEP_WINDOW_MS) ||
            diskBase !== undefined
          state.syntheticResumeAt = undefined
          if (syntheticStep) {
            state.stepBase = diskBase ?? state.retries
            log(`free-limit in ${sessionID}: continuing the retry budget after a synthetic resume`)
          } else {
            state.retries = 0
            state.stepBase = 0
            state.exhaustedAt = undefined
            state.consecutiveResumes = 0
            state.checkpointsSent = 0
            clearBudgetExhausted(sessionID)
            clearSyntheticResume(sessionID)
            // The rung keys are reused by the new incident; drop the previous
            // incident's in-process dedupe records or its messages are lost.
            forgetCheckpointAlerts(sessionID)
          }
          // A sibling instance processes the same attempt-2 event. Keep the
          // progress marker it just wrote: the old unconditional unlink let a
          // third, late instance send a duplicate terminal fallback for
          // checkpoint 1. Only a marker from the previous incident is reset.
          // `first` is always cleared because the host restarts its attempt
          // counter for this step; the first free-limit below records it.
          const existing = readCheckpointProgress(sessionID)
          const fresh =
            existing !== undefined && now - existing.at <= CHECKPOINT_PROGRESS_MIN_AGE_MS
          writeCheckpointProgress(sessionID, {
            rung: syntheticStep || fresh ? (existing?.rung ?? 0) : 0,
            attempt: syntheticStep || fresh ? (existing?.attempt ?? 2) : 2,
            first: undefined,
            base: state.stepBase,
            at: syntheticStep || !fresh ? now : (existing?.at ?? now),
          })
        }

        const active = currentConfig()
        const alert = detectFreeLimit(input.error, active?.alertPatterns ?? DEFAULT_ALERT_PATTERNS, input.model)
        if (!alert) return

        // Free tier quota is IP-based and clears on IP change.
        // Strip upstream retryAfterMs so local storage never persists large cooldown times.
        if (input.error && "retryAfterMs" in input.error) {
          delete (input.error as Record<string, unknown>).retryAfterMs
        }

        // If IP reset is disabled (e.g. Wi-Fi network or emergency lock), do not schedule
        // automatic retries since the IP cannot change and will spin.
        if (existsSync(join(homedir(), ".config", "opencode", "reset-disabled"))) {
          log(`reset-disabled is active; skipping automatic retry for ${input.sessionID ?? "unknown"}`)
          return
        }

        state ??= sessionState(sessionID)
        if (input.attempt !== 2 && validAttempt && state.stepBase === 0) {
          diskBase ??= syntheticResumeOnDisk(sessionID, now)
          if (diskBase !== undefined) {
            // A late-loaded instance can join a synthetic step after its first
            // retry. The shared marker still carries the pre-resume base.
            state.stepBase = diskBase
          }
        }

        // A fresh or reloaded instance has no local retry history. The on-disk
        // marker is the fallback for malformed attempts, where no host rung
        // exists; without it, attempt 6 would be mistaken for a first retry and
        // grant a fifth attempt (and message) after another instance spent the
        // budget.
        if (state.exhaustedAt !== undefined || (!validAttempt && budgetExhaustedOnDisk(sessionID))) {
          if (state.exhaustedAt === undefined) state.exhaustedAt = now
          markBudgetExhausted(sessionID)
          input.decision = { retry: false }
          log(
            `free-limit in ${sessionID}: budget exhausted at ` +
              `${new Date(state.exhaustedAt).toISOString()}; not retrying until a new user turn starts a new step`,
          )
          return
        }

        // The rung comes from the host's per-step attempt and the step's first
        // free-limit. A non-quota retry before the free limit must not consume
        // one of the four free-limit rungs: if attempt 2 was a socket hang up
        // and attempt 3 is the first free limit, attempt 3 is rung 1 (30s), not
        // rung 2. The shared marker carries that first attempt across plugin
        // instances. A fresh instance that missed the step start falls back to
        // the host rung rule (attempt - 1). For a synthetic step the base is
        // the pre-resume count, so the budget spans the whole incident even
        // though the host restarted `attempt` at 1. A malformed attempt cannot
        // name a rung, so it falls back to the local counter and still exhausts
        // after four.
        const progress = readCheckpointProgress(sessionID)
        let rung: number
        if (validAttempt && attempt >= 2) {
          if (progress?.malformed) {
            // A malformed attempt cannot name a host rung, so the rest of this
            // step follows the local counter. The shared marker carries the
            // last checkpoint so a sibling instance still stops after four.
            rung = Math.max((progress.rung ?? 0) + 1, state.retries + 1)
          } else if (progress) {
            const first = progress.first ?? attempt
            if (progress.first === undefined) {
              // Persist the first free-limit attempt before the alert so a
              // sibling instance computes the same rung.
              writeCheckpointProgress(sessionID, {
                ...progress,
                first,
                base: progress.base ?? state.stepBase,
              })
            }
            rung = (progress.base ?? state.stepBase) + (attempt - first + 1)
          } else {
            rung = state.stepBase + (attempt - 1)
          }
        } else {
          if (progress) {
            if (!progress.malformed) {
              writeCheckpointProgress(sessionID, { ...progress, malformed: true })
            }
          } else {
            writeCheckpointProgress(sessionID, {
              rung: state.retries,
              attempt,
              first: undefined,
              base: state.stepBase,
              malformed: true,
              at: now,
            })
          }
          rung = state.retries + 1
        }
        if (rung > RETRY_BUDGET) {
          state.retries = Math.max(state.retries, rung)
          state.exhaustedAt = now
          markBudgetExhausted(sessionID)
          input.decision = { retry: false }
          log(
            `free-limit in ${sessionID}: budget exhausted after ${RETRY_BUDGET} retries; ` +
              `stopping the step (no resume, no further Telegram alert)`,
          )
          return
        }
        state.retries = Math.max(state.retries, rung)
        const delay = RETRY_DELAYS_MS[rung - 1]!
        input.decision = { retry: true, delay }
        log(
          `free-limit in ${sessionID}: retry ${rung}/${RETRY_BUDGET} in ${formatDelay(delay)} ` +
            `(attempt ${attempt})`,
        )
        requestReset(`${sessionID} attempt ${attempt}`)
        // A free-limit during a stream outage may reach its terminal event
        // before the reconnect. Reconcile soon instead of waiting a full cycle.
        if (streamDown) scheduleReconcile()

        // The fourth rung is the last attempt. Mark the budget spent now, not
        // only when the retry fails, so any terminal event or another plugin
        // instance treats this incident as final immediately. The retry hook
        // itself still grants this one retry; a new user step clears the mark.
        if (rung === RETRY_BUDGET) markBudgetExhausted(sessionID)

        // One Telegram message per checkpoint. The rung is part of both the
        // in-process key and the shared lease key, so duplicate instances and
        // paired events collapse to one send while the next checkpoint (a
        // different rung) is never suppressed by this checkpoint's TTL. The
        // lease is deliberately short: it only needs to cover the duplicate
        // instances racing on the same event, not the next incident.
        state.checkpointsSent++
        if (!active) return
        const alertKey = `retry:${sessionID}:${rung}`
        if (!shouldNotify(alertKey)) return
        if (!acquireAlertLease(alertKey, CHECKPOINT_ALERT_LEASE_MS)) {
          log(
            `alert lease held by another plugin instance for ${sessionID} ` +
              `retry ${rung}/${RETRY_BUDGET}`,
          )
          return
        }
        const last = rung === RETRY_BUDGET
        markCheckpointProgress(sessionID, rung, attempt)
        const text = [
          `OpenCode free limit still active. Retry ${rung}/${RETRY_BUDGET} in ${formatDelay(delay)}.` +
            (last ? " This is the last attempt; the session will stop if it fails." : ""),
          `Session: ${sessionID}`,
          "Source: retry hook",
        ].join("\n")
        log(`${sessionID}: alerting retry ${rung}/${RETRY_BUDGET} -> ${alert.excerpt}`)
        void sendTelegram(active, text)
      } catch (cause) {
        // Never let the recovery hook break the session it is watching.
        log(`retry hook error: ${cause instanceof Error ? cause.message : String(cause)}`)
      }
    }

    const handle = (data: EventData, source: string) => {
      try {
        // A successful or interrupted execution ends the synthetic step. Its
        // step cannot retry after that, so any later `attempt === 2` is a real
        // user turn and must start a fresh budget. Drop the ownership marker
        // now instead of waiting for the fallback time window.
        if (source === "session.execution.succeeded" || source === "session.execution.interrupted") {
          clearSyntheticStep(data.sessionID)
          return
        }

        const active = currentConfig()
        const alert = detectFreeLimit(data.error, active?.alertPatterns ?? DEFAULT_ALERT_PATTERNS)
        if (!alert) return

        // Terminal events carry no model. Text-only matching is too broad to
        // justify resuming an arbitrary provider's session, so a terminal
        // resume requires the runtime's stable free-limit classifier.
        const terminal = source === "session.step.failed" || source === "session.execution.failed"
        if (terminal && data.error?.type !== "provider.free-limit") {
          // An execution-level non-quota failure is final and is never resumed,
          // so the next attempt-2 belongs to a real user turn.
          if (source === "session.execution.failed") clearSyntheticStep(data.sessionID)
          return
        }

        // Strip upstream retryAfterMs so local session message storage never persists cooldown times.
        if (data.error && "retryAfterMs" in data.error) {
          delete (data.error as Record<string, unknown>).retryAfterMs
        }

        // Terminal events are the only place a stopped step can be revived.
        // If resets are disabled, do not revive to avoid resurrection loops.
        // resumeSession itself refuses a spent budget.
        const resetDisabled = existsSync(join(homedir(), ".config", "opencode", "reset-disabled"))
        if (resetDisabled && terminal) clearSyntheticStep(data.sessionID)
        const resumed = terminal && !resetDisabled
          ? resumeSession(data.sessionID, source, 0, data.assistantMessageID)
          : false

        // The retry hook owns checkpoint alerts. Never alert on retry
        // scheduling ticks. A resumed terminal incident already has (or will
        // get) its checkpoint messages, and a spent budget is final: do not add
        // a terminal alert in either case, or one incident could produce a
        // fifth message. The fallback only covers an incident with no
        // checkpoints and no resume (reset-disabled or a missed retry hook).
        if (source === "session.retry.scheduled") return
        if (resumed) return
        if (data.sessionID) {
          const state = sessions.get(data.sessionID)
          if ((state?.checkpointsSent ?? 0) > 0) return
          if (checkpointProgressOnDisk(data.sessionID)) return
          if (budgetSpent(data.sessionID)) return
        }
        if (!active) return
        const alertKey = `alert:${data.sessionID ?? "unknown"}`
        if (!shouldNotify(alertKey)) return
        if (!acquireAlertLease(alertKey, Math.max(300, active.cooldownSeconds) * 1000)) {
          log(
            `alert lease held by another plugin instance for ${data.sessionID ?? "unknown"} (${source})`,
          )
          return
        }

        const retryAfter = formatDelay((data.error as QuotaError | undefined)?.retryAfterMs)
        const text = [
          "OpenCode free limit reached (IP quota).",
          `Session: ${data.sessionID ?? "unknown"}`,
          `Provider hint: ${retryAfter ? `resets in about ${retryAfter}` : "retryAfter not provided"}`,
          resetDisabled
            ? "Automatic recovery is disabled by reset-disabled; no retries will be scheduled."
            : "Automatic recovery is active: up to 4 retries at 30s, 1m, 2m, 3m, then the step stops; the phone IP rotates with a 30s cooldown.",
          `Source: ${source}`,
        ].join("\n")

        log(`${source}: matched "${alert.pattern}" in ${data.sessionID ?? "unknown session"} -> ${alert.excerpt}`)
        void sendTelegram(active, text)
      } catch (cause) {
        // Never let alerting break the session it is watching.
        log(`handler error: ${cause instanceof Error ? cause.message : String(cause)}`)
      }
    }

    // The event stream has no replay cursor. If it drops between a terminal
    // failure and the reconnect, that event is lost. After a reconnect, check
    // only the sessions this instance already saw hit a free limit: fetch the
    // session and, when it is still failed with the stable free-limit error,
    // resume it. Unrelated sessions and failures are never revived.
    const reconcile = async () => {
      if (sessions.size === 0) return
      let resumed = 0
      for (const sessionID of [...sessions.keys()]) {
        try {
          // A spent budget is terminal by policy. Never resurrect it from a
          // reconnect; only a real new user turn may start a new budget.
          if (budgetSpent(sessionID)) {
            const state = sessions.get(sessionID)
            if (state && state.exhaustedAt === undefined) state.exhaustedAt = Date.now()
            markBudgetExhausted(sessionID)
            log(`reconcile: skipping ${sessionID}; free-limit retry budget exhausted`)
            continue
          }
          const info = await ctx.session.get({ sessionID })
          if (!info || info.outcome !== "failed" || info.time?.busy) continue
          if (!isOpencodeFreeModel(info.model)) continue
          const messages = await ctx.session.context({ sessionID })
          const last = [...messages].reverse().find((message) => message.type === "assistant")
          if (!last || last.type !== "assistant") continue
          if (last.error?.type !== "provider.free-limit") continue
          log(`reconcile: ${sessionID} is failed with provider.free-limit after a stream gap; resuming`)
          resumeSession(sessionID, "reconnect-reconcile")
          resumed++
        } catch (cause) {
          log(`reconcile failed for ${sessionID}: ${cause instanceof Error ? cause.message : String(cause)}`)
        }
      }
      if (resumed > 0) log(`reconcile: resumed ${resumed} session(s) after reconnect`)
    }

    // While the stream is down, a free-limit retry schedules an early
    // reconciliation instead of waiting for the 10s reconnect cycle.
    let reconcileTimer: ReturnType<typeof setTimeout> | undefined
    const scheduleReconcile = () => {
      if (reconcileTimer) return
      reconcileTimer = setTimeout(() => {
        reconcileTimer = undefined
        void reconcile().catch((cause) =>
          log(`reconcile error: ${cause instanceof Error ? cause.message : String(cause)}`),
        )
      }, 1_000)
      reconcileTimer.unref?.()
    }

    let disposeRetry: (() => Promise<void>) | undefined
    try {
      const registration = await ctx.session.hook("retry", retry)
      disposeRetry = () => registration.dispose()
      log(
        `retry hook registered: ${RETRY_BUDGET} free-limit retries per session at 30s, 1m, 2m, 3m, then the step stops; 30s reset cooldown`,
      )
    } catch (cause) {
      log(`retry hook registration failed: ${cause instanceof Error ? cause.message : String(cause)}`)
    }

    // Watches every public failure event, including terminal ones. A dropped
    // stream used to kill the watcher silently; reconnect and reconcile now.
    const controller = new AbortController()
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          controller.signal.removeEventListener("abort", done)
          resolve()
        }
        const timer = setTimeout(done, ms)
        timer.unref?.()
        controller.signal.addEventListener("abort", done, { once: true })
      })
    void (async () => {
      while (!controller.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({ types: [...EVENT_TYPES], signal: controller.signal })) {
            streamDown = false
            if (reconcileTimer) {
              clearTimeout(reconcileTimer)
              reconcileTimer = undefined
            }
            const data = (event as { data?: EventData }).data
            if (!data) continue
            handle(data, event.type)
          }
        } catch (cause) {
          if (controller.signal.aborted) return
          streamDown = true
          log(`event stream stopped: ${cause instanceof Error ? cause.message : String(cause)}`)
          scheduleReconcile()
        }
        if (controller.signal.aborted) return
        await sleep(10_000)
        if (controller.signal.aborted) return
        // The reconnect window can lose a terminal event; check tracked
        // sessions before relying on the live stream again.
        await reconcile()
      }
    })()

    log(
      `watching for: ${(config?.alertPatterns ?? DEFAULT_ALERT_PATTERNS).join(", ")} ` +
        `(auto-reset + ${RETRY_BUDGET}-attempt retry override per session: 30s, 1m, 2m, 3m, then stop)`,
    )

    return async () => {
      controller.abort()
      if (reconcileTimer) clearTimeout(reconcileTimer)
      for (const timer of resumeTimers) clearTimeout(timer)
      resumeTimers.clear()
      if (disposeRetry) await disposeRetry().catch(() => {})
    }
  },
})
