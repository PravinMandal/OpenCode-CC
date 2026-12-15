/**
 * Request-time context pruning.
 *
 * OpenCode stores the full transcript, including every tool output. On a long
 * session those old outputs dominate the prompt: each new step re-sends all of
 * them, so one "continue" with 25 tool calls can cost millions of prompt
 * tokens. This module rewrites the *request* only: the newest tool results and
 * reasoning blocks stay verbatim, older ones become a short preview plus a
 * marker. Stored history is untouched, so the session can still be read or
 * compacted normally.
 *
 * Reasoning is pruned too because a long-horizon session accumulates tens of
 * thousands of tokens of chain-of-thought. That text is not needed once its
 * conclusions are in the transcript, and it is the term that pushes a cold
 * request over the free tier's uncached-input cap.
 *
 * The rewrite is deterministic and idempotent. As new tool results arrive the
 * cutoff moves forward, so the cached prefix stays stable and only the small
 * tail around the cutoff is re-sent uncached.
 */

export type PruneOptions = {
  /** Full tool results kept at the tail of the request. */
  recentResults?: number
  /** Character budget for those full results (the newest is always kept). */
  recentBytes?: number
  /** Characters of an old large result kept as a preview. */
  previewChars?: number
  /** Full reasoning blocks kept at the tail of the request. */
  recentReasoning?: number
  /** Character budget for those full reasoning blocks (the newest is always kept). */
  recentReasoningBytes?: number
  /** Characters of an old reasoning block kept as a preview. */
  reasoningPreviewChars?: number
}

export type PruneStats = {
  /** Tool results replaced by a marker in this pass. */
  elided: number
  /** Tool results left verbatim. */
  kept: number
  /** Approximate characters removed from the request. */
  bytesSaved: number
  /** Reasoning blocks replaced by a marker in this pass. */
  reasoningElided: number
  /** Reasoning blocks left verbatim. */
  reasoningKept: number
  /** Approximate characters of reasoning removed from the request. */
  reasoningSaved: number
  /** Approximate characters left in the request after pruning. */
  totalChars: number
}

const MARKER = "[context-prune]"
const SHORT_MARKER = `${MARKER} earlier tool output elided`
const REASONING_MARKER = `${MARKER} earlier reasoning elided`
/** Results at or below this size get the short marker, never a preview. */
const SHORT_RESULT_CHARS = 800

function sizeOf(result: unknown): number {
  if (!result || typeof result !== "object") return 0
  const value = (result as { value?: unknown }).value
  if (typeof value === "string") return value.length
  if (value === undefined) return 0
  try {
    const text = JSON.stringify(value)
    return typeof text === "string" ? text.length : 0
  } catch {
    return 0
  }
}

function textOf(result: unknown): string {
  if (!result || typeof result !== "object") return ""
  const typed = result as { type?: unknown; value?: unknown }
  const value = typed.value
  if (typeof value === "string") return value
  if (typed.type === "content" && Array.isArray(value)) {
    return value
      .filter(
        (item): item is { type: "text"; text: string } =>
          !!item && typeof item === "object" && (item as { type?: unknown }).type === "text" &&
          typeof (item as { text?: unknown }).text === "string",
      )
      .map((item) => item.text)
      .join("\n")
  }
  if (value === undefined) return ""
  try {
    const text = JSON.stringify(value)
    return typeof text === "string" ? text : String(value)
  } catch {
    return String(value)
  }
}

function isElided(part: unknown): boolean {
  if (!part || typeof part !== "object") return false
  const result = (part as { result?: unknown }).result
  if (!result || typeof result !== "object") return false
  const typed = result as { type?: unknown; value?: unknown }
  return typed.type === "text" && typeof typed.value === "string" && typed.value.startsWith(MARKER)
}

