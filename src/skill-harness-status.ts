import type { AgentPipelineEvent, ToolEntry } from "./types.js";
import {
  decisionFallbackLabel,
  formatDecisionComparison,
  lengthFloorLabel,
  validatedDecisionNote,
} from "./decision-gate-status.js";

export const SKILL_HARNESS_EVENT_STREAM = "plugin:skill-harness";
export const SKILL_HARNESS_EVENT_KIND = "skill-harness.pipeline";
export const SKILL_HARNESS_TOOL = "skill-harness";

export function getSkillHarnessPipelineSessionKey(
  event: AgentPipelineEvent,
): string | undefined {
  return (
    event.sessionKey ??
    (typeof event.data?.sessionKey === "string"
      ? event.data.sessionKey
      : undefined)
  );
}

function getNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function formatConfidence(confidence: unknown): string | undefined {
  if (typeof confidence !== "number" || !Number.isFinite(confidence)) {
    return undefined;
  }
  const rounded = Math.round(confidence * 100) / 100;
  return rounded.toFixed(2).replace(/^0\./, ".");
}

function extractSkillNames(value: unknown): string[] {
  if (Array.isArray(value)) {
    const names: string[] = [];
    for (const item of value) {
      if (typeof item === "string" && item.trim()) {
        names.push(item.trim());
      } else if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        const name =
          typeof obj.name === "string"
            ? obj.name
            : typeof obj.skillName === "string"
              ? obj.skillName
              : typeof obj.id === "string"
                ? obj.id
                : undefined;
        if (name && name.trim()) {
          names.push(name.trim());
        }
      }
    }
    return names;
  }
  if (typeof value === "string" && value.trim()) {
    return value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function cleanClue(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const parts = value.map((v) => cleanClue(v)).filter(Boolean);
    return parts.length > 0 ? parts.join(", ") : undefined;
  }
  if (typeof value === "string") {
    let trimmed = value.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      trimmed = trimmed.slice(1, -1).trim();
    }
    trimmed = trimmed
      .replace(/\s*·\s*rrf\s*:?\s*/gi, ", RRF: ")
      .replace(/,\s*rrf\s*:?\s*/gi, ", RRF: ")
      .replace(/\brrf\b/gi, "RRF");
    return trimmed || undefined;
  }
  return undefined;
}

function getCandidateCount(data: Record<string, unknown>): number {
  if (
    typeof data.candidateCount === "number" &&
    Number.isFinite(data.candidateCount)
  ) {
    return Math.max(0, Math.floor(data.candidateCount));
  }
  if (
    typeof data.nameCandidates === "number" &&
    Number.isFinite(data.nameCandidates)
  ) {
    return Math.max(0, Math.floor(data.nameCandidates));
  }
  if (Array.isArray(data.matches)) {
    return data.matches.length;
  }
  if (Array.isArray(data.result)) {
    return data.result.length;
  }
  if (typeof data.result === "string" && data.result.trim()) {
    return 1;
  }
  return 0;
}

function formatPhaseStatus(data: Record<string, unknown>): string {
  const phase = typeof data.phase === "string" ? data.phase.trim() : "";
  const confidenceStr = formatConfidence(data.confidence);
  const confBadge = confidenceStr ? ` (${confidenceStr})` : "";
  const count = getCandidateCount(data);

  if (phase === "name-match") {
    if (count === 0) {
      return "name-match · 0 matched";
    }
    const names = extractSkillNames(data.result ?? data.matches);
    const clue = names.length > 0 ? ` (${names.join(", ")})` : "";
    return `name-match · ${count} matched${confBadge}${clue}`;
  }

  if (phase === "search") {
    if (count === 0) {
      return "search · 0 candidates";
    }
    const unit = count === 1 ? "candidate" : "candidates";
    const clueStr = cleanClue(data.reason) ?? cleanClue(data.result);
    const clue = clueStr ? ` (${clueStr})` : "";
    return `search · ${count} ${unit}${confBadge}${clue}`;
  }

  if (phase === "rerank") {
    if (count === 0) {
      return "rerank · 0 candidates";
    }
    const unit = count === 1 ? "candidate" : "candidates";
    const clueStr = cleanClue(data.reason) ?? cleanClue(data.result);
    const clue = clueStr ? ` (${clueStr})` : "";
    return `rerank · ${count} ${unit}${confBadge}${clue}`;
  }

  if (count > 0) {
    const unit = count === 1 ? "candidate" : "candidates";
    const clueStr = cleanClue(data.reason) ?? cleanClue(data.result);
    const clue = clueStr ? ` (${clueStr})` : "";
    return `${phase} · ${count} ${unit}${confBadge}${clue}`;
  }
  return `${phase} · completed`;
}

