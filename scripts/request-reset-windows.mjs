// Network reset for Windows hosts on the phone's hotspot.
//
// Same contract as request-reset.mjs: notify the phone over Telegram, wait for
// the public address to change, serialise with a lock, and return the codes the
// relay understands (0 ok/skip, 2 busy, 3 refused, 4 budget, 5 no-config,
// 6 disabled, 7 dry-run).
//
// The Linux engine repairs and prunes IPv6 kernel addresses and shells out to
// adb; neither applies here. The phone still does the actual radio cycle, so
// verification is a plain HTTPS probe of the public address.
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const HOME = homedir()
const SHARE = join(HOME, ".local", "share", "opencode")
const CONFIG = process.env.RESET_CONFIG ?? join(HOME, ".config", "opencode", "telegram-alert.json")
const LOG = process.env.RESET_LOG ?? join(SHARE, "reset.log")
const STATE = process.env.RESET_STATE ?? join(SHARE, "reset-state.json")
const LOCK = process.env.RESET_LOCK ?? join(SHARE, "reset.lock")
const RECLAIM = `${LOCK}.reclaim`
const DISABLED = process.env.RESET_DISABLED ?? join(SHARE, "reset.disabled")

const TELEGRAM_API = (process.env.TELEGRAM_BASE_URL ?? "https://api.telegram.org").replace(/\/+$/, "")
const IP4_URL = process.env.PUBLIC_IP4_URL ?? "https://api.ipify.org"
const IP6_URL = process.env.PUBLIC_IP6_URL ?? "https://api64.ipify.org"

const argv = process.argv.slice(2)
const SOURCE = (argv.find((a) => a.startsWith("--source="))?.slice(9)) || "manual"
const FORCE = argv.includes("--force")
const DRY = argv.includes("--dry-run") || process.env.RESET_DRY === "1"
const BUDGET_MS = Number(process.env.RESET_BUDGET_MS || 540_000)
const COOLDOWN_MS = Number(process.env.RESET_COOLDOWN_MS ?? 30_000)
const VERIFY_MS = Number(process.env.RESET_VERIFY_MS || 60_000)
const LOCK_STALE_MS = 15 * 60_000
const RECLAIM_STALE_MS = 30_000
const LOCK_HEARTBEAT_MS = 20_000
const TOKEN = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`

const STARTED = Date.now()
const remainingMs = () => BUDGET_MS - (Date.now() - STARTED)

mkdirSync(SHARE, { recursive: true })
mkdirSync(dirname(LOG), { recursive: true })

function log(message) {
  const line = `${new Date().toISOString()} [${SOURCE}] ${message}\n`
  try {
    writeFileSync(LOG, line, { flag: "a" })
  } catch {}
}

function withinBudget(ms) {
  return Math.max(1_000, Math.min(ms, remainingMs()))
}

function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

function readState() {
  try {
    return JSON.parse(readFileSync(STATE, "utf8"))
  } catch {
    return {}
  }
}

function writeState(next) {
  try {
    const tmp = `${STATE}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`)
    renameSync(tmp, STATE)
  } catch (error) {
    log(`state write failed: ${String(error)}`)
  }
}

function loadConfig() {
  try {
    const config = JSON.parse(readFileSync(CONFIG, "utf8"))
    const token = String(config.token ?? "").trim()
    const chatIDs = (Array.isArray(config.chatIDs) ? config.chatIDs : []).map((v) => String(v).trim()).filter(Boolean)
    if (!token || chatIDs.length === 0) return null
    if (config.enabled === false) return null
    return {
      token,
      chatIDs,
      message: String(config.message ?? "network-reset"),
      appendTimestamp: Boolean(config.appendTimestamp),
    }
  } catch {
    return null
  }
}

async function sendTelegram(config, text) {
  for (const chatID of config.chatIDs) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const resp = await fetch(`${TELEGRAM_API}/bot${config.token}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: chatID, text, disable_notification: false }),
          signal: AbortSignal.timeout(withinBudget(15_000)),
        })
        const body = await resp.text()
        if (resp.ok) {
          log(`telegram sent to ${chatID}`)
          break
        }
        log(`telegram ${resp.status} for ${chatID} (attempt ${attempt}): ${body.slice(0, 200)}`)
      } catch (error) {
        log(`telegram error for ${chatID} (attempt ${attempt}): ${String(error)}`)
      }
      if (attempt < 3) await sleep(Math.min(2_000 * attempt, remainingMs()))
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