function elide(part: Record<string, unknown>, size: number, previewChars: number): Record<string, unknown> {
  const name = typeof part.name === "string" && part.name.length > 0 ? part.name : "tool"
  if (size <= SHORT_RESULT_CHARS) {
    return { ...part, result: { type: "text", value: SHORT_MARKER } }
  }
  const text = textOf(part.result)
  const preview = text.slice(0, previewChars)
  const omitted = Math.max(0, size - preview.length)
  const value =
    `${MARKER} earlier output of "${name}" is truncated to save context ` +
    `(${size} chars total, ${omitted} omitted). Re-run the tool if you need the full output.` +
    (preview ? `\n--- preview ---\n${preview}` : "")
  return { ...part, result: { type: "text", value } }
}

function isReasoningElided(part: unknown): boolean {
  if (!part || typeof part !== "object") return false
  if ((part as { type?: unknown }).type !== "reasoning") return false
  const text = (part as { text?: unknown }).text
  return typeof text === "string" && text.startsWith(REASONING_MARKER)
}

function elideReasoning(
  part: Record<string, unknown>,
  size: number,
  previewChars: number,
): Record<string, unknown> {
  const text = typeof part.text === "string" ? part.text : ""
  const preview = previewChars > 0 ? text.slice(0, previewChars) : ""
  const omitted = Math.max(0, size - preview.length)
  const value =
    `${REASONING_MARKER} to save context (${size} chars total, ${omitted} omitted).` +
    (preview ? `\n--- preview ---\n${preview}` : "")
  return { ...part, text: value }
}

export function pruneMessages(messages: unknown[], options: PruneOptions = {}): PruneStats {
  const recentResults = options.recentResults ?? 8
  const recentBytes = options.recentBytes ?? 32_000
  const previewChars = options.previewChars ?? 240
  const recentReasoning = options.recentReasoning ?? 8
  const recentReasoningBytes = options.recentReasoningBytes ?? 24_000
  const reasoningPreviewChars = options.reasoningPreviewChars ?? 160

  let kept = 0
  let elided = 0
  let bytesSaved = 0
  let bytesKept = 0
  let reasoningKept = 0
  let reasoningElided = 0
  let reasoningSaved = 0
  let reasoningBytesKept = 0

  for (let mi = messages.length - 1; mi >= 0; mi--) {
    const message = messages[mi]
    if (!message || typeof message !== "object") continue
    const content = (message as { content?: unknown }).content
    if (!Array.isArray(content)) continue

    for (let pi = content.length - 1; pi >= 0; pi--) {
      const part = content[pi]
      if (!part || typeof part !== "object") continue

      if ((part as { type?: unknown }).type === "reasoning") {
        if (isReasoningElided(part)) continue
        const text = (part as { text?: unknown }).text
        if (typeof text !== "string") continue
        const size = text.length
        const keepReasoning =
          reasoningKept < recentReasoning &&
          (reasoningKept === 0 || reasoningBytesKept + size <= recentReasoningBytes)
        if (keepReasoning) {
          reasoningKept++
          reasoningBytesKept += size
          continue
        }
        const replacement = elideReasoning(part as Record<string, unknown>, size, reasoningPreviewChars)
        try {
          content[pi] = replacement
          reasoningElided++
          const replacementText = typeof replacement.text === "string" ? replacement.text.length : 0
          reasoningSaved += Math.max(0, size - replacementText)
        } catch {
          // Leave the original part in place.
        }
        continue
      }

      if ((part as { type?: unknown }).type !== "tool-result") continue
      if (isElided(part)) continue

      const size = sizeOf((part as { result?: unknown }).result)
      const keep = kept < recentResults && (kept === 0 || bytesKept + size <= recentBytes)
      if (keep) {
        kept++
        bytesKept += size
        continue
      }

      const replacement = elide(part as Record<string, unknown>, size, previewChars)
      // The event is mutable by contract. If a provider object is frozen, skip
      // it rather than failing the request.
      try {
        content[pi] = replacement
        elided++
        bytesSaved += Math.max(0, size - sizeOf(replacement.result))
      } catch {
        // Leave the original part in place.
      }
    }
  }

  let totalChars = 0
  for (const message of messages) {
    try {
      totalChars += JSON.stringify(message).length
    } catch {
      // Ignore a message that cannot be measured.
    }
  }

  return {
    elided,
    kept,
    bytesSaved,
    reasoningElided,
    reasoningKept,
    reasoningSaved,
    totalChars,
  }
}
