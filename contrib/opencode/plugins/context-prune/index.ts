import { Plugin } from "@opencode/plugin"
import { appendFileSync, renameSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { pruneMessages, type PruneOptions } from "./prune.ts"

const LOG = join(homedir(), ".local/share/opencode/context-prune.log")
const MAX_LOG_BYTES = 4 * 1024 * 1024

function log(line: string): void {
  try {
    try {
      if (statSync(LOG).size > MAX_LOG_BYTES) renameSync(LOG, `${LOG}.1`)
    } catch {
      // The log does not exist yet.
    }
    appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // Pruning must never fail a request because logging failed.
  }
}

/**
 * Normal-step budgets scale with the session model's context window.
 * One fixed budget (6 results / 24k chars) was a silent nerf for
 * large-window models: a 1M-context model lost its earlier tool outputs
 * exactly like a 32k local model, then re-read and repeated work.
 * Explicit OPENCODE_PRUNE_* env overrides still win over the model budget.
 * Unknown window -> the historical small-model budget.
 */
const STEP_OPTIONS: PruneOptions = {
  recentResults: 6,
  recentBytes: 24_000,
  previewChars: 200,
  recentReasoning: 6,
  recentReasoningBytes: 16_000,
  reasoningPreviewChars: 120,
}

function modelStepOptions(ctxTokens: number): PruneOptions {
  const envNum = (name: string) => {
    const v = Number(process.env[name])
    return name in process.env && Number.isFinite(v) && v > 0 ? v : undefined
  }
  const base =
    ctxTokens >= 500_000
      ? { recentResults: 24, recentBytes: 262_144, recentReasoning: 24, recentReasoningBytes: 131_072 }
      : ctxTokens >= 120_000
        ? { recentResults: 12, recentBytes: 131_072, recentReasoning: 12, recentReasoningBytes: 65_536 }
        : {}
  return {
    recentResults: envNum("OPENCODE_PRUNE_RECENT_RESULTS") ?? base.recentResults ?? STEP_OPTIONS.recentResults,
    recentBytes: envNum("OPENCODE_PRUNE_RECENT_BYTES") ?? base.recentBytes ?? STEP_OPTIONS.recentBytes,
    previewChars: envNum("OPENCODE_PRUNE_PREVIEW_CHARS") ?? STEP_OPTIONS.previewChars,
    recentReasoning:
      envNum("OPENCODE_PRUNE_RECENT_REASONING") ?? base.recentReasoning ?? STEP_OPTIONS.recentReasoning,
    recentReasoningBytes:
      envNum("OPENCODE_PRUNE_RECENT_REASONING_BYTES") ??
      base.recentReasoningBytes ??
      STEP_OPTIONS.recentReasoningBytes,
    reasoningPreviewChars: STEP_OPTIONS.reasoningPreviewChars,
  }
}

let catalogCache: { at: number; contexts: Map<string, number> } | null = null

async function catalogContexts(): Promise<Map<string, number>> {
  const now = Date.now()
  if (catalogCache && now - catalogCache.at < 10 * 60_000) return catalogCache.contexts
  const contexts = new Map<string, number>()
  try {
    const res = await fetch("https://opencode.ai/inference/v1/models", {
      signal: AbortSignal.timeout(2000),
    })
    if (res.ok) {
      const body: any = await res.json()
      for (const entry of body?.data ?? []) {
        const ctx = Number(entry?.limits?.context)
        if (!Number.isFinite(ctx) || ctx <= 0) continue
        if (entry.id) contexts.set(String(entry.id), ctx)
        if (entry.canonical_id) contexts.set(String(entry.canonical_id), ctx)
      }
    }
  } catch {
    // Catalogue unreachable: fall through to the substring fallback below.
  }
  catalogCache = { at: now, contexts }
  return contexts
}

async function contextTokensForSession(ctx: any, sessionID?: string): Promise<number> {
  let modelID = ""
  try {
    const info: any = sessionID ? await ctx.session?.get?.({ sessionID }) : undefined
    modelID = String(info?.model?.modelID ?? info?.modelID ?? info?.model?.id ?? "")
  } catch {
    modelID = ""
  }
  if (!modelID) return 0
  const bare = modelID.split("/").pop() ?? modelID
  try {
    const contexts = await catalogContexts()
    const hit = contexts.get(modelID) ?? contexts.get(bare)
    if (hit) return hit
  } catch {
    // Never let pruning fail a request.
  }
  // Offline fallback for the proven 1M free model; everything else unknown
  // keeps the small-model budget rather than guessing a window.
  return bare.includes("muse-ember") ? 1_048_576 : 0
}

/**
 * The compaction request is itself a model call, and it re-sends the whole
 * transcript. On a long session that request is the one the free tier rejects,
 * so it gets a much tighter budget: the summarizer only needs a sketch of each
 * old step, not its full output.
 */
const COMPACTION_OPTIONS: PruneOptions = {
  recentResults: 2,
  recentBytes: 8_000,
  previewChars: 120,
  recentReasoning: 2,
  recentReasoningBytes: 4_000,
  reasoningPreviewChars: 80,
}

export default Plugin.define({
  id: "context-prune",
  async setup(ctx) {
    log(`plugin started (pid ${process.pid})`)

    const makeHook = (label: string, options: PruneOptions | "model") => {
      return async (event: { sessionID?: string; messages?: unknown[] }) => {
        try {
          const messages = event?.messages
          if (!Array.isArray(messages) || messages.length === 0) return
          const effective =
            options === "model"
              ? modelStepOptions(await contextTokensForSession(ctx, event.sessionID))
              : options
          const stats = pruneMessages(messages, effective)
          if (stats.elided > 0 || stats.reasoningElided > 0 || stats.totalChars > 0) {
            log(
              `session=${event.sessionID ?? "?"} kind=${label} messages=${messages.length} ` +
                `total~${stats.totalChars} chars ` +
                `kept=${stats.kept} elided=${stats.elided} saved~${stats.bytesSaved} chars ` +
                `reasoningKept=${stats.reasoningKept} reasoningElided=${stats.reasoningElided} ` +
                `reasoningSaved~${stats.reasoningSaved} chars`,
            )
          }
        } catch (cause) {
          log(
            `prune failed: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`,
          )
        }
      }
    }

    // Primary requests get the normal budget; the compaction request gets the
    // aggressive one so a long session can still be summarized under the cap.
    await ctx.session.hook("context", makeHook("step", "model"))
    await ctx.session.hook("compaction", makeHook("compaction", COMPACTION_OPTIONS))
    log("context and compaction hooks registered")

    return () => {
      log("plugin stopped")
    }
  },
})
