import { logger } from "./api.js";
import type { SessionEntry } from "./types.js";
import {
  needsCodeModePreviewPreparation,
  prepareCodeModePreviews,
} from "./code-mode-format.js";
import {
  deleteDiscordStatusMessageWithResult,
  editDiscordStatusMessageWithResult,
  sendDiscordStatusWithDmFallbackWithResult,
} from "./discord-message-operations.js";
import { createMessageNonce } from "./discord-api.js";
import { createSessionStore } from "./store.js";
import { createOrphanManager } from "./orphans.js";
import { isCanonicalDirectSessionKey } from "./parser.js";
import {
  mergeStatusDisplayStates,
  renderStatusContentWithState,
  SUBAGENT_GROUP_NAMES,
} from "./render.js";
import { clearAllSessionTimers, isEmptyStatusContent } from "./helpers.js";
import {
  DEFAULT_MAX_STATUS_MESSAGE_LENGTH,
  DELETE_RECOVERY_DELAY_MS,
} from "./constants.js";

// Gateway and agent generations load separate copies of this module.
const ACTIVITY_RUNTIME_KEY = Symbol.for("discord-activity:activity-state:v1");
type ActivityRuntimeState = {
  readonly store: ReturnType<typeof createSessionStore>;
  readonly orphans: ReturnType<typeof createOrphanManager>;
  activeRegistrations?: number;
  hasRegistered?: boolean;
};
const activityGlobal = globalThis as typeof globalThis & {
  [ACTIVITY_RUNTIME_KEY]?: ActivityRuntimeState;
};
const activityRuntimeState = (activityGlobal[ACTIVITY_RUNTIME_KEY] ??= {
  store: createSessionStore(),
  orphans: createOrphanManager(),
  activeRegistrations: 0,
  hasRegistered: false,
});
export const { store: defaultStore, orphans: defaultOrphans } =
  activityRuntimeState;

function canArmSessionTimers(): boolean {
  return !(
    activityRuntimeState.hasRegistered &&
    (activityRuntimeState.activeRegistrations ?? 0) === 0
  );
}

function clearAllDefaultSessionTimers(): void {
  for (const session of defaultStore.sessions.values()) {
    clearAllSessionTimers(session);
  }
}

export function registerActivityRuntimeInstance(): (
  forceClearTimers?: boolean,
  preserveTimers?: boolean,
) => void {
  activityRuntimeState.hasRegistered = true;
  activityRuntimeState.activeRegistrations =
    (activityRuntimeState.activeRegistrations ?? 0) + 1;
  let released = false;
  return (forceClearTimers = false, preserveTimers = false) => {
    if (!released) {
      released = true;
      activityRuntimeState.activeRegistrations = Math.max(
        0,
        (activityRuntimeState.activeRegistrations ?? 1) - 1,
      );
    }
    if (
      forceClearTimers ||
      (!preserveTimers && activityRuntimeState.activeRegistrations === 0)
    ) {
      clearAllDefaultSessionTimers();
    }
  };
}

function resetSessionState(session: SessionEntry) {
  session.toolHistory = [];
  session.statusCardRecovery = undefined;
  session.statusCreateNonce = undefined;
  session.lastRenderedContent = undefined;
  session.contentDeliveryUncertain = undefined;
  session.confirmedDisplayState = undefined;
  session.monotonicSafetyFloor = undefined;
  session.finalized = false;
  session.compactionActive = false;
  session.compactionDepth = 0;
  session.overflowRecoveryPending = false;
}

function getSessionDisplayFloor(session: SessionEntry) {
  return mergeStatusDisplayStates(
    session.confirmedDisplayState,
    session.monotonicSafetyFloor,
  );
}

function commitDisplayState(
  session: SessionEntry,
  displayState: ReturnType<typeof getSessionDisplayFloor>,
  outcome: "applied" | "uncertain",
) {
  if (outcome === "applied") {
    session.confirmedDisplayState = mergeStatusDisplayStates(
      session.confirmedDisplayState,
      displayState,
    );
    return;
  }

  session.monotonicSafetyFloor = mergeStatusDisplayStates(
    session.monotonicSafetyFloor,
    displayState,
  );
}

