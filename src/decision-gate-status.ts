function formatProbability(value: unknown): string | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
    ? value.toFixed(2)
    : undefined;
}

export function formatDecisionComparison(
  data: Record<string, unknown>,
  operator: ">=" | "<",
): string {
  const probability = formatProbability(
    data.probability ?? data.probabilityTrue,
  );
  const threshold = formatProbability(data.threshold);
  return probability && threshold
    ? ` (${probability} ${operator} ${threshold})`
    : "";
}

export function decisionFallbackLabel(reason: unknown): string | undefined {
  switch (reason) {
    case "timeout":
      return "timeout";
    case "unavailable":
      return "unavailable";
    case "error":
      return "error";
    case "invalid":
      return "invalid response";
  }
}

export function lengthFloorLabel(reason: unknown): string | undefined {
  switch (reason) {
    case "below_min_chars":
      return "below minChars";
    case "below_min_trigger_chars":
      return "below minTriggerChars";
  }
}

const VALID_DECISION_NOTE_RE =
  /^(?:decision(?: \((?:0\.\d{2}|1\.00) >= (?:0\.\d{2}|1\.00)\))?|decision fallback(?: \((?:timeout|unavailable|error|invalid response|runtime unavailable)\))?)$/;

export function validatedDecisionNote(value: unknown): string | undefined {
  return typeof value === "string" && VALID_DECISION_NOTE_RE.test(value)
    ? value
    : undefined;
}