function formatPipelineCompletedResult(
  skills: string[],
  confidence?: number,
): string {
  if (skills.length === 0) {
    return "no relevant skills";
  }
  const count = skills.length;
  const unit = count === 1 ? "skill" : "skills";
  const names = skills.join(", ");
  const confidenceStr = formatConfidence(confidence);
  const confBadge = confidenceStr ? ` (${confidenceStr})` : "";
  return `${count} ${unit} selected: ${names}${confBadge}`;
}

function formatDecisionParams(
  data: Record<string, unknown>,
): Record<string, string> | undefined {
  if (data.state === "started") return { status: "decision · evaluating" };
  if (data.state !== "completed") return;
  if (data.decision === "allow") {
    const comparison = formatDecisionComparison(data, ">=");
    return {
      status: `decision · route${comparison}`,
      _decisionNote: `decision${comparison}`,
    };
  }
  if (data.decision === "fallback") {
    const label = decisionFallbackLabel(data.decisionReason ?? data.reason);
    const detail = label ? ` (${label})` : "";
    return {
      status: `decision · fallback${detail}`,
      _decisionNote: `decision fallback${detail}`,
    };
  }
}

function formatPipelineSkippedResult(data: Record<string, unknown>): string {
  if (data.decision === "skip" || data.reason === "below_threshold") {
    return `skill routing skipped: decision${formatDecisionComparison(data, "<")}`;
  }
  if (data.decision === "fallback") {
    const label = decisionFallbackLabel(data.decisionReason);
    return `skill routing skipped: decision fallback (${label ? `${label}, ` : ""}< minTriggerChars)`;
  }
  const label =
    lengthFloorLabel(data.reason) ?? lengthFloorLabel(data.decisionReason);
  return label ? `skill routing skipped: ${label}` : "skill selection skipped";
}

