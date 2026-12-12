import { logger } from "./api.js";
import { CodeModeActivities, codeModeDisplay } from "./code-mode-activity.js";
import type { PluginConfig } from "./config.js";
import type {
  SessionEntry,
  ToolEntry,
  HookDeps,
  HookSnapshot,
  MessageReceivedEvent,
  MessageContext,
  BeforeToolCallEvent,
  ToolContext,
  AfterToolCallEvent,
  MessageSendingEvent,
  BeforeAgentReplyEvent,
  AgentContext,
  AgentEndEvent,
  AgentPipelineEvent,
  BeforeCompactionEvent,
  AfterCompactionEvent,
} from "./types.js";
import {
  clearAllSessionTimers,
  clearMaxDisplayTimer,
  clearSessionTimer,
} from "./helpers.js";
import {
  getDiscordContextKey,
  isDiscordContext,
  isInternalActivityContext,
  isInternalActivityRun,
  resolveInboundChannelId,
  extractIdFromMetadata,
  extractSenderId,
} from "./parser.js";
import {
  retireSession,
  scheduleSessionCleanup,
  updateStatusMessage,
} from "./session.js";
import { DEFAULT_AGENT_END_DELAY_MS } from "./constants.js";
import { ToolHistoryManager } from "./tool-history-manager.js";
import {
  canonicalToolNameForDedupe,
  isCodexOpenClawToolName,
  preferDisplayToolName,
  preferToolCallId,
  type ToolDedupeIdentity,
} from "./tool-name.js";
import {
  finishPendingSkillHarness,
  getSkillHarnessPipelineSessionKey,
  updateSkillHarnessEntry,
} from "./skill-harness-status.js";
import {
  finishPendingHindsightMemoryEvents,
  HINDSIGHT_MEMORY_DECISION_ID_PREFIX,
  parseHindsightMemoryEvent,
} from "./hindsight-memory-status.js";
import { validatedDecisionNote } from "./decision-gate-status.js";
import {
  mergeStatusDisplayStates,
  renderStatusContentWithState,
} from "./render.js";

const MAX_SUPERSEDED_RUN_IDS = 128;

const CONTEXT_OVERFLOW_SIGNAL_RE =
  /\b(?:context|window|prompt|token|tokens|input|request|model)\b/i;
const CONTEXT_OVERFLOW_ACTION_RE =
  /\b(?:too\s+(?:large|long|many)|exceed(?:s|ed|ing)?|overflow|limit|maximum|max)\b/i;
const CONTEXT_OVERFLOW_EXPLICIT_RE =
  /\b(?:context[_ -]?overflow|context[_ -]?length[_ -]?exceeded|context[_ -]?window[_ -]?exceeded|prompt is too long|prompt too large|request_too_large|maximum context length|input is too long)\b/i;
const CONTEXT_OVERFLOW_EXCLUSION_RE =
  /\b(?:rate[_ -]?limit|tokens per min|tpm|rpm|quota|billing|compaction failed|auto-compaction failed|compaction timed out|reasoning is (?:mandatory|required)|requires reasoning)\b/i;

function isContextOverflowAttemptError(error: string | undefined): boolean {
  if (typeof error !== "string") return false;
  const normalized = error.trim();
  if (!normalized || CONTEXT_OVERFLOW_EXCLUSION_RE.test(normalized)) {
    return false;
  }
  if (CONTEXT_OVERFLOW_EXPLICIT_RE.test(normalized)) {
    return true;
  }
  return (
    CONTEXT_OVERFLOW_SIGNAL_RE.test(normalized) &&
    CONTEXT_OVERFLOW_ACTION_RE.test(normalized)
  );
}

function isTerminalToolStatus(status: ToolEntry["status"]): boolean {
  return (
    status === "completed" ||
    status === "error" ||
    status === "orphan-completed"
  );
}

function resolveToolDurationMs(
  entry: ToolEntry,
  eventDurationMs: number | undefined,
  observedAtMs: number,
): number | undefined {
  if (typeof eventDurationMs === "number") {
    return eventDurationMs;
  }
  if (typeof entry.durationMs === "number") {
    return entry.durationMs;
  }
  if (
    !isTerminalToolStatus(entry.status) &&
    typeof entry.startedAtMs === "number"
  ) {
    return Math.max(0, observedAtMs - entry.startedAtMs);
  }
  return undefined;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, nested]) => [key, stableValue(nested)]),
    );
  }

  return value;
}

function stableParamsKey(params: unknown): string {
  return JSON.stringify(stableValue(params ?? {}));
}

function extractInboundSteerText(event: MessageReceivedEvent): string {
  const text = (
    (event.metadata?.body as string) ??
    (event.metadata?.content as string) ??
    event.content ??
    ""
  ).trim();
  if (text) return text;

  const mediaList =
    ((event as Record<string, unknown>).media as unknown[]) ??
    (event.metadata?.media as unknown[]) ??
    (event.metadata?.attachments as unknown[]);
  if (Array.isArray(mediaList) && mediaList.length > 0) {
    const first = mediaList[0] as Record<string, unknown> | undefined;
    const kind = typeof first?.kind === "string" ? first.kind : "image";
    return `[${kind}]`;
  }
  return "";
}

function isDuplicateCodexOpenClawToolEntry(
  existing: ToolDedupeIdentity,
  incoming: ToolDedupeIdentity,
): boolean {
  if (
    canonicalToolNameForDedupe(existing.toolName) !==
    canonicalToolNameForDedupe(incoming.toolName)
  ) {
    return false;
  }
  if (
    !isCodexOpenClawToolName(existing.toolName) &&
    !isCodexOpenClawToolName(incoming.toolName)
  ) {
    return false;
  }
  return stableParamsKey(existing.params) === stableParamsKey(incoming.params);
}