async function runSerializedSessionOperation(
  session: SessionEntry,
  hookName: string,
  operation: () => Promise<void>,
) {
  const priorOp = session.pendingOp;
  const op = (async () => {
    if (priorOp) {
      logger.debug(`[${hookName}] waiting for pending op...`);
      try {
        await priorOp;
      } catch (error) {
        logger.warn(`[${hookName}] pending op failed.`, {
          error: String(error),
        });
      }
    }
    await operation();
  })();

  session.pendingOp = op;
  try {
    await op;
  } finally {
    if (session.pendingOp === op) {
      session.pendingOp = undefined;
    }
  }
}

function memoizeTokenForOperation(
  getToken: (accountId?: string) => string,
): (accountId?: string) => string {
  const resolved = new Map<
    string | undefined,
    { ok: true; token: string } | { ok: false; error: unknown }
  >();
  return (accountId?: string) => {
    const cached = resolved.get(accountId);
    if (cached) {
      if (cached.ok) return cached.token;
      throw cached.error;
    }
    try {
      const token = getToken(accountId);
      resolved.set(accountId, { ok: true, token });
      return token;
    } catch (error) {
      resolved.set(accountId, { ok: false, error });
      throw error;
    }
  };
}

function scheduleDeleteRecovery(
  session: SessionEntry,
  messageId: string,
  hookName: string,
  getToken: (accountId?: string) => string,
) {
  const cleanup = {
    contextKey: session.contextKey,
    channelId: session.channelId,
    messageId,
    accountId: session.accountId,
  };

  setTimeout(() => {
    const operationGetToken = memoizeTokenForOperation(getToken);
    void deleteDiscordStatusMessageWithResult(
      operationGetToken,
      cleanup.channelId,
      cleanup.messageId,
      cleanup.accountId,
    )
      .then((result) => {
        if (result.deleted) return;
        logger.warn("status message cleanup recovery failed.", {
          contextKey: cleanup.contextKey,
          channelId: cleanup.channelId,
          messageId: cleanup.messageId,
          hookName,
          attemptCount: 2,
          terminalReason: result.reason,
          status: result.status,
        });
      })
      .catch((error) => {
        logger.warn("status message cleanup recovery threw unexpectedly.", {
          contextKey: cleanup.contextKey,
          channelId: cleanup.channelId,
          messageId: cleanup.messageId,
          hookName,
          attemptCount: 2,
          terminalReason: "unexpected-error",
          error: String(error),
        });
      });
  }, DELETE_RECOVERY_DELAY_MS);
}

async function deleteStatusMessageWithRecovery(
  session: SessionEntry,
  messageId: string,
  hookName: string,
  operationGetToken: (accountId?: string) => string,
  liveGetToken: (accountId?: string) => string = operationGetToken,
) {
  const result = await deleteDiscordStatusMessageWithResult(
    operationGetToken,
    session.channelId,
    messageId,
    session.accountId,
  );
  if (!result.deleted && result.retryable) {
    scheduleDeleteRecovery(session, messageId, hookName, liveGetToken);
  } else if (!result.deleted) {
    logger.warn("status message cleanup failed without recovery.", {
      contextKey: session.contextKey,
      channelId: session.channelId,
      messageId,
      hookName,
      attemptCount: 1,
      terminalReason: result.reason,
      status: result.status,
    });
  }
}

export async function retireSession(
  session: SessionEntry,
  hookName: string,
  getToken: (accountId?: string) => string,
) {
  clearAllSessionTimers(session);
  logger.info(`[${hookName}_retire] retiring session`, {
    contextKey: session.contextKey,
    generation: session.generation,
    hasStatusMessage: Boolean(session.statusMessageId),
    statusMessageId: session.statusMessageId,
  });
  await runSerializedSessionOperation(
    session,
    `${hookName}_retire`,
    async () => {
      if (!session.statusMessageId) {
        resetSessionState(session);
        return;
      }

      const operationGetToken = memoizeTokenForOperation(getToken);
      const staleMsgId = session.statusMessageId;
      await deleteStatusMessageWithRecovery(
        session,
        staleMsgId,
        hookName,
        operationGetToken,
        getToken,
      );
      if (session.statusMessageId === staleMsgId) {
        session.statusMessageId = undefined;
      }
      resetSessionState(session);
    },
  );
}

