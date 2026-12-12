import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addReactionWithResult,
  removeAckReactionWithResult,
  deleteMessageWithResult,
  editMessageWithResult,
  resolveDmChannel,
  sendMessageWithResult,
} from "./discord-api.js";
import { MAX_RETRIES } from "./constants.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function emptyResponse(status = 204): Response {
  return new Response(null, { status });
}

describe("resolveDmChannel", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps DM channel cache entries separate across Discord accounts", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: "111111111111111111" }))
      .mockResolvedValueOnce(jsonResponse({ id: "222222222222222222" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      resolveDmChannel("999999999999999999", "token-a", undefined, "a"),
    ).resolves.toBe("111111111111111111");
    await expect(
      resolveDmChannel("999999999999999999", "token-b", undefined, "b"),
    ).resolves.toBe("222222222222222222");
    await expect(
      resolveDmChannel("999999999999999999", "token-a", undefined, "a"),
    ).resolves.toBe("111111111111111111");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("evicts older DM channels after many distinct users", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ id: "333333333333333333" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const userIds = Array.from({ length: 1100 }, (_, index) =>
      String(index).padStart(18, "0"),
    );

    for (const userId of userIds) {
      await resolveDmChannel(userId, "token", undefined, "bounded-cache");
    }
    expect(fetchMock).toHaveBeenCalledTimes(userIds.length);

    await resolveDmChannel(
      userIds.at(-1)!,
      "token",
      undefined,
      "bounded-cache",
    );
    expect(fetchMock).toHaveBeenCalledTimes(userIds.length);
    await resolveDmChannel(userIds[0]!, "token", undefined, "bounded-cache");
    expect(fetchMock).toHaveBeenCalledTimes(userIds.length + 1);
  });

  it("ignores a successful DM response without a string channel ID", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(null))
      .mockResolvedValueOnce(jsonResponse({ id: 42 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      resolveDmChannel("888888888888888888", "token", undefined, "bad-id"),
    ).resolves.toBeUndefined();
    await expect(
      resolveDmChannel("888888888888888888", "token", undefined, "bad-id"),
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries after Discord returns a malformed string channel ID", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: "not-a-snowflake" }))
      .mockResolvedValueOnce(jsonResponse({ id: "345678901234567890" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      resolveDmChannel(
        "777777777777777777",
        "token",
        undefined,
        "malformed-id",
      ),
    ).resolves.toBeUndefined();
    await expect(
      resolveDmChannel(
        "777777777777777777",
        "token",
        undefined,
        "malformed-id",
      ),
    ).resolves.toBe("345678901234567890");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("addReactionWithResult", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("adds a URL-encoded Unicode reaction to the source message", async () => {
    const fetchMock = vi.fn(async () => emptyResponse());
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      addReactionWithResult("123", "456", "🧑‍💻", "token"),
    ).resolves.toMatchObject({ outcome: "applied", status: 204 });
    expect(fetchMock).toHaveBeenCalledWith(
      `https://discord.com/api/v10/channels/123/messages/456/reactions/${encodeURIComponent("🧑‍💻")}/@me`,
      expect.objectContaining({
        method: "PUT",
        headers: { Authorization: "Bot token" },
      }),
    );
  });

  it("fails open for rejected and cancelled requests", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => emptyResponse(403)),
    );
    await expect(
      addReactionWithResult("123", "456", "😀", "token"),
    ).resolves.toMatchObject({ outcome: "rejected", status: 403 });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => emptyResponse(400)),
    );
    await expect(
      addReactionWithResult("123", "456", "🫪", "token"),
    ).resolves.toMatchObject({ outcome: "rejected", status: 400 });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => emptyResponse(404)),
    );
    await expect(
      addReactionWithResult("123", "456", "😀", "token"),
    ).resolves.toMatchObject({ outcome: "rejected", status: 404 });

    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new DOMException("aborted", "AbortError");
      }),
    );
    await expect(
      addReactionWithResult("123", "456", "😀", "token", controller.signal),
    ).resolves.toMatchObject({ outcome: "uncertain", reason: "aborted" });
  });

  it("stops waiting on a rate limit when the deadline is aborted", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ retry_after: 30 }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const pending = addReactionWithResult(
      "123",
      "456",
      "😀",
      "token",
      controller.signal,
    );
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(pending).resolves.toMatchObject({
      outcome: "uncertain",
      reason: "aborted",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns uncertainty after bounded network retries", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => {
      throw new Error("offline");
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = addReactionWithResult("123", "456", "😀", "token");
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({
      outcome: "uncertain",
      reason: "network-error",
    });
    expect(fetchMock).toHaveBeenCalledTimes(MAX_RETRIES + 1);
  });
});

