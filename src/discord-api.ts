import { logger } from "./api.js";
import { MAX_RETRIES, RETRY_FALLBACK_MS } from "./constants.js";

export function sleep(ms: number, signal?: AbortSignal) {
  if (!signal) return new Promise<void>((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) {
    return Promise.reject(new DOMException("aborted", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_DM_CHANNEL_CACHE_ENTRIES = 1024;
const SNOWFLAKE = /^\d{17,20}$/;
const dmChannelCache = new Map<string, string>();

export async function resolveDmChannel(
  userId: string,
  token: string,
  signal?: AbortSignal,
  accountId = "default",
): Promise<string | undefined> {
  const cacheKey = `${accountId}:${userId}`;
  const cached = dmChannelCache.get(cacheKey);
  if (cached) {
    if (SNOWFLAKE.test(cached)) return cached;
    dmChannelCache.delete(cacheKey);
  }

  const res = await discordApiRequest(
    `https://discord.com/api/v10/users/@me/channels`,
    {
      method: "POST",
      headers: {
        Authorization: `Bot ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ recipient_id: userId }),
      signal,
    },
    "resolveDmChannel",
  );

  const data: unknown = await res.json().catch(() => ({}));
  if (
    res.ok &&
    data &&
    typeof data === "object" &&
    "id" in data &&
    typeof data.id === "string" &&
    SNOWFLAKE.test(data.id)
  ) {
    dmChannelCache.set(cacheKey, data.id);
    if (dmChannelCache.size > MAX_DM_CHANNEL_CACHE_ENTRIES) {
      dmChannelCache.delete(dmChannelCache.keys().next().value!);
    }
    return data.id;
  }
  return undefined;
}

async function getRetryDelayMs(res: Response): Promise<number> {
  const headerVal = Number(res.headers.get("retry-after"));
  if (Number.isFinite(headerVal) && headerVal > 0) {
    return Math.ceil(headerVal * 1000);
  }

  try {
    const body = (await res.clone().json()) as { retry_after?: unknown };
    const bodyVal = Number(body.retry_after);
    if (Number.isFinite(bodyVal) && bodyVal > 0) {
      return Math.ceil(bodyVal * 1000);
    }
  } catch {
    /* intentionally empty: fall through to default delay */
  }

  return RETRY_FALLBACK_MS;
}

async function discordApiRequest(
  url: string,
  init: RequestInit,
  operation: string,
): Promise<Response> {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    if (init.signal?.aborted) {
      throw new DOMException("aborted", "AbortError");
    }
    try {
      const attemptController = new AbortController();
      const attemptTimeout = setTimeout(() => {
        attemptController.abort(
          new DOMException(
            `${operation} timed out after ${REQUEST_TIMEOUT_MS}ms`,
            "TimeoutError",
          ),
        );
      }, REQUEST_TIMEOUT_MS);
      const attemptSignal = init.signal
        ? AbortSignal.any([init.signal, attemptController.signal])
        : attemptController.signal;
      let res: Response;
      try {
        res = await fetch(url, { ...init, signal: attemptSignal });
      } finally {
        clearTimeout(attemptTimeout);
      }

      if (res.ok) {
        return res;
      }

      if (res.status === 429) {
        const delayMs = await getRetryDelayMs(res);
        logger.warn(`${operation} hit rate limit.`, {
          status: res.status,
          retryInMs: delayMs,
          attempt,
        });
        if (attempt === MAX_RETRIES) {
          return res;
        }
        await sleep(delayMs, init.signal ?? undefined);
        continue;
      }

      if (res.status >= 500) {
        if (attempt === MAX_RETRIES) {
          return res;
        }
        const backoffMs = RETRY_FALLBACK_MS * Math.pow(2, attempt);
        logger.warn(`${operation} server error, retrying.`, {
          status: res.status,
          retryInMs: backoffMs,
          attempt,
        });
        await sleep(backoffMs, init.signal ?? undefined);
        continue;
      }

      return res;
    } catch (err) {
      if (init.signal?.aborted) throw err;
      if (attempt === MAX_RETRIES) {
        throw err;
      }
      const backoffMs = RETRY_FALLBACK_MS * Math.pow(2, attempt);
      logger.warn(`${operation} network error, retrying.`, {
        error: String(err),
        retryInMs: backoffMs,
        attempt,
      });
      await sleep(backoffMs, init.signal ?? undefined);
    }
  }

  throw new Error("unexpected retry loop exit");
}

export type DiscordMutationResult = {
  outcome: "applied" | "rejected" | "uncertain";
  reason: string;
  status?: number;
};

export function normalizeReactionIdentifier(emoji: string): string {
  const trimmed = emoji.trim();
  const custom = trimmed.match(/^<a?:([^:>]+):(\d+)>$/);
  return custom
    ? `${custom[1]}:${custom[2]}`
    : trimmed.replace(/[\uFE0E\uFE0F]/g, "");
}

function hasOwnReaction(message: unknown, identifier: string): boolean {
  if (
    !message ||
    typeof message !== "object" ||
    !("reactions" in message) ||
    !Array.isArray(message.reactions)
  )
    return false;
  return message.reactions.some((reaction: unknown) => {
    if (
      !reaction ||
      typeof reaction !== "object" ||
      !("me" in reaction) ||
      reaction.me !== true ||
      !("emoji" in reaction)
    )
      return false;
    const emoji = reaction.emoji;
    if (!emoji || typeof emoji !== "object") return false;
    if ("id" in emoji && typeof emoji.id === "string") {
      return identifier.endsWith(`:${emoji.id}`);
    }
    return (
      "name" in emoji &&
      typeof emoji.name === "string" &&
      normalizeReactionIdentifier(emoji.name) === identifier
    );
  });
}

/** Confirm the independently queued ACK is present before deleting our own reaction. */
export async function removeAckReactionWithResult(
  channelId: string,
  messageId: string,
  emoji: string,
  token: string,
  signal?: AbortSignal,
): Promise<DiscordMutationResult> {
  const identifier = normalizeReactionIdentifier(emoji);
  const messageUrl = `https://discord.com/api/v10/channels/${channelId}/messages/${messageId}`;
  const headers = { Authorization: `Bot ${token}` };
  try {
    // ACK and semantic reactions use separate REST queues; allow a slow ACK to arrive.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const message = await discordApiRequest(
        messageUrl,
        { method: "GET", headers, signal },
        "readAckReaction",
      );
      if (!message.ok)
        return {
          outcome:
            message.status >= 500 || message.status === 429
              ? "uncertain"
              : "rejected",
          reason: `http-${message.status}`,
          status: message.status,
        };
      if (hasOwnReaction(await message.json(), identifier)) {
        const res = await discordApiRequest(
          `${messageUrl}/reactions/${encodeURIComponent(identifier)}/@me`,
          { method: "DELETE", headers, signal },
          "removeAckReaction",
        );
        return {
          outcome: res.ok
            ? "applied"
            : res.status >= 500 || res.status === 429
              ? "uncertain"
              : "rejected",
          reason: res.ok ? "removed" : `http-${res.status}`,
          status: res.status,
        };
      }
      if (attempt < 3) await sleep(250, signal);
    }
    return { outcome: "uncertain", reason: "ack-not-observed" };
  } catch {
    return {
      outcome: "uncertain",
      reason: signal?.aborted ? "aborted" : "network-error",
    };
  }
}

export async function addReactionWithResult(
  channelId: string,
  messageId: string,
  emoji: string,
  token: string,
  signal?: AbortSignal,
): Promise<DiscordMutationResult> {
  try {
    const res = await discordApiRequest(
      `https://discord.com/api/v10/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
      {
        method: "PUT",
        headers: { Authorization: `Bot ${token}` },
        signal,
      },
      "addReaction",
    );
    if (!res.ok) {
      logger.warn("addReaction failed.", { status: res.status });
      return {
        outcome:
          res.status >= 500 || res.status === 429 ? "uncertain" : "rejected",
        status: res.status,
        reason: `http-${res.status}`,
      };
    }
    return { outcome: "applied", status: res.status, reason: "created" };
  } catch (err) {
    if (signal?.aborted) return { outcome: "uncertain", reason: "aborted" };
    logger.warn("addReaction network error.");
    return { outcome: "uncertain", reason: "network-error" };
  }
}

export type SendMessageResult = DiscordMutationResult & {
  messageId?: string;
  /** Channel the message was actually posted to, e.g. a resolved DM channel. */
  channelId?: string;
};

export function createMessageNonce(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 25);
}

export async function sendMessageWithResult(
  channelId: string,
  content: string,
  token: string,
  replyToId?: string,
  nonce = createMessageNonce(),
): Promise<SendMessageResult> {
  try {
    const body: Record<string, unknown> = {
      content,
      nonce,
      enforce_nonce: true,
    };
    if (replyToId) body.message_reference = { message_id: replyToId };
    const res = await discordApiRequest(
      `https://discord.com/api/v10/channels/${channelId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bot ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
      "sendMessage",
    );
    const data = (await res.json().catch(() => ({}))) as { id?: unknown };
    if (!res.ok) {
      logger.warn("sendMessage failed.", {
        status: res.status,
        error: data,
      });
      return {
        outcome: res.status >= 500 ? "uncertain" : "rejected",
        status: res.status,
        reason: `http-${res.status}`,
      };
    }
    if (typeof data.id !== "string" || !data.id.trim()) {
      logger.warn("sendMessage succeeded without a usable message id.", {
        status: res.status,
      });
      return {
        outcome: "uncertain",
        status: res.status,
        reason: "missing-message-id",
      };
    }
    return {
      outcome: "applied",
      messageId: data.id,
      channelId,
      status: res.status,
      reason: "created",
    };
  } catch (err) {
    logger.warn("sendMessage error.", {
      error: String(err),
    });
    return {
      outcome: "uncertain",
      reason: "network-error",
    };
  }
}

export async function editMessageWithResult(
  channelId: string,
  messageId: string,
  content: string,
  token: string,
): Promise<DiscordMutationResult> {
  try {
    const res = await discordApiRequest(
      `https://discord.com/api/v10/channels/${channelId}/messages/${messageId}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bot ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ content }),
      },
      "editMessage",
    );
    if (!res.ok) {
      const data: unknown = await res.json().catch(() => undefined);
      // Some proxies omit the Discord body. An explicit Unknown Channel (10003)
      // is a routing failure and cannot be repaired by posting another card.
      if (
        res.status === 404 &&
        (!data ||
          typeof data !== "object" ||
          !("code" in data) ||
          data.code === 10008)
      ) {
        return {
          outcome: "rejected",
          status: res.status,
          reason: "unknown-message",
        };
      }
      logger.warn("editMessage failed.", {
        status: res.status,
        error: data,
      });
      return {
        outcome: res.status >= 500 ? "uncertain" : "rejected",
        status: res.status,
        reason: `http-${res.status}`,
      };
    }
    return {
      outcome: "applied",
      status: res.status,
      reason: "edited",
    };
  } catch (err) {
    logger.warn("editMessage error.", {
      error: String(err),
    });
    return {
      outcome: "uncertain",
      reason: "network-error",
    };
  }
}

export type DeleteMessageResult = {
  deleted: boolean;
  retryable: boolean;
  status?: number;
  reason: string;
};

export async function deleteMessageWithResult(
  channelId: string,
  messageId: string,
  token: string,
): Promise<DeleteMessageResult> {
  try {
    const res = await discordApiRequest(
      `https://discord.com/api/v10/channels/${channelId}/messages/${messageId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bot ${token}` },
      },
      "deleteMessage",
    );
    if (res.ok || res.status === 404) {
      return {
        deleted: true,
        retryable: false,
        status: res.status,
        reason: res.ok ? "deleted" : "not-found",
      };
    }
    logger.warn("deleteMessage failed.", {
      status: res.status,
    });
    return {
      deleted: false,
      retryable: res.status === 429 || res.status >= 500,
      status: res.status,
      reason: `http-${res.status}`,
    };
  } catch (err) {
    logger.warn("deleteMessage error.", {
      error: String(err),
    });
    return {
      deleted: false,
      retryable: true,
      reason: "network-error",
    };
  }
}