function hasSessionLifecycleResumed(
  session: SessionEntry,
  expectedCompactionEpoch: number,
): boolean {
  return (
    session.compactionActive === true ||
    session.overflowRecoveryPending === true ||
    (session.compactionEpoch ?? 0) !== expectedCompactionEpoch
  );
}

export function scheduleSessionCleanup(
  contextKey: string,
  session: SessionEntry,
  requestSessionKey: string | undefined,
  delayMs: number,
  hookName: string,
  getToken: (accountId?: string) => string,
) {
  if (requestSessionKey && session.ownerSessionKey !== requestSessionKey) {
    return;
  }

  const expectedGeneration = session.generation;
  const expectedOwner = session.ownerSessionKey;

  logger.info(`[${hookName}] scheduled status message cleanup`, {
    contextKey,
    delayMs,
    generation: expectedGeneration,
    ownerSessionKey: expectedOwner,
  });

  if (session.clearTimer) {
    clearTimeout(session.clearTimer);
    session.clearTimer = undefined;
  }

  if (!canArmSessionTimers()) {
    return;
  }

  session.clearTimer = setTimeout(() => {
    const current = defaultStore.sessions.get(contextKey);
    if (
      !current ||
      current !== session ||
      current.generation !== expectedGeneration ||
      current.ownerSessionKey !== expectedOwner
    ) {
      return;
    }

    const expectedCompactionEpoch = session.compactionEpoch ?? 0;
    if (hasSessionLifecycleResumed(session, expectedCompactionEpoch)) {
      return;
    }

    if (session.maxDisplayTimer) {
      clearTimeout(session.maxDisplayTimer);
      session.maxDisplayTimer = undefined;
    }

    logger.info(`[${hookName}] executing scheduled status message cleanup`, {
      contextKey,
      generation: expectedGeneration,
      statusMessageId: session.statusMessageId,
    });

    clearStatusMessage(session, hookName, getToken)
      .catch((err) => {
        logger.warn(`failed to clear status message on ${hookName}.`, {
          contextKey,
          error: String(err),
        });
      })
      .finally(() => {
        if (hasSessionLifecycleResumed(session, expectedCompactionEpoch)) {
          return;
        }
        defaultStore.clearSessionState(
          contextKey,
          session,
          expectedGeneration,
          expectedOwner,
        );
      });
  }, delayMs);
}

export async function clearStatusMessage(
  session: SessionEntry,
  hookName: string,
  getToken: (accountId?: string) => string,
) {
  const expectedCompactionEpoch = session.compactionEpoch ?? 0;
  const expectedRunId = session.runId;
  const hasResumed = () =>
    hasSessionLifecycleResumed(session, expectedCompactionEpoch) ||
    session.runId !== expectedRunId;
  await runSerializedSessionOperation(session, hookName, async () => {
    if (hasResumed()) {
      return;
    }

    // Only clear the maxDisplayTimer, not the session cleanup timer
    if (session.maxDisplayTimer) {
      clearTimeout(session.maxDisplayTimer);
      session.maxDisplayTimer = undefined;
    }

    if (!session.statusMessageId) return;

    const operationGetToken = memoizeTokenForOperation(getToken);
    const msgId = session.statusMessageId;
    logger.info(`[${hookName}] deleting status message ${msgId}.`, {
      contextKey: session.contextKey,
      channelId: session.channelId,
      generation: session.generation,
      messageId: msgId,
    });

    await deleteStatusMessageWithRecovery(
      session,
      msgId,
      hookName,
      operationGetToken,
      getToken,
    );
    if (session.statusMessageId === msgId) {
      session.statusMessageId = undefined;
    }
    if (hasResumed()) {
      session.statusCreateNonce = undefined;
      session.lastRenderedContent = undefined;
      session.contentDeliveryUncertain = undefined;
      return;
    }
    resetSessionState(session);
  });
}