function findDedupedToolEntry(
  history: ToolEntry[],
  incoming: ToolDedupeIdentity,
): ToolEntry | undefined {
  return (
    history.find((entry) => entry.toolCallId === incoming.toolCallId) ??
    history.find((entry) => isDuplicateCodexOpenClawToolEntry(entry, incoming))
  );
}

function upsertToolEntry(
  toolHistoryManager: ToolHistoryManager,
  history: ToolEntry[],
  incoming: ToolEntry,
  maxToolHistoryLength?: number,
): ToolEntry {
  const existing = findDedupedToolEntry(history, incoming);
  if (!existing) {
    toolHistoryManager.addEntry(history, incoming, maxToolHistoryLength);
    return incoming;
  }

  const updates: Partial<ToolEntry> = {
    toolCallId: preferToolCallId(existing, incoming),
    toolName: preferDisplayToolName(existing.toolName, incoming.toolName),
    params: incoming.params,
    status: isTerminalToolStatus(existing.status)
      ? existing.status
      : incoming.status,
  };
  toolHistoryManager.updateEntry(history, existing.toolCallId, updates);
  return { ...existing, ...updates };
}

export function createHookHandlers(deps: HookDeps) {
  const { store, orphans, getToken, config: configSource } = deps;
  const getConfig: () => PluginConfig =
    typeof configSource === "function" ? configSource : () => configSource;
  const readSnapshot = (): HookSnapshot =>
    deps.readSnapshot ? deps.readSnapshot() : { config: getConfig(), getToken };
  const codeModeActivities = new CodeModeActivities();

  // Initialize the ToolHistoryManager
  const toolHistoryManager = new ToolHistoryManager(getConfig);

  function getCompactionToolCallId(session: SessionEntry): string {
    return `compaction:${session.compactionEpoch ?? 0}`;
  }

  function finishCompactionEntry(
    session: SessionEntry,
    status: "completed" | "error",
  ): void {
    const toolCallId = getCompactionToolCallId(session);
    const entry = session.toolHistory.find(
      (candidate) => candidate.toolCallId === toolCallId,
    );
    const durationMs =
      typeof entry?.startedAtMs === "number"
        ? Math.max(0, Date.now() - entry.startedAtMs)
        : undefined;
    toolHistoryManager.updateEntry(session.toolHistory, toolCallId, {
      status,
      ...(durationMs === undefined ? {} : { durationMs }),
    });
    session.compactionActive = false;
    session.compactionDepth = 0;
  }
  function renderedContent(
    session: SessionEntry,
    history: readonly ToolEntry[],
    maxStatusMessageLength: number,
  ): string {
    return renderStatusContentWithState(
      history,
      true,
      maxStatusMessageLength,
      mergeStatusDisplayStates(
        session.confirmedDisplayState,
        session.monotonicSafetyFloor,
      ),
    ).content;
  }

  function renderedFailureChanged(
    session: SessionEntry,
    event: AgentEndEvent,
    config: PluginConfig,
  ): boolean {
    if (event.success !== false && !event.error) return false;
    const current = session.toolHistory.find(
      (entry) => entry.toolCallId === "agent" && entry.toolName === "agent",
    );
    const candidate: ToolEntry = {
      ...(current ?? {
        toolCallId: "agent",
        toolName: "agent",
        params: {},
      }),
      status: "error",
      durationMs: event.durationMs,
      error: event.error,
    };
    const candidateHistory = session.toolHistory.filter(
      (entry) => entry.toolCallId !== "agent" || entry.toolName !== "agent",
    );
    candidateHistory.push(candidate);
    toolHistoryManager.trim(candidateHistory, config.maxToolHistoryLength);
    return (
      session.contentDeliveryUncertain === true ||
      session.lastRenderedContent !==
        renderedContent(
          session,
          candidateHistory,
          config.maxStatusMessageLength,
        )
    );
  }

  function confirmedFinalRendered(
    session: SessionEntry,
    maxStatusMessageLength: number,
  ): boolean {
    return (
      session.contentDeliveryUncertain !== true &&
      session.lastRenderedContent !== undefined &&
      session.lastRenderedContent ===
        renderedContent(session, session.toolHistory, maxStatusMessageLength)
    );
  }

  function recordMainAgentFailure(
    session: SessionEntry,
    event: AgentEndEvent,
    maxToolHistoryLength: number,
  ): void {
    const failureEntry: ToolEntry = {
      toolCallId: "agent",
      toolName: "agent",
      params: {},
      status: "error",
      durationMs: event.durationMs,
      error: event.error,
    };
    if (
      !toolHistoryManager.updateEntry(
        session.toolHistory,
        failureEntry.toolCallId,
        failureEntry,
      )
    ) {
      toolHistoryManager.addEntry(
        session.toolHistory,
        failureEntry,
        maxToolHistoryLength,
      );
    }
  }

  function clearOverflowRecoveryState(session: SessionEntry): void {
    session.overflowRecoveryPending = false;
  }

  function logHookEvent(
    hookName: string,
    _event: unknown,
    ctx: { sessionKey?: string; runId?: string },
  ) {
    logger.debug(hookName, {
      sessionKey: ctx.sessionKey,
      runId: ctx.runId,
    });
  }

  async function updateSessionStatus(
    session: SessionEntry,
    isFinal: boolean,
    snapshot?: HookSnapshot,
  ): Promise<void> {
    const resolved = snapshot ?? readSnapshot();
    const { config, getToken: snapshotGetToken } = resolved;
    await updateStatusMessage(
      session,
      snapshotGetToken,
      isFinal,
      config.maxDisplaySeconds * 1000,
      config.maxStatusMessageLength,
      config.replyMode,
      getToken,
      deps.isDisposed,
    );
  }

  async function recordSteerIfNew(
    session: SessionEntry,
    steerText: string,
    runId: string | undefined,
    toolCallId: string,
  ): Promise<void> {
    const hasMatchingSteer =
      (runId !== undefined && session.steeredRunIds?.has(runId)) ||
      session.toolHistory.some(
        (entry) =>
          entry.toolName === "steer" && entry.params?.steer === steerText,
      );
    if (hasMatchingSteer) return;

    const snapshot = readSnapshot();
    toolHistoryManager.addEntry(
      session.toolHistory,
      {
        toolCallId,
        toolName: "steer",
        params: { steer: steerText },
        status: "completed",
        startedAtMs: Date.now(),
      },
      snapshot.config.maxToolHistoryLength,
    );
    if (runId) {
      if (!session.steeredRunIds) {
        session.steeredRunIds = new Set();
      }
      session.steeredRunIds.add(runId);
    }
    await updateSessionStatus(session, false, snapshot);
  }

  async function replaceActivityGeneration(
    activeSession: SessionEntry,
    nextOwnerSessionKey: string | undefined,
    nextRunId: string | undefined,
    retirementReason: string,
  ): Promise<SessionEntry> {
    const context = store.contexts.get(activeSession.contextKey);
    const ownerSessionKey =
      nextOwnerSessionKey ??
      context?.sourceSessionKey ??
      activeSession.ownerSessionKey;
    const mergedSuperseded = [
      ...new Set([
        ...(activeSession.supersededRunIds ?? []),
        ...(activeSession.activeRunIds ?? []),
        ...(activeSession.runId ? [activeSession.runId] : []),
      ]),
    ];
    const replacement: SessionEntry = {
      contextKey: activeSession.contextKey,
      channelId: context?.actualChannelId ?? activeSession.channelId,
      userMessageId: context?.userMessageId ?? activeSession.userMessageId,
      senderId: context?.senderId ?? activeSession.senderId,
      accountId: context?.accountId ?? activeSession.accountId,
      ownerSessionKey,
      generation: activeSession.generation + 1,
      runId: nextRunId,
      activeRunIds: nextRunId ? new Set([nextRunId]) : new Set(),
      supersededRunIds: new Set(
        mergedSuperseded.slice(-MAX_SUPERSEDED_RUN_IDS),
      ),
      finalized: false,
      compactionActive: false,
      compactionDepth: 0,
      overflowRecoveryPending: false,
      steeredRunIds: new Set(),
      toolHistory: [],
    };

    clearAllSessionTimers(activeSession);
    store.sessions.set(activeSession.contextKey, replacement);
    logger.info(
      `replacing activity generation for ${activeSession.contextKey}`,
      {
        oldGeneration: activeSession.generation,
        newGeneration: replacement.generation,
        retirementReason,
        nextRunId,
        ownerSessionKey,
      },
    );
    retireSession(activeSession, retirementReason, getToken).catch((err) => {
      logger.warn("failed to retire old session on owner switch.", {
        contextKey: activeSession.contextKey,
        error: String(err),
      });
    });

    return replacement;
  }

  /**
   * Inbound DM messages are addressed to the user id, while the status card lives in the DM
   * channel resolved when it was sent. Once a card exists, keep the channel it was created in so
   * edits and deletes still reach it.
   */
  function adoptInboundChannel(session: SessionEntry, actualChannelId: string) {
    if (session.statusMessageId !== undefined) return;
    session.channelId = actualChannelId;
  }

  function shouldSkipSession(
    ctx: { sessionKey?: string; runId?: string; sessionId?: string },
    hookName: string,
    eventRunId?: string,
  ): boolean {
    // Isolate background reviews and legacy internal sessions from user activity.
    if (isInternalActivityContext(ctx) || isInternalActivityRun(eventRunId)) {
      logger.trace(`${hookName}: skip internal session.`, {
        sessionKey: ctx.sessionKey,
      });
      return true;
    }
    return false;
  }

  function isSessionRunCurrent(
    session: SessionEntry,
    runId: string | undefined,
  ) {
    if (!runId) return true;
    if (session.supersededRunIds?.has(runId)) {
      logger.debug("skip hook for superseded run.", {
        contextKey: session.contextKey,
        receivedRunId: runId,
      });
      return false;
    }
    if (session.runId && session.runId !== runId) {
      if (session.activeRunIds?.has(runId)) {
        return true;
      }
      logger.debug("skip hook for stale run.", {
        contextKey: session.contextKey,
        expectedRunId: session.runId,
        receivedRunId: runId,
      });
      return false;
    }
    return true;
  }

  function bindSessionRun(session: SessionEntry, runId: string | undefined) {
    if (!isSessionRunCurrent(session, runId)) return false;
    if (runId) {
      if (!session.runId) {
        session.runId = runId;
      }
      if (!session.activeRunIds) {
        session.activeRunIds = new Set();
      }
      session.activeRunIds.add(runId);
    }
    return true;
  }

  function bindToolEventRun(
    session: SessionEntry,
    eventRunId: string | undefined,
    contextRunId: string | undefined,
  ) {
    if (eventRunId && contextRunId && eventRunId !== contextRunId) {
      logger.warn("skip tool hook with inconsistent run ids.", {
        contextKey: session.contextKey,
        eventRunId,
        contextRunId,
      });
      return false;
    }
    const runId = eventRunId ?? contextRunId;
    return bindSessionRun(session, runId);
  }

  async function resolveAndFinalize(
    ctx: AgentContext,
    delayMs: number,
    hookName: string,
    resolvedSession?: SessionEntry,
    snapshot?: HookSnapshot,
  ) {
    const contextKey = getDiscordContextKey(ctx.sessionKey);
    if (!contextKey) return;
    const session =
      resolvedSession ??
      (await store.resolveSession(contextKey, ctx.sessionKey));
    if (!session) return;
    if (!store.isCurrentSession(session)) return;
    if (!bindSessionRun(session, ctx.runId)) return;
    const compactionEpoch = session.compactionEpoch ?? 0;
    codeModeActivities.clear(session);
    session.finalized = true;
    await updateSessionStatus(session, true, snapshot);
    if ((session.compactionEpoch ?? 0) !== compactionEpoch) {
      session.finalized = false;
      return;
    }
    scheduleSessionCleanup(
      contextKey,
      session,
      ctx.sessionKey,
      delayMs,
      `${hookName}_delayed`,
      getToken,
    );
  }

  async function onMessageReceived(
    event: MessageReceivedEvent,
    ctx: MessageContext,
  ) {
    if (!isDiscordContext(ctx)) return;
    if (shouldSkipSession(ctx, "message_received")) return;
    logHookEvent("message_received", event, ctx);

    const contextKey = getDiscordContextKey(ctx.sessionKey);
    if (!contextKey) return;

    const actualChannelId = resolveInboundChannelId(event, ctx);
    if (!actualChannelId) return;

    store.contexts.set(contextKey, {
      actualChannelId,
      userMessageId: event.messageId,
      senderId: extractSenderId(event.metadata),
      accountId: ctx.accountId,
      sourceSessionKey: ctx.sessionKey,
      runId: ctx.runId,
    });

    const activeSession = store.sessions.get(contextKey);
    if (activeSession) {
      if (
        (ctx.sessionKey && activeSession.ownerSessionKey !== ctx.sessionKey) ||
        isInternalActivityRun(activeSession.runId)
      ) {
        const nextOwnerSessionKey = ctx.sessionKey;
        await replaceActivityGeneration(
          activeSession,
          nextOwnerSessionKey,
          ctx.runId,
          "message_received_owner_switch",
        );
        return;
      }

      const steerText = extractInboundSteerText(event);

      const isAlreadyAdmittedRun = Boolean(
        ctx.runId &&
        (activeSession.runId === ctx.runId ||
          activeSession.activeRunIds?.has(ctx.runId)),
      );

      const isSteerMessage =
        !activeSession.finalized &&
        steerText.length > 0 &&
        (activeSession.statusMessageId !== undefined ||
          activeSession.toolHistory.length > 0);

      const isPreservedActiveTurn =
        !activeSession.finalized && (isAlreadyAdmittedRun || isSteerMessage);

      if (isPreservedActiveTurn) {
        if (ctx.runId) {
          if (!activeSession.activeRunIds) {
            activeSession.activeRunIds = new Set();
          }
          activeSession.activeRunIds.add(ctx.runId);
        }
        adoptInboundChannel(activeSession, actualChannelId);
        activeSession.userMessageId = event.messageId;
        activeSession.senderId = extractSenderId(event.metadata);
        activeSession.accountId = ctx.accountId;

        if (steerText) {
          await recordSteerIfNew(
            activeSession,
            steerText,
            ctx.runId,
            `steer:${event.messageId ?? ctx.runId ?? Date.now()}`,
          );
        }
        return;
      }

      if (
        activeSession.finalized ||
        (ctx.runId !== undefined &&
          activeSession.runId !== undefined &&
          activeSession.runId !== ctx.runId &&
          !activeSession.activeRunIds?.has(ctx.runId))
      ) {
        const nextOwnerSessionKey =
          ctx.sessionKey ?? activeSession.ownerSessionKey;
        await replaceActivityGeneration(
          activeSession,
          nextOwnerSessionKey,
          ctx.runId,
          "message_received_owner_switch",
        );
        return;
      }

      adoptInboundChannel(activeSession, actualChannelId);
      activeSession.userMessageId = event.messageId;
      activeSession.senderId = extractSenderId(event.metadata);
      activeSession.accountId = ctx.accountId;
      if (ctx.runId) {
        activeSession.runId = ctx.runId;
        if (!activeSession.activeRunIds) {
          activeSession.activeRunIds = new Set();
        }
        activeSession.activeRunIds.add(ctx.runId);
      }
    }

    store.getOrCreateSession(contextKey, ctx.sessionKey);
  }

  async function onBeforeToolCall(
    event: BeforeToolCallEvent,
    ctx: ToolContext,
  ) {
    if (shouldSkipSession(ctx, "before_tool_call", event.runId)) return;
    const observedAtMs = Date.now();
    logHookEvent("before_tool_call", event, ctx);
    const snapshot = readSnapshot();
    orphans.pruneStale(snapshot.config.orphanTtlSeconds * 1000);

    const sourceSessionKey = ctx.sessionKey;
    const contextKey = getDiscordContextKey(sourceSessionKey);
    const session = contextKey
      ? await store.resolveSession(contextKey, sourceSessionKey)
      : undefined;
    const { toolCallId, toolName } = event;

    if (!session) {
      if (toolCallId && toolName) {
        orphans.add({
          toolCallId,
          toolName,
          params: event.params ?? {},
          createdAt: observedAtMs,
          codeMode: codeModeDisplay(event, ctx),
          sessionKey: ctx.sessionKey,
          runId: event.runId ?? ctx.runId,
        });
        logger.debug(
          `before_tool_call: orphaned tool call (no sessionKey). id=${event.toolCallId}`,
          {
            toolCallId,
            toolName,
          },
        );
      }
      return;
    }

    if (!bindToolEventRun(session, event.runId, ctx.runId)) return;

    if (session.finalized) {
      logger.info("before_tool_call: skip finalized session.", {
        sessionKey: ctx.sessionKey,
        toolCallId: event.toolCallId,
        runId: event.runId,
        generation: session.generation,
      });
      return;
    }

    if (session.overflowRecoveryPending) {
      clearOverflowRecoveryState(session);
      clearSessionTimer(session);
    }
    if (session.compactionActive) {
      finishCompactionEntry(session, "completed");
    }

    if (!toolCallId) return;
    const codeActivity = codeModeActivities.before(
      session,
      event,
      ctx,
      observedAtMs,
    );
    if (codeActivity) {
      if (!session.toolHistory.includes(codeActivity.entry)) {
        toolHistoryManager.addEntry(
          session.toolHistory,
          codeActivity.entry,
          snapshot.config.maxToolHistoryLength,
        );
      }
      updateSessionStatus(session, false, snapshot).catch((err: unknown) => {
        logger.warn("before_tool_call: Code Mode status update failed.", {
          error: String(err),
        });
      });
      return;
    }
    upsertToolEntry(
      toolHistoryManager,
      session.toolHistory,
      {
        toolCallId,
        toolName,
        params: event.params,
        status: "pending",
        startedAtMs: observedAtMs,
      },
      snapshot.config.maxToolHistoryLength,
    );

    const update = updateSessionStatus(session, false, snapshot);
    update.catch((err: unknown) => {
      logger.warn("before_tool_call: status update failed.", {
        contextKey: session.contextKey,
        error: String(err),
      });
    });
  }

  async function onAfterToolCall(event: AfterToolCallEvent, ctx: ToolContext) {
    if (shouldSkipSession(ctx, "after_tool_call", event.runId)) return;
    const observedAtMs = Date.now();
    logHookEvent("after_tool_call", event, ctx);
    const snapshot = readSnapshot();
    orphans.pruneStale(snapshot.config.orphanTtlSeconds * 1000);

    const sourceSessionKey = ctx.sessionKey;
    const contextKey = getDiscordContextKey(sourceSessionKey);
    const session = contextKey
      ? await store.resolveSession(contextKey, sourceSessionKey)
      : undefined;

    if (!session) return;

    if (!bindToolEventRun(session, event.runId, ctx.runId)) return;

    if (session.finalized) return;

    if (!event.toolCallId) return;
    const toolCallId = event.toolCallId;
    if (codeModeActivities.after(session, event, ctx, observedAtMs)) {
      try {
        await updateSessionStatus(session, false, snapshot);
      } catch (err) {
        logger.warn("after_tool_call: Code Mode status update failed.", {
          error: String(err),
        });
      }
      return;
    }

    let toolEntry = findDedupedToolEntry(session.toolHistory, {
      toolCallId,
      toolName: event.toolName,
      params: event.params,
    });
    let isOrphanReconcile = false;
    if (!toolEntry) {
      const orphan = orphans.get(toolCallId);
      logger.debug(
        `after_tool_call: lookup orphan id=${event.toolCallId} found=${orphan ? "yes" : "no"}`,
        { toolCallId },
      );
      if (orphan) {
        if (
          observedAtMs - orphan.createdAt <=
          snapshot.config.orphanTtlSeconds * 1000
        ) {
          toolEntry = {
            toolCallId: orphan.toolCallId,
            toolName: orphan.toolName,
            params: orphan.params,
            status: "pending",
            startedAtMs: orphan.createdAt,
            ...(orphan.codeMode &&
            orphan.sessionKey === ctx.sessionKey &&
            orphan.runId === (event.runId ?? ctx.runId)
              ? { codeMode: orphan.codeMode }
              : {}),
          };
          isOrphanReconcile = true;
          toolHistoryManager.addEntry(
            session.toolHistory,
            toolEntry,
            snapshot.config.maxToolHistoryLength,
          );
          logger.debug(`after_tool_call: reconciled orphan tool entry.`, {
            toolCallId,
          });
        }
        orphans.remove(toolCallId);
      }
    }
    if (toolEntry) {
      if (toolEntry.codeMode) {
        codeModeActivities.adopt(
          session,
          toolEntry,
          event.runId ?? ctx.runId,
          observedAtMs,
        );
        if (codeModeActivities.after(session, event, ctx, observedAtMs)) {
          try {
            await updateSessionStatus(session, false, snapshot);
          } catch (err) {
            logger.warn(
              "after_tool_call: orphan Code Mode status update failed.",
              { error: String(err) },
            );
          }
          return;
        }
      }
      const updateToolCallId = toolEntry.toolCallId;
      const nextToolCallId = preferToolCallId(toolEntry, {
        toolCallId,
        toolName: event.toolName,
        params: event.params,
      });
      const nextToolName = preferDisplayToolName(
        toolEntry.toolName,
        event.toolName,
      );
      const nextDurationMs = resolveToolDurationMs(
        toolEntry,
        event.durationMs,
        observedAtMs,
      );
      // Only decisions need output for display. Omitted duplicate output must
      // not clear an already observed result; a tool error must clear it.
      const resultUpdate: Partial<ToolEntry> =
        canonicalToolNameForDedupe(nextToolName) === "decision_evaluate" &&
        (event.error || event.result !== undefined)
          ? { result: event.error ? undefined : event.result }
          : {};
      const status: ToolEntry["status"] = event.error
        ? "error"
        : isOrphanReconcile
          ? "orphan-completed"
          : "completed";
      toolHistoryManager.updateEntry(session.toolHistory, updateToolCallId, {
        toolCallId: nextToolCallId,
        toolName: nextToolName,
        params: event.params,
        status,
        error: event.error ? event.error : undefined,
        durationMs: nextDurationMs,
        ...resultUpdate,
      });
      try {
        await updateSessionStatus(session, false, snapshot);
      } catch (err) {
        logger.warn("after_tool_call: status update failed.", {
          contextKey: session.contextKey,
          error: String(err),
        });
      }
    }
  }

  async function onMessageSending(
    event: MessageSendingEvent,
    ctx: MessageContext,
  ) {
    if (!isDiscordContext(ctx)) return undefined;
    if (shouldSkipSession(ctx, "message_sending")) return undefined;
    logHookEvent("message_sending", event, ctx);

    let sessionKey = ctx.sessionKey;
    if (!sessionKey && ctx.conversationId) {
      const convId = extractIdFromMetadata(ctx.conversationId as string);
      if (convId) {
        for (const [_, session] of store.sessions) {
          if (session.channelId === convId) {
            sessionKey = session.ownerSessionKey;
            break;
          }
        }
      }
    }
    if (!sessionKey) return undefined;

    const contextKey = getDiscordContextKey(sessionKey);
    if (!contextKey) return undefined;
    const session = await store.resolveSession(contextKey, sessionKey);
    if (!session) return undefined;
    if (!bindSessionRun(session, ctx.runId)) return undefined;
    if (session.finalized) return undefined;
    if (session.runId && ctx.runId && session.runId !== ctx.runId) {
      logger.debug(
        "message_sending: skip finalization from older admitted run",
        {
          contextKey,
          sessionKey,
          currentRunId: session.runId,
          incomingRunId: ctx.runId,
        },
      );
      return undefined;
    }
    logger.info(
      "message_sending: updating session status on outbound message",
      {
        contextKey,
        sessionKey,
        runId: ctx.runId,
        generation: session.generation,
      },
    );
    // Outbound replies can be intermediate within one logical execution.
    await updateSessionStatus(session, false);
    return undefined;
  }

  async function onBeforeAgentReply(
    event: BeforeAgentReplyEvent,
    ctx: AgentContext,
  ) {
    if (shouldSkipSession(ctx, "before_agent_reply")) return { handled: false };
    logHookEvent("before_agent_reply", event, ctx);

    if (!ctx.runId) return { handled: false };

    const contextKey = getDiscordContextKey(ctx.sessionKey);
    if (!contextKey) return { handled: false };

    try {
      const session = await store.resolveSession(contextKey, ctx.sessionKey);
      if (
        !session ||
        !store.isCurrentSession(session) ||
        session.ownerSessionKey !== ctx.sessionKey ||
        session.supersededRunIds?.has(ctx.runId)
      ) {
        return { handled: false };
      }
      if (session.runId === ctx.runId) return { handled: false };
      if (!session.runId && !session.finalized) {
        session.runId = ctx.runId;
        if (!session.activeRunIds) session.activeRunIds = new Set();
        session.activeRunIds.add(ctx.runId);
        return { handled: false };
      }
      if (!session.finalized && !isInternalActivityRun(session.runId)) {
        if (session.activeRunIds?.has(ctx.runId)) {
          logger.info(
            "before_agent_reply: adopting active steer/continuation run",
            {
              contextKey,
              sessionKey: ctx.sessionKey,
              previousRunId: session.runId,
              nextRunId: ctx.runId,
              generation: session.generation,
            },
          );
          session.runId = ctx.runId;
          // A new admitted turn can show activity even if the preceding turn
          // exhausted its card replacement. Keep its shared steer history.
          if (session.statusCardRecovery === "exhausted")
            session.statusCardRecovery = undefined;

          const steerText = event.cleanedBody?.trim();
          if (steerText) {
            await recordSteerIfNew(
              session,
              steerText,
              ctx.runId,
              `steer:${ctx.runId ?? Date.now()}`,
            );
          }
          return { handled: false };
        }
        // A missing Discord card says nothing about execution liveness. A
        // legacy internal owner is invalid; otherwise require a terminal
        // snapshot for the exact previous run before fencing its late hooks.
        const previousRun = session.runId;
        const inbound = store.contexts.get(contextKey);
        if (
          !previousRun ||
          (inbound?.runId &&
            inbound.runId !== previousRun &&
            session.activeRunIds?.has(inbound.runId))
        )
          return { handled: false };
        const epoch = session.compactionEpoch;
        const settled = await deps.isRunSettled?.(previousRun);
        if (
          !settled ||
          !store.isCurrentSession(session) ||
          session.runId !== previousRun ||
          session.compactionEpoch !== epoch ||
          store.contexts.get(contextKey) !== inbound
        )
          return { handled: false };
      }

      logger.info("before_agent_reply: triggering run replacement", {
        contextKey,
        sessionKey: ctx.sessionKey,
        currentRunId: session.runId,
        incomingRunId: ctx.runId,
        generation: session.generation,
      });

      await replaceActivityGeneration(
        session,
        ctx.sessionKey,
        ctx.runId,
        "before_agent_reply_run_replacement",
      );
    } catch (err) {
      logger.warn(
        "before_agent_reply: failed to initialize activity generation.",
        {
          contextKey,
          sessionKey: ctx.sessionKey,
          error: String(err),
        },
      );
    }

    return { handled: false };
  }

  async function onAgentEnd(event: AgentEndEvent, ctx: AgentContext) {
    if (shouldSkipSession(ctx, "agent_end", event.runId)) return;
    const contextKey = getDiscordContextKey(ctx.sessionKey);
    const session = contextKey ? store.sessions.get(contextKey) : undefined;
    if (
      !session ||
      session.finalized ||
      session.ownerSessionKey !== ctx.sessionKey ||
      (session.runId !== undefined && session.runId !== ctx.runId) ||
      !isSessionRunCurrent(session, ctx.runId)
    )
      return;

    // agent_end describes an attempt; overflow recovery may still follow it.
    if (
      !session.compactionActive &&
      isContextOverflowAttemptError(event.error)
    ) {
      session.overflowRecoveryPending = true;
      clearSessionTimer(session);
      clearMaxDisplayTimer(session);
      if (store.hasVisibleStatusState(session)) {
        await updateSessionStatus(session, false);
      }
    }
  }

  async function onAgentLifecycleEvent(event: AgentPipelineEvent) {
    if (
      event.stream !== "lifecycle" ||
      (event.data.phase !== "end" && event.data.phase !== "error") ||
      event.data.executionSettled !== true ||
      !event.sessionKey ||
      !event.runId ||
      shouldSkipSession(event, "agent_lifecycle")
    )
      return;
    const contextKey = getDiscordContextKey(event.sessionKey);
    const session = contextKey ? store.sessions.get(contextKey) : undefined;
    // Terminal events never create a session or admit an unowned run.
    if (
      !session ||
      session.ownerSessionKey !== event.sessionKey ||
      session.runId !== event.runId ||
      session.supersededRunIds?.has(event.runId)
    )
      return;
    try {
      const failure: AgentEndEvent = {
        success: event.data.phase !== "error",
        error:
          typeof event.data.error === "string" ? event.data.error : undefined,
      };
      if (
        session.finalized &&
        (session.pendingOp ||
          (!session.statusMessageId && session.statusCardRecovery))
      )
        return;
      const snapshot = readSnapshot();
      const failureVisibleChange = renderedFailureChanged(
        session,
        failure,
        snapshot.config,
      );
      if (
        session.finalized &&
        !failureVisibleChange &&
        (confirmedFinalRendered(
          session,
          snapshot.config.maxStatusMessageLength,
        ) ||
          !store.hasVisibleStatusState(session))
      )
        return;
      if (session.compactionActive) {
        finishCompactionEntry(session, failure.success ? "completed" : "error");
      }
      clearOverflowRecoveryState(session);
      clearSessionTimer(session);
      clearMaxDisplayTimer(session);
      finishPendingHindsightMemoryEvents(session.toolHistory);
      finishPendingSkillHarness(session.toolHistory);
      if (!failure.success) {
        recordMainAgentFailure(
          session,
          failure,
          snapshot.config.maxToolHistoryLength,
        );
      }
      await resolveAndFinalize(
        { sessionKey: event.sessionKey, runId: event.runId },
        DEFAULT_AGENT_END_DELAY_MS,
        "agent_lifecycle",
        session,
        snapshot,
      );
    } catch (err) {
      logger.warn("agent_lifecycle: failed to finalize activity status.", {
        contextKey,
        error: String(err),
      });
      if (store.isCurrentSession(session) && session.finalized) {
        scheduleSessionCleanup(
          contextKey!,
          session,
          event.sessionKey,
          DEFAULT_AGENT_END_DELAY_MS,
          "agent_lifecycle_delayed",
          getToken,
        );
      }
    }
  }

  async function onBeforeCompaction(
    event: BeforeCompactionEvent,
    ctx: AgentContext,
  ) {
    if (shouldSkipSession(ctx, "before_compaction")) return;
    logHookEvent("before_compaction", event, ctx);

    const contextKey = getDiscordContextKey(ctx.sessionKey);
    if (!contextKey) return;
    const session = await store.resolveSession(contextKey, ctx.sessionKey);
    if (!session || session.finalized || !bindSessionRun(session, ctx.runId))
      return;

    clearOverflowRecoveryState(session);
    session.finalized = false;
    clearSessionTimer(session);
    clearMaxDisplayTimer(session);

    // A context engine can delegate to the runtime inside its own compaction.
    if (session.compactionActive) {
      session.compactionDepth = Math.max(1, session.compactionDepth ?? 1) + 1;
      return;
    }
    session.compactionActive = true;
    session.compactionDepth = 1;
    session.compactionEpoch = (session.compactionEpoch ?? 0) + 1;

    const failureIndex = session.toolHistory.findIndex(
      (entry) => entry.toolCallId === "agent" && entry.toolName === "agent",
    );
    if (failureIndex >= 0) {
      session.toolHistory.splice(failureIndex, 1);
    }

    const snapshot = readSnapshot();
    toolHistoryManager.addEntry(
      session.toolHistory,
      {
        toolCallId: getCompactionToolCallId(session),
        toolName: "compaction",
        params: {},
        status: "pending",
        startedAtMs: Date.now(),
      },
      snapshot.config.maxToolHistoryLength,
    );

    await updateSessionStatus(session, false, snapshot);
    clearMaxDisplayTimer(session);
  }

  async function onAfterCompaction(
    event: AfterCompactionEvent,
    ctx: AgentContext,
  ) {
    if (shouldSkipSession(ctx, "after_compaction")) return;
    logHookEvent("after_compaction", event, ctx);

    const contextKey = getDiscordContextKey(ctx.sessionKey);
    if (!contextKey) return;
    const session = await store.resolveSession(contextKey, ctx.sessionKey);
    if (!session || session.finalized || !bindSessionRun(session, ctx.runId))
      return;
    if (!session.compactionActive) return;
    const depth = session.compactionDepth ?? 1;
    if (depth > 1) {
      session.compactionDepth = depth - 1;
      return;
    }

    finishCompactionEntry(session, "completed");
    clearOverflowRecoveryState(session);
    session.finalized = false;
    await updateSessionStatus(session, false);
  }

  async function onHindsightMemoryPipelineEvent(event: AgentPipelineEvent) {
    const parsed = parseHindsightMemoryEvent(event);
    if (
      !parsed ||
      shouldSkipSession(
        { ...event, sessionKey: parsed.sessionKey },
        "hindsight_memory_pipeline",
      )
    )
      return;
    const { sessionKey, entry } = parsed;
    const contextKey = getDiscordContextKey(sessionKey);
    if (!contextKey) return;

    try {
      const session = await store.resolveSession(contextKey, sessionKey);
      if (
        !session ||
        !store.isCurrentSession(session) ||
        session.ownerSessionKey !== sessionKey ||
        session.finalized ||
        (session.runId !== undefined && session.runId !== event.runId) ||
        !bindSessionRun(session, event.runId)
      )
        return;
      const existing = session.toolHistory.find(
        (candidate) => candidate.toolCallId === entry.toolCallId,
      );
      // Terminal events are authoritative, even when observed before a start.
      if (
        existing &&
        (isTerminalToolStatus(existing.status) || entry.status === "pending")
      )
        return;
      const { kind, state, recallId } = event.data;
      if (
        state === "completed" &&
        (kind === "hindsight-memory.recall" ||
          kind === "hindsight-memory.summary") &&
        typeof recallId === "string"
      ) {
        const decisionId = `${HINDSIGHT_MEMORY_DECISION_ID_PREFIX}${event.runId}:${recallId}`;
        const decisionNote = validatedDecisionNote(
          session.toolHistory.find(
            (candidate) => candidate.toolCallId === decisionId,
          )?.params?._decisionNote,
        );
        if (decisionNote) {
          entry.params.result += ` · ${decisionNote}`;
        }
      }
      entry.statusSequence =
        Math.max(
          0,
          ...session.toolHistory
            .filter((candidate) => candidate.toolName === entry.toolName)
            .map((candidate) => candidate.statusSequence ?? 0),
        ) + 1;
      entry.startedAtMs = existing?.startedAtMs ?? Date.now();
      const snapshot = readSnapshot();
      if (existing) {
        toolHistoryManager.updateEntry(
          session.toolHistory,
          entry.toolCallId,
          entry,
        );
      } else {
        toolHistoryManager.addEntry(
          session.toolHistory,
          entry,
          snapshot.config.maxToolHistoryLength,
        );
      }
      clearSessionTimer(session);
      await updateSessionStatus(session, false, snapshot);
    } catch (err) {
      logger.warn(
        "hindsight_memory_pipeline: failed to update activity status.",
        {
          sessionKey,
          error: String(err),
        },
      );
    }
  }

  async function onSkillHarnessPipelineEvent(event: AgentPipelineEvent) {
    if (
      typeof event.data?.phase === "string" &&
      event.data.phase.trim() === "experience-search"
    )
      return;

    const observedAtMs = Date.now();
    const sessionKey = getSkillHarnessPipelineSessionKey(event);
    if (
      !sessionKey ||
      shouldSkipSession({ ...event, sessionKey }, "skill_harness_pipeline")
    )
      return;

    const contextKey = getDiscordContextKey(sessionKey);
    if (!contextKey) return;

    try {
      const session = await store.resolveSession(contextKey, sessionKey);
      if (!session || !store.isCurrentSession(session) || session.finalized)
        return;

      const provenanceRunId =
        event.runId === sessionKey ? undefined : event.runId;
      if (!isSessionRunCurrent(session, provenanceRunId)) return;

      clearSessionTimer(session);
      const existing = session.toolHistory.find(
        (tool) =>
          tool.toolCallId === "skill-harness" ||
          tool.toolName === "skill-harness",
      );
      const updated = updateSkillHarnessEntry(existing, event, observedAtMs);
      if (!updated) return;

      const snapshot = readSnapshot();
      toolHistoryManager.replaceSubagentGroup(
        session.toolHistory,
        "skill-harness",
        [updated],
      );
      toolHistoryManager.trim(
        session.toolHistory,
        snapshot.config.maxToolHistoryLength,
      );
      await updateSessionStatus(session, false, snapshot);
    } catch (err) {
      logger.warn("skill_harness_pipeline: failed to update activity status.", {
        sessionKey,
        error: String(err),
      });
    }
  }

  return Object.freeze({
    onHindsightMemoryPipelineEvent,
    onMessageReceived,
    onBeforeToolCall,
    onAfterToolCall,
    onMessageSending,
    onBeforeAgentReply,
    onAgentEnd,
    onAgentLifecycleEvent,
    onBeforeCompaction,
    onAfterCompaction,
    onSkillHarnessPipelineEvent,
  });
}