export function updateSkillHarnessEntry(
  existingEntry: ToolEntry | undefined,
  event: AgentPipelineEvent,
  observedAtMs: number,
): ToolEntry | undefined {
  if (event.stream !== SKILL_HARNESS_EVENT_STREAM) return;
  const data = event.data;
  if (
    !data ||
    typeof data !== "object" ||
    data.kind !== SKILL_HARNESS_EVENT_KIND
  ) {
    return;
  }
  if (typeof data.phase !== "string" || !data.phase.trim()) return;

  const phase = data.phase.trim();
  const state = data.state;

  if (
    existingEntry &&
    (existingEntry.status === "completed" || existingEntry.status === "error")
  ) {
    return existingEntry;
  }

  const startedAtMs = existingEntry?.startedAtMs ?? observedAtMs;
  const activityHistory = existingEntry?.activityErrors
    ? { activityErrors: existingEntry.activityErrors }
    : {};
  const decisionNote = validatedDecisionNote(
    existingEntry?.params?._decisionNote,
  );
  const decisionMetadata = decisionNote ? { _decisionNote: decisionNote } : {};

  if (phase === "decision") {
    const params = formatDecisionParams(data);
    if (!params) return;
    return {
      toolCallId: SKILL_HARNESS_TOOL,
      toolName: SKILL_HARNESS_TOOL,
      status: "pending",
      startedAtMs,
      ...activityHistory,
      params: { ...existingEntry?.params, ...params },
    };
  }

  const isSkipped = state === "skipped" || data.status === "skipped";
  if (phase === "pipeline" && state === "started" && !isSkipped) {
    return {
      toolCallId: SKILL_HARNESS_TOOL,
      toolName: SKILL_HARNESS_TOOL,
      status: "pending",
      startedAtMs,
      ...activityHistory,
      params: {
        status: "selecting skills",
        ...decisionMetadata,
      },
    };
  }

  if (phase === "pipeline" && (state === "completed" || isSkipped)) {
    const durationMs =
      typeof data.durationMs === "number" &&
      Number.isFinite(data.durationMs) &&
      data.durationMs >= 0
        ? data.durationMs
        : typeof existingEntry?.startedAtMs === "number"
          ? Math.max(0, observedAtMs - existingEntry.startedAtMs)
          : undefined;

    if (isSkipped) {
      return {
        toolCallId: SKILL_HARNESS_TOOL,
        toolName: SKILL_HARNESS_TOOL,
        status: "completed",
        startedAtMs,
        durationMs,
        ...activityHistory,
        params: {
          result: formatPipelineSkippedResult(data),
          ...decisionMetadata,
        },
      };
    }

    const rawSkills =
      data.selectedSkills ??
      data.result ??
      existingEntry?.params?._selectedSkills ??
      [];
    const skills = extractSkillNames(rawSkills);
    const confidence =
      typeof data.confidence === "number" && Number.isFinite(data.confidence)
        ? data.confidence
        : (existingEntry?.params?._confidence as number | undefined);

    const result = formatPipelineCompletedResult(skills, confidence);

    return {
      toolCallId: SKILL_HARNESS_TOOL,
      toolName: SKILL_HARNESS_TOOL,
      status: "completed",
      startedAtMs,
      durationMs,
      ...activityHistory,
      params: {
        result: decisionNote ? `${result} · ${decisionNote}` : result,
        ...decisionMetadata,
      },
    };
  }

  if (
    state === "failed" ||
    data.status === "error" ||
    data.status === "timeout" ||
    data.status === "unavailable"
  ) {
    const error =
      getNonEmptyString(data.error) ??
      getNonEmptyString(data.reason) ??
      (data.status === "timeout"
        ? `${phase} timed out`
        : data.status === "unavailable"
          ? `${phase} unavailable`
          : "skill selection failed");
    if (phase !== "pipeline") {
      return {
        toolCallId: SKILL_HARNESS_TOOL,
        toolName: SKILL_HARNESS_TOOL,
        status: "pending",
        startedAtMs,
        activityErrors: [
          ...new Set([...(existingEntry?.activityErrors ?? []), error]),
        ],
        params: { ...existingEntry?.params },
      };
    }
    const durationMs =
      typeof data.durationMs === "number" &&
      Number.isFinite(data.durationMs) &&
      data.durationMs >= 0
        ? data.durationMs
        : typeof existingEntry?.startedAtMs === "number"
          ? Math.max(0, observedAtMs - existingEntry.startedAtMs)
          : undefined;

    return {
      toolCallId: SKILL_HARNESS_TOOL,
      toolName: SKILL_HARNESS_TOOL,
      status: "error",
      startedAtMs,
      durationMs,
      error,
      ...activityHistory,
      params: { ...existingEntry?.params },
    };
  }

  const status = formatPhaseStatus(data);

  const prevSkills = extractSkillNames(existingEntry?.params?._selectedSkills);
  let nextSkills = prevSkills;
  if (Array.isArray(data.selectedSkills) && data.selectedSkills.length > 0) {
    nextSkills = extractSkillNames(data.selectedSkills);
  } else if (phase === "rerank" && data.result) {
    nextSkills = extractSkillNames(data.result);
  } else if (phase === "name-match" && data.result && prevSkills.length === 0) {
    nextSkills = extractSkillNames(data.result);
  }

  const prevConfidence = existingEntry?.params?._confidence as
    number | undefined;
  let nextConfidence = prevConfidence;
  if (typeof data.confidence === "number" && Number.isFinite(data.confidence)) {
    nextConfidence = data.confidence;
  }

  return {
    toolCallId: SKILL_HARNESS_TOOL,
    toolName: SKILL_HARNESS_TOOL,
    status: "pending",
    startedAtMs,
    ...activityHistory,
    durationMs: existingEntry?.durationMs,
    params: {
      status,
      _selectedSkills: nextSkills,
      _confidence: nextConfidence,
      ...decisionMetadata,
    },
  };
}

export function finishPendingSkillHarness(history: ToolEntry[]): void {
  for (const entry of history) {
    if (entry.toolName !== SKILL_HARNESS_TOOL || entry.status !== "pending") {
      continue;
    }
    entry.status = "error";
    entry.error = "skill selection unavailable";
  }
}
