import { describe, expect, it } from "vitest";
import { renderStatusContent } from "./render.js";
import {
  finishPendingSkillHarness,
  getSkillHarnessPipelineSessionKey,
  updateSkillHarnessEntry,
} from "./skill-harness-status.js";
import type { AgentPipelineEvent, ToolEntry } from "./types.js";

function makePipelineEvent(
  phase: string,
  state: string,
  data: Record<string, unknown> = {},
): AgentPipelineEvent {
  return {
    runId: "run-1",
    stream: "plugin:skill-harness",
    sessionKey: "agent:main:discord:direct:123",
    data: {
      kind: "skill-harness.pipeline",
      phase,
      state,
      ...data,
    },
  };
}

function renderEntry(entry: ToolEntry | undefined) {
  return renderStatusContent(entry ? [entry] : [], false);
}

function plainEntry(entry: ToolEntry | undefined) {
  return renderEntry(entry).replaceAll(/\u001b\[[0-9;]*m/g, "");
}

describe("skill-harness status lifecycle", () => {
  it("keeps an allowed decision through the pipeline and renders it with the selected skill", () => {
    let entry = updateSkillHarnessEntry(
      undefined,
      makePipelineEvent("decision", "started"),
      1_000,
    );
    expect(plainEntry(entry)).toContain("    ⊹ decision · evaluating\n");
    entry = updateSkillHarnessEntry(
      entry,
      makePipelineEvent("decision", "completed", {
        decision: "allow",
        probability: 0.92,
        threshold: 0.5,
        reason: "private-reason",
        _decisionNote: "private-note",
      }),
      1_010,
    );
    expect(plainEntry(entry)).toContain(
      "    ⊹ decision · route (0.92 >= 0.50)\n",
    );
    expect(renderEntry(entry)).not.toMatch(/_decisionNote|private-/);
    for (const event of [
      makePipelineEvent("pipeline", "started"),
      makePipelineEvent("name-match", "completed", { result: ["foo"] }),
      makePipelineEvent("search", "completed", { candidateCount: 1 }),
      makePipelineEvent("rerank", "completed", {
        confidence: 0.91,
        selectedSkills: ["foo"],
      }),
      makePipelineEvent("pipeline", "completed", { durationMs: 150 }),
    ]) {
      entry = updateSkillHarnessEntry(entry, event, 1_150);
      expect(entry?.params._decisionNote).toBe("decision (0.92 >= 0.50)");
      expect(renderEntry(entry)).not.toContain("_decisionNote");
    }
    expect(plainEntry(entry)).toContain(
      "💡 skill-harness ▾ ✔ [150ms]\n    ⊹ 1 skill selected: foo (.91) · decision (0.92 >= 0.50)\n",
    );
  });

  it.each([
    [{ probability: 1, threshold: 0 }, " (1.00 >= 0.00)"],
    [{ probability: "0.92", threshold: 0.5 }, ""],
    [{ probability: 0.92, threshold: NaN }, ""],
    [{ probability: -0.1, threshold: 0.5 }, ""],
    [{ probability: 0.92, threshold: 1.01 }, ""],
    [{ probability: Infinity, threshold: 0.5 }, ""],
  ])(
    "validates both numbers for an allowed decision %j",
    (numbers, comparison) => {
      const entry = updateSkillHarnessEntry(
        undefined,
        makePipelineEvent("decision", "completed", {
          decision: "allow",
          ...numbers,
        }),
        1_000,
      );
      expect(entry?.status).toBe("pending");
      expect(plainEntry(entry)).toContain(
        `    ⊹ decision · route${comparison}\n`,
      );
    },
  );

  it.each([
    ["timeout", "timeout"],
    ["unavailable", "unavailable"],
    ["error", "error"],
    ["invalid", "invalid response"],
    ["missing_runtime", ""],
    ["private-decision-reason", ""],
    [undefined, ""],
  ])(
    "renders safe fallback proceed and skip labels for %s",
    (decisionReason, label) => {
      const data = {
        decision: "fallback",
        reason: "private-reason",
        decisionReason,
      };
      const decision = updateSkillHarnessEntry(
        undefined,
        makePipelineEvent("decision", "completed", data),
        1_000,
      );
      expect(plainEntry(decision)).toContain(
        `    ⊹ decision · fallback${label ? ` (${label})` : ""}\n`,
      );
      const completed = updateSkillHarnessEntry(
        decision,
        makePipelineEvent("pipeline", "completed", { durationMs: 20 }),
        1_020,
      );
      expect(plainEntry(completed)).toContain(
        `[20ms]\n    ⊹ no relevant skills · decision fallback${label ? ` (${label})` : ""}\n`,
      );
      const skipped = updateSkillHarnessEntry(
        decision,
        makePipelineEvent("pipeline", "completed", {
          ...data,
          status: "skipped",
          durationMs: 50,
        }),
        1_050,
      );
      expect(plainEntry(skipped)).toContain(
        `[50ms]\n    ⊹ skill routing skipped: decision fallback (${label ? `${label}, ` : ""}< minTriggerChars)\n`,
      );
      for (const entry of [decision, completed, skipped]) {
        expect(renderEntry(entry)).not.toMatch(
          /_decisionNote|private-|missing_runtime/,
        );
      }
    },
  );

  it("recognizes the fallback reason alias for Decision progress", () => {
    const entry = updateSkillHarnessEntry(
      undefined,
      makePipelineEvent("decision", "completed", {
        decision: "fallback",
        reason: "timeout",
      }),
      1_000,
    );
    expect(plainEntry(entry)).toContain(
      "    ⊹ decision · fallback (timeout)\n",
    );
  });

  it("keeps the decision visible when selected skill names are truncated", () => {
    const decision = updateSkillHarnessEntry(
      undefined,
      makePipelineEvent("decision", "completed", {
        decision: "allow",
        probabilityTrue: 0.92,
        threshold: 0.5,
      }),
      1_000,
    );
    const completed = updateSkillHarnessEntry(
      decision,
      makePipelineEvent("pipeline", "completed", {
        result: ["very-long-skill-name-".repeat(8)],
        durationMs: 100,
      }),
      1_100,
    );
    expect(plainEntry(completed)).toMatch(
      /1 skill selected: very-long-skill-name-.*\.\.\. \(\+\d+ chars\) · decision \(0\.92 >= 0\.50\)\n/,
    );
    expect(renderEntry(completed)).not.toContain("_decisionNote");
  });

  it("does not carry an unrecognized note from existing entry metadata", () => {
    const started = updateSkillHarnessEntry(
      undefined,
      makePipelineEvent("pipeline", "started"),
      1_000,
    )!;
    started.params._decisionNote =
      "decision fallback (private-provider-reason)";
    const completed = updateSkillHarnessEntry(
      started,
      makePipelineEvent("pipeline", "completed", { durationMs: 40 }),
      1_040,
    );
    expect(plainEntry(completed)).toContain("    ⊹ no relevant skills\n");
    expect(renderEntry(completed)).not.toMatch(
      /private-provider-reason|_decisionNote/,
    );
  });

  it.each([
    [
      { decision: "skip", probability: 0.08, threshold: 0.5 },
      "skill routing skipped: decision (0.08 < 0.50)",
    ],
    [
      { reason: "below_threshold", probability: 0.08, threshold: 0.5 },
      "skill routing skipped: decision (0.08 < 0.50)",
    ],
    [
      { decision: "skip", probability: 0.08, threshold: "0.50" },
      "skill routing skipped: decision",
    ],
    [{ reason: "below_min_chars" }, "skill routing skipped: below minChars"],
    [
      { decisionReason: "below_min_chars" },
      "skill routing skipped: below minChars",
    ],
    [
      { reason: "below_min_trigger_chars" },
      "skill routing skipped: below minTriggerChars",
    ],
    [
      { decisionReason: "below_min_trigger_chars" },
      "skill routing skipped: below minTriggerChars",
    ],
    [
      { reason: "private-reason", decisionReason: "private-decision-reason" },
      "skill selection skipped",
    ],
    [{}, "skill selection skipped"],
  ])("renders exact terminal skip status and timing for %j", (data, label) => {
    const entry = updateSkillHarnessEntry(
      undefined,
      makePipelineEvent("pipeline", "skipped", {
        ...data,
        durationMs: 35,
      }),
      1_035,
    );
    expect(plainEntry(entry)).toContain(
      `💡 skill-harness ▾ ✔ [35ms]\n    ⊹ ${label}\n`,
    );
    expect(renderEntry(entry)).not.toMatch(/private-|_decisionNote/);
  });

  it("ignores unsupported decision outcomes and private error details", () => {
    const started = updateSkillHarnessEntry(
      undefined,
      makePipelineEvent("decision", "started"),
      1_000,
    );
    const event = makePipelineEvent("decision", "completed", {
      decision: "private-outcome",
      status: "error",
      reason: "private-reason",
      error: "private-error",
    });
    expect(updateSkillHarnessEntry(started, event, 1_020)).toBeUndefined();
  });

  it("initializes to pending selecting skills on pipeline started", () => {
    const event = makePipelineEvent("pipeline", "started");
    const entry = updateSkillHarnessEntry(undefined, event, 1_000);

    expect(entry).toEqual({
      toolCallId: "skill-harness",
      toolName: "skill-harness",
      status: "pending",
      startedAtMs: 1_000,
      params: {
        status: "selecting skills",
      },
    });
  });

  describe("intermediate phase status (Option A: [0.xx] badges)", () => {
    it("formats name-match with matches, confidence, and skill name", () => {
      const initial = updateSkillHarnessEntry(
        undefined,
        makePipelineEvent("pipeline", "started"),
        1_000,
      );
      const event = makePipelineEvent("name-match", "completed", {
        candidateCount: 1,
        confidence: 0.95,
        result: ["weather"],
      });
      const updated = updateSkillHarnessEntry(initial, event, 1_100);

      expect(updated?.status).toBe("pending");
      expect(updated?.params.status).toBe(
        "name-match · 1 matched (.95) (weather)",
      );
    });

    it("formats name-match with 0 matches", () => {
      const event = makePipelineEvent("name-match", "completed", {
        candidateCount: 0,
        result: [],
      });
      const updated = updateSkillHarnessEntry(undefined, event, 1_100);

      expect(updated?.params.status).toBe("name-match · 0 matched");
    });

    it("formats search with candidates, confidence, and clue", () => {
      const event = makePipelineEvent("search", "completed", {
        candidateCount: 5,
        confidence: 0.43,
        reason: ["#1 travel-day"],
        result: ["travel-day", "flight-tracker"],
      });
      const updated = updateSkillHarnessEntry(undefined, event, 1_200);

      expect(updated?.params.status).toBe(
        "search · 5 candidates (.43) (#1 travel-day)",
      );
    });

    it("formats search with single candidate", () => {
      const event = makePipelineEvent("search", "completed", {
        candidateCount: 1,
        confidence: 0.43,
        reason: "#1 travel-day",
      });
      const updated = updateSkillHarnessEntry(undefined, event, 1_200);

      expect(updated?.params.status).toBe(
        "search · 1 candidate (.43) (#1 travel-day)",
      );
    });

    it("formats search with 0 candidates", () => {
      const event = makePipelineEvent("search", "completed", {
        candidateCount: 0,
        result: [],
      });
      const updated = updateSkillHarnessEntry(undefined, event, 1_200);

      expect(updated?.params.status).toBe("search · 0 candidates");
    });

    it("formats search with RRF score normalized to uppercase RRF: format", () => {
      const event = makePipelineEvent("search", "completed", {
        candidateCount: 6,
        confidence: 0.69,
        reason: "#1 openclaw · RRF 0.0492",
        result: ["openclaw", "setup"],
      });
      const updated = updateSkillHarnessEntry(undefined, event, 1_200);

      expect(updated?.params.status).toBe(
        "search · 6 candidates (.69) (#1 openclaw, RRF: 0.0492)",
      );
    });

    it("normalizes lowercase rrf input to uppercase RRF: format", () => {
      const event = makePipelineEvent("search", "completed", {
        candidateCount: 3,
        confidence: 0.45,
        reason: "#1 travel-day · rrf 0.0367",
        result: ["travel-day"],
      });
      const updated = updateSkillHarnessEntry(undefined, event, 1_200);

      expect(updated?.params.status).toBe(
        "search · 3 candidates (.45) (#1 travel-day, RRF: 0.0367)",
      );
    });

    it("formats rerank with candidates, confidence, and sources", () => {
      const event = makePipelineEvent("rerank", "completed", {
        candidateCount: 2,
        confidence: 0.92,
        reason: ["search", "name-match"],
        result: ["handoff", "hindsight-docs"],
        selectedSkills: ["handoff", "hindsight-docs"],
      });
      const updated = updateSkillHarnessEntry(undefined, event, 1_400);

      expect(updated?.params.status).toBe(
        "rerank · 2 candidates (.92) (search, name-match)",
      );
    });
  });

  describe("pipeline completed result (with confidence)", () => {
    it("formats completed result with multiple selected skills and confidence", () => {
      let entry = updateSkillHarnessEntry(
        undefined,
        makePipelineEvent("pipeline", "started"),
        1_000,
      );
      entry = updateSkillHarnessEntry(
        entry,
        makePipelineEvent("rerank", "completed", {
          confidence: 0.92,
          selectedSkills: ["handoff", "hindsight-docs"],
        }),
        1_400,
      );
      const completed = updateSkillHarnessEntry(
        entry,
        makePipelineEvent("pipeline", "completed", {
          durationMs: 450,
        }),
        1_450,
      );

      expect(completed).toEqual({
        toolCallId: "skill-harness",
        toolName: "skill-harness",
        status: "completed",
        startedAtMs: 1_000,
        durationMs: 450,
        params: {
          result: "2 skills selected: handoff, hindsight-docs (.92)",
        },
      });
    });

    it("formats completed result with 1 skill and confidence", () => {
      let entry = updateSkillHarnessEntry(
        undefined,
        makePipelineEvent("pipeline", "started"),
        1_000,
      );
      entry = updateSkillHarnessEntry(
        entry,
        makePipelineEvent("name-match", "completed", {
          confidence: 0.95,
          result: ["weather"],
        }),
        1_100,
      );
      const completed = updateSkillHarnessEntry(
        entry,
        makePipelineEvent("pipeline", "completed", {
          durationMs: 150,
        }),
        1_150,
      );

      expect(completed?.status).toBe("completed");
      expect(completed?.params).toEqual({
        result: "1 skill selected: weather (.95)",
      });
    });

    it("formats completed result without confidence when omitted", () => {
      let entry = updateSkillHarnessEntry(
        undefined,
        makePipelineEvent("pipeline", "started"),
        1_000,
      );
      entry = updateSkillHarnessEntry(
        entry,
        makePipelineEvent("rerank", "completed", {
          result: ["weather"],
        }),
        1_100,
      );
      const completed = updateSkillHarnessEntry(
        entry,
        makePipelineEvent("pipeline", "completed"),
        1_200,
      );

      expect(completed?.status).toBe("completed");
      expect(completed?.params).toEqual({
        result: "1 skill selected: weather",
      });
    });

    it("formats completed result as no relevant skills when empty", () => {
      let entry = updateSkillHarnessEntry(
        undefined,
        makePipelineEvent("pipeline", "started"),
        1_000,
      );
      const completed = updateSkillHarnessEntry(
        entry,
        makePipelineEvent("pipeline", "completed", {
          durationMs: 300,
        }),
        1_300,
      );

      expect(completed?.status).toBe("completed");
      expect(completed?.params).toEqual({
        result: "no relevant skills",
      });
    });

    it("formats completed result as skipped when skipped", () => {
      const event = makePipelineEvent("pipeline", "skipped", {
        durationMs: 50,
      });
      const completed = updateSkillHarnessEntry(undefined, event, 1_050);

      expect(completed?.status).toBe("completed");
      expect(completed?.params).toEqual({
        result: "skill selection skipped",
      });
    });
  });

  describe("pipeline failure and errors", () => {
    it("handles failed pipeline event with error message", () => {
      const event = makePipelineEvent("pipeline", "failed", {
        error: "pipeline timeout",
        durationMs: 5_000,
      });
      const entry = updateSkillHarnessEntry(undefined, event, 6_000);

      expect(entry).toEqual({
        toolCallId: "skill-harness",
        toolName: "skill-harness",
        status: "error",
        startedAtMs: 6_000,
        durationMs: 5_000,
        error: "pipeline timeout",
        params: {},
      });
    });

    it("falls back to default failure message when error is omitted", () => {
      const event = makePipelineEvent("pipeline", "failed");
      const entry = updateSkillHarnessEntry(undefined, event, 1_000);

      expect(entry?.status).toBe("error");
      expect(entry?.error).toBe("skill selection failed");
      expect(entry?.params).toEqual({});
    });

    it("retains phase errors while later progress and completion replace the current message", () => {
      let entry = updateSkillHarnessEntry(
        undefined,
        makePipelineEvent("pipeline", "started"),
        1000,
      );
      entry = updateSkillHarnessEntry(
        entry,
        makePipelineEvent("name-match", "completed", {
          result: ["weather"],
          confidence: 0.95,
        }),
        1100,
      );
      entry = updateSkillHarnessEntry(
        entry,
        makePipelineEvent("search", "completed", {
          status: "error",
          error: "search unavailable",
        }),
        1200,
      );
      expect(entry?.status).toBe("pending");
      expect(entry?.activityErrors).toEqual(["search unavailable"]);
      entry = updateSkillHarnessEntry(
        entry,
        makePipelineEvent("search", "completed", {
          status: "error",
          error: "search unavailable",
        }),
        1250,
      );
      entry = updateSkillHarnessEntry(
        entry,
        makePipelineEvent("rerank", "completed", {
          result: ["weather"],
          confidence: 0.8,
        }),
        1300,
      );
      expect(entry?.activityErrors).toEqual(["search unavailable"]);
      expect(entry?.params.status).toContain("rerank");
      entry = updateSkillHarnessEntry(
        entry,
        makePipelineEvent("pipeline", "completed", {
          durationMs: 400,
        }),
        1400,
      );
      expect(entry?.status).toBe("completed");
      expect(entry?.activityErrors).toEqual(["search unavailable"]);
      expect(entry?.params).toEqual({
        result: "1 skill selected: weather (.80)",
      });
    });

    it("ignores late events once terminal completed", () => {
      const completed = updateSkillHarnessEntry(
        undefined,
        makePipelineEvent("pipeline", "completed", { result: ["weather"] }),
        1_000,
      );
      const lateEvent = makePipelineEvent("search", "completed", {
        result: ["foo"],
      });
      const afterLate = updateSkillHarnessEntry(completed, lateEvent, 1_100);

      expect(afterLate).toBe(completed);
    });
  });
});

describe("finishPendingSkillHarness", () => {
  it("marks pending skill-harness as unavailable while keeping its latest message", () => {
    const history: ToolEntry[] = [
      {
        toolCallId: "skill-harness",
        toolName: "skill-harness",
        status: "pending",
        params: { status: "selecting skills" },
      },
      {
        toolCallId: "bash_1",
        toolName: "bash",
        status: "pending",
        params: { command: "ls" },
      },
    ];

    finishPendingSkillHarness(history);

    expect(history[0]).toEqual({
      toolCallId: "skill-harness",
      toolName: "skill-harness",
      status: "error",
      error: "skill selection unavailable",
      params: { status: "selecting skills" },
    });
    expect(history[1].status).toBe("pending");
  });

  it("leaves completed or errored skill-harness entries untouched", () => {
    const history: ToolEntry[] = [
      {
        toolCallId: "skill-harness",
        toolName: "skill-harness",
        status: "completed",
        params: { result: "1 skill selected: weather" },
      },
    ];

    finishPendingSkillHarness(history);

    expect(history[0].status).toBe("completed");
    expect(history[0].params).toEqual({
      result: "1 skill selected: weather",
    });
  });
});

describe("pipeline session routing", () => {
  it("extracts sessionKey via getSkillHarnessPipelineSessionKey", () => {
    expect(
      getSkillHarnessPipelineSessionKey(
        makePipelineEvent("pipeline", "started"),
      ),
    ).toBe("agent:main:discord:direct:123");
  });
});
