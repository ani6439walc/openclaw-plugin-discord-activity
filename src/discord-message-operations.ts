import { logger } from "./api.js";
import type { GetTokenFn, SessionEntry } from "./types.js";
import {
  sendMessageWithResult as sendDiscordMessageWithResult,
  editMessageWithResult as editDiscordMessageWithResult,
  deleteMessageWithResult as deleteDiscordMessageWithResult,
  resolveDmChannel as resolveDmChannelApi,
} from "./discord-api.js";
import type {
  DeleteMessageResult,
  DiscordMutationResult,
  SendMessageResult,
} from "./discord-api.js";
import { extractUserIdFromDirectSessionKey } from "./parser.js";
import { isEmptyStatusContent } from "./helpers.js";

type TokenResolutionResult =
  | { ok: true; token: string }
  | { ok: false; reason: "token-resolution-error" | "missing-token" };

function resolveTokenForOperation(
  getToken: GetTokenFn,
  accountId: string | undefined,
  action: "edit" | "delete" | "send",
  missingLogPrefix: string,
  missingLogFields: Record<string, unknown>,
): TokenResolutionResult {
  let token: string;
  try {
    token = getToken(accountId);
  } catch (error) {
    logger.warn(`Unable to resolve Discord token; skipping status ${action}.`, {
      error: String(error),
    });
    return { ok: false, reason: "token-resolution-error" };
  }
  if (!token) {
    logger.warn(`${missingLogPrefix}: no token available`, missingLogFields);
    return { ok: false, reason: "missing-token" };
  }
  return { ok: true, token };
}

export async function editDiscordStatusMessageWithResult(
  getToken: GetTokenFn,
  channelId: string,
  messageId: string,
  content: string,
  accountId?: string,
): Promise<DiscordMutationResult> {
  if (isEmptyStatusContent(content)) {
    logger.debug("editDiscordStatusMessage: empty content skipped", {
      channelId,
      messageId,
    });
    return {
      outcome: "rejected",
      reason: "empty-content",
    };
  }
  const resolved = resolveTokenForOperation(
    getToken,
    accountId,
    "edit",
    "editDiscordStatusMessage",
    { channelId, messageId },
  );
  if (!resolved.ok) {
    return {
      outcome: "rejected",
      reason: resolved.reason,
    };
  }

  return await editDiscordMessageWithResult(
    channelId,
    messageId,
    content,
    resolved.token,
  );
}

export async function deleteDiscordStatusMessageWithResult(
  getToken: GetTokenFn,
  channelId: string,
  messageId: string,
  accountId?: string,
): Promise<DeleteMessageResult> {
  const resolved = resolveTokenForOperation(
    getToken,
    accountId,
    "delete",
    "deleteDiscordStatusMessage",
    { channelId, messageId },
  );
  if (!resolved.ok) {
    return {
      deleted: false,
      retryable: false,
      reason: resolved.reason,
    };
  }

  return await deleteDiscordMessageWithResult(
    channelId,
    messageId,
    resolved.token,
  );
}

export async function sendDiscordStatusWithDmFallbackWithResult(
  getToken: GetTokenFn,
  session: SessionEntry,
  content: string,
  replyToId?: string,
  nonce?: string,
): Promise<SendMessageResult> {
  if (isEmptyStatusContent(content)) {
    logger.debug("sendDiscordStatusWithDmFallback: empty content skipped", {
      contextKey: session.contextKey,
      channelId: session.channelId,
    });
    return {
      outcome: "rejected",
      reason: "empty-content",
    };
  }
  const resolved = resolveTokenForOperation(
    getToken,
    session.accountId,
    "send",
    "sendDiscordStatusWithDmFallback",
    {
      contextKey: session.contextKey,
      channelId: session.channelId,
    },
  );
  if (!resolved.ok) {
    return {
      outcome: "rejected",
      reason: resolved.reason,
    };
  }
  const { token } = resolved;

  // Preemptively resolve DM channel for direct-message sessions
  const userId = extractUserIdFromDirectSessionKey(session.ownerSessionKey);
  if (userId && userId === session.channelId) {
    let dmChannelId: string | undefined;
    try {
      dmChannelId = await resolveDmChannelApi(
        userId,
        token,
        undefined,
        session.accountId,
      );
    } catch (error) {
      logger.warn(
        "failed to resolve DM channel before sending status message.",
        {
          userId,
          contextKey: session.contextKey,
          ownerSessionKey: session.ownerSessionKey,
          error: String(error),
        },
      );
      return {
        outcome: "rejected",
        reason: "dm-resolution-error",
      };
    }
    if (dmChannelId) {
      session.channelId = dmChannelId;
      return await sendDiscordMessageWithResult(
        dmChannelId,
        content,
        token,
        replyToId,
        nonce,
      );
    }
    logger.warn("failed to resolve DM channel before sending status message.", {
      userId,
      contextKey: session.contextKey,
      ownerSessionKey: session.ownerSessionKey,
    });
    return {
      outcome: "rejected",
      reason: "dm-resolution-failed",
    };
  }

  return await sendDiscordMessageWithResult(
    session.channelId,
    content,
    token,
    replyToId,
    nonce,
  );
}