async function publicAddress(url, version) {
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(withinBudget(9_000)) })
    if (!resp.ok) return ""
    const value = (await resp.text()).trim().toLowerCase()
    if (!/^[0-9a-f:.]+$/.test(value)) return ""
    if (version === 6 && !value.includes(":")) return ""
    if (version === 4 && value.includes(":")) return ""
    return value
  } catch {
    return ""
  }
}

function prefix64(address) {
  if (!address || !address.includes(":")) return ""
  const parts = address.split(":")
  return parts.slice(0, 4).join(":")
}

async function waitForChange(before, before4, timeoutMs) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until && remainingMs() > 0) {
    const now = await publicAddress(IP6_URL, 6)
    const now4 = await publicAddress(IP4_URL, 4)
    // Either bucket moving proves the phone cycled; require6 would stall an
    // IPv4-only hotspot that has no IPv6 prefix to rotate.
    const v6Changed = Boolean(now && prefix64(now) !== prefix64(before))
    const v4Changed = Boolean(now4 && now4 !== before4)
    if (v6Changed || v4Changed) return { v6: now, v4: now4 }
    await sleep(Math.min(2_000, Math.max(0, until - Date.now())))
  }
  return null
}

// ---------------------------------------------------------------- lock
let lockHeld = false
let reclaimHeld = false
let heartbeat

function lockRaw() {
  try {
    return readFileSync(LOCK, "utf8").trim()
  } catch {
    return ""
  }
}

function lockAgeMs() {
  try {
    return Date.now() - statSync(LOCK).mtimeMs
  } catch {
    return 0
  }
}

function reclaimAgeMs() {
  try {
    return Date.now() - statSync(RECLAIM).mtimeMs
  } catch {
    return 0
  }
}

function acquireReclaim() {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(RECLAIM, "wx")
      writeFileSync(fd, `${TOKEN}\n`)
      closeSync(fd)
      reclaimHeld = true
      return true
    } catch {
      let raw = ""
      try {
        raw = readFileSync(RECLAIM, "utf8").trim()
      } catch {}
      const pid = Number(raw.split(/\s+/)[0])
      if (pidAlive(pid) && reclaimAgeMs() <= RECLAIM_STALE_MS) return false
      try {
        if (readFileSync(RECLAIM, "utf8").trim() !== raw) continue
        unlinkSync(RECLAIM)
      } catch {}
    }
  }
  return false
}

function releaseReclaim() {
  if (!reclaimHeld) return
  reclaimHeld = false
  try {
    if (readFileSync(RECLAIM, "utf8").trim() !== TOKEN) return
    unlinkSync(RECLAIM)
  } catch {}
}

function reclaimLock() {
  if (!acquireReclaim()) return false
  try {
    const before = lockRaw()
    if (!before) return true
    const pid = Number(before.split(/\s+/)[0])
    const age = lockAgeMs()
    const alive = pidAlive(pid)
    if (alive && age <= LOCK_STALE_MS) return false
    if (lockRaw() !== before) return false
    unlinkSync(LOCK)
    log(alive ? `cleared stale lock (owner alive, ${Math.round(age / 1000)}s old)` : "cleared stale lock (owner gone)")
    return true
  } catch {
    return false
  } finally {
    releaseReclaim()
  }
}

function acquire() {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(LOCK, "wx")
      writeFileSync(fd, `${TOKEN}\n`)
      closeSync(fd)
      lockHeld = true
      heartbeat = setInterval(() => {
        if (!lockHeld || lockRaw() !== TOKEN) return
        try {
          const now = new Date()
          utimesSync(LOCK, now, now)
        } catch {}
      }, LOCK_HEARTBEAT_MS)
      heartbeat.unref?.()
      return true
    } catch {
      if (!pidAlive(Number(lockRaw().split(/\s+/)[0])) || lockAgeMs() > LOCK_STALE_MS) {
        if (!reclaimLock()) return false
        continue
      }
      return false
    }
  }
  return false
}

function release() {
  if (heartbeat) clearInterval(heartbeat)
  heartbeat = undefined
  if (!lockHeld) return
  lockHeld = false
  try {
    if (readFileSync(LOCK, "utf8").trim() !== TOKEN) return
    unlinkSync(LOCK)
  } catch {}
}