function startMaxDisplayTimer(
  session: SessionEntry,
  contextKey: string,
  maxDisplayMs: number,
  getToken: (accountId?: string) => string,
) {
  if (session.maxDisplayTimer) {
    clearTimeout(session.maxDisplayTimer);
    session.maxDisplayTimer = undefined;
  }

  if (!canArmSessionTimers()) {
    return;
  }

  session.maxDisplayTimer = setTimeout(() => {
    const current = defaultStore.sessions.get(contextKey);
    if (!current || current !== session) {
      return;
    }
    if (session.runId && !session.finalized) return;
    if (session.compactionActive || session.overflowRecoveryPending) {
      return;
    }

    const expectedCompactionEpoch = session.compactionEpoch ?? 0;

    logger.warn(
      `status message was idle for maxDisplayMs (${maxDisplayMs}ms), forcing cleanup.`,
      { contextKey, maxDisplayMs },
    );

    clearStatusMessage(session, "max_display_timeout", getToken)
      .catch((err) => {
        logger.warn("failed to clear status message on max_display_timeout.", {
          contextKey,
          error: String(err),
        });
      })
      .finally(() => {
        if (
          (session.runId && !session.finalized) ||
          hasSessionLifecycleResumed(session, expectedCompactionEpoch)
        ) {
          return;
        }
        defaultStore.clearSessionState(contextKey, session);
      });
  }, maxDisplayMs);
}