describe("removeAckReactionWithResult", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    "🌸",
    "<:hello:987654321098765432>",
    "<a:hello:987654321098765432>",
  ])("removes only the bot's own ACK %s", async (emoji) => {
    const custom = emoji.startsWith("<");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          reactions: [
            {
              me: true,
              emoji: custom
                ? { id: "987654321098765432", name: "hello" }
                : { id: null, name: emoji },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(emptyResponse());
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      removeAckReactionWithResult("123", "456", emoji, "token"),
    ).resolves.toMatchObject({
      outcome: "applied",
      reason: "removed",
      status: 204,
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      `https://discord.com/api/v10/channels/123/messages/456/reactions/${encodeURIComponent(custom ? "hello:987654321098765432" : emoji)}/@me`,
      expect.objectContaining({
        method: "DELETE",
        headers: { Authorization: "Bot token" },
      }),
    );
  });

  it("waits for a slow initial ACK before deleting it", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ reactions: [] }))
      .mockResolvedValueOnce(
        jsonResponse({ reactions: [{ me: true, emoji: { name: "🌸" } }] }),
      )
      .mockResolvedValueOnce(emptyResponse());
    vi.stubGlobal("fetch", fetchMock);
    const pending = removeAckReactionWithResult("123", "456", "🌸", "token");
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({
      outcome: "applied",
      reason: "removed",
    });
    expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual([
      "GET",
      "GET",
      "DELETE",
    ]);
  });

  it("bounds checks and leaves other users' reactions untouched", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () =>
      jsonResponse({ reactions: [{ me: false, emoji: { name: "🌸" } }] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const pending = removeAckReactionWithResult("123", "456", "🌸", "token");
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({
      outcome: "uncertain",
      reason: "ack-not-observed",
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(
      fetchMock.mock.calls.every(([, init]) => init.method === "GET"),
    ).toBe(true);
  });

  it("fails open on rejected removal and cancelled polling", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ reactions: [{ me: true, emoji: { name: "🌸" } }] }),
      )
      .mockResolvedValueOnce(emptyResponse(403));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      removeAckReactionWithResult("123", "456", "🌸", "token"),
    ).resolves.toMatchObject({ outcome: "rejected", status: 403 });
    const controller = new AbortController();
    controller.abort();
    await expect(
      removeAckReactionWithResult(
        "123",
        "456",
        "🌸",
        "token",
        controller.signal,
      ),
    ).resolves.toMatchObject({ outcome: "uncertain", reason: "aborted" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("cancels a pending ACK poll without further requests", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const fetchMock = vi.fn(async () => jsonResponse({ reactions: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const pending = removeAckReactionWithResult(
      "123",
      "456",
      "🌸",
      "token",
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    controller.abort();
    await expect(pending).resolves.toMatchObject({
      outcome: "uncertain",
      reason: "aborted",
    });
    await vi.runAllTimersAsync();
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe("sendMessageWithResult", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("returns applied and sends an enforced idempotency nonce", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ id: "status_1" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      sendMessageWithResult("channel_1", "content", "token"),
    ).resolves.toEqual({
      outcome: "applied",
      messageId: "status_1",
      channelId: "channel_1",
      status: 200,
      reason: "created",
    });

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      nonce?: string;
      enforce_nonce?: boolean;
    };
    expect(body.nonce).toEqual(expect.any(String));
    expect(body.nonce?.length).toBeLessThanOrEqual(25);
    expect(body.enforce_nonce).toBe(true);
  });

  it("reuses one nonce across server-error retries", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ message: "Unavailable" }, 503))
      .mockResolvedValueOnce(jsonResponse({ id: "status_1" }));
    vi.stubGlobal("fetch", fetchMock);

    const resultPromise = sendMessageWithResult(
      "channel_1",
      "content",
      "token",
    );
    await vi.runAllTimersAsync();

    await expect(resultPromise).resolves.toEqual(
      expect.objectContaining({ outcome: "applied", messageId: "status_1" }),
    );
    const nonces = fetchMock.mock.calls.map(([_, init]) => {
      const body = JSON.parse(String((init as RequestInit).body)) as {
        nonce: string;
      };
      return body.nonce;
    });
    expect(nonces).toEqual([nonces[0], nonces[0]]);
  });

  it("reuses a caller-supplied nonce across the complete create attempt", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ message: "Unavailable" }, 503))
      .mockResolvedValueOnce(jsonResponse({ id: "status_1" }));
    vi.stubGlobal("fetch", fetchMock);

    const resultPromise = sendMessageWithResult(
      "channel_1",
      "content",
      "token",
      undefined,
      "stable_nonce",
    );
    await vi.runAllTimersAsync();
    await resultPromise;

    const nonces = fetchMock.mock.calls.map(([_, init]) => {
      const body = JSON.parse(String((init as RequestInit).body)) as {
        nonce: string;
      };
      return body.nonce;
    });
    expect(nonces).toEqual(["stable_nonce", "stable_nonce"]);
  });

  it("classifies a non-retryable 4xx as rejected", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ message: "Forbidden" }, 403)),
    );

    await expect(
      sendMessageWithResult("channel_1", "content", "token"),
    ).resolves.toEqual({
      outcome: "rejected",
      status: 403,
      reason: "http-403",
    });
  });

  it("classifies a final 5xx as uncertain", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ message: "Unavailable" }, 503)),
    );

    const resultPromise = sendMessageWithResult(
      "channel_1",
      "content",
      "token",
    );
    await vi.runAllTimersAsync();

    await expect(resultPromise).resolves.toEqual({
      outcome: "uncertain",
      status: 503,
      reason: "http-503",
    });
  });

  it("classifies exhausted network errors as uncertain", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network unavailable");
      }),
    );

    const resultPromise = sendMessageWithResult(
      "channel_1",
      "content",
      "token",
    );
    await vi.runAllTimersAsync();

    await expect(resultPromise).resolves.toEqual({
      outcome: "uncertain",
      reason: "network-error",
    });
  });

  it("classifies a successful response without an id as uncertain", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({})),
    );

    await expect(
      sendMessageWithResult("channel_1", "content", "token"),
    ).resolves.toEqual({
      outcome: "uncertain",
      status: 200,
      reason: "missing-message-id",
    });
  });
});