// ---------------------------------------------------------------- main
const AUTOMATIC_SOURCES = new Set(["opencode-plugin", "limit-watch", "opencode-cc", "bridge"])
const AUTOMATIC_OPT_IN_SOURCES = new Set(["opencode-plugin", "opencode-cc"])
const AUTOMATIC_OPT_IN = process.env.RESET_ALLOW_AUTOMATIC === "1"
const BYPASS_COOLDOWN = FORCE || !AUTOMATIC_SOURCES.has(SOURCE)

async function main() {
  if (AUTOMATIC_SOURCES.has(SOURCE)) {
    if (!AUTOMATIC_OPT_IN_SOURCES.has(SOURCE) || !AUTOMATIC_OPT_IN) {
      log(`refused: source "${SOURCE}" is automatic without an approved opt-in`)
      return 3
    }
    log(`automatic reset allowed: ${SOURCE}, cooldown ${Math.round(COOLDOWN_MS / 1000)}s`)
  }

  if (existsSync(DISABLED)) {
    log(`disabled: ${DISABLED} exists`)
    return 6
  }

  const config = loadConfig()
  if (!config) {
    log("no usable telegram config")
    return 5
  }

  const state = readState()
  const sinceSuccess = state.lastSuccessAt ? Date.now() - state.lastSuccessAt : Infinity
  if (!BYPASS_COOLDOWN && COOLDOWN_MS > 0 && sinceSuccess < COOLDOWN_MS) {
    log(`skip: a reset succeeded ${Math.round(sinceSuccess / 1000)}s ago`)
    return 0
  }

  const failures = Number(state.failures ?? 0)
  const backoff = COOLDOWN_MS * Math.min(2 ** Math.min(failures, 3), 8)
  const sinceAttempt = state.lastAttemptAt ? Date.now() - state.lastAttemptAt : Infinity
  if (!BYPASS_COOLDOWN && COOLDOWN_MS > 0 && failures > 0 && sinceAttempt < backoff) {
    log(`skip: ${failures} failure(s), backing off ${Math.round((backoff - sinceAttempt) / 1000)}s more`)
    return 0
  }

  if (!acquire()) {
    log("skip: another reset is already running")
    return 2
  }

  try {
    if (remainingMs() <= 0) {
      log("FAILED: budget exhausted before the run started")
      return 4
    }

    const before = await publicAddress(IP6_URL, 6)
    const before4 = await publicAddress(IP4_URL, 4)
    log(`egress before: ipv6=${before || "none"} ipv4=${before4 || "none"}`)

    const text = config.appendTimestamp
      ? `${config.message} ${new Date().toISOString().slice(11, 19)}`
      : config.message
    await sendTelegram(config, text)

    if (DRY) {
      log("dry run: stopping before verification")
      return 7
    }

    let after = await waitForChange(before, before4, Math.min(VERIFY_MS, remainingMs()))
    if (!after && remainingMs() > 2_000) {
      // Grace window: the radio may still be mid-cycle.
      after = await waitForChange(before, before4, Math.min(15_000, remainingMs()))
    }

    if (after) {
      writeState({
        lastAttemptAt: Date.now(),
        lastSuccessAt: Date.now(),
        lastIp: after.v6 || before,
        lastIp4: after.v4,
        lastSource: SOURCE,
        lastHow: "phone",
        failures: 0,
      })
      log(`ok: ipv6 ${before || "unknown"} -> ${after.v6 || "absent"}, ipv4 ${before4 || "unknown"} -> ${after.v4}`)
      return 0
    }

    writeState({
      lastAttemptAt: Date.now(),
      lastIp: before,
      lastIp4: before4,
      lastSource: SOURCE,
      failures: failures + 1,
      lastSuccessAt: state.lastSuccessAt ?? 0,
    })
    log(`FAILED: egress never changed (${failures + 1} consecutive failure(s))`)
    // Must not contain the trigger phrase, or the phone would cycle again.
    if (remainingMs() > 5_000) await sendTelegram(config, "reset FAILED: egress never changed")
    return 4
  } finally {
    release()
  }
}

main()
  .then((code) => process.exit(code))
  .catch((cause) => {
    log(`fatal: ${cause instanceof Error ? cause.stack ?? cause.message : String(cause)}`)
    process.exit(1)
  })
