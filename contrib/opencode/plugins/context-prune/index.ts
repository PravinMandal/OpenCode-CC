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

/** Normal steps: keep enough recent material for continuity. */
const STEP_OPTIONS: PruneOptions = {
  recentResults: 6,
  recentBytes: 24_000,
  previewChars: 200,
  recentReasoning: 6,
  recentReasoningBytes: 16_000,
  reasoningPreviewChars: 120,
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

    const makeHook = (label: string, options: PruneOptions) => {
      return (event: { sessionID?: string; messages?: unknown[] }) => {
        try {
          const messages = event?.messages
          if (!Array.isArray(messages) || messages.length === 0) return
          const stats = pruneMessages(messages, options)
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
    await ctx.session.hook("context", makeHook("step", STEP_OPTIONS))
    await ctx.session.hook("compaction", makeHook("compaction", COMPACTION_OPTIONS))
    log("context and compaction hooks registered")

    return () => {
      log("plugin stopped")
    }
  },
})
