import type { AgentPipelineEvent, ToolEntry } from "./types.js";
import {
  decisionFallbackLabel,
  formatDecisionComparison,
  lengthFloorLabel,
} from "./decision-gate-status.js";

export const HINDSIGHT_MEMORY_EVENT_STREAM = "plugin:hindsight-memory";
export const HINDSIGHT_MEMORY_TOOL = "hindsight-memory";

const SUMMARY_ID_PREFIX = "hindsight-memory-summary:";
export const HINDSIGHT_MEMORY_DECISION_ID_PREFIX = "hindsight-memory-decision:";

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function completedDecisionParams(
  data: Record<string, unknown>,
): Record<string, string> | undefined {
  switch (data.outcome) {
    case "skip":
      return {
        result: `recall skipped: decision${formatDecisionComparison(data, "<")}`,
      };
    case "allow": {
      const comparison = formatDecisionComparison(data, ">=");
      return {
        status: "recalling memories",
        result: `decision: recall${comparison}`,
        _decisionNote: `decision${comparison}`,
      };
    }
    case "fallback": {
      const label =
        data.reason === "missing_runtime"
          ? "runtime unavailable"
          : decisionFallbackLabel(data.reason);
      if (data.fallbackAction === "skip") {
        return {
          result: `recall skipped: decision fallback (${label ? `${label}, ` : ""}< minTriggerChars)`,
        };
      }
      if (data.fallbackAction === "recall") {
        const note = label
          ? `decision fallback (${label})`
          : "decision fallback";
        return { result: `${note}: recalling`, _decisionNote: note };
      }
    }
  }
}

// Only project fixed labels and validated counts; never render producer text,
// queries, bank identifiers, memories, or exception messages in Discord.
export function parseHindsightMemoryEvent(
  event: AgentPipelineEvent,
): { sessionKey: string; entry: ToolEntry } | undefined {
  if (
    event.stream !== HINDSIGHT_MEMORY_EVENT_STREAM ||
    !nonEmptyString(event.runId)
  )
    return;
  const data = event.data;
  if (
    !data ||
    typeof data !== "object" ||
    (data.kind !== "hindsight-memory.recall" &&
      data.kind !== "hindsight-memory.summary" &&
      data.kind !== "hindsight-memory.decision")
  )
    return;
  if (data.pluginId !== undefined && data.pluginId !== "hindsight-memory")
    return;
  if (
    typeof data.recallId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(data.recallId)
  )
    return;
  const sessionKey = event.sessionKey ?? data.sessionKey;
  if (!nonEmptyString(sessionKey)) return;
  if (data.sessionKey !== undefined && data.sessionKey !== sessionKey) return;

  const isSummary = data.kind === "hindsight-memory.summary";
  const isDecision = data.kind === "hindsight-memory.decision";
  const stage = isDecision ? "decision" : isSummary ? "summary" : "recall";
  const idPrefix = isDecision
    ? HINDSIGHT_MEMORY_DECISION_ID_PREFIX
    : isSummary
      ? SUMMARY_ID_PREFIX
      : "hindsight-memory:";
  const entry: ToolEntry = {
    toolCallId: `${idPrefix}${event.runId}:${data.recallId}`,
    toolName: HINDSIGHT_MEMORY_TOOL,
    params: {},
    status: "pending",
  };
  if (data.state === "started") {
    entry.params = {
      status: isDecision
        ? "checking recall decision"
        : isSummary
          ? "summarizing memories"
          : "recalling memories",
    };
    return { sessionKey, entry };
  }
  if (
    typeof data.durationMs !== "number" ||
    !Number.isFinite(data.durationMs) ||
    data.durationMs < 0
  )
    return;
  entry.durationMs =
    isSummary &&
    typeof data.totalDurationMs === "number" &&
    Number.isFinite(data.totalDurationMs) &&
    data.totalDurationMs >= 0
      ? data.totalDurationMs
      : data.durationMs;

  switch (data.state) {
    case "completed":
      if (isDecision) {
        const params = completedDecisionParams(data);
        if (!params) return;
        entry.status = "completed";
        entry.params = params;
        break;
      }
      if (
        typeof data.resultCount !== "number" ||
        !Number.isSafeInteger(data.resultCount) ||
        data.resultCount < 0 ||
        (isSummary && data.resultCount > 1)
      )
        return;
      entry.status = "completed";
      if (isSummary) {
        entry.params = {
          result:
            data.resultCount === 0
              ? "no relevant summary"
              : "memory summary injected",
        };
      } else {
        entry.params = {
          result:
            data.resultCount === 0
              ? "no relevant memories"
              : `${data.resultCount} ${data.resultCount === 1 ? "memory" : "memories"} recalled`,
        };
      }
      break;
    case "failed":
      entry.status = "error";
      entry.error =
        data.reason === "timeout" ? `${stage} timed out` : `${stage} failed`;
      break;
    case "cancelled":
      entry.status = "error";
      entry.error = `${stage} cancelled`;
      break;
    case "skipped":
      if (isSummary || isDecision) return;
      entry.status = "completed";
      entry.params = {
        result: `recall skipped: ${lengthFloorLabel(data.reason) ?? "client unavailable"}`,
      };
      break;
    default:
      return;
  }
  return { sessionKey, entry };
}

export function finishPendingHindsightMemoryEvents(history: ToolEntry[]): void {
  for (const entry of history) {
    if (entry.toolName !== HINDSIGHT_MEMORY_TOOL || entry.status !== "pending")
      continue;
    entry.status = "error";
    entry.params = {};
    entry.error = entry.toolCallId.startsWith(
      HINDSIGHT_MEMORY_DECISION_ID_PREFIX,
    )
      ? "decision outcome unavailable"
      : entry.toolCallId.startsWith(SUMMARY_ID_PREFIX)
        ? "summary outcome unavailable"
        : "recall outcome unavailable";
  }
}