export async function updateStatusMessage(
  session: SessionEntry,
  getToken: (accountId?: string) => string,
  isFinal = false,
  maxDisplayMs?: number,
  maxStatusMessageLength = DEFAULT_MAX_STATUS_MESSAGE_LENGTH,
  replyMode: "all" | "direct" = "all",
  liveGetToken: (accountId?: string) => string = getToken,
  isDisposed?: () => boolean,
) {
  const expectedGeneration = session.generation;
  const expectedOwner = session.ownerSessionKey;
  const isExpectedCurrentSession = () =>
    defaultStore.isCurrentSession(session) &&
    session.generation === expectedGeneration &&
    session.ownerSessionKey === expectedOwner;

  if (session.compactionActive || session.overflowRecoveryPending) {
    if (session.maxDisplayTimer) {
      clearTimeout(session.maxDisplayTimer);
      session.maxDisplayTimer = undefined;
    }
  } else if (
    session.statusMessageId &&
    maxDisplayMs &&
    maxDisplayMs > 0 &&
    !isDisposed?.() &&
    isExpectedCurrentSession()
  ) {
    startMaxDisplayTimer(
      session,
      session.contextKey,
      maxDisplayMs,
      liveGetToken,
    );
  }

  await runSerializedSessionOperation(
    session,
    "update_status_message",
    async () => {
      if (!isExpectedCurrentSession()) return;

      if (needsCodeModePreviewPreparation(session.toolHistory)) {
        await prepareCodeModePreviews(session.toolHistory);
        if (!isExpectedCurrentSession()) return;
      }

      const { content, displayState, preparationComplete } =
        renderStatusContentWithState(
          session.toolHistory,
          isFinal,
          maxStatusMessageLength,
          getSessionDisplayFloor(session),
        );

      if (preparationComplete) {
        // Phase transitions survive even rejected sends; length-based degradation still follows delivery.
        const floor = mergeStatusDisplayStates(session.monotonicSafetyFloor);
        for (const name of SUBAGENT_GROUP_NAMES) {
          floor[`group:${name}`] = "removed";
        }
        session.monotonicSafetyFloor = floor;
      }

      if (isEmptyStatusContent(content)) return;

      const operationGetToken = memoizeTokenForOperation(getToken);
      async function createCard(): Promise<void> {
        const isRetryingUncertainCreate =
          session.statusCreateNonce !== undefined;
        const createNonce = session.statusCreateNonce ?? createMessageNonce();
        const replyToId =
          replyMode === "all" ||
          isCanonicalDirectSessionKey(session.ownerSessionKey)
            ? session.userMessageId
            : undefined;
        const result = await sendDiscordStatusWithDmFallbackWithResult(
          operationGetToken,
          session,
          content,
          replyToId,
          createNonce,
        );
        if (result.outcome === "applied" && result.channelId) {
          // An inbound message during the POST may have rewritten channelId (DMs arrive addressed
          // to the user id); the card lives where it was actually posted.
          session.channelId = result.channelId;
        }

        if (!isExpectedCurrentSession()) {
          if (result.outcome === "applied" && result.messageId) {
            await deleteStatusMessageWithRecovery(
              session,
              result.messageId,
              "late_status_create",
              operationGetToken,
              liveGetToken,
            );
          }
          return;
        }

        if (result.outcome === "uncertain") {
          session.statusCreateNonce = createNonce;
          session.contentDeliveryUncertain = true;
          commitDisplayState(session, displayState, "uncertain");
          return;
        }

        if (result.outcome !== "applied" || !result.messageId) {
          // A deleted reply target or channel cannot be repaired by more POSTs.
          if (session.statusCardRecovery && result.status === 404)
            session.statusCardRecovery = "exhausted";
          return;
        }

        session.statusCreateNonce = undefined;
        session.statusMessageId = result.messageId;
        session.contentDeliveryUncertain = isRetryingUncertainCreate;
        logger.info(`created status message ${session.statusMessageId}.`, {
          contextKey: session.contextKey,
          channelId: session.channelId,
          generation: session.generation,
        });

        if (
          maxDisplayMs &&
          maxDisplayMs > 0 &&
          !session.compactionActive &&
          !session.overflowRecoveryPending &&
          !isDisposed?.()
        ) {
          startMaxDisplayTimer(
            session,
            session.contextKey,
            maxDisplayMs,
            liveGetToken,
          );
        }

        if (!isRetryingUncertainCreate) {
          session.lastRenderedContent = content;
          session.contentDeliveryUncertain = false;
          commitDisplayState(session, displayState, "applied");
        }
      }

      if (!session.statusMessageId) {
        if (
          (session.finalized && (!isFinal || session.statusCardRecovery)) ||
          session.statusCardRecovery === "exhausted"
        )
          return;
        await createCard();
        // A nonce replay can return an earlier payload. Reconcile it through the
        // same edit path as an existing card, including Unknown Message recovery.
        if (!isExpectedCurrentSession() || !session.contentDeliveryUncertain)
          return;
      }
      if (!session.statusMessageId) return;
      if (
        session.lastRenderedContent === content &&
        !session.contentDeliveryUncertain
      ) {
        commitDisplayState(session, displayState, "applied");
        logger.debug(
          "skipped status message edit because content is unchanged.",
        );
        return;
      }

      const messageId = session.statusMessageId;
      const result = await editDiscordStatusMessageWithResult(
        operationGetToken,
        session.channelId,
        messageId,
        content,
        session.accountId,
      );

      if (session.statusMessageId !== messageId) return;
      if (result.reason === "unknown-message") {
        session.statusMessageId = undefined;
        session.statusCreateNonce = undefined;
        session.lastRenderedContent = undefined;
        session.contentDeliveryUncertain = undefined;
        session.statusCardRecovery = session.statusCardRecovery
          ? "exhausted"
          : "attempted";
        if (!isExpectedCurrentSession()) return;
        logger.info("Discord status message is missing.", {
          contextKey: session.contextKey,
          generation: session.generation,
          messageId,
          finalized: session.finalized,
          recovery: session.statusCardRecovery,
        });
        // Terminal cleanup retains the normal handoff window for queued replies.
        if (
          !session.finalized &&
          !isFinal &&
          session.statusCardRecovery === "attempted" &&
          defaultStore.hasVisibleStatusState(session)
        ) {
          await createCard();
        }
        return;
      }
      if (!isExpectedCurrentSession()) return;

      if (result.outcome === "applied") {
        session.lastRenderedContent = content;
        session.contentDeliveryUncertain = false;
        commitDisplayState(session, displayState, "applied");
        logger.debug("updated status message.");
      } else if (result.outcome === "uncertain") {
        session.contentDeliveryUncertain = true;
        commitDisplayState(session, displayState, "uncertain");
      }
    },
  );
}