describe("editMessageWithResult", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("classifies exhausted network retries as uncertain", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => {
      throw new Error("network unavailable");
    });
    vi.stubGlobal("fetch", fetchMock);

    const editPromise = editMessageWithResult(
      "channel_1",
      "status_1",
      "content",
      "token",
    );
    await vi.runAllTimersAsync();

    await expect(editPromise).resolves.toEqual({
      outcome: "uncertain",
      reason: "network-error",
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    [200, "applied", "edited"],
    [403, "rejected", "http-403"],
    [503, "uncertain", "http-503"],
  ] as const)("classifies HTTP %s as %s", async (status, outcome, reason) => {
    if (status === 503) vi.useFakeTimers();
    const fetchMock = vi.fn(async () =>
      jsonResponse({ message: "response" }, status),
    );
    vi.stubGlobal("fetch", fetchMock);

    const resultPromise = editMessageWithResult(
      "channel_1",
      "status_1",
      "content",
      "token",
    );
    if (status === 503) await vi.runAllTimersAsync();

    await expect(resultPromise).resolves.toEqual({
      outcome,
      status,
      reason,
    });
    expect(fetchMock).toHaveBeenCalledTimes(status === 503 ? 3 : 1);
  });
});

describe("deleteMessageWithResult", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reports a deleted message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => emptyResponse()),
    );

    await expect(
      deleteMessageWithResult("channel_1", "status_1", "token"),
    ).resolves.toEqual({
      deleted: true,
      retryable: false,
      status: 204,
      reason: "deleted",
    });
  });

  it("treats an already-absent message as deleted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ message: "Unknown Message" }, 404)),
    );

    await expect(
      deleteMessageWithResult("channel_1", "status_1", "token"),
    ).resolves.toEqual({
      deleted: true,
      retryable: false,
      status: 404,
      reason: "not-found",
    });
  });

  it.each([401, 403])(
    "classifies non-retryable HTTP %s as terminal",
    async (status) => {
      const fetchMock = vi.fn(async () =>
        jsonResponse({ message: "Denied" }, status),
      );
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        deleteMessageWithResult("channel_1", "status_1", "token"),
      ).resolves.toEqual({
        deleted: false,
        retryable: false,
        status,
        reason: `http-${status}`,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([429, 503])(
    "classifies exhausted HTTP %s retries as retryable",
    async (status) => {
      vi.useFakeTimers();
      const fetchMock = vi.fn(async () =>
        status === 429
          ? jsonResponse({ retry_after: 0.001 }, status)
          : jsonResponse({ message: "Unavailable" }, status),
      );
      vi.stubGlobal("fetch", fetchMock);

      const deletePromise = deleteMessageWithResult(
        "channel_1",
        "status_1",
        "token",
      );
      await vi.runAllTimersAsync();

      await expect(deletePromise).resolves.toEqual({
        deleted: false,
        retryable: true,
        status,
        reason: `http-${status}`,
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );

  it("classifies exhausted network retries as retryable", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => {
      throw new Error("network unavailable");
    });
    vi.stubGlobal("fetch", fetchMock);

    const deletePromise = deleteMessageWithResult(
      "channel_1",
      "status_1",
      "token",
    );
    await vi.runAllTimersAsync();

    await expect(deletePromise).resolves.toEqual({
      deleted: false,
      retryable: true,
      reason: "network-error",
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries per-attempt fetch timeouts and classifies exhaustion as retryable", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new Error("aborted")),
            { once: true },
          );
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const deletePromise = deleteMessageWithResult(
      "channel_1",
      "status_1",
      "token",
    );
    await vi.runAllTimersAsync();

    await expect(deletePromise).resolves.toEqual({
      deleted: false,
      retryable: true,
      reason: "network-error",
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not retry when the caller abort signal fires", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new Error("aborted")),
            { once: true },
          );
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const reactionPromise = addReactionWithResult(
      "channel_1",
      "msg_1",
      "🎉",
      "token",
      controller.signal,
    );
    controller.abort();
    await expect(reactionPromise).resolves.toEqual({
      outcome: "uncertain",
      reason: "aborted",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("bounds stalled response bodies within each attempt timeout and retries", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers(),
          text: () => new Promise<string>(() => {}),
        }) as unknown as Response,
    );
    vi.stubGlobal("fetch", fetchMock);

    const sendPromise = sendMessageWithResult("channel_1", "hello", "token");
    await vi.runAllTimersAsync();

    await expect(sendPromise).resolves.toEqual({
      outcome: "uncertain",
      reason: "network-error",
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("honors Retry-After header on 429 without retrying early when the 429 body stalls", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(async () => {});
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({ "retry-after": "60" }),
        body: { cancel },
        text: () => new Promise<string>(() => {}),
      } as unknown as Response)
      .mockResolvedValueOnce(jsonResponse({ id: "status_after_rl" }));
    vi.stubGlobal("fetch", fetchMock);

    const sendPromise = sendMessageWithResult("channel_1", "hello", "token");
    await vi.advanceTimersByTimeAsync(59_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(sendPromise).resolves.toEqual(
      expect.objectContaining({
        outcome: "applied",
        messageId: "status_after_rl",
      }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
