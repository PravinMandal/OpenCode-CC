import { appendFileSync, readFileSync, renameSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const CONFIG_PATH =
  process.env.OPENCODE_TELEGRAM_CONFIG ?? join(homedir(), ".config", "opencode", "telegram-alert.json")
export const LOG_PATH =
  process.env.OPENCODE_TELEGRAM_LOG ?? join(homedir(), ".local", "share", "opencode", "telegram-usage-alert.log")
const LOG_MAX_BYTES = 2_000_000

/** Append a line to the plugin log and stderr; never throws. */
export function log(message: string): void {
  const line = `${new Date().toISOString()} ${message}\n`
  try {
    if (statSync(LOG_PATH).size > LOG_MAX_BYTES) renameSync(LOG_PATH, `${LOG_PATH}.1`)
  } catch {}
  try {
    appendFileSync(LOG_PATH, line)
  } catch {}
  try {
    console.error(`[telegram-usage-alert] ${message}`)
  } catch {}
}

export type AlertConfig = {
  token: string
  chatIDs: Array<string | number>
  message: string
  patterns: string[]
  alertPatterns: string[]
  cooldownSeconds: number
}

export type ProviderError = {
  type?: string
  message?: string
  status?: number
  response?: { body?: string }
}

export type Alert = {
  /** Stable key used for de-duplication. */
  key: string
  /** Pattern that matched, for logging. */
  pattern: string
  /** Short excerpt of the error that matched, for logging. */
  excerpt: string
}

// Only opencode.ai's free-tier errors should trigger an alert. The quota is an
// IP limit, so rotating the phone's IP is the reset. Recovery must still work
// when the Telegram config is missing or malformed, so these patterns are also
// the fallback for the retry/resume path.
export const DEFAULT_ALERT_PATTERNS = [
  "free usage limit",
  "free models work in opencode",
  "FreeUsageLimitError",
]

const DEFAULTS = {
  message: "free-limit",
  patterns: DEFAULT_ALERT_PATTERNS,
  alertPatterns: DEFAULT_ALERT_PATTERNS,
  cooldownSeconds: 120,
}

function patternList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((pattern): pattern is string => typeof pattern === "string")
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern !== "")
}

export function loadConfig(): AlertConfig | undefined {
  let raw: string
  try {
    raw = readFileSync(CONFIG_PATH, "utf8")
  } catch {
    return undefined
  }

  // A malformed file must not take the plugin down with it. Alerts are
  // optional; the retry/reset/resume path in index.ts stays active without it.
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  const config = parsed as Partial<AlertConfig>

  if (typeof config.token !== "string" || config.token.trim() === "") return undefined

  const chatIDs = Array.isArray(config.chatIDs) ? config.chatIDs.filter((id) => String(id).trim() !== "") : []
  if (chatIDs.length === 0) return undefined

  // `alertPatterns` is canonical. `patterns` is the legacy key: earlier configs
  // wrote it, but the plugin only read `alertPatterns`, so those patterns were
  // silently inert. Accept either, with the canonical key winning.
  const alertPatterns = patternList(config.alertPatterns)
  const legacyPatterns = patternList(config.patterns)
  const patterns =
    alertPatterns.length > 0
      ? alertPatterns
      : legacyPatterns.length > 0
        ? legacyPatterns
        : DEFAULTS.alertPatterns

  return {
    token: config.token.trim(),
    chatIDs: chatIDs.map((id) => String(id).trim()),
    message: typeof config.message === "string" && config.message !== "" ? config.message : DEFAULTS.message,
    patterns,
    alertPatterns: patterns,
    cooldownSeconds:
      typeof config.cooldownSeconds === "number" && config.cooldownSeconds >= 0
        ? config.cooldownSeconds
        : DEFAULTS.cooldownSeconds,
  }
}

function haystack(error: ProviderError): string {
  const parts = [error.type, error.message, error.response?.body]
  // The provider body is often JSON with escaped newlines; make it readable for matching.
  const text = parts.filter((part) => typeof part === "string").join("\n")
  return text.replace(/\\[nrt]/g, " ")
}

export function detect(error: ProviderError | undefined, patterns: string[]): Alert | undefined {
  if (!error) return undefined
  const text = haystack(error)
  if (text.trim() === "") return undefined

  for (const pattern of patterns) {
    let match: RegExpExecArray | null = null
    try {
      match = new RegExp(pattern, "i").exec(text)
    } catch {
      continue
    }
    if (!match) continue

    const start = Math.max(0, match.index - 40)
    return {
      key: pattern.toLowerCase(),
      pattern,
      excerpt: text.slice(start, match.index + match[0].length + 40).replace(/\s+/g, " ").trim(),
    }
  }
  return undefined
}

/**
 * De-duplicates alerts so a burst of retries or a step+execution failure
 * pair only produces one Telegram message per cooldown window.
 */
export function createDeduper(cooldownSeconds: number) {
  const seen = new Map<string, number>()
  const dedupe = (key: string): boolean => {
    const now = Date.now()
    const last = seen.get(key)
    if (last !== undefined && now - last < cooldownSeconds * 1000) return false
    seen.set(key, now)
    // Keep the map small.
    if (seen.size > 50) {
      for (const [k, at] of seen) if (now - at >= cooldownSeconds * 1000) seen.delete(k)
    }
    return true
  }
  // A new incident reuses the same per-session/per-rung keys. Without this,
  // the previous incident's cooldown would silently suppress the new one.
  dedupe.forget = (key: string): void => {
    seen.delete(key)
  }
  return dedupe
}
